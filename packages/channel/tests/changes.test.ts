import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

import { changes, fetchBase, patch } from "../src/changes";
import { remoteBranch } from "../src/git";
import { select } from "../src/lanes";
import type { Changes } from "../src/protocol";
import { Fixture, git, plantNested, project, scratchEnv } from "./helpers";

// An agent writes anything below its lane's own .git, including a nested repository's settings,
// and Git started by the host must never run them.
test("the changes view never runs a nested repository's settings and still shows its pointer", async () => {
	const fixture = await Fixture.create();
	try {
		const cwd = fixture.lane.path;
		const { path, ran } = await plantNested(cwd, fixture.root);
		await writeFile(join(cwd, "README.md"), "changed in the lane\n");
		const listed = (await fixture.request<Changes>({ op: "changes" })).files;
		for (const [file, state] of [["sub", "uncommitted"], ["sub", "committed"], ["sub", undefined], ["loose/", "untracked"], ["README.md", "uncommitted"]] as const) {
			await fixture.request<string>({ op: "patch", file, ...(state ? { state } : {}) });
		}
		expect(await ran()).toBe("");
		expect(listed.filter(file => file.state === "uncommitted").map(file => file.file)).toEqual(["README.md"]);
		expect(listed).toContainEqual(expect.objectContaining({ file: "loose/", state: "untracked" }));

		git(path, "-c", "core.fsmonitor=false", "-c", "filter.x.clean=cat", "commit", "-qam", "move the pointer");
		const moved = git(path, "rev-parse", "HEAD").trim();
		git(cwd, "config", "diff.submodule", "diff");
		expect((await fixture.request<Changes>({ op: "changes" })).files)
			.toContainEqual(expect.objectContaining({ file: "sub", state: "uncommitted" }));
		expect(await fixture.request<string>({ op: "patch", file: "sub", state: "uncommitted" }))
			.toContain(`+Subproject commit ${moved}`);
		expect(await ran()).toBe("");
	} finally {
		await fixture.dispose();
	}
});

test("fetching a lane's base moves its ref and runs no hook or nested repository's program", async () => {
	const fixture = await Fixture.create();
	const cwd = fixture.lane.path;
	const env = scratchEnv(cwd, fixture.root);
	try {
		const { source, path, ran } = await plantNested(cwd, fixture.root);
		const first = git(path, "rev-parse", "refs/remotes/origin/main").trim();
		const upstream = join(fixture.root, "upstream");
		git(cwd, "clone", "-q", "--single-branch", "--branch", "one/work", fixture.project, upstream);
		git(cwd, "remote", "add", "origin", upstream);
		const base = "refs/remotes/origin/one/work";
		git(cwd, "update-ref", base, git(upstream, "rev-parse", "HEAD").trim());

		await writeFile(join(source, "file.txt"), "c\n");
		git(source, "-c", "filter.x.clean=cat", "commit", "-qam", "move upstream submodule pointer");
		git(upstream, "update-index", "--cacheinfo", `160000,${git(source, "rev-parse", "HEAD").trim()},sub`);
		git(upstream, "commit", "-qm", "advance upstream");

		// The project's own relative hooks path resolves inside the lane, where the agent writes a hook.
		git(cwd, "config", "core.hooksPath", ".githooks");
		await mkdir(join(cwd, ".githooks"));
		await writeFile(join(cwd, ".githooks", "reference-transaction"), `#!/bin/sh\necho hook >> '${join(fixture.root, "nested ran")}'\n`, { mode: 0o755 });

		await fetchBase(env, cwd, base, BACKGROUND_CONTEXT);
		expect(git(cwd, "rev-parse", base).trim()).toBe(git(upstream, "rev-parse", "HEAD").trim());
		expect(git(path, "rev-parse", "refs/remotes/origin/main").trim()).toBe(first);
		expect(await ran()).toBe("");
	} finally {
		await env.cleanup(BACKGROUND_CONTEXT);
		await fixture.dispose();
	}
});

test("overlapping remote names resolve to the longest configured name", () => {
	expect(remoteBranch("team\nteam/fork\n", "team/fork/main")).toEqual({ remote: "team/fork", branch: "main" });
});

test("choosing and refreshing a lane base keep slashes in a remote name", async () => {
	const fixture = await Fixture.create();
	const { project, root } = fixture;
	const env = scratchEnv(project, root);
	try {
		const upstream = join(root, "upstream");
		git(project, "clone", "-q", project, upstream);
		git(project, "remote", "add", "team/fork", upstream);
		const { base, commit } = await select(env, project, "team/fork/main", BACKGROUND_CONTEXT);
		expect(base).toBe("refs/remotes/team/fork/main");
		git(upstream, "commit", "--allow-empty", "-qm", "advance upstream");
		await fetchBase(env, project, base, BACKGROUND_CONTEXT);
		expect(git(project, "rev-parse", base).trim()).not.toBe(commit);
		expect(git(project, "rev-parse", base)).toBe(git(upstream, "rev-parse", "HEAD"));
	} finally {
		await env.cleanup(BACKGROUND_CONTEXT);
		await fixture.dispose();
	}
});

test("real Git filenames survive committed, uncommitted, renamed, binary and untracked changes", async () => {
	const fixture = await Fixture.create();
	try {
		const cwd = fixture.lane.path;
		const files = [
			"tab\tname.txt",
			"space name.txt",
			"line\nname.txt",
			"quote'\".txt",
			"日本語.txt",
			"R100",
		];
		for (const file of files) await writeFile(join(cwd, file), "before\n");
		await writeFile(join(cwd, "binary\tfile"), new Uint8Array([0, 1, 2]));
		git(cwd, "add", ".");
		git(cwd, "commit", "-qm", "filenames");
		const renamed = "renamed\t\n'日本語.txt";
		await rename(join(cwd, "README.md"), join(cwd, renamed));
		git(cwd, "add", ".");
		git(cwd, "commit", "-qm", "rename");
		const committed = await fixture.request<Changes>({ op: "changes" });
		for (const file of files) {
			expect(
				committed.files.find((entry) => entry.file === file),
			).toMatchObject({ adds: 1, dels: 0, binary: false, state: "committed" });
			expect(
				committed.files.find((entry) => entry.file === file)?.version,
			).not.toBe("deleted");
			expect(
				await fixture.request<string>({
					op: "patch",
					file,
					state: "committed",
				}),
			).toContain("+before");
		}
		expect(
			committed.files.find((entry) => entry.file === "binary\tfile"),
		).toMatchObject({ adds: 0, dels: 0, binary: true });
		expect(
			committed.files.find((entry) => entry.file === renamed),
		).toMatchObject({ from: "README.md", state: "committed" });
		expect(
			await fixture.request<string>({
				op: "patch",
				file: renamed,
				state: "committed",
			}),
		).toContain("rename from README.md");
		await writeFile(join(cwd, files[0]!), "after\n");
		await writeFile(join(cwd, "loose\t\n'日本語.txt"), "loose\n");
		await writeFile(join(cwd, "loose binary"), new Uint8Array([0, 1, 2]));
		const changed = await fixture.request<Changes>({ op: "changes" });
		expect(changed.files.find(entry => entry.file === "loose binary"))
			.toMatchObject({ state: "untracked", binary: true, adds: 0, dels: 0 });
		expect(
			changed.files.find(
				(entry) => entry.file === files[0] && entry.state === "uncommitted",
			),
		).toMatchObject({ adds: 1, dels: 1 });
		expect(
			changed.files.find((entry) => entry.file === "loose\t\n'日本語.txt"),
		).toMatchObject({ adds: 1, state: "untracked" });
		expect(
			await fixture.request<string>({
				op: "patch",
				file: files[0]!,
				state: "uncommitted",
			}),
		).toContain("+after");
		expect(
			await fixture.request<string>({
				op: "patch",
				file: "loose\t\n'日本語.txt",
				state: "untracked",
			}),
		).toContain("+loose");
	} finally {
		await fixture.dispose();
	}
});

test("whole patches include all context from the two Git versions being compared", async () => {
	const fixture = await Fixture.create();
	try {
		const { project, lane: { path: cwd } } = fixture;
		const file = "README.md";
		const before = ["first", "second", "third", "fourth", "fifth"];
		const after = ["seventh", "eighth", "ninth", "tenth", "last"];
		const version = (middle: string) => [...before, middle, ...after, ""].join("\n");
		await writeFile(join(project, file), version("base"));
		git(project, "commit", "-qam", "prepare the shared file");
		git(cwd, "merge", "--ff-only", "main");
		await writeFile(join(cwd, file), version("committed"));
		git(cwd, "commit", "-qam", "edit the file");
		await writeFile(join(cwd, file), version("on disk"));

		const committed = { op: "patch", file, state: "committed" } as const;
		expect(await fixture.request<string>(committed)).not.toContain("\n first\n");
		const hunk = (from: string, to: string) => [
			"@@ -1,11 +1,11 @@",
			...before.map(line => ` ${line}`),
			`-${from}`,
			`+${to}`,
			...after.map(line => ` ${line}`),
			"",
		].join("\n");
		expect(await fixture.request<string>({ ...committed, whole: true })).toContain(hunk("base", "committed"));
		expect(await fixture.request<string>({ ...committed, state: "uncommitted", whole: true }))
			.toContain(hunk("committed", "on disk"));
	} finally {
		await fixture.dispose();
	}
});

test("a whole patch over the size limit is refused even when the ordinary patch fits", async () => {
	const fixture = await Fixture.create();
	try {
		const cwd = fixture.lane.path;
		const file = "large.txt";
		const context = `${"a".repeat(128)}\n`.repeat(4096);
		await writeFile(join(cwd, file), `${context}before\n`);
		git(cwd, "add", "--", file);
		git(cwd, "commit", "-qm", "add the large file");
		await writeFile(join(cwd, file), `${context}after\n`);

		const request = { op: "patch", file, state: "uncommitted" } as const;
		expect(await fixture.request<string>(request)).toContain("\n+after\n");
		const wholePatch = async () => fixture.request({ ...request, whole: true });
		await expect(wholePatch())
			.rejects.toThrow("The whole patch is too large to display.");
	} finally {
		await fixture.dispose();
	}
});

test("status-shaped filenames do not become rename headers for another file's patch", async () => {
	const fixture = await Fixture.create();
	try {
		const cwd = fixture.lane.path;
		const files: [string, string][] = [
			["A", "unrelated-marker\n"],
			["R100", "status-name\n"],
			["S", "target-marker\n"],
		];
		for (const [file, text] of files) {
			await writeFile(join(cwd, file), text);
		}
		git(cwd, "add", ".");
		git(cwd, "commit", "-qm", "status-shaped filenames");
		const patch = await fixture.request<string>({
			op: "patch",
			file: "S",
			state: "committed",
		});
		expect(patch).toContain("+target-marker");
		expect(patch).not.toContain("unrelated-marker");
	} finally {
		await fixture.dispose();
	}
});

// An isolated chat's folder on the host does not hold its work: its commits and its working tree
// reach the project at two refs, and the Diff reads those, wherever the chat's folder is.
test("an isolated chat's changes are read from its refs in the project, not from a folder", async () => {
	const root = await mkdtemp(join(tmpdir(), "neuve-isolated-changes-"));
	const env = scratchEnv(root, root);
	try {
		const { project: dir, lane } = await project(root);
		const place = lane.path;
		const file = "README.md";
		const before = ["first", "second", "third", "fourth"];
		const after = ["sixth", "seventh", "eighth", "last"];
		const version = (middle: string) => [...before, middle, ...after, ""].join("\n");
		await writeFile(join(dir, file), version("base"));
		git(dir, "commit", "-qam", "prepare the shared file");
		git(dir, "config", "diff.context", "3");
		git(place, "merge", "--ff-only", "main");

		const tip = { head: "refs/neuve/agents/chat-1", work: "refs/neuve/agents/chat-1-work", branch: "one/work" };
		const read = (cwd = place) => changes(env, cwd, dir, lane, BACKGROUND_CONTEXT, tip);
		const missing = join(root, "only in the isolate");
		const empty = await read(missing);
		expect(empty).toMatchObject({ cwd: missing, lane: "work", files: [] });
		expect(empty.base).toBe(empty.head);

		await writeFile(join(lane.path, file), version("committed"));
		git(lane.path, "commit", "-qam", "agent's commit");
		const head = git(lane.path, "rev-parse", "HEAD").trim();
		git(dir, "update-ref", tip.head, head);
		await writeFile(join(lane.path, file), version("uncommitted"));
		await writeFile(join(lane.path, "loose.txt"), "loose\n");
		git(lane.path, "add", "-A");
		const work = git(dir, "commit-tree", git(lane.path, "write-tree").trim(), "-p", head, "-m", "work").trim();
		git(dir, "update-ref", tip.work, work);
		await writeFile(join(lane.path, file), version("on disk"));

		const listed = await read();
		expect(listed).toMatchObject({ cwd: place, head, against: "refs/heads/main" });
		expect(listed.files.map(({ file, state }) => [file, state])).toEqual([
			["README.md", "committed"], ["README.md", "uncommitted"], ["loose.txt", "uncommitted"],
		]);
		const patchOf = (file: string, state: "committed" | "uncommitted", whole?: true) =>
			patch(env, place, dir, lane.base, file, state, BACKGROUND_CONTEXT, tip, whole);
		const expectPlainPatches = async () => {
			expect(await patchOf(file, "committed")).toContain("+committed");
			expect(await patchOf(file, "uncommitted")).toContain("+uncommitted");
			expect(await patchOf("loose.txt", "uncommitted")).toContain("+loose");
		};
		const hunk = (from: string, to: string) => [
			"@@ -1,9 +1,9 @@",
			...before.map(line => ` ${line}`),
			`-${from}`,
			`+${to}`,
			...after.map(line => ` ${line}`),
			"",
		].join("\n");
		const expectWholePatches = async () => {
			expect(await patchOf(file, "committed", true)).toContain(hunk("base", "committed"));
			expect(await patchOf(file, "uncommitted", true)).toContain(hunk("committed", "uncommitted"));
		};
		await expectPlainPatches();
		await expectWholePatches();
		git(dir, "worktree", "remove", "--force", lane.path);
		await expectPlainPatches();
		await expectWholePatches();

		// The project has no remote initially. The first push counts from the fork, and later pushes count from the remote tip.
		expect(listed.ahead).toBeUndefined();
		git(dir, "remote", "add", "origin", join(root, "remote-not-contacted"));
		expect((await read()).ahead).toBe(1);
		const tracking = `refs/remotes/origin/${tip.branch}`;
		git(dir, "update-ref", tracking, head);
		expect((await read()).ahead).toBeUndefined();
		git(dir, "update-ref", tip.head, work);
		expect((await read()).ahead).toBe(1);

		// A working tree sent on another HEAD than the one that arrived is not this head's work.
		git(dir, "update-ref", tip.head, git(dir, "rev-parse", "refs/heads/main").trim());
		expect((await read()).files).toEqual([]);
	} finally {
		await env.cleanup(BACKGROUND_CONTEXT);
		await rm(root, { recursive: true, force: true });
	}
});

// Both Diff sources must exclude changes that reached the lane from its base branch.
test("Diff starts at the newer merge base with the local branch or its upstream", async () => {
	const fixture = await Fixture.create();
	const { project, lane, root } = fixture;
	const env = scratchEnv(project, root);
	try {
		const initial = git(project, "rev-parse", "HEAD").trim();
		const origin = join(root, "origin.git");
		git(project, "init", "--bare", origin);
		git(project, "remote", "add", "origin", origin);
		await writeFile(join(project, "upstream.txt"), "from main\n");
		git(project, "add", ".");
		git(project, "commit", "-qm", "advance main");
		const newer = git(project, "rev-parse", "HEAD").trim();
		git(project, "push", "-u", "origin", "main");
		await writeFile(join(lane.path, "mine.txt"), "lane work\n");
		git(lane.path, "add", ".");
		git(lane.path, "commit", "-qm", "lane work");
		git(lane.path, "merge", "--no-edit", "main");
		const tip = { head: "refs/neuve/agents/chat-1", work: "refs/neuve/agents/chat-1-work" };
		git(project, "update-ref", tip.head, git(lane.path, "rev-parse", "HEAD").trim());
		for (const [main, upstream] of [[initial, newer], [newer, initial], [newer, undefined]] as const) {
			git(project, "reset", "--hard", main);
			if (upstream) git(project, "update-ref", "refs/remotes/origin/main", upstream);
			else git(project, "branch", "--unset-upstream", "main");
			for (const source of [undefined, tip]) {
				const diff = await changes(env, lane.path, project, lane, BACKGROUND_CONTEXT, source);
				expect(diff.base).toBe(newer);
				expect(diff.files.map(file => file.file)).toEqual(["mine.txt"]);
			}
		}
	} finally {
		await env.cleanup(BACKGROUND_CONTEXT);
		await fixture.dispose();
	}
});
