import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentDoc, configure, ROOT_CONVERSATION_ID, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import type { BuildHost } from "../src/build";
import { buildWorktree, checkoutSubject } from "../src/external-lanes";
import { git as laneGit } from "../src/git";
import { LanesDoc } from "../src/lanes";
import type { Changes } from "../src/protocol";
import { planFileAccess } from "../../../apps/neuve-host/src/plan-git";
import { git as hostGit } from "../../../apps/neuve-host/src/projects";
import { Fixture, git, MODEL, OWNER, scratchEnv } from "./helpers";

// Admission, pi persistence and real Git must agree: a mocked builder alone cannot prove placement.
const fixtures: Fixture[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.dispose(); });
async function setup(isolatedLanes = false) {
	let fixture!: Fixture;
	let harness!: Harness;
	let fail = false;
	const calls: string[] = [];
	const checkouts = new Map<string, string>();
	const host: BuildHost = {
		branches: "one",
		share: (_key, run) => run(),
		git: hostGit,
		async worktree(...[target, source, named]) {
			const name = typeof target === "string" ? target : `chat-${target.chat}`;
			calls.push(name);
			if (fail) throw new Error("Git refused the work lane");
			const recorded = typeof target === "string" ? named : target.recorded;
			return buildWorktree({ isolated: isolatedLanes, checkout: name => checkouts.get(name), name: "one", project: fixture.project, lanes: fixture.lanes, env: cwd => scratchEnv(cwd, fixture.root) }, name, context, source, recorded);
		},
	};
	fixture = await Fixture.create({ lane: undefined, build: host, isolatedLanes, planFileAccess, extension: { extensions: [], attach(value) { harness = value; } } });
	fixtures.push(fixture);
	return { fixture, calls, host, checkouts, get harness() { return harness; }, fail(value: boolean) { fail = value; } };
}
test("Git input leaves no temporary directory after success or failure", async () => {
	const { fixture } = await setup();
	const env = scratchEnv(fixture.project, fixture.root);
	const create = env.createTempDir.bind(env);
	const allocated: string[] = [];
	env.createTempDir = async (...args) => {
		const result = await create(...args);
		if (result.ok) allocated.push(result.value);
		return result;
	};
	const input = "a\0b";
	expect((await laneGit(env, ["hash-object", "--stdin"], context, { input })).trim()).toMatch(/^[a-f0-9]+$/);
	await expect(laneGit(env, ["cat-file", "-e", "refs/heads/absent"], context, { input })).rejects.toThrow();
	expect(allocated).toHaveLength(2);
	for (const path of allocated) await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
});

async function ask(fixture: Fixture, mode?: "plan" | "ace") {
	const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Use your tools", model: MODEL, ...(mode ? { mode } : {}) });
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
}
const shell = (command: string, id = "first-shell") => fauxAssistantMessage(fauxToolCall("bash", { command }, { id }), { stopReason: "toolUse" });
const cwd = (run: Awaited<ReturnType<typeof setup>>) => run.harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context).then(agent => agent?.cwd);

test("ordinary first write admission persists a registered external lane before shell and file tools run; reopen reuses it", async () => {
	const run = await setup(), { fixture } = run;
	const before = { head: git(fixture.project, "rev-parse", "HEAD"), index: await readFile(join(fixture.project, ".git/index")), status: git(fixture.project, "status", "--porcelain") };
	fixture.script(shell("pwd; git branch --show-current"), fauxAssistantMessage(fauxToolCall("write", { path: "only-in-lane.txt", content: "lane" }, { id: "first-write" }), { stopReason: "toolUse" }), fauxAssistantMessage("Done"));
	const watch = await fixture.watch();
	await ask(fixture);
	const path = join(fixture.lanes, `chat-${ROOT_CONVERSATION_ID}`);
	expect(await cwd(run)).toBe(path);
	expect(JSON.stringify(watch.of("result"))).toContain(path);
	expect(await readFile(join(path, "only-in-lane.txt"), "utf8")).toBe("lane");
	expect(git(fixture.project, "worktree", "list", "--porcelain")).toContain(`branch refs/heads/one/chat-${ROOT_CONVERSATION_ID}`);
	expect((await run.harness.snapshot(LanesDoc, context))?.lanes[`chat-${ROOT_CONVERSATION_ID}`]).toMatchObject({ chat: ROOT_CONVERSATION_ID, path });
	expect(git(fixture.project, "rev-parse", "HEAD")).toBe(before.head);
	expect(await readFile(join(fixture.project, ".git/index"))).toEqual(before.index);
	expect(git(fixture.project, "status", "--porcelain")).toBe(before.status);
	await watch.stop();
	await fixture.restart();
	fixture.script(fauxAssistantMessage("Reopened"));
	await ask(fixture);
	expect(await cwd(run)).toBe(path);
	expect(git(fixture.project, "for-each-ref", "--format=%(refname)", "refs/heads/one/chat-").trim().split("\n")).toHaveLength(1);
});

for (const { label, checkout, branch } of [
	{ label: "switching branches", checkout: ["-b", "other"], branch: "other" },
	{ label: "detaching HEAD", checkout: ["--detach"], branch: "" },
]) test(`later turns stay in the recorded lane after ${label}`, async () => {
	const run = await setup(), { fixture } = run;
	fixture.script(fauxAssistantMessage("Placed"));
	await ask(fixture);
	const path = join(fixture.lanes, `chat-${ROOT_CONVERSATION_ID}`);
	git(path, "checkout", ...checkout);
	const head = git(path, "rev-parse", "HEAD");
	for (const file of ["first-turn.txt", "second-turn.txt"]) {
		fixture.script(shell(`pwd > ${file}`, file), fauxAssistantMessage("Done"));
		await ask(fixture);
		expect(await readFile(join(path, file), "utf8")).toBe(`${path}\n`);
		expect(git(path, "branch", "--show-current").trim()).toBe(branch);
		expect(git(path, "rev-parse", "HEAD")).toBe(head);
	}
});

test("a chat lane starts from the checkout's HEAD, even when local main is ahead of origin", async () => {
	const run = await setup(), { fixture } = run;
	const origin = join(fixture.root, "origin.git");
	git(fixture.root, "clone", "--bare", "-q", fixture.project, origin);
	git(fixture.project, "remote", "add", "origin", origin);
	git(fixture.project, "fetch", "-q", "origin");
	git(fixture.project, "remote", "set-head", "origin", "main");
	const fetched = git(fixture.project, "rev-parse", "refs/remotes/origin/main").trim();
	git(fixture.project, "commit", "--allow-empty", "-qm", "Local work origin hasn't seen");
	const checkout = git(fixture.project, "rev-parse", "HEAD").trim();
	expect(checkout).not.toBe(fetched);
	fixture.script(shell("pwd"), fauxAssistantMessage("Done"));
	await ask(fixture);
	const lane = join(fixture.lanes, `chat-${ROOT_CONVERSATION_ID}`);
	expect(await cwd(run)).toBe(lane);
	expect(git(lane, "rev-parse", "HEAD").trim()).toBe(checkout);
	expect((await run.harness.snapshot(LanesDoc, context))?.lanes[`chat-${ROOT_CONVERSATION_ID}`]?.base).toBe("refs/heads/main");
});

test("without origin, a chat lane starts from the project's HEAD", async () => {
	const run = await setup(), { fixture } = run;
	const checkout = git(fixture.project, "rev-parse", "HEAD").trim();
	fixture.script(shell("pwd"), fauxAssistantMessage("Done"));
	await ask(fixture);
	const lane = join(fixture.lanes, `chat-${ROOT_CONVERSATION_ID}`);
	expect(await cwd(run)).toBe(lane);
	expect(git(lane, "rev-parse", "HEAD").trim()).toBe(checkout);
});

// A lane records the source branch unless its caller supplies a comparison base.
test("a source branch sets the lane head and defaults its Diff base", async () => {
	const { fixture: { project, lanes, root, lane } } = await setup();
	const branch = git(lane.path, "branch", "--show-current").trim();
	const base = git(lane.path, "rev-parse", "HEAD").trim();
	git(lane.path, "commit", "--allow-empty", "-qm", "Work on the source branch");
	const head = git(lane.path, "rev-parse", "HEAD").trim();
	const place = { name: "one", project, lanes, env: (cwd: string) => scratchEnv(cwd, root) };
	const later = await buildWorktree(place, "later", context, { branch });
	const reviewer = await buildWorktree(place, "reviewer", context, { branch, base });
	expect(head).not.toBe(base);
	expect(git(later.path, "rev-parse", "HEAD").trim()).toBe(head);
	expect(later.base).toBe(`refs/heads/${branch}`);
	expect(git(reviewer.path, "rev-parse", "HEAD").trim()).toBe(head);
	expect(reviewer.base).toBe(base);
});

async function saveAndRemove(fixture: Fixture, path: string, ref: string, subject?: string) {
	// What archive does: save the work as a snapshot commit on the lane's HEAD, then remove the folder.
	const index = join(fixture.root, "snapshot-index");
	const withIndex = (...args: string[]) => {
		const result = Bun.spawnSync(["git", "-C", path, ...args], { env: { ...process.env, GIT_INDEX_FILE: index } });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	withIndex("read-tree", "HEAD"); withIndex("add", "-A");
	const snapshot = git(path, "commit-tree", withIndex("write-tree"), "-p", "HEAD", "-m", subject ?? await checkoutSubject(path)).trim();
	git(fixture.project, "update-ref", ref, snapshot);
	git(fixture.project, "worktree", "remove", "--force", path);
	return snapshot;
}

for (const [name, isolated] of [["draft", false], ["draft", true], ["build-draft", true]] as const) test(`the named lane ${name} comes back with its saved work (isolated: ${isolated})`, async () => {
	const run = await setup(isolated), { fixture } = run;
	fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action: "start", name }, { id: "start-draft" }), { stopReason: "toolUse" }), fauxAssistantMessage("Started"));
	await ask(fixture);
	const path = join(fixture.lanes, name);
	expect(await cwd(run)).toBe(path);
	await writeFile(join(path, "README.md"), "edited\n");
	await writeFile(join(path, "notes.txt"), "untracked");
	if (name === "build-draft") {
		// Older named lanes have no creation marker. A saved host draft still identifies the checkout.
		await run.harness.commit(async tx => { delete (await tx.doc(LanesDoc)).lanes[name]!.hostCreated; }, context);
	}
	const legacy = !isolated ? `Snapshot of one/${name} before its lane was removed` : undefined;
	await saveAndRemove(fixture, path, `refs/neuve/${name === "build-draft" ? "host-snapshots" : "snapshots"}/one/${name}`, legacy);
	fixture.script(fauxAssistantMessage("Back"));
	await ask(fixture);
	expect(await cwd(run)).toBe(path);
	expect(await readFile(join(path, "README.md"), "utf8")).toBe("edited\n");
	expect(await readFile(join(path, "notes.txt"), "utf8")).toBe("untracked");
	expect(git(path, "status", "--porcelain").trim()).toBe("M README.md\n?? notes.txt");
	expect(git(fixture.project, "for-each-ref", "refs/neuve/snapshots/", "refs/neuve/host-snapshots/").trim()).toBe("");
});

test("reopening a saved deletion in a sparse worktree keeps it deleted after widening", async () => {
	const { fixture } = await setup();
	const { project, lanes } = fixture;
	const place = { project, lanes, name: "one", env: (dir: string) => scratchEnv(dir, fixture.root) };
	const { path, branch } = await buildWorktree(place, "draft", context);
	await mkdir(join(path, "outside"));
	for (const file of ["a", "b"]) await writeFile(join(path, "outside", file), file);
	git(path, "add", "outside");
	git(path, "commit", "-qm", "outside");
	await rm(join(path, "outside", "a"));
	const ref = `refs/neuve/snapshots/${branch}`;
	await saveAndRemove(fixture, path, ref);
	git(project, "sparse-checkout", "set", "--cone", "--sparse-index", "inside");
	await buildWorktree(place, "draft", context, undefined, { path });
	git(path, "sparse-checkout", "add", "outside");
	expect(git(path, "status", "--porcelain").trim()).toBe("D outside/a");
	expect(await readFile(join(path, "outside", "b"), "utf8")).toBe("b");
	expect(git(project, "for-each-ref", ref)).toBe("");
});

test("a clean older named checkout stays a host worktree after pruning, even with a plan-shaped name", async () => {
	const run = await setup(true), { fixture } = run;
	const name = "build-notes";
	fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action: "start", name }, { id: "older" }), { stopReason: "toolUse" }), fauxAssistantMessage("Ready"));
	await ask(fixture);
	await run.harness.commit(async tx => { delete (await tx.doc(LanesDoc)).lanes[name]!.hostCreated; }, context);
	const path = join(fixture.lanes, name);
	run.checkouts.set(name, path);
	git(fixture.project, "worktree", "remove", path);
	fixture.script(fauxAssistantMessage("Back"));
	await ask(fixture);
	expect(git(path, "branch", "--show-current").trim()).toBe(`one/${name}`);
});

test("a pruned host worktree with a plan-shaped name never takes the sandbox's snapshot", async () => {
	const run = await setup(true), { fixture } = run;
	const name = `build-${crypto.randomUUID()}`;
	fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action: "start", name }, { id: "start" }), { stopReason: "toolUse" }), fauxAssistantMessage("Ready"));
	await ask(fixture);
	const path = join(fixture.lanes, name);
	const ref = `refs/neuve/snapshots/one/${name}`;
	const guest = git(path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "guest").trim();
	git(fixture.project, "update-ref", ref, guest);
	git(fixture.project, "worktree", "remove", path);
	fixture.script(fauxAssistantMessage("Back"));
	await ask(fixture);
	expect(git(path, "branch", "--show-current").trim()).toBe(`one/${name}`);
	expect(git(fixture.project, "rev-parse", ref).trim()).toBe(guest);
});

test.each(["deleted channel", "guest", "different checkout"])("a live checkout ignores the draft of a %s across a restart", async owner => {
	const run = await setup(), { fixture } = run;
	const name = owner === "guest" ? "build-notes" : `chat-${ROOT_CONVERSATION_ID}`;
	const path = join(fixture.lanes, name), branch = `one/${name}`;
	const ref = `refs/neuve/snapshots/${branch}`;
	if (owner === "guest") fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action: "start", name }, { id: "lane" }), { stopReason: "toolUse" }), fauxAssistantMessage("Ready"));
	else fixture.script(fauxAssistantMessage("Ready"));
	await ask(fixture);
	const subject = owner === "guest" ? `Snapshot of ${path} before its isolate was torn down`
		: owner === "different checkout" ? await checkoutSubject(join(fixture.root, "old", name)) : `Snapshot of ${branch} before its lane was removed`;
	await writeFile(join(path, "other.txt"), "another chat");
	const saved = await saveAndRemove(fixture, path, ref, subject);
	git(fixture.project, "worktree", "add", path, branch);
	await writeFile(join(path, "live"), "mine");
	for (const reply of ["Next", "Back"]) {
		if (reply === "Back") await fixture.restart();
		fixture.script(fauxAssistantMessage(reply));
		await ask(fixture);
		expect(await readFile(join(path, "live"), "utf8")).toBe("mine");
	}
	await rm(path, { recursive: true });
	fixture.script(fauxAssistantMessage("Recreated"));
	await ask(fixture);
	expect(git(path, "rev-parse", ref).trim()).toBe(saved);
	expect(git(path, "show", ref + ":other.txt").trim()).toBe("another chat");
	await expect(stat(join(path, "other.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

test.each(["registered", "unregistered"])("a chat refuses a partial checkout and restores its draft after clearance (%s)", async state => {
	const run = await setup(), { fixture } = run;
	fixture.script(fauxAssistantMessage("Ready"));
	await ask(fixture);
	const name = `chat-${ROOT_CONVERSATION_ID}`, path = join(fixture.lanes, name);
	const ref = `refs/neuve/snapshots/one/${name}`;
	await writeFile(join(path, "notes.txt"), "unsent");
	const snapshot = await saveAndRemove(fixture, path, ref);
	if (state === "registered") git(fixture.project, "worktree", "add", path, `one/${name}`);
	else await mkdir(path);
	await writeFile(join(path, "cache"), "keep");
	await fixture.restart();
	const calls = fixture.faux.state.callCount;
	fixture.script(fauxAssistantMessage("Back"));
	await expect(ask(fixture)).rejects.toThrow(state === "registered" ? "saved draft" : "no Git worktree");
	expect(fixture.faux.state.callCount).toBe(calls);
	expect(git(fixture.project, "rev-parse", ref).trim()).toBe(snapshot);
	expect(await readFile(join(path, "cache"), "utf8")).toBe("keep");
	await rm(path, { recursive: true });
	await ask(fixture);
	expect(await readFile(join(path, "notes.txt"), "utf8")).toBe("unsent");
});

for (const missing of ["marker", "draft"]) test.each(["start", "switch"])(`lane %s refuses a registered folder missing its ${missing}`, async action => {
	const run = await setup(), { fixture } = run;
	const path = join(fixture.lanes, "draft");
	git(fixture.project, "worktree", "add", "-b", "one/draft", path, "HEAD");
	if (missing === "marker") await rm(join(path, ".git"));
	else {
		await writeFile(join(path, "notes.txt"), "unsent");
		await saveAndRemove(fixture, path, "refs/neuve/snapshots/one/draft");
		git(fixture.project, "worktree", "add", path, "one/draft");
	}
	const watch = await fixture.watch();
	fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action, name: "draft" }, { id: "leftover" }), { stopReason: "toolUse" }), fauxAssistantMessage("Done"));
	await ask(fixture);
	const result = await watch.until("result", event => event.call === "leftover");
	expect(result.error).toBe(true);
	expect(result.text).toContain(missing === "marker" ? "no Git worktree" : "saved draft");
	expect(await cwd(run)).not.toBe(path);
	expect(await readFile(join(path, "README.md"), "utf8")).toBe("hello\n");
});

test("a chat whose removed lane can't be re-added stops, rather than running in a missing folder", async () => {
	const run = await setup(), { fixture } = run;
	fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action: "start", name: "draft" }, { id: "start-draft" }), { stopReason: "toolUse" }), fauxAssistantMessage("Started"));
	await ask(fixture);
	const path = join(fixture.lanes, "draft");
	git(fixture.project, "worktree", "remove", "--force", path);
	run.fail(true);
	const calls = fixture.faux.state.callCount;
	fixture.script(fauxAssistantMessage("Should not run"));
	await expect(ask(fixture)).rejects.toThrow("Git refused the work lane");
	expect(fixture.faux.state.callCount).toBe(calls);
});

for (const name of ["draft", "build-draft"]) test(`a snapshot of ${name} stays in Git when the branch moves on`, async () => {
	const run = await setup(), { fixture } = run;
	fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action: "start", name }, { id: "start-draft" }), { stopReason: "toolUse" }), fauxAssistantMessage("Started"));
	await ask(fixture);
	const path = join(fixture.lanes, name);
	const branch = `one/${name}`;
	const previous = `refs/neuve/${name === "draft" ? "snapshots" : "host-snapshots"}/${branch}`;
	await writeFile(join(path, "README.md"), "edited\n");
	const snapshot = await saveAndRemove(fixture, path, previous);
	const newer = git(fixture.project, "commit-tree", `${branch}^{tree}`, "-p", branch, "-m", "newer work").trim();
	git(fixture.project, "update-ref", `refs/heads/${branch}`, newer);
	fixture.script(fauxAssistantMessage("Back"));
	await ask(fixture);
	expect(git(path, "rev-parse", "HEAD").trim()).toBe(newer);
	expect(git(path, "status", "--porcelain").trim()).toBe("");
	expect(git(fixture.project, "rev-parse", previous).trim()).toBe(snapshot);

	if (name === "draft") return;
	// After leaving isolation, a draft saved on the new tip must still come back.
	const current = `refs/neuve/snapshots/${branch}`;
	await writeFile(join(path, "README.md"), "new draft\n");
	await saveAndRemove(fixture, path, current);
	fixture.script(fauxAssistantMessage("Back again"));
	await ask(fixture);
	expect(await readFile(join(path, "README.md"), "utf8")).toBe("new draft\n");
	expect(git(fixture.project, "rev-parse", previous).trim()).toBe(snapshot);
	expect(git(fixture.project, "for-each-ref", current).trim()).toBe("");
});

test("pending work resumes in its recorded lane after switching branches", async () => {
	const run = await setup(), { fixture } = run;
	fixture.script(fauxAssistantMessage("Placed"));
	await ask(fixture);
	const path = join(fixture.lanes, `chat-${ROOT_CONVERSATION_ID}`);
	await fixture.channel.close();
	fixture.options.resume = false;
	await fixture.open();
	const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Pending", model: MODEL });
	await fixture.channel.close();
	git(path, "checkout", "-b", "other");
	fixture.options.resume = true;
	fixture.script(shell("pwd > resumed.txt"), fauxAssistantMessage("Resumed"));
	await fixture.open();
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	expect(await cwd(run)).toBe(path);
	expect(await readFile(join(path, "resumed.txt"), "utf8")).toBe(`${path}\n`);
	expect(git(path, "branch", "--show-current").trim()).toBe("other");
});

test("Plan mode remains on checkout; switching to a writing turn provisions once", async () => {
	const run = await setup();
	run.fixture.script(fauxAssistantMessage("Planning"));
	await ask(run.fixture, "plan");
	expect(await cwd(run)).toBe(run.fixture.project);
	expect(run.calls).toHaveLength(0);
	run.fixture.script(shell("pwd"), fauxAssistantMessage("Writing"));
	await ask(run.fixture, "ace");
	expect(await cwd(run)).toBe(join(run.fixture.lanes, `chat-${ROOT_CONVERSATION_ID}`));
	expect(run.calls).toHaveLength(1);
});

test("Plan can read its existing snapshot and keep its Diff base after archive", async () => {
	const run = await setup();
	const name = `chat-${ROOT_CONVERSATION_ID}`;
	run.fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action: "switch", name, base: "main" }, { id: "set-diff-base" }), { stopReason: "toolUse" }), fauxAssistantMessage("Placed"));
	await ask(run.fixture);
	expect((await run.fixture.request<Changes>({ op: "changes" })).against).toBe("refs/heads/main");
	const path = (await cwd(run))!;
	const head = git(path, "rev-parse", "HEAD");
	git(run.fixture.project, "worktree", "remove", path);
	const watch = await run.fixture.watch();
	run.fixture.script(fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }, { id: "plan-restored-read" }), { stopReason: "toolUse" }), fauxAssistantMessage("Read snapshot"));
	await ask(run.fixture, "plan");
	expect(watch.of("result").find(event => event.call === "plan-restored-read")).toMatchObject({ error: false, text: "hello\n" });
	expect(git(path, "rev-parse", "HEAD")).toBe(head);
	expect(git(path, "branch", "--show-current").trim()).toBe(`one/${name}`);
	expect(await cwd(run)).toBe(path);
	expect((await run.fixture.request<Changes>({ op: "changes" })).against).toBe("refs/heads/main");
	await watch.stop();
});

test("putting a moved worktree back reopens the lane with both versions of its file", async () => {
	const { fixture } = await setup();
	const { project, lanes } = fixture;
	const place = { project, lanes, name: "one", env: (dir: string) => scratchEnv(dir, fixture.root) };
	const { path, branch } = await buildWorktree(place, "draft", context);
	await writeFile(join(path, "README.md"), "staged");
	git(path, "add", "README.md");
	await writeFile(join(path, "README.md"), "edited again");
	const moved = path + "-moved";
	await rename(path, moved);
	const reopen = () => buildWorktree(place, "draft", context, undefined, { path });
	await expect(reopen()).rejects.toThrow("move it back");
	await rename(moved, path);
	expect(await reopen()).toMatchObject({ path, branch });
	expect(git(path, "show", ":README.md")).toBe("staged");
	expect(await readFile(join(path, "README.md"), "utf8")).toBe("edited again");
});

test("a clean lane reopens from a linked project with explicit bare repositories", async () => {
	const { fixture } = await setup();
	const { root, lanes } = fixture;
	const bare = join(root, "origin.git"), project = join(root, "linked");
	git(root, "clone", "-q", "--bare", fixture.project, bare);
	git(bare, "worktree", "add", "-q", "-b", "linked", project);
	const place = { project, lanes, name: "one", env: (dir: string) => scratchEnv(dir, root) };
	const { path, branch } = await buildWorktree(place, "draft", context);
	await rm(path, { recursive: true });
	const previous = process.env.GIT_CONFIG_GLOBAL;
	const config = join(root, "explicit.gitconfig");
	await writeFile(config, "[safe]\n\tbareRepository = explicit\n");
	process.env.GIT_CONFIG_GLOBAL = config;
	try {
		expect(await buildWorktree(place, "draft", context, undefined, { path })).toMatchObject({ path, branch });
	} finally {
		if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = previous;
	}
});

test.each(["locked", "detached", "rebasing"])("a missing %s checkout needs its folder back before the chat can resume", async state => {
	const { fixture } = await setup();
	const { project, lanes } = fixture;
	const place = { project, lanes, name: "one", env: (dir: string) => scratchEnv(dir, fixture.root) };
	const { path } = await buildWorktree(place, "draft", context);
	if (state === "locked") git(project, "worktree", "lock", path);
	else {
		git(path, "switch", "--detach");
		git(path, "commit", "--allow-empty", "-qm", "keep me");
	}
	const head = git(path, "rev-parse", "HEAD").trim();
	const dir = git(path, "rev-parse", "--absolute-git-dir").trim();
	git(path, "update-ref", "refs/worktree/private", "HEAD");
	if (state === "rebasing") {
		await mkdir(join(dir, "rebase-merge"));
		await writeFile(join(dir, "rebase-merge", "autostash"), head + "\n");
	}
	await rm(path, { recursive: true });
	const reopen = () => buildWorktree(place, "draft", context, undefined, { path });
	if (state === "locked") {
		await expect(reopen()).rejects.toThrow("git worktree unlock --");
		await expect(reopen()).rejects.not.toThrow("git worktree remove");
		git(project, "worktree", "unlock", "--", path);
	} else await expect(reopen()).rejects.toThrow(`git branch saved-head ${head}`);
	if (state === "rebasing") await expect(reopen()).rejects.toThrow(`git branch saved-autostash ${head}`);
	await expect(reopen()).rejects.toThrow(`git branch saved 'worktrees/${basename(dir)}/refs/worktree/private'`);
	await expect(reopen()).rejects.toThrow("git worktree remove --");
	expect(git(project, "worktree", "list", "--porcelain")).toContain(`worktree ${path}\n`);
});

test("reopening a missing worktree preserves local submodule history in its registration", async () => {
	const { fixture } = await setup();
	const { project, lanes } = fixture;
	const place = { project, lanes, name: "one", env: (dir: string) => scratchEnv(dir, fixture.root) };
	const { path } = await buildWorktree(place, "draft", context);
	git(path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", project, "lib");
	const lib = join(path, "lib");
	git(lib, "commit", "--allow-empty", "-qm", "only here");
	const tip = git(lib, "rev-parse", "HEAD").trim();
	const store = git(lib, "rev-parse", "--absolute-git-dir").trim();
	git(path, "restore", "--staged", "--", ".");
	await rm(path, { recursive: true });
	await expect(buildWorktree(place, "draft", context, undefined, { path })).rejects.toThrow(/submodule.*modules.*git worktree remove --/);
	expect(git(project, "--git-dir", store, "--work-tree", project, "cat-file", "-t", tip).trim()).toBe("commit");
});

test.each(["index.lock", "refs/worktree/pending/new.lock", "reftable/tables.list.lock"])("a missing checkout keeps private refs and %s until both are safe", async file => {
	const { fixture } = await setup();
	const { project, lanes } = fixture;
	const place = { project, lanes, name: "one", env: (dir: string) => scratchEnv(dir, fixture.root) };
	const { path, branch } = await buildWorktree(place, "draft", context);
	const dir = git(path, "rev-parse", "--absolute-git-dir").trim();
	const ref = "refs/worktree/kept";
	const commit = git(path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "private work").trim();
	git(path, "update-ref", ref, commit);
	const blob = git(path, "rev-parse", "HEAD:README.md").trim();
	git(path, "update-ref", "refs/worktree/second", blob);
	const lock = join(dir, file);
	await mkdir(join(lock, ".."), { recursive: true });
	await writeFile(lock, "pending");
	await rm(path, { recursive: true });
	const reopen = () => buildWorktree(place, "draft", context, undefined, { path });
	await expect(reopen()).rejects.toThrow(lock);
	expect(await readFile(lock, "utf8")).toBe("pending");
	await rm(file.startsWith("reftable/") ? join(lock, "..") : lock, { recursive: true });
	const source = `worktrees/${basename(dir)}/${ref}`;
	await expect(reopen()).rejects.toThrow(`git branch saved '${source}'`);
	const other = `worktrees/${basename(dir)}/refs/worktree/second`;
	await expect(reopen()).rejects.toThrow(`git tag saved-2 '${other}'`);
	git(project, "branch", "saved", source);
	git(project, "tag", "saved-2", other);
	git(project, "worktree", "remove", "--", path);
	expect(await reopen()).toMatchObject({ path, branch });
	expect(git(project, "rev-parse", "saved").trim()).toBe(commit);
	expect(git(project, "rev-parse", "saved-2").trim()).toBe(blob);
});

test.each([false, true])("a missing checkout during a merge gives recovery steps without changing the project (autostash %s)", async stash => {
	const { fixture } = await setup();
	const { project, lanes } = fixture;
	fixture.script(fauxAssistantMessage("Ready"));
	await ask(fixture);
	const path = join(lanes, `chat-${ROOT_CONVERSATION_ID}`);
	for (const dir of [project, path]) {
		await writeFile(join(dir, "README.md"), dir);
		git(dir, "commit", "-qam", "different edits");
	}
	const head = git(path, "rev-parse", "HEAD");
	const dir = git(path, "rev-parse", "--absolute-git-dir").trim();
	if (stash) await writeFile(join(path, "README.md"), "set aside");
	expect(() => git(path, "merge", "--autostash", git(project, "rev-parse", "HEAD").trim())).toThrow();
	expect(git(path, "rev-parse", "--verify", "MERGE_HEAD")).toBeTruthy();
	await writeFile(join(project, "README.md"), "unsaved");
	await rm(path, { recursive: true });
	if (stash) {
		const source = `worktrees/${basename(dir)}/MERGE_AUTOSTASH`;
		await expect(ask(fixture)).rejects.toThrow(`git branch saved '${source}'`);
		git(project, "branch", "saved", source);
	} else await expect(ask(fixture)).rejects.toThrow(/MERGE_HEAD.*reconnect.*git worktree remove --/);
	git(project, "worktree", "remove", "--", path);
	fixture.script(fauxAssistantMessage("Back"));
	await ask(fixture);
	expect(git(path, "rev-parse", "HEAD")).toBe(head);
	if (stash) expect(git(project, "show", "saved:README.md").trim()).toBe("set aside");
	expect(await readFile(join(project, "README.md"), "utf8")).toBe("unsaved");
});

test("a deleted worktree with staged work waits for a decision before reopening", async () => {
	const { fixture } = await setup();
	const { project, lanes } = fixture;
	const place = { project, lanes, name: "one", env: (dir: string) => scratchEnv(dir, fixture.root) };
	const { path, branch } = await buildWorktree(place, "draft", context);
	await writeFile(join(path, "README.md"), "staged");
	git(path, "add", "README.md");
	await rm(path, { recursive: true });
	const reopen = () => buildWorktree(place, "draft", context, undefined, { path });
	await expect(reopen()).rejects.toThrow("git worktree remove");
	expect(git(project, "worktree", "list", "--porcelain")).toContain(`worktree ${path}\n`);
	git(project, "worktree", "remove", "--", path);
	expect(await reopen()).toMatchObject({ path, branch });
});

test.each(["lane", "parent"])("a later turn restores a chat after deleting its %s outside Git", async what => {
	const run = await setup(), { fixture } = run;
	fixture.script(fauxAssistantMessage("Placed"));
	await ask(fixture);
	const path = join(fixture.lanes, `chat-${ROOT_CONVERSATION_ID}`);
	const head = git(path, "rev-parse", "HEAD");
	await rm(what === "lane" ? path : fixture.lanes, { recursive: true, force: true });
	fixture.script(shell("pwd > restored.txt"), fauxAssistantMessage("Restored"));
	await ask(fixture);
	expect(await readFile(join(path, "restored.txt"), "utf8")).toBe(`${path}\n`);
	expect(git(path, "branch", "--show-current").trim()).toBe(`one/chat-${ROOT_CONVERSATION_ID}`);
	expect(git(path, "rev-parse", "HEAD")).toBe(head);
	expect(git(fixture.project, "worktree", "list", "--porcelain").split("\n").filter(line => line === `branch refs/heads/one/chat-${ROOT_CONVERSATION_ID}`)).toHaveLength(1);
});

test("a legacy checkout root migrates, but a valid explicit external cwd is untouched", async () => {
	const run = await setup();
	await run.fixture.channel.close();
	run.fixture.options.build = undefined;
	await run.fixture.open();
	run.fixture.script(fauxAssistantMessage("Legacy"));
	await ask(run.fixture);
	await run.fixture.channel.close();
	run.fixture.options.build = run.host;
	await run.fixture.open();
	run.fixture.script(fauxAssistantMessage("Migrated"));
	await ask(run.fixture);
	expect(run.calls).toHaveLength(1);
	await run.harness.commit(tx => configure(tx, ROOT_CONVERSATION_ID, { cwd: run.fixture.lane.path }), context);
	run.fixture.script(fauxAssistantMessage("Explicit"));
	await ask(run.fixture);
	expect(await cwd(run)).toBe(run.fixture.lane.path);
	expect(run.calls).toHaveLength(1);
});

test("a fork made before chats recorded ownership restores its draft from the host’s lane record", async () => {
	const run = await setup(), { fixture } = run;
	const chat = ROOT_CONVERSATION_ID;
	const name = `chat-${chat}`, path = join(fixture.lanes, name), base = "refs/heads/main";
	git(fixture.project, "worktree", "add", "-b", `one/${name}`, path, "HEAD");
	await run.harness.commit(async tx => {
		(await tx.doc(LanesDoc)).lanes[name] = { chat, path, base };
		await configure(tx, chat, { cwd: path });
	}, context);
	await fixture.channel.close();
	await writeFile(join(path, "notes.txt"), "older fork");
	await saveAndRemove(fixture, path, `refs/neuve/snapshots/one/${name}`);
	fixture.options.lane = { name, path, base, hostCreated: true };
	await fixture.open();
	fixture.script(fauxAssistantMessage("Back"));
	await ask(fixture);
	expect(await cwd(run)).toBe(path);
	expect(await readFile(join(path, "notes.txt"), "utf8")).toBe("older fork");
	expect(git(fixture.project, "for-each-ref", "refs/neuve/snapshots/").trim()).toBe("");
});

test("an explicit lane named chat-* is left alone even when its name matches automatic placement", async () => {
	const run = await setup(), chat = ROOT_CONVERSATION_ID;
	await run.harness.commit(async tx => {
		(await tx.doc(LanesDoc)).lanes[`chat-${chat}`] = { chat, path: run.fixture.lane.path, base: run.fixture.lane.base };
		await configure(tx, chat, { cwd: run.fixture.lane.path });
	}, context);
	run.fixture.script(fauxAssistantMessage("Explicit lane"));
	await ask(run.fixture);
	expect(await cwd(run)).toBe(run.fixture.lane.path);
	expect(run.calls).toHaveLength(0);
});

test("another chat's assignment is not overwritten and ordinary later chats get separate placement", async () => {
	const run = await setup();
	const { chat } = await run.fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	await run.harness.commit(async tx => {
		(await tx.doc(LanesDoc)).lanes[`chat-${ROOT_CONVERSATION_ID}`] = { chat: chat as ConversationId, path: run.fixture.lane.path };
	}, context);
	await expect(ask(run.fixture)).rejects.toThrow("already assigned");
	expect(run.calls).toHaveLength(0);
	run.fixture.script(fauxAssistantMessage("Later chat"));
	const { submission } = await run.fixture.request<{ submission: number }>({ op: "ask", author: OWNER, chat, text: "Write", model: MODEL });
	expect(await run.fixture.request({ op: "wait", submission })).toBe("done");
	expect((await run.harness.snapshot(AgentDoc, chat as ConversationId, context))?.cwd).toBe(join(run.fixture.lanes, `chat-${chat}`));
	expect((await run.harness.snapshot(LanesDoc, context))?.lanes[`chat-${ROOT_CONVERSATION_ID}`]?.chat).toBe(chat);
});

test("provisioning failure refuses submission, retains checkout denial and permits a later safe retry", async () => {
	const run = await setup();
	run.fail(true);
	await expect(ask(run.fixture)).rejects.toThrow("Git refused the work lane");
	expect(run.fixture.faux.state.callCount).toBe(0);
	expect(await cwd(run)).toBe(run.fixture.project);
	expect(git(run.fixture.project, "status", "--porcelain")).toBe("");
	run.fail(false);
	run.fixture.script(fauxAssistantMessage("Safe"));
	await ask(run.fixture);
	expect(await cwd(run)).not.toBe(run.fixture.project);
});

test("interruption after Git creation recovers the same lane; unrecorded branch collision refuses", async () => {
	const run = await setup(), { fixture } = run;
	const name = `chat-${ROOT_CONVERSATION_ID}`;
	const place = { name: "one", project: fixture.project, lanes: fixture.lanes, env: (cwd: string) => scratchEnv(cwd, fixture.root) };
	git(fixture.project, "branch", `one/${name}`, "HEAD");
	await expect(ask(fixture)).rejects.toThrow("already exists without a recorded worktree");
	expect(fixture.faux.state.callCount).toBe(0);
	const path = join(fixture.lanes, name);
	git(fixture.project, "worktree", "add", "-b", "other", path, "HEAD");
	await expect(ask(fixture)).rejects.toThrow("The worktree path is already in use.");
	git(path, "checkout", `one/${name}`);
	fixture.script(fauxAssistantMessage("Recovered"));
	await ask(fixture);
	expect(await cwd(run)).toBe(join(fixture.lanes, name));
	const recorded = (await run.harness.snapshot(LanesDoc, context))!.lanes[name]!;
	await writeFile(join(recorded.path, "committed.txt"), "retained");
	git(recorded.path, "add", "committed.txt"); git(recorded.path, "commit", "-m", "retained work");
	const head = git(recorded.path, "rev-parse", "HEAD");
	git(fixture.project, "worktree", "remove", recorded.path);
	const restored = await buildWorktree(place, name, context, undefined, recorded);
	expect(git(restored.path, "rev-parse", "HEAD")).toBe(head);
	expect(await readFile(join(restored.path, "committed.txt"), "utf8")).toBe("retained");
	expect(restored.base).toBe(recorded.base!);
});

for (const failure of [false, true]) test(`pending legacy work is placed before resume; failure=${failure} runs nothing`, async () => {
	const run = await setup(), { fixture } = run;
	await fixture.channel.close();
	fixture.options.resume = false;
	fixture.options.build = undefined;
	await fixture.open();
	const receipt = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Pending", model: MODEL });
	await fixture.channel.close();
	fixture.options.build = run.host;
	fixture.options.resume = true;
	run.fail(failure);
	fixture.script(shell("pwd"), fauxAssistantMessage("Resumed"));
	if (failure) {
		await expect(fixture.open()).rejects.toThrow("Git refused the work lane");
		expect(fixture.faux.state.callCount).toBe(0);
		run.fail(false);
	}
	await fixture.open();
	expect(await fixture.request({ op: "wait", submission: receipt.submission })).toBe("done");
	expect(await cwd(run)).toBe(join(fixture.lanes, `chat-${ROOT_CONVERSATION_ID}`));
	expect(fixture.faux.state.callCount).toBe(2);
});

// A failed build can leave only its branch. Its lane must be usable from either kind of channel.
test.each([false, true])("switch finds a lane with no folder (isolated: %s)", async (isolated) => {
	const run = await setup(isolated), { fixture } = run;
	const branch = "one/build-failed";
	const path = join(fixture.lanes, "build-failed");
	git(fixture.project, "branch", branch);
	if (!isolated) {
		git(fixture.project, "worktree", "add", path, branch);
		await rm(path, { recursive: true });
	}
	fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action: "switch", name: "build-failed" }, { id: "recover" }), { stopReason: "toolUse" }), fauxAssistantMessage("Switched"));
	await ask(fixture);
	expect(await cwd(run)).toBe(path);
	fixture.script(fauxAssistantMessage("Back"));
	await ask(fixture);
	if (isolated) expect(await stat(path).catch(() => undefined)).toBeUndefined();
	else expect(git(path, "branch", "--show-current").trim()).toBe(branch);
});
