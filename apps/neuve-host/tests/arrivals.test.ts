import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { quote } from "@ace/channel/git";
import { Identity } from "@neuve/records-core/capture";

import { bringIn, forwardOutbox, pushedLine } from "../src/arrivals";
import { BEGIN_FORCE_SCRIPT, chatRefs, MARK_OUTBOX_SCRIPT, MOVE_OUTBOX_SCRIPT, OUTBOX_SCRIPT, RECOVER_OUTBOX_SCRIPT } from "../src/isolate";
import { git as hostGit } from "../src/projects";

const env = {
	PATH: process.env.PATH,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_AUTHOR_NAME: "agent", GIT_AUTHOR_EMAIL: "agent@isolate.invalid",
	GIT_COMMITTER_NAME: "agent", GIT_COMMITTER_EMAIL: "agent@isolate.invalid",
};

function git(cwd: string, ...args: string[]) {
	const result = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

const ref = "refs/neuve/agents/c-1-folder";

/** A project, its mirror, and a clone that sent `commits` new commits to the chat's ref in the mirror. */
async function fixture(run: (paths: { project: string; mirror: string; clone: string; sent: string[] }) => Promise<void>, commits = 2) {
	const base = await realpath(await mkdtemp(join(tmpdir(), "arrivals-")));
	try {
		const project = join(base, "project");
		const mirror = join(base, "mirror.git");
		const clone = join(base, "clone");
		git(base, "init", "-q", "-b", "main", project);
		git(project, "commit", "-q", "--allow-empty", "-m", "first");
		git(base, "clone", "-q", "--bare", project, mirror);
		git(base, "clone", "-q", mirror, clone);
		const sent: string[] = [];
		for (let index = 0; index < commits; index++) {
			git(clone, "commit", "-q", "--allow-empty", "-m", `agent ${index}`);
			sent.push(git(clone, "rev-parse", "HEAD"));
		}
		git(clone, "push", "-q", mirror, `HEAD:${ref}`);
		await run({ project, mirror, clone, sent });
	} finally {
		await rm(base, { recursive: true, force: true });
	}
}

test("the chat's ref reaches the project, and only commits new to the project are listed", async () => {
	await fixture(async ({ project, mirror, clone, sent }) => {
		expect(await bringIn(project, "c", { chat: 1, cwd: clone, mirror, ref, before: undefined, after: sent.at(-1)! })).toEqual(sent);
		expect(git(project, "rev-parse", ref)).toBe(sent.at(-1)!);

		// The project's own commits, merged into the agent's lane, were never the agent's.
		git(project, "commit", "-q", "--allow-empty", "-m", "on main");
		git(clone, "pull", "-q", "--no-rebase", "--no-edit", project, "main");
		const merge = git(clone, "rev-parse", "HEAD");
		git(clone, "push", "-q", mirror, `HEAD:${ref}`);
		expect(await bringIn(project, "c", { chat: 1, cwd: clone, mirror, ref, before: sent.at(-1)!, after: merge })).toEqual([merge]);
	});
});

test("with capture set up, each new commit is spooled as the chat's, keyed as the commit hook keys it", async () => {
	await fixture(async ({ project, mirror, clone, sent }) => {
		const store = join(project, ".git", "neuve");
		await mkdir(join(store, "spool"), { recursive: true });
		await writeFile(join(store, "capture.json"), JSON.stringify({ version: 1, command: ["true"], hookCommand: ["true"], gitHooks: [], agents: [], sessionTrailer: false }));
		await bringIn(project, "c", { chat: 1, cwd: clone, mirror, ref, before: undefined, after: sent.at(-1)! });

		const files = (await readdir(join(store, "spool"))).filter((name) => name.endsWith(".json"));
		const events = await Promise.all(files.map(async (name) => JSON.parse(await readFile(join(store, "spool", name), "utf8")).event));
		const { actorId, sessionId } = Identity.aceChatIdentity("c", 1);
		const recorded = events.filter((event) => event.kind === "commit.recorded@2");
		expect(recorded.map((event) => event.payload.oid).sort()).toEqual([...sent].sort());
		for (const event of recorded) {
			expect(event).toMatchObject({ actor: actorId, attribution: { sessionId }, idempotencyKey: `git:commit:${event.payload.oid}`, payload: { link: "door" } });
		}
		expect(events.some((event) => event.kind === "actor.registered@1" && event.actor === actorId)).toBe(true);
	});
});

test("commits whose arrival failed arrive with the next push of the same head, and are listed once", async () => {
	await fixture(async ({ project, mirror, clone, sent }) => {
		const arrival = { chat: 1, cwd: clone, mirror, ref, before: undefined, after: sent.at(-1)! };
		await expect(bringIn(project, "c", { ...arrival, mirror: join(mirror, "missing") })).rejects.toThrow();
		// The mirror's ref already moved, so the next push reports it unchanged.
		expect(await bringIn(project, "c", { ...arrival, before: sent.at(-1)! })).toEqual(sent);
		expect(git(project, "rev-parse", ref)).toBe(sent.at(-1)!);
		expect(await bringIn(project, "c", { ...arrival, before: sent.at(-1)! })).toEqual([]);
	});
});

test("when a later push moved the chat's ref before an earlier arrival ran, every commit is still listed once", async () => {
	await fixture(async ({ project, mirror, clone, sent }) => {
		const [first, second] = sent as [string, string];
		expect(await bringIn(project, "c", { chat: 1, cwd: clone, mirror, ref, before: undefined, after: first })).toEqual(sent);
		expect(await bringIn(project, "c", { chat: 1, cwd: clone, mirror, ref, before: first, after: second })).toEqual([]);
	});
});

test("when recording fails, the chat's ref stays where it was, and the next arrival records the same commits", async () => {
	await fixture(async ({ project, mirror, clone, sent }) => {
		const store = join(project, ".git", "neuve");
		await mkdir(store, { recursive: true });
		await writeFile(join(store, "capture.json"), JSON.stringify({ version: 1, command: ["true"], hookCommand: ["true"], gitHooks: [], agents: [], sessionTrailer: false }));
		// A file where the spool folder belongs makes every spool write fail.
		await writeFile(join(store, "spool"), "");
		const arrival = { chat: 1, cwd: clone, mirror, ref, before: undefined, after: sent.at(-1)! };
		await expect(bringIn(project, "c", arrival)).rejects.toThrow();
		expect(Bun.spawnSync(["git", "-C", project, "rev-parse", "--verify", "--quiet", ref]).exitCode).not.toBe(0);

		await rm(join(store, "spool"));
		await mkdir(join(store, "spool"));
		expect(await bringIn(project, "c", { ...arrival, before: sent.at(-1)! })).toEqual(sent);
		const files = (await readdir(join(store, "spool"))).filter((name) => name.endsWith(".json"));
		const events = await Promise.all(files.map(async (name) => JSON.parse(await readFile(join(store, "spool", name), "utf8")).event));
		expect(events.filter((event) => event.kind === "commit.recorded@2").map((event) => event.payload.oid).sort()).toEqual([...sent].sort());
		expect(git(project, "rev-parse", ref)).toBe(sent.at(-1)!);
	});
});

test("a pushed submodule bump to a commit the host lacks arrives, and no submodule is fetched", async () => {
	await fixture(async ({ project, mirror, clone }) => {
		const base = join(project, "..");
		const library = join(base, "library");
		git(base, "init", "-q", "-b", "main", library);
		git(library, "commit", "-q", "--allow-empty", "-m", "library");
		git(project, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "library");
		git(project, "commit", "-q", "-m", "add library");
		git(clone, "pull", "-q", "--no-rebase", "--no-edit", project, "main");
		// Point the submodule at a commit that exists nowhere.
		git(clone, "update-index", "--cacheinfo", `160000,${"1".repeat(40)},library`);
		git(clone, "commit", "-q", "-m", "bump library");
		const bump = git(clone, "rev-parse", "HEAD");
		git(clone, "push", "-q", "-f", mirror, `HEAD:${ref}`);
		// The library's own repository moves on: a fetch that recursed would bring this in.
		git(library, "commit", "-q", "--allow-empty", "-m", "later");
		const later = git(library, "rev-parse", "HEAD");

		const listed = await bringIn(project, "c", { chat: 1, cwd: clone, mirror, ref, before: undefined, after: bump });
		expect(listed.at(-1)).toBe(bump);
		expect(git(project, "rev-parse", ref)).toBe(bump);
		expect(Bun.spawnSync(["git", "-C", join(project, ".git", "modules", "library"), "cat-file", "-e", later]).exitCode).not.toBe(0);
	});
});

async function pushFixture(run: (fixture: {
	project: string; clone: string; remote: string; outbox: string; branch: string; laneRef: string;
	arrive(): Promise<string>; send(ref?: string, force?: boolean): void;
	forward(entries?: string, beforeMove?: (text: string) => void, resuming?: boolean): Promise<string[]>;
	hold(chat: number | undefined | "unreadable"): void;
	coordinate(value: boolean): void;
	closing(check: () => boolean): void;
}) => Promise<void>, name = "chat-1") {
	await fixture(async ({ project, mirror, clone }) => {
		const root = dirname(project);
		const lanes = { lanes: join(root, "lanes"), name: "channel" };
		const cwd = join(lanes.lanes, name);
		const branch = `channel/${name}`;
		const laneRef = `refs/heads/${branch}`;
		const remote = join(root, "origin.git");
		const outbox = join(clone, ".git", "neuve-outbox");
		const arrived = chatRefs("c", 1, cwd).head;
		git(project, "init", "-q", "--bare", remote);
		git(project, "remote", "add", "origin", remote);
		git(project, "worktree", "add", "-qb", branch, cwd);
		git(clone, "init", "-q", "--bare", outbox);
		git(outbox, "config", "core.logAllRefUpdates", "always");
		const arrive = async () => {
			const after = git(clone, "rev-parse", "HEAD");
			git(clone, "push", "-qf", mirror, `HEAD:${arrived}`);
			await bringIn(project, "c", { chat: 1, cwd, ref: arrived, mirror, before: undefined, after });
			return after;
		};
		const send = (target = laneRef, force = false) => git(clone, "push", "-q", ...(force ? ["--force"] : []), outbox, `HEAD:${target}`);
		const shell = (script: string, ...args: string[]) =>
			Bun.spawnSync(["sh", "-c", script, "sh", clone, ...args], { env, stdout: "pipe", stderr: "pipe" });
		let refused = "";
		let coordinator = true;
		let closing = () => false;
		let holder: number | undefined | "unreadable" = 1;
		const hold = (chat: typeof holder) => { holder = chat; };
		const forward = async (entries?: string, beforeMove?: (text: string) => void, resuming = false) => {
			const scanned = shell(OUTBOX_SCRIPT, "", resuming ? laneRef : "", refused);
			if (!scanned.success) throw new Error(scanned.stderr.toString());
			const previousRefusal = refused;
			return forwardOutbox({
				project, channel: "c", lanes, chat: 1, cwd, resuming, lines: entries ?? scanned.stdout.toString(), log: () => {},
				closing: () => closing(),
				coordinates: chat => coordinator && chat === 1,
				async hold(ref, tip) { refused = `${ref} ${tip}`; return true; },
				async holder(path) {
					if (holder === "unreadable") throw new Error("The lanes could not be read.");
					return path === cwd ? holder : undefined;
				},
				async beginForce(ref, tip) { return shell(BEGIN_FORCE_SCRIPT, ref, tip, previousRefusal).success; },
				async mark(ref, tip, lockedAt) {
					if (!shell(MARK_OUTBOX_SCRIPT, ref, tip, lockedAt ?? "").success) throw new Error("The outbox update could not be marked.");
					if (!lockedAt && ref === laneRef) refused = "";
				},
				async refused(text) { beforeMove?.(text); },
				async recover(tip, branch) {
					const saved = shell(RECOVER_OUTBOX_SCRIPT, tip, branch);
					if (!saved.success) throw new Error(saved.stderr.toString());
				},
				async move(ref, expected, next) {
					const moved = shell(MOVE_OUTBOX_SCRIPT, ref, expected, next ?? "").success;
					if (moved && refused === `${ref} ${expected}`) refused = "";
					return moved;
				},
			});
		};
		await run({ project, clone, remote, outbox, branch, laneRef, arrive, send, forward, hold, coordinate: value => { coordinator = value; }, closing: value => { closing = value; } });
	});
}

/**
 * Moves `ref` on the remote to `commit` as another person's push would, leaving every ref of the
 * project, its tracking refs included, where it was.
 */
function pushedElsewhere(project: string, remote: string, ref: string, commit: string) {
	git(project, "push", "-q", remote, `${commit}:refs/elsewhere/push`);
	git(remote, "update-ref", ref, commit);
	git(remote, "update-ref", "-d", "refs/elsewhere/push");
}

// The remote and tracking ref must advance while the host's checked-out lane stays put.
test("an isolated first push sets the upstream and an amended push reaches the remote", async () => {
	await pushFixture(async ({ project, clone, remote, outbox, branch, laneRef, arrive, send, forward }) => {
		const local = git(project, "rev-parse", laneRef);
		const head = await arrive();
		git(project, "config", "push.followTags", "true");
		git(project, "tag", "-am", "local tag", "local-tag", head);
		send();
		expect(await forward()).toEqual([pushedLine(branch)]);
		expect(git(remote, "for-each-ref", "--format=%(refname)")).toBe(laneRef);
		expect(git(remote, "rev-parse", laneRef)).toBe(head);
		expect(git(project, "rev-parse", `refs/remotes/origin/${branch}`)).toBe(head);
		expect(git(project, "config", `branch.${branch}.remote`)).toBe("origin");
		expect(git(project, "config", `branch.${branch}.merge`)).toBe(laneRef);
		expect(git(project, "rev-parse", laneRef)).toBe(local);
		expect(await forward()).toEqual([]);

		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "amended work");
		const amended = await arrive();
		send(laneRef, true);
		expect(await forward()).toEqual([pushedLine(branch)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(amended);
		expect(git(outbox, "rev-parse", laneRef)).toBe(amended);
		expect(git(project, "rev-parse", laneRef)).toBe(local);
	});
});

// Guest output cannot change the destination, delete it, or send an object beyond the chat ref.
test("the relay removes refused refs and never ships a deletion or a commit that did not arrive", async () => {
	await pushFixture(async ({ clone, remote, outbox, laneRef, arrive, send, forward }) => {
		const head = await arrive();
		for (const ref of ["refs/heads/main", "refs/heads/channel/other", "refs/tags/agent"]) send(ref);
		expect(await forward()).toHaveLength(3);
		expect(await forward()).toEqual([]);
		expect(git(outbox, "for-each-ref")).toBe("");
		expect(git(remote, "for-each-ref")).toBe("");

		const zeros = "0".repeat(head.length);
		expect(await forward(`${laneRef} ${zeros} ${head}`)).toEqual([expect.stringMatching(/refused.*delet/i)]);
		git(clone, "commit", "-q", "--allow-empty", "-m", "not sent through the door");
		send();
		expect(await forward()).toEqual([expect.stringMatching(/refused.*arriv/i)]);
		expect(git(outbox, "for-each-ref")).toBe("");
		expect(git(remote, "for-each-ref")).toBe("");
	});
	await pushFixture(async ({ remote, outbox, arrive, send, forward }) => {
		await arrive();
		send();
		expect(await forward()).toHaveLength(1);
		expect(git(outbox, "for-each-ref")).toBe("");
		expect(git(remote, "for-each-ref")).toBe("");
	}, "build-plan");
});

test.each(["conflict", "shutdown", "interrupted notice"])("a locked reopen retries an interrupted recovery after %s", async failure => {
	await pushFixture(async ({ clone, outbox, remote, laneRef, send, arrive, forward, closing }) => {
		const accepted = await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--allow-empty", "-m", "queued");
		send();
		const queued = git(outbox, "rev-parse", laneRef);
		const branch = "neuve-recovered-" + queued;
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "revised");
		const head = git(clone, "rev-parse", "HEAD");
		const log = join(outbox, "logs", laneRef);
		await writeFile(log, (await readFile(log, "utf8")).slice(0, -16));
		const lock = join(outbox, laneRef + ".lock");
		await writeFile(lock, "in use");
		const resume = () => forward(undefined, undefined, true);
		if (failure === "conflict") {
			git(clone, "branch", branch);
			await expect(resume()).rejects.toThrow();
			expect(git(clone, "rev-parse", branch)).toBe(head);
			git(clone, "branch", "-m", branch, "other");
		} else {
			let stopped = failure === "shutdown";
			closing(() => stopped);
			expect(await forward(undefined, () => { stopped = true; }, true)).toEqual([]);
			closing(() => false);
		}
		expect(git(outbox, "rev-parse", laneRef)).toBe(queued);
		expect(await readFile(lock, "utf8")).toBe("in use");
		await rm(lock);
		expect(await resume()).toEqual([expect.stringContaining(branch)]);
		expect(git(clone, "rev-parse", branch)).toBe(queued);
		expect(git(clone, "rev-parse", "HEAD")).toBe(head);
		expect(await resume()).toEqual([]);
		expect(git(remote, "rev-parse", laneRef)).toBe(accepted);
	});
});

test("a conflicting recovery name for another branch leaves the lane free to push", async () => {
	await pushFixture(async ({ clone, outbox, remote, laneRef, send, arrive, forward }) => {
		const queued = await arrive();
		send("refs/heads/another");
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "different work");
		const head = await arrive();
		const branch = "neuve-recovered-" + queued;
		git(clone, "branch", branch);
		send();
		expect(await forward()).toEqual([expect.stringContaining(branch), expect.stringContaining("The host pushed")]);
		expect(git(outbox, "rev-parse", "refs/heads/another")).toBe(queued);
		expect(git(clone, "rev-parse", branch)).toBe(head);
		expect(git(remote, "rev-parse", laneRef)).toBe(head);
		git(clone, "branch", "-m", branch, "other");
		expect(await forward()).toEqual([expect.stringContaining(branch)]);
		expect(git(clone, "rev-parse", branch)).toBe(queued);
		expect(git(outbox, "for-each-ref", "--format=%(refname)")).toBe(laneRef);
		expect(git(remote, "for-each-ref", "--format=%(refname)")).toBe(laneRef);
	});
});

test("a conflicting recovery branch leaves the rejected commit queued until it can be saved", async () => {
	await pushFixture(async ({ clone, remote, outbox, laneRef, arrive, send, forward }) => {
		const accepted = await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--allow-empty", "-m", "queued");
		send();
		const queued = git(outbox, "rev-parse", laneRef);
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "new work");
		const head = await arrive();
		const branch = "neuve-recovered-" + queued;
		git(clone, "branch", branch);
		const notices: string[] = [];
		const messages = await forward(undefined, text => notices.push(text));
		expect(notices).toEqual([expect.stringContaining(branch)]);
		expect(messages).toEqual(notices);
		expect(git(clone, "rev-parse", branch)).toBe(head);
		expect(git(outbox, "rev-parse", laneRef)).toBe(queued);
		git(clone, "branch", "-m", branch, "other");
		expect(await forward()).toEqual([expect.stringContaining(branch)]);
		expect(git(clone, "rev-parse", branch)).toBe(queued);
		expect(git(outbox, "rev-parse", laneRef)).toBe(accepted);
		expect(await forward()).toEqual([]);
		expect(git(remote, "rev-parse", laneRef)).toBe(accepted);
	});
});

test.each(["first push", "published lane", "locked outbox config", "another holder"])("an occupied recovery branch cannot turn the next command into a push (%s)", async state => {
	await pushFixture(async ({ clone, remote, outbox, branch, laneRef, arrive, send, forward, hold }) => {
		const base = await arrive();
		if (state === "published lane") {
			send();
			expect(await forward()).toEqual([pushedLine(branch)]);
		}
		const before = git(remote, "for-each-ref");
		git(clone, "commit", "-q", "--allow-empty", "-m", "queued");
		const tip = await arrive();
		const name = "neuve-recovered-" + tip;
		git(clone, "branch", name, base);
		const hook = join(remote, "hooks", "pre-receive");
		await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		send();
		const lock = join(outbox, "config.lock");
		if (state === "another holder") hold(2);
		if (state === "locked outbox config") await writeFile(lock, "in use");
		expect(await forward()).toEqual([expect.stringContaining("could not save")]);
		if (state === "locked outbox config") {
			expect(await readFile(lock, "utf8")).toBe("in use");
			await rm(lock);
		}
		await rm(hook);
		hold(1);

		expect(await forward()).toEqual([expect.stringContaining("could not save")]);
		await expect(forward(undefined, undefined, true)).rejects.toThrow();
		expect(git(clone, "rev-parse", name)).toBe(base);
		expect(git(outbox, "rev-parse", laneRef)).toBe(tip);
		git(clone, "branch", "-m", name, "other");
		expect(await forward(undefined, undefined, true)).toEqual([expect.stringContaining(name)]);
		expect(git(clone, "rev-parse", name)).toBe(tip);
		expect(await forward()).toEqual([]);
		expect(git(remote, "for-each-ref")).toBe(before);

		send();
		expect(await forward()).toEqual([pushedLine(branch)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(tip);
	});
});

test("a recovery branch that advanced still protects its original commit", async () => {
	await pushFixture(async ({ clone, outbox, remote, arrive, send, forward, hold }) => {
		const tip = await arrive();
		send();
		const name = "neuve-recovered-" + tip;
		const later = git(clone, "commit-tree", "HEAD^{tree}", "-p", tip, "-m", "preserve this work too");
		git(clone, "branch", name, later);
		hold(2);
		expect(await forward()).toEqual([expect.stringContaining("on the local branch " + name)]);
		expect(git(clone, "rev-parse", name)).toBe(later);
		expect(git(outbox, "for-each-ref")).toBe("");
		expect(git(remote, "for-each-ref")).toBe("");
	});
});

test("a refusal preserves the original commit through a later amendment and waits for a new push", async () => {
	await pushFixture(async ({ clone, remote, outbox, branch, laneRef, arrive, send, forward }) => {
		const accepted = await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--allow-empty", "-m", "retry me");
		const original = await arrive();
		const hook = join(remote, "hooks", "pre-receive");
		await writeFile(hook, "#!/bin/sh\necho 'Try again' >&2\nexit 1\n", { mode: 0o755 });
		send();
		const refusal = (await forward()).join("\n");
		expect(refusal).toContain("Try again");
		expect(git(remote, "rev-parse", laneRef)).toBe(accepted);
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "amended without pushing");
		const newer = await arrive();
		const saved = "neuve-recovered-" + original;
		expect(refusal).toContain(saved);
		expect(git(clone, "rev-parse", saved)).toBe(original);
		expect(git(clone, "rev-parse", "HEAD")).toBe(newer);
		expect(await forward()).toEqual([]);
		expect(git(outbox, "rev-parse", laneRef)).toBe(accepted);
		await rm(hook);

		send();
		expect(await forward()).toEqual([pushedLine(branch)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(newer);
	});
});

// Git's compare-and-swap must preserve a push that arrives during refusal handling.
test("a refusal leaves a newer outbox tip for the next arrival", async () => {
	await pushFixture(async ({ clone, remote, outbox, laneRef, arrive, send, forward }) => {
		await arrive();
		git(clone, "commit", "-q", "--allow-empty", "-m", "not yet arrived");
		send();
		let newer = "";
		expect(await forward(undefined, () => {
			git(clone, "commit", "-q", "--allow-empty", "-m", "newer push");
			newer = git(clone, "rev-parse", "HEAD");
			send();
		})).toHaveLength(1);
		expect(git(outbox, "rev-parse", laneRef)).toBe(newer);
		await arrive();
		await forward();
		expect(git(remote, "rev-parse", laneRef)).toBe(newer);
	});
});

// A chat whose lane another chat took keeps its folder; its pushes must not reach the new holder's branch.
test("a chat that no longer holds the lane cannot push it, plainly or forced", async () => {
	await pushFixture(async ({ clone, remote, outbox, laneRef, arrive, send, forward, hold }) => {
		const accepted = await arrive();
		hold(2);
		send();
		expect(await forward()).toEqual([expect.stringMatching(/refused\. Another chat holds/i)]);
		expect(git(outbox, "for-each-ref")).toBe("");
		expect(git(remote, "for-each-ref")).toBe("");

		hold(1);
		send();
		await forward();
		expect(git(remote, "rev-parse", laneRef)).toBe(accepted);
		hold(2);
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten by the former holder");
		await arrive();
		send(laneRef, true);
		expect(await forward()).toEqual([expect.stringMatching(/refused\. Another chat holds/i)]);
		expect(git(outbox, "rev-parse", laneRef)).toBe(accepted);
		expect(git(remote, "rev-parse", laneRef)).toBe(accepted);
	});
});

// The host forces only when the chat did: a plain push never overwrites what someone else pushed.
test("a plain push rolls back after the remote rejects it and does not recreate a deleted branch", async () => {
	await pushFixture(async ({ project, clone, remote, outbox, laneRef, arrive, send, forward }) => {
		const accepted = await arrive();
		send();
		await forward();
		const other = git(project, "commit-tree", `${accepted}^{tree}`, "-p", accepted, "-m", "pushed by someone else");
		pushedElsewhere(project, remote, laneRef, other);
		git(clone, "commit", "-q", "--allow-empty", "-m", "the chat's own next commit");
		await arrive();
		send();
		const said = await forward();
		expect(said).toHaveLength(1);
		expect(said[0]).toStartWith("The host could not push");
		expect(git(remote, "rev-parse", laneRef)).toBe(other);
		git(remote, "update-ref", "-d", laneRef);
		expect(await forward()).toEqual([]);
		expect(git(remote, "for-each-ref", "--format=%(refname)", laneRef)).toBe("");
		expect(git(outbox, "rev-parse", laneRef)).toBe(accepted);
	});
});

test("only the coordinator may replace a pushed commit, and a refusal rolls the outbox back", async () => {
	await pushFixture(async ({ clone, remote, outbox, laneRef, arrive, send, forward, coordinate }) => {
		coordinate(false);
		const first = await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten");
		const next = await arrive();
		send(laneRef, true);
		expect(await forward()).toEqual([expect.stringContaining("Only the coordinator")]);
		expect(git(remote, "rev-parse", laneRef)).toBe(first);
		expect(git(outbox, "rev-parse", laneRef)).toBe(first);
		coordinate(true);
		send(laneRef, true);
		expect(await forward()).toEqual([expect.stringMatching(/pushed/)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(next);
	});
});

test.each(["locked config", "partial update", "live partial"])("an interrupted Git write keeps the next plain push ordinary (%s)", async scenario => {
	await pushFixture(async ({ project, clone, remote, outbox, branch, laneRef, arrive, send, forward }) => {
		const base = await arrive();
		send();
		expect(await forward()).toEqual([pushedLine(branch)]);
		const log = join(outbox, "logs", laneRef);
		if (scenario === "locked config") {
			const other = git(project, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "teammate");
			pushedElsewhere(project, remote, laneRef, other);
			git(clone, "commit", "-q", "--allow-empty", "-m", "interrupted");
			send();
			await writeFile(log, (await readFile(log)).subarray(0, -5));
			const lock = join(outbox, "config.lock");
			await writeFile(lock, "");
			await forward(undefined, undefined, true);
			expect(await readFile(lock, "utf8")).toBe("");
			await rm(lock);
			await forward(undefined, undefined, true);
			git(clone, "update-ref", "HEAD", base, git(clone, "rev-parse", "HEAD"));
			git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "new work");
			await arrive();
			send();
			const result = await forward();
			expect(git(remote, "rev-parse", laneRef)).toBe(other);
			expect(result[0]).toStartWith("The host could not push");
		} else {
			// Git appends to the log before committing the new ref.
			await writeFile(log, `${base} ${"1".repeat(base.length)} partial`, { flag: "a" });
			if (scenario !== "live partial") await forward(undefined, undefined, true);
			git(clone, "commit", "-q", "--allow-empty", "-m", "child");
			const next = await arrive();
			send();
			if (scenario === "live partial") {
				expect((await forward())[0]).toContain("could not confirm");
				expect(git(clone, "rev-parse", "neuve-recovered-" + next)).toBe(next);
				expect(git(remote, "rev-parse", laneRef)).toBe(base);
				send();
			}
			expect(await forward()).toEqual([pushedLine(branch)]);
			expect(git(remote, "rev-parse", laneRef)).toBe(next);
			expect(await forward()).toEqual([]);
		}
	});
});

// A no-op shell call after the remote moved must not send an already forwarded forced push again.
test.each(["log entry", "commit only", "cut entry"])("a forwarded forced push is never replayed over a later commit (%s)", async marker => {
	await pushFixture(async ({ project, clone, remote, outbox, laneRef, arrive, send, forward }) => {
		await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten by the chat");
		const rewritten = await arrive();
		send(laneRef, true);
		expect(await forward()).toEqual([expect.stringMatching(/pushed/)]);
		if (marker === "commit only") git(outbox, "config", `neuve.${laneRef}.forwarded`, `tip ${rewritten}`);
		if (marker === "cut entry") {
			const log = join(outbox, "logs", laneRef);
			await writeFile(log, (await readFile(log)).subarray(0, -9));
		}
		const other = git(project, "commit-tree", `${rewritten}^{tree}`, "-p", rewritten, "-m", "pushed by someone else");
		pushedElsewhere(project, remote, laneRef, other);
		git(project, "fetch", "-q", "origin");
		const lock = join(outbox, laneRef + ".lock");
		await writeFile(lock, "");
		expect(await forward()).toEqual([]);
		expect(await readFile(lock, "utf8")).toBe("");
		await rm(lock);
		expect(await forward()).toEqual([]);
		expect(git(remote, "rev-parse", laneRef)).toBe(other);
		// A plain child of the accepted rewrite must not inherit force.
		git(clone, "commit", "-q", "--allow-empty", "-m", "plain child");
		await arrive();
		send();
		expect((await forward())[0]).toStartWith(marker === "cut entry" ? "The host could not confirm" : "The host could not push");
		expect(git(remote, "rev-parse", laneRef)).toBe(other);
	});
});

// A forced push replaces whatever the branch holds, someone else's commit included, as one from an ordinary checkout does.
test("a forced push over a commit someone else pushed reaches the remote, and is not replayed after", async () => {
	await pushFixture(async ({ project, clone, remote, laneRef, arrive, send, forward }) => {
		const accepted = await arrive();
		send();
		await forward();
		pushedElsewhere(project, remote, laneRef, git(project, "commit-tree", `${accepted}^{tree}`, "-p", accepted, "-m", "pushed by someone else"));
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten by the chat");
		const rewritten = await arrive();
		send(laneRef, true);
		expect(await forward()).toEqual([expect.stringMatching(/pushed/)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(rewritten);
		const later = git(project, "commit-tree", `${rewritten}^{tree}`, "-p", rewritten, "-m", "pushed by someone else again");
		pushedElsewhere(project, remote, laneRef, later);
		expect(await forward()).toEqual([]);
		expect(git(remote, "rev-parse", laneRef)).toBe(later);
	});
});

test("an unreadable remote tip rolls a force push back until the chat pushes again", async () => {
	await pushFixture(async ({ project, clone, remote, outbox, branch, laneRef, arrive, send, forward }) => {
		const accepted = await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten by the chat");
		const rewritten = await arrive();
		send(laneRef, true);
		git(project, "remote", "set-url", "origin", join(dirname(remote), "missing.git"));
		expect(await forward()).toEqual([expect.stringMatching(/^The host could not read/)]);
		expect(git(outbox, "rev-parse", laneRef)).toBe(accepted);

		git(project, "remote", "set-url", "origin", remote);
		expect(await forward()).toEqual([]);
		expect(git(remote, "rev-parse", laneRef)).toBe(accepted);
		send(laneRef, true);
		expect(await forward()).toEqual([pushedLine(branch)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(rewritten);
	});
});

test("a refused force push is never replayed over a teammate's later commit", async () => {
	await pushFixture(async ({ project, clone, remote, outbox, laneRef, arrive, send, forward }) => {
		const accepted = await arrive();
		send();
		await forward();
		const hook = join(remote, "hooks", "pre-receive");
		await writeFile(hook, "#!/bin/sh\necho 'This branch is protected.' >&2\nexit 1\n", { mode: 0o755 });
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten by the chat");
		await arrive();
		send(laneRef, true);
		expect(await forward()).toEqual([expect.stringContaining("This branch is protected.")]);
		await rm(hook);

		const teammate = git(project, "commit-tree", `${accepted}^{tree}`, "-p", accepted, "-m", "teammate's work");
		pushedElsewhere(project, remote, laneRef, teammate);
		expect(await forward()).toEqual([]);
		expect(git(remote, "rev-parse", laneRef)).toBe(teammate);
		expect(git(outbox, "rev-parse", laneRef)).toBe(accepted);
	});
});

// The lease keeps a commit that lands between the host's read of the remote and its push.
test("a forced push is refused when the remote moves between the host's fetch and its push", async () => {
	await pushFixture(async ({ project, clone, remote, outbox, laneRef, arrive, send, forward }) => {
		const accepted = await arrive();
		send();
		await forward();
		const racing = git(project, "commit-tree", `${accepted}^{tree}`, "-p", accepted, "-m", "landed during the push");
		git(project, "push", "-q", remote, `${racing}:refs/elsewhere/racing`);
		const count = join(dirname(remote), "upload-pack-calls");
		const wrapper = join(dirname(remote), "upload-pack");
		await writeFile(wrapper, [
			"#!/bin/sh",
			'git upload-pack "$@"; code=$?',
			`n=$(($(cat '${count}' 2>/dev/null || echo 0) + 1)); echo $n > '${count}'`,
			`[ $n -ne 2 ] || git --git-dir='${remote}' update-ref ${laneRef} ${racing}`,
			"exit $code",
		].join("\n"), { mode: 0o755 });
		git(project, "config", "remote.origin.uploadpack", quote(wrapper));
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten by the chat");
		await arrive();
		send(laneRef, true);
		const said = await forward();
		expect(said).toHaveLength(1);
		expect(said[0]).toStartWith("The host could not push");
		expect(git(remote, "rev-parse", laneRef)).toBe(racing);
		expect(git(outbox, "rev-parse", laneRef)).toBe(accepted);
	});
});

// Only the last outbox update is a fast-forward here; the chat's pushes since the last forwarded one are not.
test("a forced push followed by a plain one in the same call is forwarded forced", async () => {
	await pushFixture(async ({ clone, remote, laneRef, arrive, send, forward }) => {
		await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten by the chat");
		send(laneRef, true);
		git(clone, "commit", "-q", "--allow-empty", "-m", "then one more commit");
		send();
		const head = await arrive();
		expect(await forward()).toEqual([expect.stringMatching(/pushed/)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(head);
	});
});

test("shutdown leaves a push for the next turn even when its lane check fails as the channel closes", async () => {
	await pushFixture(async ({ remote, outbox, laneRef, arrive, send, forward, hold, closing }) => {
		const tip = await arrive();
		send();
		hold("unreadable");
		const checking = forward();
		closing(() => true);
		expect(await checking).toEqual([]);
		hold(1);
		expect(await forward()).toEqual([]);
		expect(git(outbox, "rev-parse", laneRef)).toBe(tip);
		expect(git(remote, "for-each-ref")).toBe("");
		closing(() => false);
		expect(await forward()).toEqual([expect.stringMatching(/pushed/)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(tip);
	});
});

test("a push waiting for a Git slot stays local once its channel closes", async () => {
	await pushFixture(async ({ project, remote, laneRef, arrive }) => {
		const tip = await arrive();
		// Occupy every Git slot in one turn, before a child can return its slot.
		const readers = Array.from({ length: 8 }, () => hostGit(project, ["rev-parse", "HEAD"]));
		let closing = false;
		const queued = hostGit(project, ["push", "origin", `${tip}:${laneRef}`], undefined, undefined, () => closing);
		closing = true;
		await Promise.all([...readers, queued]);
		expect(git(remote, "for-each-ref")).toBe("");
	});
});

test.each(["refused push", "accepted push"])("a fast-forward interrupted during shutdown needs a new request unless accepted (%s)", async outcome => {
	await pushFixture(async ({ remote, outbox, branch, laneRef, arrive, send, forward, closing }) => {
		const accepted = outcome === "accepted push";
		const tip = await arrive();
		send();
		const marker = join(dirname(remote), "closing");
		const hook = join(remote, "hooks", "pre-receive");
		await writeFile(hook, `#!/bin/sh\ntouch ${quote(marker)}\nexit ${accepted ? 0 : 1}\n`, { mode: 0o755 });
		closing(() => existsSync(marker));
		expect(await forward()).toEqual(accepted ? [pushedLine(branch)] : []);
		expect(existsSync(marker)).toBe(true);
		expect(git(outbox, "rev-parse", laneRef)).toBe(tip);
		expect(git(remote, "for-each-ref", "--format=%(objectname)", laneRef)).toBe(accepted ? tip : "");
		await rm(hook);
		closing(() => false);
		expect(await forward()).toEqual(accepted ? [] : [expect.stringMatching(/could not confirm the push.*push again/i)]);
		if (!accepted) {
			expect(git(remote, "for-each-ref", "--format=%(objectname)", laneRef)).toBe("");
			send();
			expect(await forward()).toEqual([pushedLine(branch)]);
		}
		expect(git(remote, "rev-parse", laneRef)).toBe(tip);
		expect(await forward()).toEqual([]);
	});
});

test.each(["refused", "unreadable tip", "before dispatch", "accepted", "newer update"])("a force push interrupted by shutdown cannot replace later work (%s)", async outcome => {
	await pushFixture(async ({ project, clone, remote, outbox, branch, laneRef, arrive, send, forward, closing }) => {
		const before = await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "amended work");
		const tip = await arrive();
		const push = () => expect(Bun.spawnSync(["git", "-C", clone, "push", "-qf", outbox, `HEAD:${laneRef}`], {
			env: { ...env, GIT_COMMITTER_DATE: "@1750000000 +0000" },
		}).success).toBe(true);
		push();
		const last = async () => (await readFile(join(outbox, "logs", laneRef), "utf8")).trimEnd().split("\n").at(-1);
		const first = await last();
		const marker = join(dirname(remote), "closing");
		const reading = outcome === "unreadable tip" || outcome === "before dispatch";
		const accepted = outcome === "accepted";
		const hook = reading ? join(dirname(remote), "upload-pack") : join(remote, "hooks", "pre-receive");
		const answer = outcome === "before dispatch" ? 'exec git upload-pack "$@"' : accepted ? "exit 0" : "exit 1";
		await writeFile(hook, `#!/bin/sh\ntouch ${quote(marker)}\n${answer}\n`, { mode: 0o755 });
		if (reading) git(project, "config", "remote.origin.uploadpack", quote(hook));
		closing(() => existsSync(marker));
		expect(await forward()).toEqual(accepted ? [pushedLine(branch)] : []);
		expect(existsSync(marker)).toBe(true);
		expect(git(remote, "rev-parse", laneRef)).toBe(accepted ? tip : before);
		if (reading) git(project, "config", "--unset", "remote.origin.uploadpack");
		else await rm(hook);

		const teammate = git(project, "commit-tree", `${before}^{tree}`, "-p", before, "-m", "teammate");
		pushedElsewhere(project, remote, laneRef, teammate);
		closing(() => false);
		const message = await forward(undefined, () => {
			if (outcome !== "newer update") return;
			git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "newer update");
			push();
		});
		expect(git(remote, "rev-parse", laneRef)).toBe(teammate);
		expect(message).toEqual(accepted ? [] : [expect.stringMatching(/could not confirm the push.*push again/i)]);
		if (accepted) return;
		if (outcome === "newer update") await arrive();
		else {
			expect(git(outbox, "rev-parse", laneRef)).toBe(before);
			push();
			expect(await last()).toBe(first);
		}
		expect(git(outbox, "rev-parse", laneRef)).toBe(git(clone, "rev-parse", "HEAD"));
		expect(await forward()).toEqual([pushedLine(branch)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(git(clone, "rev-parse", "HEAD"));
	});
});

test.each(["unchanged", "teammate"])("a plain push racing an accepted force continues from the accepted tip (%s)", async remoteState => {
	await pushFixture(async ({ project, clone, remote, outbox, branch, laneRef, arrive, send, forward }) => {
		await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "amended");
		const accepted = await arrive();
		send(laneRef, true);
		git(clone, "commit", "-q", "--allow-empty", "-m", "child");
		const hook = join(remote, "hooks", "pre-receive");
		await writeFile(hook, `#!/bin/sh\nexec env -i PATH="$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C ${quote(clone)} push -q ${quote(outbox)} HEAD:${laneRef}\n`, { mode: 0o755 });
		expect(await forward()).toEqual([pushedLine(branch)]);
		await rm(hook);
		expect(git(remote, "rev-parse", laneRef)).toBe(accepted);
		const child = await arrive();
		if (remoteState === "teammate") {
			const teammate = git(project, "commit-tree", `${accepted}^{tree}`, "-p", accepted, "-m", "teammate");
			pushedElsewhere(project, remote, laneRef, teammate);
			expect(await forward()).toEqual([expect.stringMatching(/could not push/i)]);
			expect(git(remote, "rev-parse", laneRef)).toBe(teammate);
		} else {
			expect(await forward()).toEqual([pushedLine(branch)]);
			expect(git(remote, "rev-parse", laneRef)).toBe(child);
		}
	});
});

test("a plain push racing a refused force cannot use its lease on the next live call", async () => {
	await pushFixture(async ({ project, clone, remote, branch, laneRef, arrive, send, forward }) => {
		const before = await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "amended");
		await arrive();
		send(laneRef, true);
		const hook = join(remote, "hooks", "pre-receive");
		await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		await forward(undefined, () => {
			git(clone, "commit", "-q", "--allow-empty", "-m", "child");
			send();
		});
		await rm(hook);
		const teammate = git(project, "commit-tree", `${before}^{tree}`, "-p", before, "-m", "teammate");
		pushedElsewhere(project, remote, laneRef, teammate);
		const child = await arrive();
		const message = await forward();
		expect(git(remote, "rev-parse", laneRef)).toBe(teammate);
		expect(message).toEqual([expect.stringMatching(/force push.*push again/i)]);
		send(laneRef, true);
		expect(await forward()).toEqual([pushedLine(branch)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(child);
	});
});

test.each(["read", "write"])("a force push stays local when Git cannot %s the attempt marker", async failure => {
	await pushFixture(async ({ clone, remote, outbox, laneRef, arrive, send, forward }) => {
		const before = await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "amended");
		await arrive();
		send(laneRef, true);
		if (failure === "read") git(outbox, "config", `neuve.${laneRef}.force`, "unreadable");
		else await writeFile(join(outbox, "config.lock"), "");
		const message = await forward();
		expect(git(remote, "rev-parse", laneRef)).toBe(before);
		expect(message).toEqual([expect.stringMatching(/force push.*push again/i)]);
	});
});

test("shutdown while recording a refusal leaves the update for a live channel", async () => {
	await pushFixture(async ({ outbox, laneRef, arrive, send, forward, closing, hold }) => {
		const tip = await arrive();
		send();
		hold("unreadable");
		expect(await forward(undefined, () => closing(() => true))).toEqual([]);
		expect(git(outbox, "rev-parse", laneRef)).toBe(tip);
		closing(() => false);
		expect(await forward()).toEqual([expect.stringMatching(/could not check/)]);
		expect(git(outbox, "for-each-ref")).toBe("");
	});
});

// When the host can't tell the chat holds the lane, nothing is pushed.
test("a push is refused when no chat holds the lane or its holder can't be read", async () => {
	for (const [holder, message] of [[undefined, /^Push refused\. No chat holds/], ["unreadable", /^Push refused\. The host could not check/]] as const) {
		await pushFixture(async ({ remote, outbox, arrive, send, forward, hold }) => {
			await arrive();
			hold(holder);
			send();
			expect(await forward()).toEqual([expect.stringMatching(message)]);
			expect(git(outbox, "for-each-ref")).toBe("");
			expect(git(remote, "for-each-ref")).toBe("");
		});
	}
});

// A chat may push, amend and push again before one arrival; the lease is what the host last saw, not the outbox's step before.
test("a forced push made over the chat's own earlier push in the same call reaches the remote", async () => {
	await pushFixture(async ({ clone, remote, laneRef, arrive, send, forward }) => {
		await arrive();
		send();
		await forward();
		git(clone, "commit", "-q", "--allow-empty", "-m", "first try");
		send();
		git(clone, "commit", "-q", "--amend", "--allow-empty", "-m", "second try");
		send(laneRef, true);
		const amended = await arrive();
		expect(await forward()).toEqual([expect.stringMatching(/pushed/)]);
		expect(git(remote, "rev-parse", laneRef)).toBe(amended);
	});
});
