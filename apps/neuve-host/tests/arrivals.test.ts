import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Identity } from "@neuve/records-core/capture";

import { bringIn } from "../src/arrivals";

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
