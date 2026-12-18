import { expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { agentRef, pushCommand, receiveFromIsolate, receivePush } from "../src/door";

// These drive the door with the same push command an isolate runs, from a local clone over pipes,
// so they hold on Linux CI where no micro-VM exists. Everything the pushing side does is treated
// as hostile; only what the host's repository ends up holding is checked.

const env = {
	PATH: process.env.PATH,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_AUTHOR_NAME: "agent", GIT_AUTHOR_EMAIL: "agent@isolate.invalid",
	GIT_COMMITTER_NAME: "agent", GIT_COMMITTER_EMAIL: "agent@isolate.invalid",
};

async function git(cwd: string, args: string[], input?: string | Uint8Array) {
	const child = Bun.spawn(["git", ...args], { cwd, env, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
	const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (status !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
	return out.trim();
}

async function fixture(run: (paths: { clone: string; door: string }) => Promise<void>) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "door-")));
	try {
		const clone = join(root, "clone");
		await git(root, ["init", "--quiet", "--initial-branch=main", clone]);
		await writeFile(join(clone, "readme"), "first\n");
		await git(clone, ["add", "readme"]);
		await git(clone, ["commit", "--quiet", "-m", "first"]);
		await run({ clone, door: join(root, "door.git") });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

/** Pushes the clone's HEAD the way an isolate does, with `argv` in place of the usual command. */
async function push(clone: string, door: string, chat: string, argv = pushCommand(chat)) {
	const pusher = Bun.spawn(argv, { cwd: clone, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const result = await receivePush({ repository: door, chat, stream: { output: pusher.stdout, input: pusher.stdin } });
	const ended = await Promise.race([pusher.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
	if (!ended) pusher.kill();
	return { ...result, ended, pushed: await new Response(pusher.stderr).text() };
}

async function has(door: string, object: string) {
	const child = Bun.spawn(["git", "-C", door, "cat-file", "-e", object], { env, stderr: "ignore" });
	return await child.exited === 0;
}

test("a commit lands at the chat's own ref and the push ends by itself", async () => {
	await fixture(async ({ clone, door }) => {
		const head = await git(clone, ["rev-parse", "HEAD"]);
		const result = await push(clone, door, "chat-1");
		expect(result).toMatchObject({ ref: "refs/neuve/agents/chat-1", before: undefined, after: head, ended: true });

		await writeFile(join(clone, "readme"), "second\n");
		await git(clone, ["commit", "--quiet", "-am", "second"]);
		const next = await git(clone, ["rev-parse", "HEAD"]);
		expect(await push(clone, door, "chat-1")).toMatchObject({ before: head, after: next, ended: true });
	});
});

// A rejecting mirror hook makes a missing core.hooksPath override observable on a valid push.
test("a relative mirror runs only the door's hook and accepts only the chat's own ref", async () => {
	await fixture(async ({ clone, door }) => {
		await git(clone, ["init", "--quiet", "--bare", door]);
		const update = join(door, "hooks", "update");
		await Bun.write(update, "#!/bin/sh\nexit 1\n");
		await chmod(update, 0o755);

		const repository = relative(process.cwd(), door);
		const head = await git(clone, ["rev-parse", "HEAD"]);
		expect((await push(clone, repository, "chat-1")).after).toBe(head);
		const other = await push(clone, repository, "chat-1", pushCommand("chat-2"));
		expect(other.pushed).toContain("The door takes no push to refs/neuve/agents/chat-2.");
		expect(await git(door, ["for-each-ref", "--format=%(refname)"])).toBe(agentRef("chat-1"));
	});
});

test("a tree with a .git entry is refused and leaves neither the ref nor the object", async () => {
	await fixture(async ({ clone, door }) => {
		const blob = await git(clone, ["hash-object", "-w", "--stdin"], "[core]\n\tfsmonitor = touch /tmp/owned\n");
		const tree = await git(clone, ["mktree"], `100644 blob ${blob}\t.git\n`);
		const commit = await git(clone, ["commit-tree", tree, "-m", "hostile"]);
		await git(clone, ["update-ref", "HEAD", commit]);

		const result = await push(clone, door, "chat-1");
		expect(result).toMatchObject({ before: undefined, after: undefined, ended: true });
		expect(result.pushed).toContain("hasDotgit");
		expect(await has(door, tree)).toBe(false);
	});
});

test("only the chat's own ref may change, and it cannot be deleted", async () => {
	await fixture(async ({ clone, door }) => {
		const head = await git(clone, ["rev-parse", "HEAD"]);
		// A ref below the chat's own is refused by name.
		const below = pushCommand("chat-1");
		below[5] = `${below[5]}/x`;
		const nested = await push(clone, door, "chat-1", below);
		expect(nested.pushed).toContain("takes no push");
		expect(await git(door, ["for-each-ref", "--format=%(refname)"])).toBe("");

		await push(clone, door, "chat-1");

		const elsewhere = pushCommand("chat-2");
		const other = await push(clone, door, "chat-1", elsewhere);
		expect(other.ended).toBe(true);
		expect(await git(door, ["for-each-ref", "--format=%(refname)"])).toBe("refs/neuve/agents/chat-1");

		const deletion = pushCommand("chat-1");
		deletion[2] = deletion[2]!.replace('"HEAD:$2"', '":$2"');
		const deleted = await push(clone, door, "chat-1", deletion);
		expect(deleted).toMatchObject({ before: head, after: head, ended: true });
	});
});

test("a chat id that is not a plain name is refused before Git runs", async () => {
	for (const chat of ["", "../main", "a/b", "-x", "a b", "a.lock"]) {
		expect(() => agentRef(chat)).toThrow();
	}
});

test("when receiving fails, the isolate's push process is stopped and reaped before the error returns", async () => {
	await fixture(async ({ clone, door }) => {
		// Stand-ins on the child's PATH. `container` runs the push in the clone, as `container exec`
		// does in the isolate, and writes its pid. `git` holds the door's first check of its repository
		// until that pid exists, so the door fails only once the push is running.
		const tools = join(clone, "..", "tools");
		const pid = join(tools, "pid");
		await Bun.write(join(tools, "container"), `#!/bin/sh\necho $$ > "${pid}"\ncd "$4" || exit 1\nshift 5\nexec "$@"\n`);
		await Bun.write(join(tools, "git"), `#!/bin/sh\ncase "$*" in *--is-bare-repository*) while [ ! -s "${pid}" ]; do sleep 0.01; done;; esac\nexec "${Bun.which("git")}" "$@"\n`);
		await chmod(join(tools, "container"), 0o755);
		await chmod(join(tools, "git"), 0o755);
		await writeFile(door, "not a repository");

		// Bun finds executables on the PATH it started with, so the door runs in a child Bun given that
		// PATH. The child looks at the push the moment the error reaches it; a process not yet reaped
		// still answers a signal.
		const script = `
			const { receiveFromIsolate } = await import(${JSON.stringify(join(import.meta.dir, "../src/door.ts"))});
			const fs = await import("node:fs");
			const message = await receiveFromIsolate({ isolate: "isolate-1", clone: ${JSON.stringify(clone)}, repository: ${JSON.stringify(door)}, chat: "chat-1", container: "container" })
				.then(() => "received", (error) => error.message);
			const pusher = Number(fs.readFileSync(${JSON.stringify(pid)}, "utf8"));
			let running = true;
			try { process.kill(pusher, 0); } catch { running = false; }
			if (running) process.kill(pusher, "SIGKILL");
			console.log(JSON.stringify({ message, running }));
		`;
		const child = Bun.spawn([process.execPath, "-e", script], { env: { ...env, PATH: `${tools}:${env.PATH}` }, stdout: "pipe", stderr: "pipe" });
		const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
		expect(err).toBe("");
		expect(JSON.parse(out)).toEqual({ message: "Git failed with exit status 128.", running: false });
	});
});

test("a refused push keeps only the end of what the pushing side wrote to its errors, and the host never holds the rest", async () => {
	await fixture(async ({ clone, door }) => {
		// A stand-in `container` runs the push in the clone, then writes 256 MiB to its errors and fails.
		// The door runs in a child Bun that samples its own memory, so only what the door holds counts.
		const container = join(clone, "..", "container");
		await Bun.write(container, `#!/bin/sh\ncd "$4" || exit 1\nshift 5\n"$@"\nhead -c 268435456 /dev/zero | tr '\\0' x >&2\necho " the last words" >&2\nexit 1\n`);
		await chmod(container, 0o755);
		const script = `
			const { receiveFromIsolate } = await import(${JSON.stringify(join(import.meta.dir, "../src/door.ts"))});
			const base = process.memoryUsage().rss;
			let peak = base;
			const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
			const result = await receiveFromIsolate({ isolate: "isolate-1", clone: ${JSON.stringify(clone)}, repository: ${JSON.stringify(door)}, chat: "chat-1", container: ${JSON.stringify(container)} });
			clearInterval(sampler);
			console.log(JSON.stringify({ refused: result.refused, grew: Math.max(peak, process.memoryUsage().rss) - base }));
		`;
		const child = Bun.spawn([process.execPath, "-e", script], { env, stdout: "pipe", stderr: "pipe" });
		const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
		expect(err).toBe("");
		const { refused, grew } = JSON.parse(out) as { refused: string; grew: number };
		expect(refused.length).toBeLessThanOrEqual(4096);
		expect(refused.endsWith("the last words")).toBe(true);
		expect(grew).toBeLessThan(64 * 1024 * 1024);
	});
}, 60_000);

test("an amended commit replaces the chat's ref", async () => {
	await fixture(async ({ clone, door }) => {
		const head = await git(clone, ["rev-parse", "HEAD"]);
		expect((await push(clone, door, "chat-1")).after).toBe(head);
		await git(clone, ["commit", "--quiet", "--amend", "-m", "first, amended"]);
		const amended = await git(clone, ["rev-parse", "HEAD"]);
		expect(await push(clone, door, "chat-1")).toMatchObject({ before: head, after: amended, ended: true });
	});
});

test("a push stopped while its objects arrive leaves none of them in the host's repository", async () => {
	await fixture(async ({ clone, door }) => {
		// Random bytes don't compress. The stand-in sends the push slowly, and only it holds the
		// stream's sending end, so killing it ends the stream as killing \`container exec\` does.
		Bun.spawnSync(["sh", "-c", "head -c 16777216 /dev/urandom > large"], { cwd: clone });
		await git(clone, ["add", "large"]);
		await git(clone, ["commit", "--quiet", "-m", "large"]);
		const container = join(clone, "..", "container");
		const slowly = "unlink shift; while (sysread STDIN, $b, 65536) { syswrite STDOUT, $b; select undef, undef, undef, 0.02 }";
		// A background command's input is /dev/null before its redirections in POSIX sh, so the push
		// reads the stand-in's input through a copy made first.
		await Bun.write(container, `#!/bin/sh\ncd "$4" || exit 1\nshift 5\nfifo="$(mktemp -u)"\nmkfifo "$fifo"\nexec 3<&0\n"$@" 0<&3 3<&- > "$fifo" &\nexec 3<&- perl -e '${slowly}' "$fifo" < "$fifo"\n`);
		await chmod(container, 0o755);
		const stop = new AbortController();
		const pushing = receiveFromIsolate({ isolate: "isolate-1", clone, repository: door, chat: "chat-1", container, signal: stop.signal });
		const incoming = async () => (await readdir(join(door, "objects")).catch(() => [])).filter((name) => name.startsWith("tmp_objdir-incoming-"));
		while (!(await incoming()).length) await Bun.sleep(5);
		stop.abort(new Error("stopped"));
		expect(await pushing.then(() => "received", (error: Error) => error.message)).toBe("stopped");
		expect(await incoming()).toEqual([]);
		expect(await git(door, ["for-each-ref", "--format=%(refname)"])).toBe("");
	});
}, 60_000);

test("the door pushes a commit other than HEAD when named, and nothing but a commit id", async () => {
	await fixture(async ({ clone, door }) => {
		const head = await git(clone, ["rev-parse", "HEAD"]);
		const other = await git(clone, ["commit-tree", `${head}^{tree}`, "-p", head, "-m", "other"]);
		expect(await push(clone, door, "chat-1", pushCommand("chat-1", other))).toMatchObject({ after: other, ended: true });
		expect(await git(clone, ["rev-parse", "HEAD"])).toBe(head);
		expect(() => pushCommand("chat-1", "HEAD; touch owned")).toThrow("The door pushes HEAD or a commit id.");
	});
});
