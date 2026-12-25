import "./fixtures/memory-secrets";
import { afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import { hostBudget } from "../../../packages/harness/src/budget/local";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { Changes, ChannelInfo, Event } from "@ace/channel/protocol";
import { RequestSchema } from "@ace/channel/parse";
import * as catalog from "../src/catalog";
import { forkLane } from "../src/fork-origin";
import * as keys from "../src/keys";
import * as workspaces from "../src/lane-workspace";
import { pruneMerged } from "../src/worktree-storage";
import * as projects from "../src/projects";
import * as tailnet from "../src/tailnet";
import { assign } from "../src/channel-create";
import { Connection } from "../src/client";
import * as compute from "../src/compute";
import { config as ace } from "../src/config";
import { config, configure, bindConfiguredCatalog, CONFIG_VARIABLE, ensureDefaultLanes } from "../src/host-config";
import { archive, cleanupVms, kill, leaveIsolates, remove } from "../src/manage";
import { open as openLog } from "../src/log";
import { move, targets } from "../src/move";
import { lanePreferences, saveCompute, saveLanePreferences } from "../src/preferences";
import { configureVm, vmStorage } from "../src/vm-storage";
import { GatewayClient } from "../src/private-gateway-client";
import type { Settings, WorktreeStorage, WorktreeCleanup } from "../src/protocol";
import { dispatchGateway } from "../src/gateway-extensions";
import { HostRequestSchema } from "../src/parse";
import { agentName, chatRefs, isolateName, leftBehind } from "../src/isolate";
import { nativeHandoff, validateNative } from "../src/review";
import { validatePath } from "../src/review-projects";
import { configureRuntime } from "../src/runtime-hooks";
import { setLanePreferences } from "../src/settings";
import * as workspace from "../src/workspace";
import * as terminals from "../src/terminals";
import { startHost } from "./fixture-host";
import { isAuthor } from "../../../packages/channel/src/room";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildWorktree, worktreeExists } from "@ace/channel/external-lanes";
import { plantNested, scratchEnv } from "../../../packages/channel/tests/helpers";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
function git(project: string, ...args: string[]) {
	const result = Bun.spawnSync(["git", "-C", project, ...args]);
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return result.stdout.toString().trim();
}
async function setup(reftable = false) {
	// Short enough for the native Unix socket even when TMPDIR is long.
	const root = await realpath(await mkdtemp(join(tmpdir(), "cl"))); roots.push(root);
	const home = join(root, "h"), lanes = join(root, "l"), project = join(root, "p");
	for (const path of [home, lanes, project]) await mkdir(path);
	git(project, "init", "-q", "-b", "main", ...reftable ? ["--ref-format=reftable"] : []);
	await writeFile(join(project, "README.md"), "checkout\n");
	git(project, "add", "README.md");
	git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "fixture");
	return { root, home, lanes, project };
}
async function local(reftable = false) {
	const place = await setup(reftable);
	configure({ home: place.home, lanes: place.lanes, user: "owner", port: 0, environment: {}, worker: [process.execPath] });
	await bindConfiguredCatalog(); openLog("host");
	return { ...place, record: catalog.create(place.project, undefined, "cleanup") };
}
function owned(record: catalog.Listing, name = `chat-${ROOT_CONVERSATION_ID}`) {
	const path = join(catalog.paths(record.id).lanes, name), branch = `${record.prefix}/${name}`;
	git(record.project, "worktree", "add", "-b", branch, path, "HEAD");
	const lane = { path, branch, base: git(record.project, "rev-parse", "HEAD") };
	catalog.write({ ...catalog.read(record.id), chatLanes: { ...catalog.read(record.id).chatLanes, [name]: lane } });
	return lane;
}

const localOwner = { local: true, peer: false, user: "owner" };
const storageCall = <T>(request: unknown, client = localOwner) => dispatchGateway(
	client, HostRequestSchema.parse(request), "storage",
	async () => { throw new Error("Reading storage must not start a worker."); },
	async () => { throw new Error("Storage is a host operation."); },
) as Promise<T>;
const mapped = () => storageCall<WorktreeStorage>({ op: "worktree-storage" });
const cleanup = (targets: string[], action: "prune" | "purge" = "prune") =>
	storageCall<WorktreeCleanup>({ op: "worktree-cleanup", action, targets, ...(action === "purge" && { confirm: true }) });

test("worktree storage maps the old and new folders with no VM, and never offers a supplied worktree for removal", async () => {
	const { record, root, lanes, project } = await local();
	const first = owned(record);
	const folder = join(root, "new worktrees");
	await mkdir(folder);
	await setLanePreferences({ lanesFolder: folder });
	const later = catalog.create(project, undefined, "later");
	const second = owned(later, "chat-2");
	const outside = join(root, "their worktree");
	git(project, "worktree", "add", "-b", "someone/else", outside);
	const given = await assign(catalog.create(project, undefined, "borrowed"), { name: "work", path: outside });
	const data = await mapped();
	expect(data.folder).toBe(folder);
	expect(data.worktrees).toHaveLength(3);
	const at = (path: string) => data.worktrees.find(item => item.path === path)!;
	expect(at(first.path)).toMatchObject({ project, branch: first.branch, channel: record.name, chat: ROOT_CONVERSATION_ID, state: "ready", folder: lanes });
	expect(at(first.path).bytes).toBeGreaterThan(0);
	expect(at(second.path)).toMatchObject({ channel: later.name, chat: 2, state: "ready", folder });
	expect(at(outside)).toMatchObject({ channel: given.name, state: "external", branch: "someone/else" });
	expect((await cleanup([at(outside).key], "purge")).removed).toBe(0);
	expect((await cleanup([at(first.path).key])).removed).toBe(1);
	expect(existsSync(first.path)).toBe(false);
	expect(git(project, "rev-parse", first.branch)).toBe(first.base);
	expect(existsSync(second.path)).toBe(true);
	expect(existsSync(outside)).toBe(true);
	for (const client of [{ ...localOwner, peer: true }, { ...localOwner, local: false }, { ...localOwner, user: "member" }]) {
		await expect(storageCall({ op: "worktree-storage" }, client)).rejects.toThrow("local owner");
		await expect(storageCall({ op: "worktree-cleanup", targets: [at(second.path).key], action: "prune" }, client)).rejects.toThrow("local owner");
	}
});

test.each(["new lane", "fork", "reopen"])("a missing lanes root is not created on another disk (%s)", async mode => {
	const { project, root } = await local();
	const lanes = join(root, "selected");
	await mkdir(lanes);
	await setLanePreferences({ lanesFolder: lanes });
	const record = catalog.create(project, undefined, "selected");
	const place = { name: record.prefix, project, lanes: catalog.paths(record).lanes!, ensureRoot: ensureDefaultLanes, env: (dir: string) => scratchEnv(dir, root) };
	const lane = mode === "reopen" ? owned(record) : undefined;
	const offline = join(root, "away");
	await rename(lanes, offline);
	const act = () => mode === "fork" ? forkLane(record, "HEAD", "chat-1")
		: buildWorktree(place, "chat-1", BACKGROUND_CONTEXT, undefined, lane);
	await expect(act()).rejects.toThrow(`Reconnect the lanes folder at ${lanes}`);
	expect(existsSync(lanes)).toBe(false);
	await rename(offline, lanes);
	await act();
	expect((await projects.gitWorktrees(project)).filter(tree => tree.path === join(place.lanes, "chat-1"))).toHaveLength(1);
});

test.each(["clean", "advanced", "staged", "locked", "private ref", "submodule", "missing", "moved", "pruned",
	"earlier detached", "earlier branch", "detached", "reused", "linked index", "sparse", "deleted", "unlocked"])("two Git registrations share a checkout (%s)", async mode => {
	const { record, project, root } = await local();
	const { path, branch, base } = owned(record);
	const earlier = git(path, "rev-parse", "--absolute-git-dir");
	const place = { name: record.prefix, project, lanes: dirname(path), env: (dir: string) => scratchEnv(dir, root) };
	const reopen = () => buildWorktree(place, "chat-1", BACKGROUND_CONTEXT, undefined, { path, base });
	const commit = () => git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", mode);
	if (mode.startsWith("earlier")) {
		if (mode === "earlier detached") git(path, "switch", "--detach");
		else git(path, "switch", "-c", "feature");
		await writeFile(join(path, "README.md"), "unpublished commit");
		commit();
	}
	if (mode === "sparse" || mode === "deleted") {
		await mkdir(join(path, "other"));
		await writeFile(join(path, "other/file"), "original");
		git(path, "add", "other/file");
		commit();
	}
	await writeFile(join(path, "README.md"), "staged in the first index");
	git(path, "add", "README.md");
	// Reproduce older Git's duplicate backlinks independently of the installed Git version.
	const parked = join(root, "parked");
	await rename(dirname(path), parked);
	await rename(earlier, join(root, "first"));
	await mkdir(dirname(path));
	git(project, "worktree", "add", join(root, "second"), branch);
	git(project, "worktree", "move", join(root, "second"), path);
	await rename(join(root, "first"), earlier);
	const rows = () => git(project, "worktree", "list", "--porcelain", "-z").split("\0").filter(line => line === "worktree " + path);
	expect(rows()).toHaveLength(2);
	if (mode === "locked") await writeFile(join(earlier, "locked"), "on another drive");
	if (mode === "private ref") git(project, "--git-dir=" + earlier, "update-ref", "refs/worktree/draft", base);
	if (mode === "submodule") await mkdir(join(earlier, "modules"));
	if (mode === "missing") {
		await rm(path, { recursive: true });
		expect((await pruneMerged(place.env(project), path, branch, new Set())).status).toBe(1);
		await reopen();
		expect(rows()).toHaveLength(1);
	}
	const live = git(path, "rev-parse", "--absolute-git-dir");
	if (mode !== "clean") await writeFile(join(path, "README.md"), "new work");
	if (mode === "advanced" || mode === "staged") git(path, "add", "README.md");
	if (mode === "advanced") commit();
	if (mode === "reused" || mode === "linked index") {
		if (mode === "reused") await rename(live, join(root, "pruned"));
		const other = join(root, "user", "second");
		git(project, "worktree", "add", "-b", "other", other);
		if (mode === "reused") expect(git(other, "rev-parse", "--absolute-git-dir")).toBe(live);
		else {
			await rename(join(path, ".git"), join(root, "link"));
			await symlink(join(other, ".git"), join(path, ".git"));
		}
		await writeFile(join(other, "mine"), "my edit");
		git(other, "add", "mine");
		const reason = mode === "reused" ? other : "symbolic link";
		await expect(worktreeExists(place.env(path), path, BACKGROUND_CONTEXT)).rejects.toThrow(reason);
		await expect(reopen()).rejects.toThrow(reason);
		const warning = await remove(record.id);
		expect(warning).toContain(reason);
		expect(warning).toContain(path);
		expect(git(other, "show", ":mine")).toBe("my edit");
		expect(await readFile(join(path, "README.md"), "utf8")).toBe("new work");
		return;
	}
	if (mode === "detached") {
		git(path, "switch", "--detach");
		commit();
		expect((await archive(record.id, true)).kept).toContain(path);
		expect(await remove(record.id)).toContain(path);
		git(project, "gc", "--prune=now");
		expect(git(path, "show", "HEAD:README.md")).toBe("new work");
		expect(git(project, "--git-dir=" + earlier, "show", ":README.md")).toBe("staged in the first index");
		return;
	}
	if (mode === "sparse" || mode === "deleted") {
		if (mode === "sparse") git(path, "sparse-checkout", "set", "--cone", "included");
		else await rm(join(path, "other/file"));
		await rename(live, join(root, "pruned"));
		if (mode === "sparse") {
			const [item] = (await mapped()).worktrees;
			expect((await cleanup([item!.key], "purge")).kept[0]?.reason).toContain("sparse checkout");
		} else await expect(reopen()).rejects.toThrow("git status");
		expect(git(path, "ls-files", "--deleted")).toBe("other/file");
		expect(git(path, "diff", "--cached", "--name-only")).toBe("");
		if (mode === "sparse") git(path, "restore", "--", "other/file");
		else {
			commit();
			await writeFile(join(path, "README.md"), "next draft");
		}
	}
	if (mode === "pruned") {
		// Git maintenance can drop the registration the current folder still points at.
		await rename(live, join(root, "pruned"));
		await writeFile(join(project, "README.md"), "different tag");
		git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "other revision");
		git(project, "tag", branch, "HEAD");
		await reopen();
		expect(git(path, "show", ":README.md")).toBe("checkout");
	}
	const { worktrees } = await mapped();
	expect(worktrees).toHaveLength(1);
	const outcome = await cleanup([worktrees[0]!.key], "purge");
	if (mode === "locked") {
		expect(outcome.removed).toBe(0);
		expect(rows()).toHaveLength(2);
		expect(await readFile(join(earlier, "locked"), "utf8")).toBe("on another drive");
		return;
	}
	expect(outcome).toEqual({ removed: 1, kept: [] });
	expect(rows()).toHaveLength(0);
	git(project, "worktree", "prune", "--expire", "now");
	git(project, "gc", "--prune=now");
	expect(git(project, "--git-dir=" + earlier, "show", ":README.md")).toBe("staged in the first index");
	if (mode.startsWith("earlier")) expect(git(project, "--git-dir=" + earlier, "show", "HEAD:README.md")).toBe("unpublished commit");
	if (mode === "unlocked") git(project, "worktree", "unlock", "--", join(earlier, "earlier"));
	if (mode === "private ref") expect(git(project, "--git-dir=" + earlier, "rev-parse", "refs/worktree/draft")).toBe(base);
	if (mode === "submodule") expect(existsSync(join(earlier, "modules"))).toBe(true);
	if (mode === "moved") {
		const folder = dirname(dirname(path)), moved = join(root, "moved");
		await rename(folder, moved);
		await symlink(moved, folder);
	}
	await reopen();
	expect(git(path, "rev-parse", "--absolute-git-dir")).not.toBe(earlier);
	expect(git(path, "diff", "--cached", "--name-only")).toBe("");
	expect((await readFile(join(path, "README.md"), "utf8")).trim()).toBe(mode === "clean" ? "checkout" : mode === "deleted" ? "next draft" : "new work");
	if (mode === "sparse") expect(await readFile(join(path, "other/file"), "utf8")).toBe("original");
	if (mode === "deleted") expect(existsSync(join(path, "other/file"))).toBe(false);
	await remove(record.id);
});

test.each(["archive", "delete"])("sent work survives %s without the lanes drive or sandbox runtime", async mode => {
	const { home, project, root, record, lanes } = await local();
	catalog.write({ ...record, lanes, isolated: true });
	const { path, base } = owned(record);
	const refs = chatRefs(record.id, ROOT_CONVERSATION_ID, path);
	await writeFile(join(path, "README.md"), "sent draft");
	git(path, "add", "README.md");
	const draft = git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", git(path, "write-tree"), "-p", base, "-m", "sent");
	git(path, "restore", "--source=HEAD", "--staged", "--worktree", "--", "README.md");
	git(project, "update-ref", refs.head, base);
	git(project, "update-ref", refs.work, draft);
	const clones = join(home, "isolates", "clones");
	await mkdir(clones, { recursive: true });
	await writeFile(join(clones, isolateName(record.id, ROOT_CONVERSATION_ID)), path + "\0");
	config.lanes = join(root, "default");
	const moved = join(root, "moved");
	await rename(lanes, moved);
	await expect(leaveIsolates(record.id)).rejects.toThrow("Reconnect");
	const kept = mode === "archive" ? (await archive(record.id, true)).kept : await remove(record.id);
	expect(kept).toContain(lanes);
	expect(existsSync(lanes)).toBe(false);
	expect(await readFile(join(moved, record.id, "chat-1", "README.md"), "utf8")).toBe("checkout\n");
	git(project, "gc", "--prune=now");
	expect(git(project, "show", "refs/neuve/snapshots/" + agentName(record.id, ROOT_CONVERSATION_ID, path) + ":README.md")).toBe("sent draft");
});

test("a missing worktree on another drive keeps its branch", async () => {
	const { record, project, root } = await local();
	const { path, branch } = owned(record);
	const moved = join(root, "other");
	git(project, "worktree", "move", path, moved);
	await rename(moved, join(root, "offline"));
	const place = { name: record.prefix, project, lanes: dirname(path), env: (dir: string) => scratchEnv(dir, root) };
	await expect(buildWorktree(place, "chat-1", BACKGROUND_CONTEXT, undefined, { path })).rejects.toThrow(moved);
	expect(existsSync(path)).toBe(false);
	expect(git(project, "worktree", "list", "--porcelain")).toContain("branch refs/heads/" + branch);
});

test.each(["link", "case", "checkout"])("an archived draft reopens after a lanes folder move (%s)", async mode => {
	const { project, root } = await local();
	const folder = join(root, "Trees"), moved = join(root, "moved");
	await mkdir(folder);
	await setLanePreferences({ lanesFolder: folder });
	const record = catalog.create(project, undefined, "returned");
	const { path, branch } = owned(record);
	await writeFile(join(path, "draft"), "kept");
	if (mode === "checkout") {
		const upper = join(dirname(path), "Chat-1");
		await rename(path, upper);
		if (!existsSync(path)) {
			expect((await mapped()).worktrees[0]?.state).toBe("missing");
			expect(await readFile(join(upper, "draft"), "utf8")).toBe("kept");
			return;
		}
		expect((await mapped()).worktrees[0]).toMatchObject({ state: "ready", path, branch });
	}
	await archive(record.id, true);
	expect(existsSync(path)).toBe(false);
	await rename(folder, moved);
	if (mode === "link") await symlink(moved, folder);
	else await rename(moved, join(root, "trees"));
	await archive(record.id, false);
	const place = { name: record.prefix, project, lanes: catalog.paths(record).lanes!, env: (dir: string) => scratchEnv(dir, root), ensureRoot: projects.prepareLaneRoot };
	const reopen = () => buildWorktree(place, "chat-1", BACKGROUND_CONTEXT, undefined, { path });
	if (!existsSync(folder)) {
		await expect(reopen()).rejects.toThrow("Reconnect the lanes folder");
		expect(existsSync(folder)).toBe(false);
		return;
	}
	expect(await reopen()).toMatchObject({ path, branch });
	expect(await readFile(join(path, "draft"), "utf8")).toBe("kept");
	const [item] = (await mapped()).worktrees;
	expect(item).toMatchObject({ path, branch, state: "ready" });
	expect((await cleanup([item!.key], "purge")).removed).toBe(1);
	await reopen();
	expect(await readFile(join(path, "draft"), "utf8")).toBe("kept");
	expect(await projects.gitWorktrees(project)).toHaveLength(2);
});

test.each(["project", "host"])("a moved lanes folder cannot create a fork inside the %s", async kind => {
	const { project, home, root } = await local();
	const folder = join(root, "selected");
	await mkdir(folder);
	await setLanePreferences({ lanesFolder: folder });
	const record = catalog.create(project, undefined, "relocated");
	await rename(folder, join(root, "away"));
	const target = kind === "project" ? project : home;
	await symlink(target, folder);
	await expect(forkLane(record, "HEAD", "chat-1")).rejects.toThrow(kind === "project" ? "outside Git checkouts" : "separate from the host");
	expect(existsSync(join(target, record.id))).toBe(false);
});

test.each(["channel link", "checkout link", "empty folder"])("a replaced checkout blocks reopening and removal (%s)", async kind => {
	const { project, record, root } = await local();
	const { path } = owned(record);
	const source = kind === "channel link" ? dirname(path) : path, moved = join(root, "elsewhere");
	await writeFile(join(path, "draft"), "kept");
	await rename(source, moved);
	if (kind === "empty folder") await mkdir(source);
	else await symlink(moved, source);
	const reason = kind === "empty folder" ? "has no Git worktree" : "points elsewhere";
	const place = { name: record.prefix, project, lanes: catalog.paths(record).lanes!, env: (dir: string) => scratchEnv(dir, root) };
	await expect(buildWorktree(place, "chat-1", BACKGROUND_CONTEXT, undefined, { path })).rejects.toThrow(reason);
	const [item] = (await mapped()).worktrees;
	expect(item?.state).toBe("changed");
	expect((await cleanup([item!.key], "purge")).removed).toBe(0);
	await expect(remove(record.id)).rejects.toThrow(reason);
	expect(await readFile(join(kind === "empty folder" ? moved : path, "draft"), "utf8")).toBe("kept");
});

test.each(["registered", "unregistered"])("a redirected channel folder blocks plan cleanup of a missing checkout (%s)", async mode => {
	const { project, record, root } = await local();
	const { path, branch } = owned(record, "build-1");
	const folder = dirname(path), moved = join(root, "away"), empty = join(root, "empty");
	if (mode === "unregistered") git(project, "worktree", "remove", path);
	await rename(folder, moved);
	await mkdir(empty);
	await symlink(empty, folder);
	const prune = () => pruneMerged(scratchEnv(project, root), path, branch, new Set());
	expect((await prune()).status).toBe(1);
	await rm(folder);
	await rename(moved, folder);
	if (mode === "registered") {
		expect(git(path, "status", "--porcelain")).toBe("");
		await rm(path, { recursive: true });
	}
	expect((await prune()).status).toBe(0);
	expect(await projects.gitWorktrees(project)).toHaveLength(1);
});

test("an accented lanes folder stays mapped through reopen, a missing checkout and cleanup", async () => {
	const { project, root } = await local();
	const folder = join(root, "Re\u0301visions");
	await mkdir(folder);
	await setLanePreferences({ lanesFolder: folder });
	const record = catalog.create(project, undefined, "accented");
	const { path, branch } = owned(record);
	const place = { name: record.prefix, project, lanes: catalog.paths(record).lanes, env: (dir: string) => scratchEnv(dir, root) };
	const reopen = () => buildWorktree(place, "chat-1", BACKGROUND_CONTEXT, undefined, { path });
	expect((await mapped()).worktrees).toMatchObject([{ path, branch, state: "ready" }]);
	expect(await reopen()).toMatchObject({ path, branch });
	const parent = dirname(path), moved = join(root, "moved");
	await rm(parent, { recursive: true });
	expect((await mapped()).worktrees).toMatchObject([{ path, state: "missing" }]);
	expect(await reopen()).toMatchObject({ path, branch });
	expect((await projects.gitWorktrees(project)).filter(tree => tree.path === path)).toHaveLength(1);
	await writeFile(join(path, "draft"), "kept");
	git(path, "add", "draft");
	await rename(parent, moved);
	expect((await mapped()).worktrees).toMatchObject([{ path, state: "missing" }]);
	await expect(reopen()).rejects.toThrow("staged work");
	expect(existsSync(parent)).toBe(false);
	await rename(moved, parent);
	await rename(folder, moved);
	await expect(reopen()).rejects.toThrow();
	expect(existsSync(folder)).toBe(false);
	await rename(moved, folder);
	expect(git(path, "show", ":draft")).toBe("kept");
	const { key } = (await mapped()).worktrees[0]!;
	expect(await cleanup([key], "purge")).toEqual({ removed: 1, kept: [] });
	await reopen();
	expect(await readFile(join(path, "draft"), "utf8")).toBe("kept");
});

for (const form of ["NFD", "NFC"] as const) test.skipIf(process.platform !== "darwin")(`a lanes folder returned with ${form} accents keeps its chat and can be removed`, async () => {
	const { project, root } = await local();
	const folder = join(root, "R\u00e9visions".normalize(form === "NFC" ? "NFD" : "NFC")), moved = join(root, "moved");
	await mkdir(folder);
	await setLanePreferences({ lanesFolder: folder });
	const record = catalog.create(project, undefined, "returned");
	const { path, branch } = owned(record);
	const place = { name: record.prefix, project, lanes: catalog.paths(record).lanes!, env: (dir: string) => scratchEnv(dir, root) };
	const reopen = () => buildWorktree(place, "chat-1", BACKGROUND_CONTEXT, undefined, { path });
	await writeFile(join(path, "draft"), "kept");
	git(path, "add", "draft");
	await rename(folder, moved);
	await rename(moved, folder.normalize(form));
	expect((await mapped()).worktrees).toMatchObject([{ path, branch, state: "ready" }]);
	expect(await reopen()).toMatchObject({ path, branch });
	expect(git(path, "show", ":draft")).toBe("kept");
	const actual = await realpath(path);
	const active = spyOn(workspaces, "workspaceLanes").mockResolvedValue(new Map([[actual, root]]));
	try {
		expect((await mapped()).worktrees[0]?.state).toBe("busy");
		await expect(remove(record.id)).rejects.toThrow("validation workspace");
	} finally { active.mockRestore(); }
	const other = catalog.create(actual, undefined, "another");
	expect((await mapped()).worktrees[0]?.state).toBe("external");
	await remove(other.id);
	const { key } = (await mapped()).worktrees[0]!;
	expect(await cleanup([key], "purge")).toEqual({ removed: 1, kept: [] });
	await reopen();
	expect(await readFile(join(path, "draft"), "utf8")).toBe("kept");
	git(path, "add", "draft");
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "keep");
	await rm(dirname(path), { recursive: true });
	expect((await mapped()).worktrees).toMatchObject([{ path, state: "missing" }]);
	await reopen();
	expect(await projects.gitWorktrees(project)).toHaveLength(2);
	await archive(record.id, true);
	await remove(record.id);
	expect(catalog.owns(record.id)).toBe(false);
	expect(existsSync(path)).toBe(false);
});

test.each([["X\u212a", "XK"], ["Worktrees", "worktrees"]])("a checkout stays protected when its folder returns from %s via %s", async (original, renamed) => {
	const { project, root } = await local();
	const folder = join(root, original), alternate = join(root, renamed);
	await mkdir(folder);
	if (!existsSync(alternate)) {
		await mkdir(alternate);
		expect(await projects.worktreeClaims([alternate])(folder)).toBeUndefined();
		return;
	}
	await setLanePreferences({ lanesFolder: folder });
	const record = catalog.create(project, undefined, "returned");
	const { path } = owned(record);
	const { key } = (await mapped()).worktrees[0]!;
	const other = catalog.create(path, undefined, "existing");
	const away = join(root, "away");
	await rename(folder, away);
	await rename(away, alternate);
	expect((await mapped()).worktrees).toMatchObject([{ path, state: "external" }]);
	await remove(other.id);
	const claim = await realpath(path);
	await rename(alternate, away);
	await rename(away, folder);
	expect(claim).not.toBe(path);
	const active = spyOn(workspaces, "workspaceLanes").mockResolvedValue(new Map([[claim, root]]));
	try {
		expect((await mapped()).worktrees[0]?.state).toBe("busy");
		await expect(remove(record.id)).rejects.toThrow("validation workspace");
	} finally { active.mockRestore(); }
	catalog.create(claim, undefined, "another");
	expect((await mapped()).worktrees[0]?.state).toBe("external");
	expect((await cleanup([key], "purge")).removed).toBe(0);
	await archive(record.id, true);
	expect(existsSync(path)).toBe(true);
});

test("distinct lanes folders with the same normalized name stay separate", async () => {
	const { project, root } = await local();
	const first = join(root, "X\u212b"), other = join(root, "X\u00c5");
	await mkdir(first);
	if (existsSync(other)) return;
	await setLanePreferences({ lanesFolder: first });
	const record = catalog.create(project, undefined, "separate");
	const { path, branch } = owned(record);
	const elsewhere = join(other, record.id, "chat-1");
	git(project, "worktree", "add", "-b", "other/chat-1", elsewhere, "HEAD");
	expect((await mapped()).worktrees).toMatchObject([{ path, branch, state: "ready" }]);
	await remove(record.id);
	expect(existsSync(elsewhere)).toBe(true);
	await mkdir(join(other, "alias"));
	await symlink(join(other, "alias"), join(first, "alias"));
	expect(await projects.worktreeDirectory(join(first, "alias"))).toBeNull();
});

test("deleting an archived channel needs no project once its worktrees have gone", async () => {
	const { project, record } = await local();
	const lane = owned(record);
	await archive(record.id, true);
	expect(existsSync(lane.path)).toBe(false);
	await rm(project, { recursive: true });
	await remove(record.id);
	expect(catalog.owns(record.id)).toBe(false);
});

test.each(["missing", "metadata", "no Git"])("deleting a channel leaves files outside it when its project is gone (%s)", async state => {
	const { project, record } = await local();
	const { path } = owned(record);
	const draft = join(path, "draft");
	const metadata = join(catalog.paths(record).lanes, ".DS_Store");
	if (state === "missing") await writeFile(draft, "keep");
	else {
		await archive(record.id, true);
		if (state === "metadata") await writeFile(metadata, "finder");
	}
	await rm(state === "no Git" ? join(project, ".git") : project, { recursive: true });
	await remove(record.id);
	expect(catalog.owns(record.id)).toBe(false);
	if (state === "missing") expect(await readFile(draft, "utf8")).toBe("keep");
	if (state === "metadata") expect(await readFile(metadata, "utf8")).toBe("finder");
});

test("purge saves a file replaced by a folder and a folder replaced by a link", async () => {
	const { record, project } = await local();
	const { path, branch } = owned(record);
	await mkdir(join(path, "cfg"));
	await writeFile(join(path, "cfg", "a"), "before");
	git(path, "add", "cfg");
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "before");
	await rm(join(path, "cfg"), { recursive: true });
	await rm(join(path, "README.md"));
	await mkdir(join(path, "README.md"));
	await writeFile(join(path, "README.md", "index"), "after");
	await symlink("README.md", join(path, "cfg"));
	const { key } = (await mapped()).worktrees[0]!;
	expect(await cleanup([key], "purge")).toEqual({ removed: 1, kept: [] });
	const ref = `refs/neuve/snapshots/${branch}`;
	expect(git(project, "show", ref + ":README.md/index")).toBe("after");
	expect(git(project, "ls-tree", ref, "--", "cfg")).toStartWith("120000 ");
	expect(git(project, "show", ref + ":cfg")).toBe("README.md");
});

test("purge and reopen preserve more deleted paths than fit on a command line", async () => {
	const { record, project, root } = await local();
	const { path, branch } = owned(record, "bulk");
	// Seed the index directly so the checkout already has the deletions and needs no mass file creation.
	const blob = git(path, "rev-parse", "HEAD:README.md");
	const prefix = `100644 ${blob}\toutside/${"x".repeat(215)}`;
	const input = Array.from({ length: 10000 }, (_, i) => `${prefix}${i}\0`).join("");
	expect(Bun.spawnSync(["git", "-C", path, "update-index", "-z", "--index-info"], { stdin: Buffer.from(input) }).exitCode).toBe(0);
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "before");
	const { key } = (await mapped()).worktrees[0]!;
	expect(await cleanup([key], "purge")).toEqual({ removed: 1, kept: [] });
	const ref = `refs/neuve/snapshots/${branch}`;
	expect(git(project, "ls-tree", "--name-only", ref)).toBe("README.md");
	git(project, "sparse-checkout", "set", "--cone", "--sparse-index", "inside");
	const place = { name: record.prefix || record.name, project, lanes: catalog.paths(record).lanes, env: (dir: string) => scratchEnv(dir, root) };
	await buildWorktree(place, "bulk", BACKGROUND_CONTEXT, undefined, { path });
	expect(git(path, "diff", "--diff-filter=D", "--shortstat")).toContain("10000 files changed");
	expect(git(project, "for-each-ref", ref)).toBe("");
});

test("prune leaves a worktree draft and only a confirmed purge snapshots it, keeping the channel and branch", async () => {
	const { record, project } = await local();
	const { path, branch } = owned(record);
	await writeFile(join(path, "draft"), "unsaved");
	const { key } = (await mapped()).worktrees[0]!;
	expect(HostRequestSchema.safeParse({ op: "worktree-cleanup", action: "purge", targets: [key] }).success).toBe(false);
	expect(HostRequestSchema.safeParse({ op: "worktree-cleanup", action: "prune", targets: [path] }).success).toBe(false);
	expect(await cleanup([key])).toMatchObject({ removed: 0, kept: [{ path }] });
	expect(await readFile(join(path, "draft"), "utf8")).toBe("unsaved");
	expect(git(project, "for-each-ref", "refs/neuve/snapshots/")).toBe("");
	expect(await cleanup([key, key], "purge")).toEqual({ removed: 1, kept: [] });
	expect(existsSync(path)).toBe(false);
	expect(catalog.read(record.id).archived).toBeUndefined();
	expect(git(project, "show", `refs/neuve/snapshots/${branch}:draft`)).toBe("unsaved");
	expect(git(project, "rev-parse", `refs/neuve/snapshots/${branch}^`)).toBe(git(project, "rev-parse", branch));
});

test.each(["clean", "local commit", "folder gone", "never initialized", "files only"])("a channel can leave its submodule worktree in Git (%s)", async state => {
	const { record, root, project } = await local();
	const source = join(root, "library");
	git(root, "clone", "-q", "--local", project, source);
	const user = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
	const add = ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "lib"];
	if (state !== "folder gone") {
		git(project, ...add);
		git(project, ...user, "commit", "-qm", "link the library");
	}
	const { path } = owned(record);
	const lib = join(path, "lib");
	let tip: string | undefined;
	if (state === "files only") {
		await writeFile(join(lib, "notes"), "local only");
	} else if (state === "never initialized") {
		await writeFile(join(path, "README.md"), "edited");
	} else {
		if (state === "folder gone") git(path, ...add);
		else git(path, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
		if (state !== "clean") git(lib, ...user, "commit", "--allow-empty", "-qm", "only here");
		tip = git(lib, "rev-parse", "HEAD");
		if (state === "folder gone") {
			await rename(lib, join(root, "moved"));
			git(path, "restore", "--staged", "--", ".");
		}
	}
	const { key } = (await mapped()).worktrees[0]!;
	expect((await cleanup([key], "purge")).kept[0]?.reason).toContain("submodule");
	expect((await archive(record.id, true)).kept).toContain(path);
	const notice = await remove(record.id);
	expect(notice).toContain(path);
	expect(notice).not.toContain("retrying cleanup");
	if (tip) expect(notice).toMatch(/back up.*commits.*git worktree remove --force/i);
	if (state === "files only") expect(notice).toContain("outside the worktree");
	expect(catalog.owns(record.id)).toBe(false);
	expect(git(project, "worktree", "list", "--porcelain")).toContain(`worktree ${path}\n`);
	if (tip) {
		const store = git(path, "rev-parse", "--path-format=absolute", "--git-path", "modules/lib");
		expect(git(project, "--git-dir", store, "--work-tree", project, "cat-file", "-t", tip)).toBe("commit");
	} else if (state === "files only") expect(await readFile(join(lib, "notes"), "utf8")).toBe("local only");
	else expect(await readFile(join(path, "README.md"), "utf8")).toBe("edited");
});

test("cleanup names an ignored dependency and succeeds after it moves outside the worktree", async () => {
	const { record, root, project } = await local();
	const { path } = owned(record);
	const dependency = join(path, ".build", "checkouts", "local package");
	await writeFile(join(path, ".gitignore"), ".build/\n");
	git(path, "add", ".gitignore");
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "ignore builds");
	git(path, "clone", "-q", "--local", project, dependency);
	expect(git(path, "status", "--porcelain")).toBe("");
	const { key } = (await mapped()).worktrees[0]!;
	for (const action of ["prune", "purge"] as const) {
		const result = await cleanup([key], action);
		expect(result.kept[0]?.reason).toContain(dependency);
		expect(result.kept[0]?.reason).toContain("package manager");
	}
	const saved = join(root, "saved");
	await rename(dependency, saved);
	await remove(record.id);
	expect(existsSync(path)).toBe(false);
	expect(git(saved, "rev-parse", "HEAD")).toBe(git(project, "rev-parse", "HEAD"));
});

test.each(["linked", "separate", "visible", "ignored bare", "fixture", "fixture-linked", "fixture-record"])("cleanup recognizes Git storage inside a worktree (%s)", async kind => {
	const { record, root, project } = await local();
	const { path, branch } = owned(record);
	const store = join(path, ".build", kind === "fixture" || kind === "ignored bare" ? "Données [2]" : "repositories", "package.git");
	const other = join(root, "other checkout");
	if (kind !== "visible" && !kind.startsWith("fixture")) {
		await writeFile(join(path, ".gitignore"), ".build/\n");
		git(path, "add", ".gitignore");
		git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "ignore builds");
	}
	await mkdir(dirname(store), { recursive: true });
	if (kind === "separate") git(path, "clone", "-q", "--local", "--separate-git-dir=" + store, project, other);
	else git(path, "clone", "-q", "--local", "--bare", project, store);
	if (kind.startsWith("fixture")) {
		if (kind === "fixture") git(store, "config", "core.bare", "false");
		if (kind === "fixture-record") {
			const registration = join(store, "worktrees", "sample");
			await mkdir(registration, { recursive: true });
			await writeFile(join(registration, "HEAD"), "ref: refs/heads/example\n");
			await writeFile(join(registration, "gitdir"), "/example/.git\n");
		}
		git(path, "add", ".build");
		git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "keep a test repository");
	}
	const linked = kind === "linked" || kind === "fixture-linked";
	if (linked) git(store, "worktree", "add", "-q", "-b", "live", other);
	const active = linked || kind === "separate";
	if (active) {
		await writeFile(join(other, "README.md"), "private");
		git(other, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "private");
	}
	const { key } = (await mapped()).worktrees[0]!;
	if (kind === "ignored bare") {
		git(project, "merge", "--ff-only", branch);
		const draft = git(store, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", "HEAD^{tree}", "-m", "private");
		git(store, "update-ref", "refs/heads/only-draft", draft);
		git(store, "pack-refs", "--all");
		expect(git(path, "status", "--porcelain")).toBe("");
		expect((await pruneMerged(scratchEnv(project, root), path, branch, new Set())).stderr.normalize()).toContain(store.normalize());
		expect(git(store, "rev-parse", "only-draft^{commit}")).toBe(draft);
	}
	if (kind === "fixture" || kind === "fixture-record") {
		expect((await cleanup([key], "prune")).removed).toBe(1);
		return;
	}
	expect((await cleanup([key], "purge")).kept[0]?.reason.normalize()).toContain(store.normalize());
	expect(await remove(record.id)).toContain(path);
	expect(catalog.owns(record.id)).toBe(false);
	expect(git(active ? other : store, "show", "HEAD:README.md")).toBe(active ? "private" : "checkout");
});

test.each(["staged", "committed", "working copy", "staged mirror"])("a Git directory with local history is not a committed fixture (%s)", async kind => {
	const { record, root, project } = await local();
	const { path } = owned(record);
	const store = join(path, "repositories", "live.git");
	const other = kind === "staged mirror" ? store : join(root, "working copy");
	await mkdir(dirname(store), { recursive: true });
	if (other === store) git(path, "clone", "--bare", project, store);
	else {
		if (kind !== "working copy") await writeFile(join(path, ".gitignore"), "objects/\n");
		git(path, "clone", "--separate-git-dir=" + store, project, other);
		git(other, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "only here", "--allow-empty");
	}
	const commit = git(other, "rev-parse", "HEAD");
	git(path, "add", "-A");
	const committed = kind === "committed" || kind === "working copy";
	if (committed) git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "add files");
	const { key } = (await mapped()).worktrees[0]!;
	const reason = (await cleanup([key], committed ? "prune" : "purge")).kept[0]?.reason;
	expect(reason).toContain(store);
	expect(reason).not.toContain(store + "/");
	expect(await remove(record.id)).toContain(path);
	expect(git(other, "rev-parse", "HEAD^{commit}")).toBe(commit);
});

test("deletion asks to keep detached commits before switching branches", async () => {
	const { record } = await local();
	const { path, branch } = owned(record);
	git(path, "switch", "--detach");
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "only here", "--allow-empty");
	const head = git(path, "rev-parse", "HEAD");
	await expect(remove(record.id)).rejects.toThrow("Keep any detached commits on a branch");
	git(path, "branch", "keep", head);
	git(path, "switch", branch);
	await remove(record.id);
	expect(git(record.project, "rev-parse", "keep")).toBe(head);
});

test("a renamed worktree branch can be renamed back before deleting the channel", async () => {
	const { record } = await local();
	const { path, branch } = owned(record);
	git(path, "branch", "-m", "renamed");
	await expect(remove(record.id)).rejects.toThrow(`rename it back to ${branch}`);
	git(path, "branch", "-m", branch);
	await remove(record.id);
	expect(existsSync(path)).toBe(false);
});

for (const ignored of [true, false]) test(`cleanup keeps a nested repository in a folder the project ${ignored ? "ignores" : "tracks"}`, async () => {
	const { record } = await local();
	const { path } = owned(record);
	const nested = join(path, "docs");
	await mkdir(nested);
	await writeFile(join(nested, "notes"), "local only");
	if (ignored) await writeFile(join(path, ".gitignore"), "docs/\n");
	git(path, "add", "-A");
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "parent");
	git(nested, "init", "-q");
	git(nested, "add", "notes");
	git(nested, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "nested");
	const tip = git(nested, "rev-parse", "HEAD");
	if (ignored) git(path, "update-ref", "refs/worktree/nested", "HEAD");
	else {
		git(path, "update-index", "--assume-unchanged", "README.md");
		await writeFile(join(path, "README.md"), "edited");
	}
	const { key } = (await mapped()).worktrees[0]!;
	expect((await cleanup([key], ignored ? "prune" : "purge")).kept[0]?.reason).toContain("nested repository");
	expect((await mapped()).worktrees.some(item => item.path === path)).toBe(true);
	expect(await remove(record.id)).toContain(path);
	expect(catalog.owns(record.id)).toBe(false);
	expect(git(nested, "rev-parse", "HEAD")).toBe(tip);
	if (ignored) expect(git(path, "rev-parse", "refs/worktree/nested")).toBe(git(path, "rev-parse", "HEAD"));
	else expect(await readFile(join(path, "README.md"), "utf8")).toBe("edited");
});

test.each(["--sparse-index", "--no-sparse-index"])("purge keeps a tracked edit outside a sparse checkout (%s)", async mode => {
	const { record } = await local();
	const { path, branch } = owned(record);
	await mkdir(join(path, "outside"));
	await writeFile(join(path, "outside", "note"), "original");
	await writeFile(join(path, "outside", "other"), "omitted");
	git(path, "add", "outside");
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "tracked");
	git(path, "sparse-checkout", "set", "--cone", mode, "inside");
	await mkdir(join(path, "outside"));
	await writeFile(join(path, "outside", "note"), "local edit");
	const { key } = (await mapped()).worktrees[0]!;
	const ref = `refs/neuve/snapshots/${branch}`;
	expect((await cleanup([key], "purge")).kept[0]?.reason).toContain("sparse checkout");
	expect(git(record.project, "for-each-ref", ref)).toBe("");
	expect(await readFile(join(path, "outside", "note"), "utf8")).toBe("local edit");
	await rm(join(path, "outside", "note"));
	await writeFile(join(path, "README.md"), "visible edit");
	expect((await cleanup([key], "purge")).removed).toBe(1);
	expect(git(record.project, "show", `${ref}:README.md`)).toBe("visible edit");
	expect(git(record.project, "show", `${ref}:outside/other`)).toBe("omitted");
});

test("purging a sparse worktree saves a deletion without deleting the omitted sibling", async () => {
	const { record } = await local();
	const { path, branch } = owned(record);
	await mkdir(join(path, "outside"));
	for (const file of ["a", "b"]) await writeFile(join(path, "outside", file), file);
	git(path, "add", "outside");
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "outside");
	git(path, "sparse-checkout", "set", "--cone", "--sparse-index", "inside");
	git(path, "update-index", "--no-skip-worktree", "--", "outside/a");
	expect(git(path, "status", "--porcelain")).toBe("D outside/a");
	const { key } = (await mapped()).worktrees[0]!;
	await utimes(join(path, "README.md"), 1, 1);
	const index = git(path, "rev-parse", "--path-format=absolute", "--git-path", "index");
	const before = await readFile(index);
	const ref = `refs/neuve/snapshots/${branch}`;
	git(record.project, "update-ref", ref, "HEAD");
	expect((await cleanup([key], "purge")).kept[0]?.reason).toContain(ref);
	expect(await readFile(index)).toEqual(before);
	git(record.project, "update-ref", "-d", ref);
	expect((await cleanup([key], "purge")).removed).toBe(1);
	expect(git(record.project, "ls-tree", "-r", "--name-only", ref, "--", "outside")).toBe("outside/b");
});

test.each(["plain", "sparse", "disabled"])("cleanup keeps a deletion hidden by a manual skip-worktree flag (%s)", async mode => {
	const { record } = await local();
	const { path } = owned(record);
	if (mode === "sparse") git(path, "sparse-checkout", "set", "--cone", "--sparse-index", "inside");
	if (mode === "disabled") {
		git(path, "sparse-checkout", "set", "--no-cone", "/other");
		git(path, "sparse-checkout", "disable");
	}
	git(path, "update-index", "--skip-worktree", "README.md");
	await rm(join(path, "README.md"));
	expect(git(path, "status", "--porcelain")).toBe("");
	const { key } = (await mapped()).worktrees[0]!;
	for (const action of ["prune", "purge"] as const) {
		const result = await cleanup([key], action);
		expect(result.removed).toBe(0);
		expect(result.kept[0]?.reason).toContain("skip-worktree");
	}
	git(path, "update-index", "--no-skip-worktree", "README.md");
	expect(git(path, "status", "--porcelain")).toBe("D README.md");
});

test.each(["active rules", "missing rules"])("cleanup of a sparse checkout (%s)", async mode => {
	const { record } = await local();
	const { path, branch } = owned(record);
	await mkdir(join(path, "outside"));
	await writeFile(join(path, "outside", "note"), "tracked");
	await writeFile(join(path, "outside", "gone"), "deleted");
	git(path, "add", "outside");
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "tracked");
	git(path, "sparse-checkout", "set", "--cone", "--sparse-index", "inside");
	expect(existsSync(join(path, "outside", "note"))).toBe(false);
	const { key } = (await mapped()).worktrees[0]!;
	if (mode === "active rules") {
		expect((await cleanup([key])).removed).toBe(1);
		return;
	}
	git(path, "update-index", "--skip-worktree", "README.md");
	await rm(join(path, "README.md"));
	git(path, "update-index", "--no-skip-worktree", "--", "outside/gone");
	await rm(git(path, "rev-parse", "--path-format=absolute", "--git-path", "info/sparse-checkout"));
	const result = await cleanup([key]);
	expect(result.removed).toBe(0);
	expect(result.kept[0]?.reason).toMatch(/skip-worktree.*then run git sparse-checkout disable.*other skipped files/i);
	await expect(remove(record.id)).rejects.toThrow("git sparse-checkout disable");
	git(path, "update-index", "--no-skip-worktree", "--", "README.md", "outside/gone");
	git(path, "sparse-checkout", "disable");
	expect(await readFile(join(path, "outside", "note"), "utf8")).toBe("tracked");
	expect(git(path, "diff", "--name-only")).toBe("README.md\noutside/gone");
	await remove(record.id);
	expect(catalog.owns(record.id)).toBe(false);
	expect(git(record.project, "ls-tree", "-r", "--name-only", `refs/neuve/snapshots/${branch}`, "--", "README.md", "outside")).toBe("outside/note");
});

for (const flag of ["skip-worktree", "assume-unchanged"]) test(`cleanup keeps tracked edits hidden by ${flag}`, async () => {
	const { record } = await local();
	const { path, branch } = owned(record);
	git(path, "update-index", `--${flag}`, "README.md");
	await writeFile(join(path, "README.md"), "local edit\n");
	expect(git(path, "status", "--porcelain")).toBe("");
	const { key } = (await mapped()).worktrees[0]!;
	for (const action of ["prune", "purge"] as const) {
		const result = await cleanup([key], action);
		expect(result.removed).toBe(0);
		expect(result.kept[0]?.reason).toContain(flag);
		expect(await readFile(join(path, "README.md"), "utf8")).toBe("local edit\n");
	}
	git(path, "update-index", `--no-${flag}`, "README.md");
	expect((await cleanup([key], "purge")).removed).toBe(1);
	expect(git(record.project, "show", `refs/neuve/snapshots/${branch}:README.md`)).toBe("local edit");
});

test.each([true, false])("purge keeps a file marked with git add -N (ignored %s)", async ignored => {
	const { record, project } = await local();
	const { path, branch } = owned(record);
	await writeFile(join(path, "draft"), "pending");
	git(path, "add", "-N", "draft");
	if (ignored) await writeFile(join(path, ".gitignore"), "draft\n");
	const { key } = (await mapped()).worktrees[0]!;
	const result = await cleanup([key], "purge");
	if (ignored) {
		expect(result.kept[0]?.reason).toMatch(/draft.*git add -N.*Commit.*ignore rule/);
		expect(await readFile(join(path, "draft"), "utf8")).toBe("pending");
	} else {
		expect(result.removed).toBe(1);
		expect(git(project, "show", `refs/neuve/snapshots/${branch}:draft`)).toBe("pending");
	}
});

test("purge preserves a staged addition when a new ignore rule hides it", async () => {
	const { record, project } = await local();
	const { path, branch } = owned(record);
	await writeFile(join(path, "draft"), "staged");
	git(path, "add", "draft");
	await writeFile(join(path, ".gitignore"), "draft\n");
	const { key } = (await mapped()).worktrees[0]!;
	expect((await cleanup([key], "purge")).kept[0]?.reason).toMatch(/staged changes.*commit.*unstag/i);
	expect(git(path, "show", ":draft")).toBe("staged");
	expect(git(project, "for-each-ref", `refs/neuve/snapshots/${branch}`)).toBe("");
});

test.each(["path", "alias"])("cleanup keeps a worktree used as another channel’s project via its %s", async mode => {
	const { root, record } = await local();
	const { path } = owned(record);
	const { key } = (await mapped()).worktrees[0]!;
	const claim = mode === "path" ? path : join(root, "alias");
	if (claim !== path) await symlink(path, claim);
	const other = catalog.create(claim, undefined, "another");
	expect((await mapped()).worktrees.find(item => item.path === path)?.state).toBe("external");
	expect((await cleanup([key])).removed).toBe(0);
	await archive(record.id, true);
	expect(git(catalog.read(other.id).project, "rev-parse", "--show-toplevel")).toBe(path);
});

test("a hidden channel's supplied worktree stays protected without exposing the channel", async () => {
	const { home, project, record } = await local();
	const { path, branch } = owned(record);
	const { key } = (await mapped()).worktrees[0]!;
	catalog.bind({ home, user: "another", local: true });
	await assign(catalog.create(project, undefined, "hidden"), { name: "work", path });
	catalog.bind({ home, user: "owner", local: true });
	const { worktrees } = await mapped();
	expect(worktrees.map(row => row.channel)).toEqual([record.name]);
	expect(worktrees[0]?.state).toBe("external");
	expect((await cleanup([key])).removed).toBe(0);
	await archive(record.id, true);
	expect(git(path, "branch", "--show-current")).toBe(branch);
});

test("a clean checkout never adopts an ambiguous draft from a deleted channel on prune", async () => {
	const { project, record } = await local();
	const { path, branch } = owned(record);
	const ref = `refs/neuve/snapshots/${branch}`;
	const saved = git(path, "-c", "user.name=Neuve", "-c", "user.email=neuve@localhost", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", `Snapshot of ${branch} before its lane was removed`);
	git(project, "update-ref", ref, saved);
	const { key } = (await mapped()).worktrees[0]!;
	expect((await cleanup([key])).kept[0]?.reason).toContain(ref);
	expect(git(path, "rev-parse", ref)).toBe(saved);
	git(path, "-c", "user.name=Neuve", "-c", "user.email=neuve@localhost", "commit", "-q", "--allow-empty", "-m", "New work");
	await remove(record.id);
	expect(existsSync(path)).toBe(false);
	expect(git(project, "rev-parse", ref)).toBe(saved);
});

test("an interrupted Git removal can leave a registered worktree without its edited file", async () => {
	const { project, record } = await local();
	const { path, branch } = owned(record);
	await writeFile(join(path, "README.md"), "edited");
	const { key } = (await mapped()).worktrees[0]!;
	const run = projects.git;
	const remove = spyOn(projects, "git").mockImplementation(async (dir, args, ...rest) => {
		if (args[0] !== "worktree" || args[1] !== "remove") return run(dir, args, ...rest);
		await rm(join(path, "README.md"));
		return { status: 1, stderr: "interrupted", stdout: "" };
	});
	try {
		const result = await cleanup([key], "purge");
		expect(result.kept[0]?.reason).toContain("saved in Git");
		expect(git(path, "rev-parse", "--show-toplevel")).toBe(path);
		expect(existsSync(join(path, "README.md"))).toBe(false);
		expect(git(project, "show", `refs/neuve/snapshots/${branch}:README.md`)).toBe("edited");
	} finally { remove.mockRestore(); }
});

test.skipIf(process.getuid?.() === 0)("a purge that only partly removes the worktree keeps its draft in Git", async () => {
	const { record, project } = await local();
	const { path, branch } = owned(record);
	await writeFile(join(path, "a-draft"), "unsaved");
	const cache = join(path, "zz-cache");
	await mkdir(cache);
	await writeFile(join(cache, "read-only"), "ignored");
	await writeFile(join(path, ".gitignore"), "zz-cache/\n");
	const { key } = (await mapped()).worktrees[0]!;
	await chmod(cache, 0o500);
	try {
		const result = await cleanup([key], "purge");
		expect(existsSync(join(cache, "read-only"))).toBe(true);
		expect(git(project, "worktree", "list", "--porcelain")).not.toContain(path);
		expect(git(project, "show", `refs/neuve/snapshots/${branch}:a-draft`)).toBe("unsaved");
		expect(result.kept[0]?.reason).toContain("saved in Git");
		expect(result.kept[0]?.reason).toContain("remaining folder");
	} finally {
		if (existsSync(cache)) await chmod(cache, 0o700);
	}
});

test.each(["live", "unreadable"])("an occupied worktree survives cleanup, plan merge, archive and deletion (%s record)", async kind => {
	const { record, project, root } = await local();
	const { path, branch } = owned(record);
	const selected = (await mapped()).worktrees[0]!;
	git(project, "merge", "--ff-only", branch);
	const scratch = await mkdtemp(join(root, "workspace-"));
	const marker = join(scratch, ".neuve-lane-workspace.json");
	await workspaces.writeLaneWorkspace({ version: 1, scratch, lane: path, keeper: { pid: 49102, start: "start", host: "fixture" }, ready: true });
	await writeFile(join(scratch, "profile.json"), JSON.stringify({ sourceCheckout: path, isolatedProject: true }), { mode: 0o600 });
	if (kind === "unreadable") await writeFile(marker, "{");
	const other = owned(catalog.create(project, undefined, "later"));
	const list = workspaces.workspaceLanes;
	const active = spyOn(workspaces, "workspaceLanes").mockImplementation(() => list(root));
	try {
		const inventory = await mapped();
		expect(inventory.worktrees.find(tree => tree.path === path)?.state).toBe("busy");
		expect(inventory.worktrees.find(tree => tree.path === other.path)?.state).toBe("ready");
		expect((await cleanup([selected.key], "purge")).removed).toBe(0);
		expect((await pruneMerged(scratchEnv(project, root), path, branch, new Set())).status).toBe(1);
		const archived = await archive(record.id, true, async () => { throw new Error("still running"); });
		expect(archived.kept).toContain("validation workspace");
		await expect(remove(record.id)).rejects.toThrow("validation workspace");
		expect(existsSync(path)).toBe(true);
		expect(archived.kept).toContain(scratch);
		await rm(marker);
		expect(await remove(record.id)).toBeUndefined();
		expect(existsSync(path)).toBe(false);
	} finally { active.mockRestore(); }
});

test("changed, busy, replaced and locked worktrees survive cleanup even after being selected", async () => {
	const { record, project } = await local();
	const { path, branch } = owned(record);
	const initial = (await mapped()).worktrees[0]!;
	expect(catalog.lock(record.id)).toBe(true);
	try {
		expect((await mapped()).worktrees[0]?.state).toBe("busy");
		expect((await cleanup([initial.key])).removed).toBe(0);
	} finally { catalog.unlock(record.id); }
	git(project, "worktree", "lock", path);
	expect((await mapped()).worktrees[0]?.state).toBe("locked");
	expect((await cleanup([initial.key], "purge")).removed).toBe(0);
	git(project, "worktree", "unlock", path);
	git(path, "switch", "-c", "another");
	expect((await mapped()).worktrees[0]?.state).toBe("changed");
	git(project, "worktree", "remove", path);
	git(project, "worktree", "add", path, branch);
	await expect(cleanup([initial.key], "purge")).rejects.toThrow("changed");
	expect(existsSync(path)).toBe(true);
	const fresh = (await mapped()).worktrees[0]!;
	const link = join(path, ".git");
	const pointer = await readFile(link, "utf8");
	try {
		await writeFile(link, `gitdir: ${join(project, ".git")}\n`);
		await expect(cleanup([fresh.key], "purge")).rejects.toThrow("changed");
		const swapped = (await mapped()).worktrees[0]!;
		expect((await cleanup([swapped.key], "purge")).removed).toBe(0);
		expect(existsSync(path)).toBe(true);
	} finally { await writeFile(link, pointer); }
});

test("lane preferences choose new worktree locations and branch namespaces without moving old lanes", async () => {
	const { record, root, lanes, project, home } = await local();
	const oldPath = join(lanes, record.id, "work");
	expect(owned(record, "work").path).toBe(oldPath);
	const old = catalog.read(record.id);
	expect(old.lanes).toBe(lanes);
	delete old.lanes;
	catalog.write(old);
	const custom = join(root, "custom");
	await mkdir(custom);
	await expect(setLanePreferences({ lanesFolder: home })).rejects.toThrow("separate from the host's state folder");
	await expect(setLanePreferences({ lanesFolder: root })).rejects.toThrow("separate from the host's state folder");
	await expect(setLanePreferences({ lanesFolder: project })).rejects.toThrow("outside Git checkouts");
	await expect(setLanePreferences({ lanesFolder: "relative" })).rejects.toThrow("Enter a full folder path");
	await expect(setLanePreferences({ lanesFolder: join(custom, "missing") })).rejects.toThrow("Choose an existing directory");
	await setLanePreferences({ lanesFolder: custom, branchPrefix: "Agent_ops.1" });
	await expect(setLanePreferences({ branchPrefix: "bad/prefix" })).rejects.toThrow("Enter a valid Git branch prefix");
	await expect(setLanePreferences({ branchPrefix: "bad..prefix" })).rejects.toThrow("Enter a valid Git branch prefix");
	const next = catalog.create(project, undefined, "fresh");
	const path = join(custom, next.id, "work");
	expect(owned(next, "work").path).toBe(path);
	expect(next.prefix).toBe("Agent_ops.1/fresh");
	const self = catalog.channelSelf(next);
	expect(self.name).toBe("fresh");
	expect(isAuthor(`agent@${self.name}`)).toBe(true);
	expect(git(path, "branch", "--show-current")).toBe("Agent_ops.1/fresh/work");
	git(project, "branch", "Agent_ops.1/release/old-work");
	expect(catalog.create(project, undefined, "release").prefix).toBe("Agent_ops.1/release-2");
	const worktrees = () => git(project, "worktree", "list", "--porcelain");
	expect(worktrees()).toContain(`worktree ${oldPath}`);
	await remove(old.id);
	expect(existsSync(oldPath)).toBe(false);
	expect(worktrees()).not.toContain(`worktree ${oldPath}`);
	expect(worktrees()).toContain(`worktree ${path}`);

	await setLanePreferences({ branchPrefix: "blocked" });
	git(project, "branch", "blocked");
	expect(() => catalog.create(project, undefined, "blocked-channel"))
		.toThrow('The project already has a branch named like that branch prefix. Choose a different branch prefix for new channels in Settings.');
	await setLanePreferences({ lanesFolder: "", branchPrefix: "" });
	const cleared = catalog.create(project, undefined, "cleared");
	expect(owned(cleared, "work").path).toBe(join(lanes, cleared.id, "work"));
	expect(git(join(lanes, cleared.id, "work"), "branch", "--show-current")).toBe("neuve/cleared/work");
	await remove(next.id);
	expect(existsSync(path)).toBe(false);
});

test("a saved host draft reserves its prefix even after a plan-shaped branch is removed", async () => {
	const { project } = await local();
	git(project, "update-ref", "refs/neuve/host-snapshots/neuve/fresh/build-notes", "HEAD");
	expect(catalog.create(project, undefined, "fresh").prefix).toBe("neuve/fresh-2");
});

test("a branch prefix cannot reuse an existing channel's branch namespace", async () => {
	const { record, project } = await local();
	const refusal = "That branch prefix is already used by another channel. Choose a different branch prefix.";
	// A channel from before the default prefix keeps its one-part namespace.
	catalog.write({ ...catalog.read(record.id), prefix: "cleanup" });
	catalog.claim(record.id, "renamed", true);
	await expect(setLanePreferences({ branchPrefix: "cleanup" })).rejects.toThrow(refusal);
	expect(lanePreferences().branchPrefix).toBe("neuve");
	saveLanePreferences({ branchPrefix: "cleanup" });
	expect(() => catalog.create(project, undefined, "fresh")).toThrow('That branch prefix is already another channel\'s. Choose a different branch prefix for new channels in Settings.');
	// The default the person never chose is refused the same way, with the same way out.
	saveLanePreferences({ branchPrefix: "" });
	catalog.write({ ...catalog.read(record.id), prefix: "neuve" });
	expect(() => catalog.create(project, undefined, "another")).toThrow('That branch prefix is already another channel\'s. Choose a different branch prefix for new channels in Settings.');
});

test("a lanes folder inside the project is refused, whichever path names the project", async () => {
	const { root, project } = await local();
	const inner = join(project, "lanes");
	await mkdir(inner);
	saveLanePreferences({ lanesFolder: inner });
	const linked = join(root, "linked");
	await symlink(project, linked);
	for (const path of [project, linked])
		expect(() => catalog.create(path, undefined, "inside")).toThrow("Choose a lanes folder outside the project checkout");
});

test("after the branch prefix changes, a new channel avoids both segments of other channels' prefixes", async () => {
	const { project } = await local();
	await setLanePreferences({ branchPrefix: "vt" });
	const prefixed = catalog.create(project, undefined, "foo");
	catalog.claim(prefixed.id, "bar", true);
	await setLanePreferences({ branchPrefix: "" });
	expect(() => catalog.create(project, undefined, "foo")).toThrow("A channel named foo already exists");
	expect(() => catalog.create(project, undefined, "vt")).toThrow("A channel named vt already exists");
});

test("a prefixed channel avoids existing channel names and the last segments of their prefixes", async () => {
	const { record, project } = await local();
	catalog.claim(record.id, "release-2", true);
	await setLanePreferences({ branchPrefix: "old" });
	const previous = catalog.create(project, undefined, "release-3");
	catalog.claim(previous.id, "renamed", true);
	await setLanePreferences({ branchPrefix: "new" });
	git(project, "branch", "new/release/work");
	expect(catalog.create(project, undefined, "release").prefix).toBe("new/release-4");
});

test("archive removes every lane the host made, saving a draft first, and retains refs/history and repeats safely", async () => {
	const { record } = await local();
	const lane = owned(record);
	const started = join(catalog.paths(record.id).lanes, "build-example");
	git(record.project, "worktree", "add", "-b", `${record.prefix}/build-example`, started, "HEAD");
	await writeFile(join(started, "draft.txt"), "agent's draft");
	await writeFile(join(catalog.paths(record.id).base, "history-proof.txt"), "retained history");
	await archive(record.id, true);
	expect(existsSync(lane.path)).toBe(false);
	expect(git(record.project, "worktree", "list", "--porcelain")).not.toContain(catalog.paths(record.id).lanes);
	expect(git(record.project, "rev-parse", `refs/heads/${lane.branch}`)).toBe(lane.base);
	expect(existsSync(started)).toBe(false);
	expect(git(record.project, "show", `refs/neuve/snapshots/${record.prefix}/build-example:draft.txt`)).toBe("agent's draft");
	expect(await readFile(join(catalog.paths(record.id).base, "history-proof.txt"), "utf8")).toBe("retained history");
	expect((await archive(record.id, true)).archived).toBe(true);
	expect((await archive(record.id, false)).chatLanes).toEqual(catalog.read(record.id).chatLanes);
});

// Review, the move to a cloud workspace and archive read a lane whose nested repositories an agent
// can configure; none of them may run those repositories' settings on the host.
test("review, compute and archive never run a nested repository's settings", async () => {
	const { record, root } = await local();
	const name = `chat-${ROOT_CONVERSATION_ID}`;
	const lane = owned(record, name);
	const { ran } = await plantNested(lane.path, root);
	const head = git(lane.path, "rev-parse", "HEAD");
	const review = () => nativeHandoff(record.id, { kind: "lane" }, {
		chat: ROOT_CONVERSATION_ID,
		lane: { name, path: lane.path, base: lane.base },
		items: [],
	});
	const refused = await review().catch((error: Error) => error.message);
	await rm(join(lane.path, "loose"), { recursive: true });
	const reviewed = await review().catch((error: Error) => error.message);

	const cloud = join(catalog.paths(record.id).lanes, "cloud");
	git(record.project, "worktree", "add", "-qb", `${record.prefix}/cloud`, cloud, lane.base);
	git(record.project, "remote", "add", "origin", record.project);
	git(lane.path, "push", "-u", "origin", lane.branch);
	git(cloud, "push", "-u", "origin", `${record.prefix}/cloud`);
	await mkdir(join(root, "cloud"));
	const cloudPlant = await plantNested(cloud, join(root, "cloud"));
	await rm(join(cloud, "loose"), { recursive: true });
	const moving = await compute.unready(record);
	const archived = (await archive(record.id, true)).archived;

	expect(await ran() + await cloudPlant.ran()).toBe("");
	// The untracked nested repository counts once, as work only on disk; the submodule's own edits don't.
	expect(refused).toContain("1 uncommitted or untracked path");
	expect(reviewed).toMatchObject({ head, base: lane.base, cwd: lane.path });
	expect(moving).toEqual([]);
	expect(archived).toBe(true);
});

test("a cloud move reports an unpushed work lane in the channel's lanes folder", async () => {
	const { record, project, root } = await local();
	const origin = join(root, "origin.git");
	git(root, "init", "--bare", origin);
	git(project, "remote", "add", "origin", origin);
	const name = "release-fix";
	const branch = `${record.prefix}/${name}`;
	const path = join(catalog.paths(record.id).lanes, name);
	git(project, "worktree", "add", "-b", branch, path, "HEAD");
	git(path, "push", "-u", "origin", branch);
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "lane work");

	expect(await compute.unready(record)).toEqual([{ name, path, branch, problem: "not pushed" }]);
});

test("a project cannot be opened inside the lanes folder saved in Settings", async () => {
	const { root } = await local();
	const custom = join(root, "custom");
	await mkdir(custom);
	expect(() => validatePath(join(custom, "project"))).not.toThrow();
	await setLanePreferences({ lanesFolder: custom });
	expect(() => validatePath(join(custom, "project"))).toThrow("A project cannot be opened inside the host's state or lane directories.");
});

test("a cloud move and a review count the worktree a channel was given, wherever it lives", async () => {
	const { record, project, root } = await local();
	const origin = join(root, "origin.git");
	git(root, "init", "--bare", origin);
	git(project, "remote", "add", "origin", origin);
	const name = "given", branch = "person/given-work", path = join(root, "given");
	git(project, "worktree", "add", "-b", branch, path, "HEAD");
	const given = await assign(record, { name, path });
	await writeFile(join(path, "given.txt"), "given work\n");
	git(path, "add", "given.txt");
	git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "given work");
	expect(await compute.unready(given)).toEqual([{ name, path: given.lane!.path, branch, problem: "not pushed" }]);
	git(path, "push", "-u", "origin", branch);
	expect(await compute.unready(given)).toEqual([]);
	const snapshot = (lanePath: string) => ({ chat: ROOT_CONVERSATION_ID, lane: { name, path: lanePath, base: git(project, "rev-parse", "HEAD") }, items: [] });
	expect(await nativeHandoff(record.id, { kind: "lane" }, snapshot(path))).toMatchObject({ cwd: given.lane!.path, branch });
	// A branch review asked for in the lane, naming no comparison base, reviews the lane, and is admitted as such.
	const asked = await nativeHandoff(record.id, { kind: "project-branch" }, snapshot(path));
	expect(asked).toMatchObject({ cwd: given.lane!.path, branch, lane: name, head: git(path, "rev-parse", "HEAD") });
	await validateNative(record.id, { requestId: "01M9AA8XXW000DC7RWGWQ9EWJ4", target: { kind: "project-branch" as const }, handoff: asked, config: {} }, true);
	// One that names a comparison base, or has another branch to review, reviews the project's branch, where the lane's commit is not.
	await expect(nativeHandoff(record.id, { kind: "project-branch", against: "HEAD" }, snapshot(path))).rejects.toThrow("The selected range has no commits to review");
	const named = await nativeHandoff(record.id, { kind: "project-branch" }, { ...snapshot(path), sourceBranch: branch });
	expect(named).toMatchObject({ cwd: project, sourceBranch: branch });
	expect(named.lane).toBeUndefined();
	const other = join(root, "other");
	git(project, "worktree", "add", "-b", "person/other", other, "HEAD");
	await expect(nativeHandoff(record.id, { kind: "lane" }, snapshot(other))).rejects.toThrow("The lane path does not belong to this channel");
	// With isolates, the lane's work is in the agent's isolate; the host reviews what reached the
	// project at the chat's refs, and refuses while its working tree holds uncommitted work.
	catalog.write({ ...catalog.read(record.id), isolated: true });
	try {
		const buildName = "build-x";
		const place = join(catalog.paths(record.id).lanes!, buildName);
		const buildBranch = `${record.prefix}/${buildName}`;
		git(project, "branch", buildBranch);
		const isolatedSnapshot = { ...snapshot(place), lane: { ...snapshot(place).lane, name: buildName } };
		const refs = chatRefs(record.id, ROOT_CONVERSATION_ID, place);
		await expect(nativeHandoff(record.id, { kind: "lane" }, isolatedSnapshot)).rejects.toThrow("None of this chat's commits has reached the host yet");
		const head = git(path, "rev-parse", "HEAD");
		git(project, "update-ref", refs.head, head);
		await expect(nativeHandoff(record.id, { kind: "lane" }, isolatedSnapshot)).rejects.toThrow("This chat's working tree has not reached the host since its last commit");
		const tree = git(path, "rev-parse", "HEAD^{tree}");
		git(project, "update-ref", refs.work, git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", tree, "-p", head, "-m", "work"));
		expect(await nativeHandoff(record.id, { kind: "lane" }, isolatedSnapshot)).toMatchObject({ cwd: project, head, lane: buildName, branch: buildBranch, headRef: refs.head });
		// So does a branch review asked for in the lane, from the commits that reached the project.
		const arrived = await nativeHandoff(record.id, { kind: "project-branch" }, isolatedSnapshot);
		expect(arrived).toMatchObject({ cwd: project, head, lane: buildName, branch: buildBranch, headRef: refs.head });
		const own = { requestId: "01M9AA8XXW000DC7RWGWQ9EWJ4", target: { kind: "project-branch" as const }, handoff: arrived, config: {} };
		await validateNative(record.id, own, true);
		for (const change of [{ branch }, { headRef: chatRefs(record.id, ROOT_CONVERSATION_ID, path).head }]) {
			await expect(validateNative(record.id, { ...own, handoff: { ...arrived, ...change } }, false)).rejects.toThrow("does not match its lane");
		}
		await writeFile(join(path, "new.txt"), "uncommitted\n");
		git(path, "add", "new.txt");
		git(project, "update-ref", refs.work, git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", git(path, "write-tree"), "-p", head, "-m", "work"));
		await expect(nativeHandoff(record.id, { kind: "lane" }, isolatedSnapshot)).rejects.toThrow("The review source has 1 uncommitted or untracked path");
		// A plan's reviewer reviewing another lane's branch is refused at admission once its own work is uncommitted.
		const clean = git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", tree, "-p", head, "-m", "work");
		const dirty = git(project, "rev-parse", refs.work);
		git(project, "update-ref", refs.work, clean);
		const handoff = await nativeHandoff(record.id, { kind: "lane" }, { ...isolatedSnapshot, sourceBranch: branch });
		const prepared = { requestId: "01M9AA8XXW000DC7RWGWQ9EWJ4", target: { kind: "lane" as const }, handoff, config: {} };
		await validateNative(record.id, prepared, true);
		git(project, "update-ref", refs.work, dirty);
		await expect(validateNative(record.id, prepared, true)).rejects.toThrow("The review source has uncommitted or untracked paths");
	} finally {
		catalog.write({ ...catalog.read(record.id), isolated: undefined });
	}
});

test("a hosted workspace requires isolates and refuses to convert a channel to host folders", async () => {
	const { home, project, record } = await local();
	const hosted = { ...config, hosted: true };
	expect(() => configure(hosted)).toThrow("isolates");
	const isolates = join(home, "isolates");
	await mkdir(isolates);
	expect(() => configure({ ...config, isolates, guestRuntime: "kvm" })).toThrow("hosted Linux");
	expect(() => configure({ ...hosted, isolates, guestRuntime: "native" })).toThrow();
	const select = () => configure({ ...hosted, isolates, guestRuntime: "kvm" });
	if (process.platform === "linux") expect(select().guestRuntime).toBe("kvm");
	else expect(select).toThrow("hosted Linux");
	configure({ ...hosted, isolates });
	expect(JSON.parse(process.env[CONFIG_VARIABLE]!)).toMatchObject({ hosted: true, isolates });
	const created = catalog.create(project, undefined, "hosted");
	expect(created.isolated).toBe(true);
	await expect(leaveIsolates(created.id)).rejects.toThrow("host folders");
	expect(catalog.read(created.id)).toEqual(created);

	// A restored channel that ran in host folders must stay untouched.
	await expect(Connection.open(record.id)).rejects.toThrow("isolated");
	await expect(archive(record.id, true)).rejects.toThrow("isolated");
	await expect(remove(record.id)).rejects.toThrow("isolated");
	expect(catalog.read(record.id)).toEqual(record);
	expect(existsSync(catalog.paths(record.id).log)).toBe(false);
});

test("a hosted workspace cannot resume or serve legacy compute and workspace links", async () => {
	const { home, record } = await local();
	const isolates = join(home, "isolates");
	await mkdir(isolates);
	configure({ ...config, hosted: true, isolates });
	const hosted = "https://legacy.example.invalid";
	await expect(Connection.hosted(hosted, record.id)).rejects.toThrow("delegate");
	for (const saved of [{ hosted }, { compute: true }, { moving: { to: hosted } }] as const) {
		const stale = { ...record, isolated: true, busy: true, ...saved } as const;
		catalog.write(stale);
		try {
			workspace.sync();
			await expect(Connection.open(record.id)).rejects.toThrow("isolated");
			expect(catalog.read(record.id)).toEqual(stale);
		} finally {
			await workspace.close();
		}
	}
});

test("a hosted workspace cannot transfer a snapshot or control a stale cloud workspace", async () => {
	const { home, project } = await local();
	const hosted = "https://legacy.example.invalid";
	saveCompute({ enabled: true, url: hosted });
	expect(compute.computeSettings()).toEqual({ enabled: true, url: hosted });
	const isolates = join(home, "isolates");
	await mkdir(isolates);
	configure({ ...config, hosted: true, isolates });
	const record = catalog.create(project, undefined, "hosted");
	const stale = catalog.save({ ...catalog.draft(project, undefined, "old", hosted), compute: true, stopped: true });
	const before = catalog.list();
	const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected service request"));
	try {
		expect(compute.computeSettings()).toEqual({ enabled: false, url: null });
		expect(await targets(stale.id, "service")).toEqual([]);
		await expect(move(record.id, "compute", record.owner)).rejects.toThrow("cannot delegate");
		await expect(move(stale.id, "local", stale.owner)).rejects.toThrow("cannot delegate");
		await expect(compute.create(project, undefined, "other")).rejects.toThrow("cannot delegate");
		await expect(compute.start(stale.id, () => {})).rejects.toThrow("cannot delegate");
		await expect(compute.stop(stale.id)).rejects.toThrow("cannot delegate");
		await expect(compute.frozen(stale.id)).rejects.toThrow("cannot delegate");
		expect(fetch).not.toHaveBeenCalled();
		expect(catalog.list()).toEqual(before);
		expect(existsSync(catalog.paths(record.id).storage)).toBe(false);
	} finally {
		fetch.mockRestore();
	}
});

for (const isolated of [false, true]) test(`a hosted worker refuses ${isolated ? "failed VM recovery" : "a nonisolated channel"} before opening its store`, async () => {
	const { home, record } = await local();
	const isolates = join(home, "isolates");
	await mkdir(isolates);
	// No command in this worker may reach the machine's real container service.
	const bin = join(home, "bin");
	await mkdir(bin);
	for (const name of ["container", "docker"]) await writeFile(join(bin, name), "#!/bin/sh\necho 'VM service unavailable' >&2\nexit 1\n", { mode: 0o700 });
	configure({ ...config, hosted: true, isolates, environment: { PATH: bin } });
	const saved = isolated ? { ...record, isolated: true as const, busy: true } : record;
	catalog.write(saved);
	const worker = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "worker.ts"), record.id], {
		env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ACE_HOME: home, [CONFIG_VARIABLE]: process.env[CONFIG_VARIABLE] },
		timeout: 10_000,
	});
	expect(worker.exitCode, worker.stderr.toString()).toBe(1);
	const log = await readFile(join(home, "logs", `channel-${record.id}.jsonl`), "utf8");
	if (isolated) {
		expect(log).toContain("isolate.recover.failed");
		expect(log).toContain("VM service unavailable");
	} else {
		expect(log).toContain("worker.refused");
		expect(log).not.toContain("worker.start");
	}
	const paths = catalog.paths(record.id);
	for (const path of [paths.storage, paths.socket, paths.pid]) expect(existsSync(path)).toBe(false);
	expect(catalog.read(record.id)).toEqual(isolated ? { ...saved, busy: false } : saved);
});

test("a hosted worker serves the channel but cannot read the host's checkout when a guest fails", async () => {
	const { home, project } = await local();
	const isolates = join(home, "isolates");
	await mkdir(isolates);
	// Recovery succeeds, then the runtime fails on inspection of the requested chat.
	await writeFile(join(isolates, "docker"), '#!/bin/sh\n[ "$2" = ps ] && exit 0\nexit 1\n', { mode: 0o700 });
	await writeFile(join(isolates, "container"), '#!/bin/sh\n[ "$1" = list ] && echo "[]" && exit 0\nexit 1\n', { mode: 0o700 });
	configure({ ...config, hosted: true, isolates,
		worker: [process.execPath, "--no-env-file", join(import.meta.dir, "worker.ts")],
		environment: { HOME: home, PATH: `${isolates}:${process.env.PATH}` },
	});
	const { id } = catalog.create(project, undefined, "hosted");
	const connection = await Connection.open(id);
	try {
		expect((await connection.request<ChannelInfo>({ op: "info" })).isolated).toBe(true);
		await expect(connection.request({ op: "chat-file", chat: ROOT_CONVERSATION_ID, path: join(project, "README.md") })).rejects.toThrow("isolate could not start");
		expect(await readFile(join(home, "logs", `channel-${id}.jsonl`), "utf8")).toContain("isolate.unavailable");
		await expect(terminals.open({ channel: id, cols: 80, rows: 24 })).rejects.toThrow("Host terminals are unavailable");
		expect(await terminals.list(id)).toEqual([]);
		expect(catalog.read(id).isolated).toBe(true);
	} finally {
		terminals.closeChannel(id);
		await connection.request({ op: "kill", author: "owner" });
		await connection.closed;
	}
});

for (const hosted of [true, false]) test(`a ${hosted ? "hosted" : "personal"} worker offers only its own tools, skills and message destinations`, async () => {
	const { home, project } = await local();
	const isolates = join(home, "isolates"), skills = join(home, "skills"), personal = join(home, ".agents", "skills");
	for (const dir of [isolates, skills, personal]) await mkdir(dir, { recursive: true });
	const script = join(home, "steps"), offered = join(home, "tools");
	if (hosted) expect(() => configure({ ...config, hosted, isolates, skills: personal })).toThrow("bundled skills");
	configure({ ...config, hosted, isolates, skills,
		worker: [process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "fixtures/isolated-tools.ts"), join(import.meta.dir, "worker.ts")],
		environment: { HOME: home, PATH: process.env.PATH!, NEUVE_TEST_SCRIPT: script, NEUVE_TEST_OFFERED_TOOLS: offered },
	});
	const source = catalog.create(project, undefined, "source");
	const target = catalog.create(project, undefined, "target");
	await writeFile(script, JSON.stringify([
		{ tool: "message", id: "send", args: { channel: target.id, text: "Fixture", invoke: false } },
		{ text: "Done" },
	]));
	await writeFile(`${script}.cursor`, "0");
	const connection = await Connection.open(source.id);
	try {
		await connection.request({ op: "desktop", author: "owner", enabled: true });
		const { submission } = await connection.request<{ submission: number }>({ op: "ask", author: "owner", text: "Check access" });
		expect(await connection.request({ op: "wait", submission })).toBe("done");
		const { tools, results } = JSON.parse(await readFile(offered, "utf8"));
		for (const tool of ["read", "write", "bash"]) expect(tools).toContain(tool);
		expect(tools).not.toContain("manage_storage");
		for (const tool of ["desktop_inspect", "browser_tabs", "tabs", "neuve_review_branch"]) expect(tools.includes(tool)).toBe(!hosted);
		expect(existsSync(join(home, "plugin-started"))).toBe(!hosted);
		expect(results).toContainEqual({ name: "message", failed: hosted });
		expect(existsSync(catalog.paths(target.id).storage)).toBe(!hosted);
		const mounts = JSON.parse(await readFile(join(isolates, "mounts.json"), "utf8"));
		expect(mounts).toEqual([
			...(hosted ? [] : [{ source: personal, target: "/root/.agents/skills" }]),
			{ source: skills, target: skills },
		]);
	} finally {
		connection.close();
		await Promise.all([kill(source.id), kill(target.id)]);
	}
});

// Why: a channel made with the container keeps working once it is gone, so its chats' work has to reach the Mac's folders.
test("a channel made with Apple's container carries on in the Mac's folders once the container is gone, from where its chats' work reached", async () => {
	const { home, project } = await local();
	expect(catalog.create(project, undefined, "folders").isolated).toBeUndefined();
	Object.assign(config, { isolates: join(home, "isolates") });
	let record: catalog.Listing;
	try {
		record = catalog.create(project, undefined, "isolated");
	} finally {
		Reflect.deleteProperty(config, "isolates");
	}
	expect(record.isolated).toBe(true);
	const lane = owned(record);
	const kept = owned(record, "chat-2");
	// What the chats' clones sent: a commit, and the working tree on it.
	const commit = (folder: string, file: string, text: string) => {
		writeFileSync(join(folder, file), text);
		git(folder, "add", file);
		git(folder, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", file);
		const id = git(folder, "rev-parse", "HEAD");
		git(folder, "reset", "-q", "--hard", "HEAD~1");
		return id;
	};
	const refs = chatRefs(record.id, ROOT_CONVERSATION_ID, lane.path);
	git(record.project, "update-ref", refs.head, commit(lane.path, "done.txt", "committed\n"));
	git(lane.path, "checkout", "-q", refs.head);
	git(record.project, "update-ref", refs.work, commit(lane.path, "draft.txt", "uncommitted\n"));
	git(lane.path, "checkout", "-q", lane.branch);
	// The host's lists of the folders each chat's isolate cloned.
	const clones = join(home, "isolates", "clones");
	await mkdir(clones, { recursive: true });
	const listed = (chat: number, ...folders: string[]) => writeFile(join(clones, `neuve-${new Bun.CryptoHasher("sha256").update(record.id).digest("hex").slice(0, 12)}-${chat}`), folders.map(folder => `${folder}\0`).join(""));
	await listed(ROOT_CONVERSATION_ID, lane.path, record.project);
	git(record.project, "update-ref", chatRefs(record.id, ROOT_CONVERSATION_ID, record.project).head, "HEAD");
	await listed(2, kept.path);
	const other = chatRefs(record.id, 2, kept.path);
	git(record.project, "update-ref", other.head, commit(kept.path, "done.txt", "committed\n"));
	// The person's own untracked file, hidden from a plain status.
	await writeFile(join(kept.path, "mine.txt"), "the person's own\n");
	git(record.project, "config", "status.showUntrackedFiles", "no");
	// A plan's lane, only a branch while isolated, whose working tree was last sent before its last commit.
	const plan = join(catalog.paths(record).lanes, "build-x");
	const planBranch = `${record.prefix}/build-x`;
	git(record.project, "branch", planBranch, "HEAD");
	git(record.project, "worktree", "add", "-q", plan, planBranch);
	const planRefs = chatRefs(record.id, 3, plan);
	const stale = commit(plan, "old.txt", "sent before the commit\n");
	git(record.project, "update-ref", planRefs.work, stale);
	git(record.project, "update-ref", planRefs.head, commit(plan, "landed.txt", "committed\n"));
	git(record.project, "worktree", "remove", plan);
	await listed(3, plan);
	// A lane already ahead of what its chat sent, and a clone that never sent anything.
	const ahead = owned(record, "chat-4");
	const aheadRefs = chatRefs(record.id, 4, ahead.path);
	git(record.project, "update-ref", aheadRefs.head, ahead.base);
	git(record.project, "update-ref", aheadRefs.work, commit(ahead.path, "older.txt", "sent before\n"));
	git(ahead.path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "newer on the Mac");
	const unsent = join(catalog.paths(record).lanes, "never-sent");
	await listed(4, ahead.path, unsent);
	// A clean worktree the person made, and a lane switched to another branch: the chat's commits follow from both.
	const theirs = join(home, "theirs");
	git(record.project, "worktree", "add", "-q", "-b", "person/theirs", theirs, "HEAD");
	const theirRefs = chatRefs(record.id, 5, theirs);
	git(record.project, "update-ref", theirRefs.head, commit(theirs, "agent.txt", "committed\n"));
	const switched = owned(record, "chat-6");
	git(record.project, "update-ref", chatRefs(record.id, 6, switched.path).head, commit(switched.path, "agent.txt", "committed\n"));
	git(switched.path, "checkout", "-q", "-b", "person/elsewhere");
	await listed(5, theirs);
	await listed(6, switched.path);
	// An already purged worktree still has work of its own. Its guest must not take its place.
	const purged = owned(record, "build-notes");
	const saved = `refs/neuve/host-snapshots/${purged.branch}`;
	git(record.project, "update-ref", saved, commit(purged.path, "mine.txt", "host draft\n"));
	git(record.project, "worktree", "remove", purged.path);
	const agent = chatRefs(record.id, 7, purged.path);
	git(record.project, "update-ref", agent.head, purged.base);
	await listed(7, purged.path);

	const shared = owned(record, "chat-8");
	const protectedRefs = chatRefs(record.id, 8, shared.path);
	git(record.project, "update-ref", protectedRefs.head, commit(shared.path, "mine.txt", "sandbox commit\n"));
	git(shared.path, "checkout", "-q", protectedRefs.head);
	git(record.project, "update-ref", protectedRefs.work, commit(shared.path, "draft.txt", "sandbox draft\n"));
	git(shared.path, "checkout", "-q", shared.branch);
	await listed(8, shared.path);
	catalog.create(shared.path, undefined, "another");

	const hidden = [];
	for (const [chat, flag] of [[9, "skip-worktree"], [10, "assume-unchanged"]] as const) {
		const host = owned(record, `chat-${chat}`);
		const sent = chatRefs(record.id, chat, host.path);
		git(project, "update-ref", sent.head, host.base);
		git(project, "update-ref", sent.work, commit(host.path, "README.md", "sent draft\n"));
		await listed(chat, host.path);
		git(host.path, "update-index", `--${flag}`, "README.md");
		await writeFile(join(host.path, "README.md"), "local edit\n");
		expect(git(host.path, "status", "--porcelain")).toBe("");
		hidden.push({ host, sent });
	}

	const sparse = owned(record, "chat-11");
	const sparseDraft = chatRefs(record.id, 11, sparse.path);
	await mkdir(join(sparse.path, "outside"));
	git(project, "update-ref", sparseDraft.head, sparse.base);
	git(project, "update-ref", sparseDraft.work, commit(sparse.path, "outside/draft", "sent draft\n"));
	git(sparse.path, "sparse-checkout", "set", "--cone", "inside");
	await listed(11, sparse.path);

	const redirected = owned(record, "chat-12");
	const incoming = chatRefs(record.id, 12, redirected.path);
	git(project, "update-ref", incoming.head, redirected.base);
	git(project, "update-ref", incoming.work, commit(redirected.path, "README.md", "sent draft\n"));
	await listed(12, redirected.path);
	const destination = join(dirname(home), "moved");
	git(project, "worktree", "move", redirected.path, destination);
	await symlink(destination, redirected.path);

	const left = await leaveIsolates(record.id);

	expect(await readFile(join(destination, "README.md"), "utf8")).toBe("checkout\n");
	expect(git(project, "show", `${incoming.work}:README.md`)).toBe("sent draft");

	expect(await readFile(join(sparse.path, "outside", "draft"), "utf8")).toBe("sent draft\n");

	for (const { host, sent } of hidden) {
		expect(await readFile(join(host.path, "README.md"), "utf8")).toBe("local edit\n");
		expect(git(project, "show", `${sent.work}:README.md`)).toBe("sent draft");
		expect(git(project, "rev-parse", sent.head)).toBe(host.base);
	}

	expect(git(shared.path, "rev-parse", "HEAD")).toBe(shared.base);
	expect(git(shared.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
	expect(git(record.project, "show", `${protectedRefs.head}:mine.txt`)).toBe("sandbox commit");
	expect(git(record.project, "show", `${protectedRefs.work}:draft.txt`)).toBe("sandbox draft");

	expect(left.isolated).toBe(false);
	expect(catalog.read(record.id).isolated).toBe(false);
	expect(git(lane.path, "rev-parse", "HEAD")).toBe(git(record.project, "rev-parse", refs.head));
	expect(git(lane.path, "symbolic-ref", "--short", "HEAD")).toBe(lane.branch);
	expect(await readFile(join(lane.path, "draft.txt"), "utf8")).toBe("uncommitted\n");
	expect(git(lane.path, "status", "--porcelain", "--untracked-files=all")).toBe("?? draft.txt");
	// A lane holding work of its own keeps it, and the commits wait at the chat's ref.
	expect(git(kept.path, "rev-parse", "HEAD")).toBe(kept.base);
	expect(await readFile(join(kept.path, "mine.txt"), "utf8")).toBe("the person's own\n");
	const logs = (await readFile(join(home, "logs/host.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
	expect(logs).toContainEqual(expect.objectContaining({ event: "isolate.left.kept", channel: record.id, chat: 2, path: kept.path, ref: other.head }));
	expect(existsSync(purged.path)).toBe(false);
	expect(git(record.project, "show", `${saved}:mine.txt`)).toBe("host draft");
	expect(logs).toContainEqual(expect.objectContaining({ event: "isolate.left.kept", chat: 7, ref: agent.head }));
	expect(logs).toContainEqual(expect.objectContaining({ event: "isolate.left.kept", channel: record.id, chat: ROOT_CONVERSATION_ID, path: record.project, reason: "not a lane the host made" }));
	// A folder the host didn't make is the person's: its branch stays where it was, and the commits wait at the chat's ref.
	expect(git(theirs, "rev-parse", "HEAD")).toBe(lane.base);
	expect(logs).toContainEqual(expect.objectContaining({ event: "isolate.left.kept", chat: 5, path: theirs, ref: theirRefs.head, reason: "not a lane the host made" }));
	expect(git(switched.path, "rev-parse", "HEAD")).toBe(switched.base);
	expect(logs).toContainEqual(expect.objectContaining({ event: "isolate.left.kept", chat: 6, path: switched.path, reason: "on another branch" }));
	// The plan's lane is checked out on its branch at the chat's commits, without the older working tree.
	expect(git(plan, "symbolic-ref", "--short", "HEAD")).toBe(planBranch);
	expect(git(plan, "rev-parse", "HEAD")).toBe(git(record.project, "rev-parse", planRefs.head));
	expect(existsSync(join(plan, "old.txt"))).toBe(false);
	expect(logs).toContainEqual(expect.objectContaining({ event: "isolate.left", chat: 3, path: plan, stale: planRefs.work }));
	expect(existsSync(join(ahead.path, "older.txt"))).toBe(false);
	expect(logs).toContainEqual(expect.objectContaining({ event: "isolate.left", chat: 4, path: ahead.path, stale: aheadRefs.work }));
	expect(logs).toContainEqual(expect.objectContaining({ event: "isolate.left.kept", chat: 4, path: unsent, reason: "nothing sent" }));
	expect(git(plan, "status", "--porcelain", "--untracked-files=all")).toBe("");
});

test.each(["finished", "rebase", "bisect", "index write", "earlier move", "earlier move with submodule", "failed send with submodule", "squashed", "squashed with submodule", "pruned move", "lane with submodule", "project with submodule", "newer send", "sparse", "ignored", "collision", "linked folder", "read only", "ignored with submodule", "changed submodule", "unreadable", "busy submodule", "unmoved submodule"])("delete after moving to the host keeps the right work (%s)", async scenario => {
	const { home, project, record } = await local();
	const user = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
	const module = scenario.endsWith("submodule");
	const linked = scenario === "linked folder";
	const blocked = scenario === "unreadable";
	const ignored = scenario.startsWith("ignored") || scenario === "collision" || linked || blocked;
	const incomplete = scenario === "sparse" || ignored;
	if (scenario === "sparse") {
		for (const dir of ["inside", "outside"]) {
			await mkdir(join(project, dir));
			await writeFile(join(project, dir, "note"), "original");
		}
		git(project, "add", "inside", "outside");
		git(project, ...user, "commit", "-qm", "select folders");
	}
	if (module) {
		git(project, "update-index", "--add", "--cacheinfo", `160000,${git(project, "rev-parse", "HEAD")},graph`);
		git(project, ...user, "commit", "-qm", "link the submodule");
	}
	if (scenario === "bisect") for (let i = 0; i < 3; i++) git(project, ...user, "commit", "-q", "--allow-empty", "-m", "step");
	catalog.write({ ...record, isolated: true });
	const lane = owned(record, "build-part");
	const cwd = scenario === "project with submodule" || scenario === "unmoved submodule" || scenario === "read only" ? project : lane.path;
	const refs = chatRefs(record.id, ROOT_CONVERSATION_ID, cwd);
	const clones = join(home, "isolates", "clones");
	await mkdir(clones, { recursive: true });
	await writeFile(join(clones, isolateName(record.id, ROOT_CONVERSATION_ID)), `${cwd}\0`);
	const squashed = scenario.startsWith("squashed");
	const tip = squashed || scenario === "bisect" ? git(project, ...user, "commit-tree", "HEAD^{tree}", "-p", lane.base, "-m", "sent commit") : lane.base;
	git(project, "update-ref", refs.head, tip);
	const file = scenario === "sparse" ? "outside/note" : linked || blocked ? "data/note" : ignored ? "notes.local" : "README.md";
	if (linked || blocked) await mkdir(join(lane.path, "data"));
	const draft = async (text: string) => {
		await writeFile(join(lane.path, file), text);
		git(lane.path, "add", file);
		if (scenario === "changed submodule") git(lane.path, "update-index", "--cacheinfo", `160000,${lane.base},graph`);
		const tree = git(lane.path, "write-tree");
		git(lane.path, "restore", "--source=HEAD", "--staged", "--worktree", file);
		if (scenario === "changed submodule") git(lane.path, "restore", "--staged", "graph");
		return git(project, ...user, "commit-tree", tree, "-p", tip, "-m", `Work in ${lane.path}`);
	};
	const sent = scenario === "lane with submodule" || scenario === "project with submodule" || scenario === "read only" ? git(project, ...user, "commit-tree", "HEAD^{tree}", "-p", lane.base, "-m", "read only") : await draft("sent");
	if (scenario !== "project with submodule") git(project, "update-ref", refs.work, sent);
	const mirror = join(home, "isolates", "mirrors", `${new Bun.CryptoHasher("sha256").update(project).digest("hex").slice(0, 16)}.git`);
	git(project, "init", "-q", "--bare", mirror);
	git(project, "push", "-q", mirror, "refs/neuve/agents/*:refs/neuve/agents/*");
	const interrupted = squashed || scenario === "failed send with submodule";
	if (interrupted) git(project, "update-ref", "-d", refs.work);
	const newer = scenario === "newer send" && await draft("not delivered");
	if (newer) git(project, "push", "-q", "--force", mirror, `${newer}:${refs.work}`);
	if (scenario === "rebase" || scenario === "bisect" || scenario === "index write") {
		const marker = git(lane.path, "rev-parse", "--path-format=absolute", "--git-path", scenario === "rebase" ? "rebase-merge" : "index.lock");
		if (scenario === "bisect") git(lane.path, "bisect", "start", "--no-checkout", "HEAD", "HEAD~3");
		else if (scenario === "rebase") await mkdir(marker);
		else await writeFile(marker, "");
		await leaveIsolates(record.id);
		expect(git(lane.path, "rev-parse", "HEAD")).toBe(lane.base);
		expect(git(lane.path, "status", "--porcelain")).toBe("");
		for (const repo of [project, mirror]) expect(git(repo, "rev-parse", refs.work)).toBe(sent);
		expect((await leftBehind({ root: join(home, "isolates"), channel: record.id, project })).get(ROOT_CONVERSATION_ID)).toContain(refs.work);
		await expect(remove(record.id)).rejects.toThrow("in progress");
		if (scenario === "bisect") git(lane.path, "bisect", "reset");
		else await rm(marker, { recursive: true });
		await remove(record.id);
		const saved = git(project, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots/");
		expect(git(project, "rev-parse", `${saved}^`)).toBe(tip);
		expect(git(project, "show", `${saved}:${file}`)).toBe("sent");
		return;
	}
	if (scenario === "sparse") git(lane.path, "sparse-checkout", "set", "--cone", "inside");
	if (ignored) await writeFile(join(project, ".git", "info", "exclude"), "notes.local\ndata\n");
	if (linked) await symlink(home, join(lane.path, "data"));
	if (scenario === "collision" || scenario === "busy submodule") await writeFile(join(lane.path, file), "local");
	if (blocked) {
		await mkdir(join(lane.path, "data"));
		await chmod(join(lane.path, "data"), 0);
	}
	try { await leaveIsolates(record.id); }
	finally { if (blocked) await chmod(join(lane.path, "data"), 0o755); }
	if (squashed) {
		expect(git(lane.path, "rev-parse", "HEAD")).toBe(tip);
		await writeFile(join(lane.path, "README.md"), "finished on host");
		git(lane.path, ...user, "commit", "-qam", "finish on host");
		git(project, ...user, "merge", "--squash", lane.branch);
		git(project, ...user, "commit", "-qm", "land without the original commits");
		git(project, "worktree", "remove", lane.path);
		git(project, "branch", "-D", lane.branch);
		for (const isolated of [false, undefined]) {
			catalog.write({ ...catalog.read(record.id), isolated });
			await expect(remove(record.id)).rejects.toThrow(/submodule|commits no branch holds/);
			expect(git(mirror, "rev-parse", refs.work)).toBe(sent);
			expect(await readFile(join(clones, isolateName(record.id, ROOT_CONVERSATION_ID)), "utf8")).toContain(cwd);
		}
		return;
	}
	if (interrupted || scenario === "busy submodule" || scenario === "unmoved submodule") {
		if (scenario === "busy submodule") git(lane.path, ...user, "commit", "-qam", "finish only the host file");
		await expect(remove(record.id)).rejects.toThrow("submodule");
		expect(catalog.owns(record.id)).toBe(true);
		expect(git(project, "for-each-ref", "--format=%(objectname)", refs.work)).toBe(interrupted ? "" : sent);
		expect(git(mirror, "rev-parse", refs.work)).toBe(sent);
		return;
	}
	if (scenario === "read only") {
		expect(git(project, "rev-parse", refs.work)).toBe(sent);
		expect(await leftBehind({ root: join(home, "isolates"), channel: record.id, project })).toEqual(new Map());
		return;
	}
	const recovery = refs.head.replace("refs/neuve/agents/", "refs/neuve/snapshots/") + "-sent-" + sent;
	if (incomplete || scenario === "changed submodule") {
		const told = await leftBehind({ root: join(home, "isolates"), channel: record.id, project });
		expect(told.get(ROOT_CONVERSATION_ID)).toContain(recovery);
		expect(git(project, "rev-parse", recovery)).toBe(sent);
		expect(git(project, "for-each-ref", refs.work)).toBe("");
		expect(git(mirror, "for-each-ref", refs.work)).toBe("");
	}
	if (scenario === "changed submodule") {
		await writeFile(join(lane.path, file), "finished");
		git(lane.path, "add", file);
		git(lane.path, "update-index", "--cacheinfo", `160000,${lane.base},graph`);
		git(lane.path, ...user, "commit", "-qm", "land link with a later edit");
		git(project, "merge", "--ff-only", lane.branch);
		await remove(record.id);
		expect(catalog.owns(record.id)).toBe(false);
		expect(git(project, "rev-parse", "HEAD:graph")).toBe(lane.base);
		expect(git(project, "show", recovery + ":README.md")).toBe("sent");
		expect(git(project, "show", "HEAD:README.md")).toBe("finished");
		expect(git(mirror, "for-each-ref", refs.head, refs.work)).toBe("");
		return;
	}
	if (incomplete) {
		if (linked) expect(await realpath(join(lane.path, "data"))).toBe(home);
		if (scenario === "collision") expect(await readFile(join(lane.path, file), "utf8")).toBe("local");
		if (scenario === "sparse") {
			expect(await readFile(join(lane.path, file), "utf8")).toBe("sent");
			await expect(remove(record.id)).rejects.toThrow("sparse checkout");
			git(lane.path, "sparse-checkout", "add", "outside");
		}
		await remove(record.id);
		expect(git(project, "show", `${recovery}:${file}`)).toBe("sent");
		return;
	}
	const finished = !module || scenario === "earlier move with submodule";
	if (finished) {
		expect(await readFile(join(lane.path, "README.md"), "utf8")).toBe("sent");
		await writeFile(join(lane.path, "README.md"), "finished");
		git(lane.path, ...user, "commit", "-qam", "finish on host");
		git(project, "merge", "--ff-only", lane.branch);
	}
	if (!newer) expect(git(mirror, "for-each-ref", refs.work)).toBe("");
	const earlier = scenario.startsWith("earlier move") || scenario === "pruned move";
	if (earlier) {
		// Earlier moves cleared the catalog flag and retired only the project’s copy.
		catalog.write({ ...catalog.read(record.id), isolated: undefined });
		git(mirror, "update-ref", refs.work, sent);
	}
	if (scenario === "pruned move") {
		git(project, "gc", "--prune=now");
		expect(git(project, "cat-file", "--batch-check", "--batch-all-objects")).not.toContain(sent);
		expect(git(mirror, "show", `${refs.work}:README.md`)).toBe("sent");
	}
	if (newer) {
		expect(git(mirror, "rev-parse", refs.work)).toBe(newer);
		await expect(remove(record.id)).rejects.toThrow("could not be verified");
		expect(git(mirror, "show", `${refs.work}:README.md`)).toBe("not delivered");
		expect(catalog.owns(record.id)).toBe(true);
		return;
	}
	await remove(record.id);
	expect(catalog.owns(record.id)).toBe(false);
	expect(git(mirror, "for-each-ref", refs.head, refs.work)).toBe("");
	if (finished) expect(git(project, "show", "HEAD:README.md")).toBe("finished");
	const snapshot = refs.head.replace("refs/neuve/agents/", "refs/neuve/snapshots/");
	if (earlier) expect(git(project, "show", `${snapshot}:README.md`)).toBe("sent");
	else expect(git(project, "for-each-ref", snapshot)).toBe("");
});

test("with Apple's container gone, archive and delete save what each chat sent and drop its refs, and a delete goes through, leaving the VMs, once no chat's work waits in one", async () => {
	const { home, project } = await local();
	Object.assign(config, { isolates: join(home, "isolates") });
	let record: catalog.Listing;
	try {
		record = catalog.create(project, undefined, "isolated");
	} finally {
		Reflect.deleteProperty(config, "isolates");
	}
	const commit = (folder: string, file: string, text: string) => {
		writeFileSync(join(folder, file), text);
		git(folder, "add", file);
		git(folder, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", file);
		const id = git(folder, "rev-parse", "HEAD");
		git(folder, "reset", "-q", "--hard", "HEAD~1");
		return id;
	};
	/** What a chat's clone of `folder` sent: a commit, and with `draft` the working tree on it. */
	const sent = (chat: number, folder: string, draft: boolean) => {
		const refs = chatRefs(record.id, chat, folder);
		// Named by chat, so no two chats send the same commit.
		const head = commit(folder, `done-${chat}.txt`, "committed\n");
		git(project, "update-ref", refs.head, head);
		if (draft) {
			const branch = git(folder, "symbolic-ref", "--short", "HEAD");
			git(folder, "checkout", "-q", head);
			git(project, "update-ref", refs.work, commit(folder, "draft.txt", "uncommitted\n"));
			git(folder, "checkout", "-q", branch);
		}
		return { ...refs, sent: head };
	};
	const clones = join(home, "isolates", "clones");
	await mkdir(clones, { recursive: true });
	const list = (chat: number) => join(clones, `neuve-${new Bun.CryptoHasher("sha256").update(record.id).digest("hex").slice(0, 12)}-${chat}`);
	// A lane the chat's work moves to, a lane kept for the person's own file, and the person's own worktree, sent without its working tree.
	const lane = owned(record);
	const moved = sent(ROOT_CONVERSATION_ID, lane.path, true);
	const held = owned(record, "chat-2");
	const kept = sent(2, held.path, true);
	await writeFile(join(held.path, "mine.txt"), "the person's own\n");
	const theirs = join(home, "theirs");
	git(project, "worktree", "add", "-q", "-b", "person/theirs", theirs, "HEAD");
	const waits = sent(5, theirs, false);
	for (const [chat, folder] of [[ROOT_CONVERSATION_ID, lane.path], [2, held.path], [5, theirs]] as const) await writeFile(list(chat), `${folder}\0`);
	// The door's mirror holds the chats' refs too.
	const mirror = join(home, "isolates", "mirrors", `${new Bun.CryptoHasher("sha256").update(project).digest("hex").slice(0, 16)}.git`);
	git(project, "init", "-q", "--bare", mirror);
	git(project, "push", "-q", mirror, "refs/neuve/agents/*:refs/neuve/agents/*");
	const refs = (repository: string) => git(repository, "for-each-ref", "--format=%(refname)", "refs/neuve/agents").split("\n").filter(Boolean);
	const runtime = process.platform === "linux" ? "Kata Containers" : "Apple's container";
	const vm = `Its VM can only be removed with ${runtime}, which isn't running.`;
	const unsent = `Its clone of ${theirs} holds commits no branch holds, and its working tree waits in its VM for ${runtime}.`;

	const why = [`The isolate of chat ${ROOT_CONVERSATION_ID} was kept: ${vm}`, `The isolate of chat 2 was kept: ${vm}`, `The isolate of chat 5 was kept: ${unsent}`].sort();
	const refused = await remove(record.id).then(() => "", (error: Error) => error.message);
	// The delete is refused only for the work it could not save, and names no isolate whose work it did save.
	expect(refused).toBe(`An isolate holds work that could not be saved, so the channel was kept.\nThe isolate of chat 5 was kept: ${unsent}`);

	// The channel stays, out of its isolates, with every clone list, those of the saved chats too, so the teardown with the container back finds their VMs' folders.
	expect(catalog.read(record.id).isolated).toBe(false);
	for (const chat of [ROOT_CONVERSATION_ID, 2, 5]) expect(existsSync(list(chat))).toBe(true);
	// The log names each isolate the refused delete kept, the saved ones too.
	const keptLog = (await readFile(join(home, "logs/host.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(line => line.event === "isolate.kept");
	expect(keptLog.map(line => line.chat).sort()).toEqual([ROOT_CONVERSATION_ID, 2, 5].sort());
	// The moved lane took the chat's commits, and its working tree was saved with the lane, where the host restores it from.
	expect(git(project, "rev-parse", lane.branch)).toBe(moved.sent);
	expect(git(project, "show", `refs/neuve/snapshots/${lane.branch}:draft.txt`)).toBe("uncommitted");
	// The kept lane's commits and working tree are saved as the chat's snapshot, on the commits it sent.
	const snapshot = `refs/neuve/snapshots/${kept.head.slice("refs/neuve/agents/".length)}`;
	expect(git(project, "rev-parse", `${snapshot}^`)).toBe(kept.sent);
	expect(git(project, "show", `${snapshot}:draft.txt`)).toBe("uncommitted");
	expect(git(project, "log", "-1", "--format=%an %at %s", snapshot)).toBe(`Neuve 0 Work last sent from ${held.path}, saved while its isolate could not be torn down`);
	expect(git(project, "show", `refs/neuve/snapshots/${held.branch}:mine.txt`)).toBe("the person's own");
	// Only the chat whose working tree waits in its VM keeps its refs, in the project and the mirror.
	expect(refs(project)).toEqual([waits.head]);
	expect(refs(mirror)).toEqual([waits.head]);
	expect(git(theirs, "rev-parse", "HEAD")).toBe(lane.base);

	// Each chat is told where the commits that did not move wait, and the one whose work moved is told nothing.
	const told = () => leftBehind({ root: join(home, "isolates"), channel: record.id, project });
	expect([...(await told()).keys()].sort()).toEqual([2, 5]);
	expect((await told()).get(2)).toContain(`\n${snapshot} (Work last sent from ${held.path}, saved while its isolate could not be torn down)\n`);
	expect((await told()).get(5)).toContain(`\n${waits.head} (the commits made in ${theirs})\n`);

	// An archive does the same again, changing nothing, and says why each isolate is kept.
	const archived = await archive(record.id, true);
	expect(archived.kept?.split("\n").sort()).toEqual(why);
	expect(git(project, "rev-parse", `${snapshot}^`)).toBe(kept.sent);
	expect(refs(project)).toEqual([waits.head]);

	// Once a branch holds the commits that waited, the delete goes through: the channel, its chats' refs and their clone lists go, and the snapshots stay.
	git(project, "branch", "landed", waits.sent);
	await remove(record.id);
	expect(() => catalog.read(record.id)).toThrow();
	expect(readdirSync(clones)).toEqual([]);
	expect(refs(project)).toEqual([]);
	expect(refs(mirror)).toEqual([]);
	expect(git(project, "rev-parse", `${snapshot}^`)).toBe(kept.sent);
	expect(git(project, "show", `refs/neuve/snapshots/${lane.branch}:draft.txt`)).toBe("uncommitted");
	// Each VM left behind is logged once, by name, and none before the delete went through.
	const logs = (await readFile(join(home, "logs/host.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
	expect(logs.filter(line => line.event === "isolate.abandoned").map(line => line.isolate).sort()).toEqual([ROOT_CONVERSATION_ID, 2, 5].map(chat => list(chat).slice(clones.length + 1)).sort());
	expect([...(await told()).keys()]).toEqual([2]);
});

test("delete removes every lane it made, saving uncommitted work as a snapshot first, and keeps all branches", async () => {
	const { record, home, project } = await local();
	const clean = owned(record);
	const folder = catalog.paths(record.id).lanes;
	const explicitPath = join(folder, "build-example");
	const explicitBranch = `${record.prefix}/build-example`;
	git(project, "worktree", "add", "-b", explicitBranch, explicitPath, "HEAD");
	const dirtyPath = join(folder, "release-fix");
	const dirtyBranch = `${record.prefix}/release-fix`;
	git(project, "worktree", "add", "-b", dirtyBranch, dirtyPath, "HEAD");
	git(project, "config", "status.showUntrackedFiles", "no");
	await writeFile(join(dirtyPath, "draft.txt"), "uncommitted work");
	await writeFile(join(dirtyPath, "README.md"), "edited\n");

	await remove(record.id);

	expect(catalog.owns(record.id)).toBe(false);
	for (const path of [clean.path, explicitPath, dirtyPath]) expect(existsSync(path)).toBe(false);
	expect(git(project, "worktree", "list", "--porcelain")).not.toContain(folder);
	for (const branch of [clean.branch, explicitBranch, dirtyBranch]) {
		expect(git(project, "rev-parse", `refs/heads/${branch}`)).toBe(clean.base);
	}
	const snapshot = `refs/neuve/snapshots/${dirtyBranch}`;
	expect(git(project, "rev-parse", `${snapshot}^`)).toBe(clean.base);
	expect(git(project, "show", `${snapshot}:draft.txt`)).toBe("uncommitted work");
	expect(git(project, "show", `${snapshot}:README.md`)).toBe("edited");
	expect(git(project, "for-each-ref", "refs/neuve/snapshots/")).not.toContain(clean.branch);
	const logs = (await readFile(join(home, "logs/host.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
	expect(logs).toContainEqual(expect.objectContaining({ event: "lane.removed", channel: record.id, path: dirtyPath, snapshot: git(project, "rev-parse", snapshot) }));
});

for (const reason of ["a snapshot that can't be saved", "locked", "locked with uncommitted work", "changed registration"] as const) test(`archive keeps a lane with ${reason}, with a warning`, async () => {
	const { record, home } = await local();
	const lane = owned(record);
	const snapshot = `refs/neuve/snapshots/${lane.branch}`;
	if (reason !== "locked" && reason !== "changed registration") await writeFile(join(lane.path, "untracked.txt"), "do not discard");
	// An earlier snapshot that was never restored is never replaced.
	if (reason === "a snapshot that can't be saved") git(record.project, "update-ref", snapshot, lane.base);
	if (reason.startsWith("locked")) git(record.project, "worktree", "lock", "--reason", "owner work", lane.path);
	if (reason === "changed registration") git(lane.path, "checkout", "-b", "different-owner");
	expect((await archive(record.id, true)).archived).toBe(true);
	expect(existsSync(lane.path)).toBe(true);
	const logs = (await readFile(join(home, "logs/host.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
	const error = reason === "changed registration" ? `The work lane's Git registration changed. If you renamed the branch, rename it back to ${lane.branch}. Otherwise, switch back to that branch.` : expect.any(String);
	expect(logs).toContainEqual(expect.objectContaining({ event: "lane.retained", channel: record.id, path: lane.path, error }));
	if (reason !== "locked" && reason !== "changed registration") expect(await readFile(join(lane.path, "untracked.txt"), "utf8")).toBe("do not discard");
	expect(git(record.project, "for-each-ref", "--format=%(objectname)", snapshot)).toBe(reason === "a snapshot that can't be saved" ? lane.base : "");
	expect(git(record.project, "show-ref", "--verify", `refs/heads/${lane.branch}`)).toContain(lane.base);
});

test("archive keeps a lane holding a nested repository, whose files a snapshot can't hold", async () => {
	const { record } = await local();
	const lane = owned(record);
	const nested = join(lane.path, "vendor");
	await mkdir(nested);
	git(nested, "init", "-q");
	await writeFile(join(nested, "s.txt"), "nested work");
	git(nested, "add", "s.txt");
	git(nested, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "nested");
	expect((await archive(record.id, true)).kept).toContain(lane.path);
	expect(await readFile(join(nested, "s.txt"), "utf8")).toBe("nested work");
	expect(git(record.project, "for-each-ref", "refs/neuve/snapshots/")).toBe("");
});

test("archive keeps a lane whose staged changes differ from its files, which a snapshot can't hold", async () => {
	const { record } = await local();
	const lane = owned(record);
	await writeFile(join(lane.path, "README.md"), "staged version\n");
	git(lane.path, "add", "README.md");
	await writeFile(join(lane.path, "README.md"), "checkout\n");
	await archive(record.id, true);
	expect(existsSync(lane.path)).toBe(true);
	expect(git(lane.path, "show", ":README.md")).toBe("staged version");
	expect(git(record.project, "for-each-ref", "refs/neuve/snapshots/")).toBe("");
});

test("archive keeps a lane with a merge in progress, whose state a snapshot can't hold", async () => {
	const { record } = await local();
	const lane = owned(record);
	git(record.project, "branch", "side", lane.base);
	const side = join(catalog.paths(record.id).lanes, "..", "side");
	git(record.project, "worktree", "add", side, "side");
	await writeFile(join(side, "side.txt"), "side");
	git(side, "add", "side.txt");
	git(side, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "side");
	git(lane.path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "merge", "--no-ff", "--no-commit", "side");
	await archive(record.id, true);
	expect(existsSync(lane.path)).toBe(true);
	expect(git(lane.path, "rev-parse", "--verify", "MERGE_HEAD")).toBeTruthy();
	expect(git(record.project, "for-each-ref", "refs/neuve/snapshots/")).toBe("");
});

test("archive and delete still work when a linked project loses its repository and no sandbox needs saving", async () => {
	const { root, project, home } = await local();
	const linked = join(root, "linked");
	git(project, "worktree", "add", "-q", "--detach", linked);
	const record = catalog.create(linked, undefined, "linked");
	await rm(project, { recursive: true });
	expect((await archive(record.id, true)).kept).toBeUndefined();
	await remove(record.id);
	expect(catalog.owns(record.id)).toBe(false);
	expect(await readFile(join(linked, "README.md"), "utf8")).toBe("checkout\n");
	expect(await readFile(join(home, "logs/host.jsonl"), "utf8")).toContain("isolate.refs.kept");
});

test("a host without a lanes folder, as the desktop helper runs, gives a channel no lanes and still deletes it", async () => {
	const { record, lanes } = await local();
	const saved = config.lanes;
	Reflect.deleteProperty(config, "lanes");
	try {
		const listing = catalog.read(record.id);
		Reflect.deleteProperty(listing, "lanes");
		catalog.write(listing);
		expect(catalog.paths(record.id).lanes).toBeUndefined();
		await remove(record.id);
		expect(catalog.owns(record.id)).toBe(false);
	} finally {
		Object.assign(config, { lanes: saved ?? lanes });
	}
});

test("deleting or archiving a channel whose isolate is kept says why it was kept", async () => {
	const { record, home } = await local();
	const bin = join(home, "isolate-bin");
	await mkdir(bin, { recursive: true });
	// A VM of the channel that the host never listed folders for, which teardown keeps.
	const name = isolateName(record.id, 1);
	await writeFile(join(bin, "docker"), `#!/bin/sh
case "$2" in
	ps) echo ${name} ;;
	container) echo '{"name":"/${name}","runtime":"kata","labels":{"neuve.channel":"${record.id}","neuve.chat":"1"},"state":"running"}' ;;
	exec) echo 16ba6785-19fc-4397-87a3-e891edb0846d ;;
esac
`, { mode: 0o755 });
	await writeFile(join(bin, "container"), `#!/bin/sh\ncase "$1" in\n\tlist) printf '[{"configuration":{"id":"${name}","labels":{"neuve.channel":"${record.id}","neuve.chat":"1"}},"status":{"state":"stopped"}}]' ;;\n\tinspect) printf '[{"configuration":{"id":"${name}","labels":{"neuve.channel":"${record.id}","neuve.chat":"1"}},"status":{"state":"running"}}]' ;;\nesac\n`, { mode: 0o755 });
	const saved = { isolates: config.isolates, path: process.env.PATH };
	Object.assign(config, { isolates: join(home, "isolates") });
	catalog.write({ ...catalog.read(record.id), isolated: true });
	process.env.PATH = `${bin}:${saved.path}`;
	try {
		await expect(remove(record.id)).rejects.toThrow("An isolate holds work that could not be saved, so the channel was kept.\nThe isolate of chat 1 was kept: The host has no list of the folders cloned into it, so their work can't be saved.");
		expect(catalog.owns(record.id)).toBe(true);
		const archived = await archive(record.id, true);
		expect(archived.archived).toBe(true);
		expect(archived.kept).toBe("The isolate of chat 1 was kept: The host has no list of the folders cloned into it, so their work can't be saved.");
	} finally {
		Object.assign(config, { isolates: saved.isolates });
		process.env.PATH = saved.path;
	}
});

test("a command that started no host asks where isolates run only once it makes a channel, or starts the worker or tears down the isolates of an isolated one", async () => {
	const { record, root, home, project } = await local();
	const isolates = join(home, "isolates");
	// A worker that records the configuration it was started with and answers on the channel's socket.
	const worker = join(root, "worker.ts");
	await writeFile(worker, `import { rmSync, writeFileSync } from "node:fs";\nimport { createServer } from "node:net";\nwriteFileSync("seen.json", process.env.${CONFIG_VARIABLE} ?? "");\nrmSync("channel.sock", { force: true });\nconst server = createServer((socket) => socket.on("close", () => server.close()));\nserver.listen("channel.sock");\nsetTimeout(() => process.exit(), 5000).unref();\n`);
	const saved = ace.worker;
	const path = process.env.PATH;
	ace.worker = [process.execPath, worker];
	const started = async (id: string) => {
		const connection = await Connection.open(id);
		connection.close();
		await connection.closed;
		return JSON.parse(await readFile(join(catalog.dir(id), "seen.json"), "utf8")).isolates;
	};
	let asked = 0;
	let answer: string | undefined;
	configureRuntime({ isolates: () => { asked++; return answer; } });
	try {
		// Reading the catalog and starting the worker of a channel in the Mac's folders ask nothing.
		expect(catalog.list().map((listed) => listed.id)).toContain(record.id);
		expect(await started(record.id)).toBeUndefined();
		expect(asked).toBe(0);
		// A container that still won't start leaves a new channel in the Mac's folders.
		expect(catalog.create(project, undefined, "without").isolated).toBeUndefined();
		expect(asked).toBeGreaterThan(0);
		asked = 0;
		// An isolated channel's worker is started with the isolates the retry found, so it stays in them.
		catalog.write({ ...catalog.read(record.id), isolated: true });
		answer = isolates;
		expect(await started(record.id)).toBe(isolates);
		expect(asked).toBe(1);
		expect(config.isolates).toBe(isolates);
		// Once settled it isn't asked again, and a new channel is made in isolates.
		expect(catalog.create(project, undefined, "within").isolated).toBe(true);
		expect(asked).toBe(1);
		// Archiving an isolated channel asks too, so its isolates are torn down and not left behind.
		Reflect.deleteProperty(config, "isolates");
		const bin = join(root, "bin");
		await mkdir(bin);
		const lists = join(root, "lists");
		await writeFile(lists, "");
		await writeFile(join(bin, "docker"), `#!/bin/sh\n[ "$2" = ps ] && printf x >> "${lists}"\n`, { mode: 0o755 });
		await writeFile(join(bin, "container"), `#!/bin/sh\n[ "$1" = list ] && printf x >> "${lists}"\nprintf '[]'\n`, { mode: 0o755 });
		const toreDown = async () => { const count = (await readFile(lists, "utf8")).length; await writeFile(lists, ""); return count > 0; };
		process.env.PATH = `${bin}:${path}`;
		expect((await archive(record.id, true)).kept).toBeUndefined();
		expect(asked).toBe(2);
		expect(config.isolates).toBe(isolates);
		expect(await toreDown()).toBe(true);
		// Deleting a channel that never ran in isolates asks nothing and looks for none.
		Reflect.deleteProperty(config, "isolates");
		const [never, left] = [catalog.create(project, undefined, "never"), catalog.create(project, undefined, "left")];
		asked = 0;
		Reflect.deleteProperty(config, "isolates");
		catalog.write((({ isolated: _, ...record }) => record)(catalog.read(never.id)));
		catalog.write((({ isolated: _, ...record }) => record)(catalog.read(left.id)));
		await remove(never.id);
		expect(asked).toBe(0);
		expect(await toreDown()).toBe(false);
		// One that left its isolates still has clones listed, whose VMs wait for this teardown.
		await mkdir(join(isolates, "clones"), { recursive: true });
		await writeFile(join(isolates, "clones", `neuve-${new Bun.CryptoHasher("sha256").update(left.id).digest("hex").slice(0, 12)}-1`), `${project}\0`);
		// With no VM to save that clone from, the teardown keeps the channel, where skipping it would delete it.
		await expect(remove(left.id)).rejects.toThrow("An isolate holds work that could not be saved, so the channel was kept.");
		expect(asked).toBe(1);
		expect(await toreDown()).toBe(true);
		expect(catalog.owns(left.id)).toBe(true);
	} finally {
		process.env.PATH = path;
		ace.worker = saved;
		configureRuntime({ isolates: undefined });
		Reflect.deleteProperty(config, "isolates");
	}
});

test("an older fork inside its channel survives deletion after the host gains a lanes folder", async () => {
	const { record, project, root } = await local();
	const { id } = record;
	const path = join(catalog.dir(id), "lanes", "work");
	git(project, "worktree", "add", "-q", "-b", `${record.prefix}/work`, path, "HEAD");
	delete record.lanes;
	catalog.write({ ...record, lane: { name: "work", path, base: "HEAD" } });
	await writeFile(join(path, "notes.txt"), "the person's work");
	expect((await mapped()).worktrees.find(item => item.path === path)?.state).toBe("external");

	await archive(id, true);
	await expect(remove(id)).rejects.toThrow("Back up any worktrees");
	expect(catalog.owns(id)).toBe(true);
	const moved = join(root, "safe");
	git(project, "worktree", "move", path, moved);
	const folder = join(catalog.dir(id), "lanes");
	const leftover = join(folder, ".DS_Store");
	await writeFile(leftover, "metadata");
	await expect(remove(id)).rejects.toThrow(folder);
	expect(await readFile(leftover, "utf8")).toBe("metadata");
	await rm(leftover);
	await remove(id);
	expect(catalog.owns(id)).toBe(false);
	expect(await readFile(join(moved, "notes.txt"), "utf8")).toBe("the person's work");
});

test("deleting a fork whose lane a host without a lanes folder made in the channel's folder saves its work, or keeps the channel", async () => {
	const { record, lanes } = await local();
	const saved = config.lanes;
	Reflect.deleteProperty(config, "lanes");
	try {
		const listing = catalog.read(record.id);
		Reflect.deleteProperty(listing, "lanes");
		catalog.write(listing);
		const inFolder = (name: string) => {
			const path = join(catalog.dir(record.id), "lanes", name);
			git(record.project, "worktree", "add", "-q", "-b", `${record.prefix}/${name}`, path, "HEAD");
			return path;
		};
		const dirty = inFolder("work");
		await writeFile(join(dirty, "notes.txt"), "the person's work");
		const merging = inFolder("merging");
		git(record.project, "branch", "side");
		const side = join(lanes, "side");
		git(record.project, "worktree", "add", "-q", side, "side");
		await writeFile(join(side, "side.txt"), "side");
		git(side, "add", "side.txt");
		git(side, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "side");
		git(merging, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "merge", "--no-ff", "--no-commit", "side");

		await expect(remove(record.id)).rejects.toThrow("so the channel was kept");
		expect(catalog.owns(record.id)).toBe(true);
		expect(existsSync(dirty)).toBe(false);
		expect(git(record.project, "show", `refs/neuve/snapshots/${record.prefix}/work:notes.txt`)).toBe("the person's work");
		expect(git(merging, "rev-parse", "--verify", "MERGE_HEAD")).toBeTruthy();

		git(merging, "merge", "--abort");
		await remove(record.id);
		expect(catalog.owns(record.id)).toBe(false);
		expect(existsSync(merging)).toBe(false);
	} finally {
		Object.assign(config, { lanes: saved ?? lanes });
	}
});

test.each(["BISECT_LOG", "rebase-merge", "index.lock", "refs/worktree/pending/new.lock", "reftable/tables.list.lock", "MERGE_AUTOSTASH", "NOTES_MERGE_PARTIAL"])("cleanup waits for a Git operation even when status is clean (%s)", async state => {
	const { record } = await local();
	const { path } = owned(record);
	const marker = join(git(path, "rev-parse", "--absolute-git-dir"), state);
	if (state === "BISECT_LOG") {
		for (let i = 0; i < 3; i++) git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "step");
		git(path, "bisect", "start", "--no-checkout", "HEAD", "HEAD~3");
	} else if (state === "rebase-merge") await mkdir(marker);
	else if (state.endsWith(".lock")) {
		await mkdir(join(marker, ".."), { recursive: true });
		await writeFile(marker, git(path, "rev-parse", "HEAD"));
	} else git(path, "update-ref", state, "HEAD");
	expect(git(path, "status", "--porcelain")).toBe("");
	const { key } = (await mapped()).worktrees[0]!;
	for (const action of ["prune", "purge"] as const) {
		const reason = (await cleanup([key], action)).kept[0]?.reason;
		expect(reason).toContain("in progress");
		if (state.endsWith(".lock")) {
			expect(reason).toContain(marker);
			expect(reason).toContain("back up");
		}
	}
	expect((await archive(record.id, true)).kept).toContain(path);
	await expect(remove(record.id)).rejects.toThrow("in progress");
	expect(existsSync(marker)).toBe(true);
	if (state === "BISECT_LOG") git(path, "bisect", "reset");
	else await rm(state.startsWith("reftable/") ? join(marker, "..") : marker, { recursive: true });
	await remove(record.id);
	expect(existsSync(path)).toBe(false);
});

test.skipIf(!Bun.spawnSync(["git", "init", "-h"]).stdout.toString().includes("--ref-format"))("reftable keeps a pending Git notes merge until the operation ends", async () => {
	const { record } = await local(true);
	const { path } = owned(record);
	git(path, "update-ref", "NOTES_MERGE_PARTIAL", "HEAD");
	const { key } = (await mapped()).worktrees[0]!;
	expect((await cleanup([key], "purge")).kept[0]?.reason).toContain("NOTES_MERGE_PARTIAL");
	expect(git(path, "rev-parse", "NOTES_MERGE_PARTIAL")).toBe(git(path, "rev-parse", "HEAD"));
	git(path, "update-ref", "-d", "NOTES_MERGE_PARTIAL");
	expect((await cleanup([key], "prune")).removed).toBe(1);
});

test("worktree-only refs keep their commits until moved to a branch", async () => {
	const { record } = await local();
	const { path } = owned(record);
	const ref = "refs/worktree/keep";
	const commit = git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "private");
	git(path, "update-ref", ref, commit);
	const { key } = (await mapped()).worktrees[0]!;
	expect((await cleanup([key], "purge")).kept[0]?.reason).toContain(ref);
	expect(git(path, "rev-parse", ref)).toBe(commit);
	git(path, "branch", "saved", ref);
	git(path, "update-ref", "-d", ref);
	await remove(record.id);
	expect(git(record.project, "rev-parse", "saved")).toBe(commit);
});

test("archive keeps a clean lane with a merge in progress that changes no file", async () => {
	const { record } = await local();
	const lane = owned(record);
	git(record.project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "empty");
	git(lane.path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "merge", "--no-ff", "--no-commit", "main");
	expect(git(lane.path, "status", "--porcelain")).toBe("");
	await archive(record.id, true);
	expect(existsSync(lane.path)).toBe(true);
	expect(git(lane.path, "rev-parse", "--verify", "MERGE_HEAD")).toBeTruthy();
});

test("archive keeps lanes paused in a cherry-pick or revert series, or a stopped git am, which leave no *_HEAD", async () => {
	const { record } = await local();
	const commit = (dir: string, ...args: string[]) =>
		git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args);
	const tryCommit = (dir: string, ...args: string[]) =>
		Bun.spawnSync(["git", "-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args]);
	// Two commits on main: the first conflicts with each lane's own edit, the second applies cleanly.
	const base = git(record.project, "rev-parse", "HEAD");
	await writeFile(join(record.project, "README.md"), "main\n");
	commit(record.project, "commit", "-qam", "main edit");
	await writeFile(join(record.project, "other.txt"), "other\n");
	git(record.project, "add", "other.txt");
	commit(record.project, "commit", "-qm", "other");
	const lane = (name: string) => {
		const path = join(catalog.paths(record.id).lanes!, name);
		git(record.project, "worktree", "add", "-q", "-b", `${record.prefix}/${name}`, path, base);
		return path;
	};
	const paused = (name: string, command: string[]) => {
		const path = lane(name);
		writeFileSync(join(path, "README.md"), `${name}\n`);
		commit(path, "commit", "-qam", "lane edit");
		tryCommit(path, ...command);
		// Resolve and commit the stopped pick, which drops its *_HEAD but leaves the series paused.
		writeFileSync(join(path, "README.md"), "resolved\n");
		git(path, "add", "README.md");
		commit(path, "commit", "-q", "--no-edit");
		return path;
	};
	const picking = paused("picking", ["cherry-pick", "main~1", "main"]);
	const reverting = lane("reverting");
	commit(reverting, "cherry-pick", "main~1", "main");
	writeFileSync(join(reverting, "README.md"), "lane\n");
	commit(reverting, "commit", "-qam", "lane edit");
	tryCommit(reverting, "revert", "--no-edit", "HEAD~2", "HEAD~1");
	writeFileSync(join(reverting, "README.md"), "resolved\n");
	git(reverting, "add", "README.md");
	commit(reverting, "commit", "-q", "--no-edit");
	const patches = join(catalog.paths(record.id).lanes!, "..", "patches");
	git(record.project, "format-patch", "-q", "-1", "main~1", "-o", patches);
	const applying = lane("applying");
	writeFileSync(join(applying, "README.md"), "lane\n");
	commit(applying, "commit", "-qam", "lane edit");
	expect(tryCommit(applying, "am", join(patches, readdirSync(patches)[0]!)).exitCode).not.toBe(0);
	for (const path of [picking, reverting, applying]) {
		for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
			expect(tryCommit(path, "rev-parse", "--quiet", "--verify", ref).exitCode).not.toBe(0);
		}
		expect(git(path, "status", "--porcelain")).toBe("");
	}

	await archive(record.id, true);

	for (const [path, state] of [[picking, "sequencer"], [reverting, "sequencer"], [applying, "rebase-apply"]] as const) {
		expect(existsSync(path)).toBe(true);
		expect(existsSync(git(path, "rev-parse", "--path-format=absolute", "--git-path", state))).toBe(true);
	}
});

for (const name of ["work", `chat-${ROOT_CONVERSATION_ID}`]) {
	for (const action of ["archive", "delete"] as const) {
		for (const dirty of [false, true]) test(`${action} removes an older fork’s ${dirty ? "edited" : "clean"} ${name} worktree and keeps its branch`, async () => {
			const { record, project } = await local();
			const path = join(catalog.paths(record.id).lanes, name), branch = `${record.prefix}/${name}`;
			git(project, "worktree", "add", "-b", branch, path, "HEAD");
			const base = git(project, "rev-parse", "HEAD");
			catalog.write({ ...record, lane: { name, path, base } });
			if (dirty) await writeFile(join(path, "draft"), "unsaved");
			expect((await mapped()).worktrees[0]).toMatchObject({ state: "ready", path, branch });
			if (action === "archive") await archive(record.id, true);
			else await remove(record.id);
			expect(existsSync(path)).toBe(false);
			expect(git(project, "rev-parse", `refs/heads/${branch}`)).toBe(base);
			if (dirty) expect(git(project, "show", `refs/neuve/snapshots/${branch}:draft`)).toBe("unsaved");
		});
	}
}

test("a new fork leaves a deleted fork's draft alone even after its branch is gone", async () => {
	const place = await setup();
	const script = join(place.root, "refork.json");
	await writeFile(script, JSON.stringify([{ text: "Source" }, { text: "New" }, { text: "More" }]));
	await writeFile(script + ".cursor", "0");
	const { client, host, turn } = await storageHost(place, script);
	try {
		const source = catalog.create(place.project, undefined, "original");
		await turn(source.id);
		const fork = () => client.request<catalog.Listing>({ op: "fork", channel: source.id });
		const old = await fork();
		const branch = `${old.prefix}/${old.lane!.name}`;
		await writeFile(join(old.lane!.path, "draft"), "previous");
		await kill(old.id);
		await remove(old.id);
		git(place.project, "branch", "-d", branch);
		const next = await fork();
		await turn(next.id);
		await kill(next.id);
		await turn(next.id);
		expect(next.prefix).not.toBe(old.prefix);
		expect(existsSync(join(next.lane!.path, "draft"))).toBe(false);
		expect(git(place.project, "show", `refs/neuve/snapshots/${branch}:draft`)).toBe("previous");
	} finally { client.close(); await host.close(); }
}, 60_000);

test("deleting a fork removes only the worktree the host made for the fork", async () => {
	const place = await setup();
	const { client, host } = await storageHost(place, join(place.root, "fork.json"));
	try {
		const path = join(place.root, "original");
		git(place.project, "worktree", "add", "-b", "caller/original", path);
		const source = await assign(catalog.create(place.project, undefined, "original"), { name: "work", path });
		const fork = await client.request<catalog.Listing>({ op: "fork", channel: source.id });
		await kill(fork.id);
		const item = (await mapped()).worktrees.find(row => row.channel === fork.name);
		expect(item).toMatchObject({ state: "ready", path: fork.lane!.path, branch: `${fork.prefix}/work` });
		await remove(fork.id);
		expect(existsSync(fork.lane!.path)).toBe(false);
		expect(git(place.project, "rev-parse", `refs/heads/${fork.prefix}/work`)).toBeTruthy();
		expect(existsSync(path)).toBe(true);
	} finally { client.close(); await host.close(); }
}, 60_000);

test("a caller-supplied explicit chat-* worktree is not host disposal authority", async () => {
	const { record } = await local();
	const name = `chat-${ROOT_CONVERSATION_ID}`, path = join(catalog.paths(record.id).lanes, name);
	git(record.project, "worktree", "add", "-b", `${record.prefix}/${name}`, path, "HEAD");
	await assign(record, { name, path, base: "HEAD" });
	const item = (await mapped()).worktrees[0]!;
	expect(item.state).toBe("external");
	expect((await cleanup([item.key], "purge")).removed).toBe(0);
	await writeFile(join(path, "given.txt"), "the person's work");
	await archive(record.id, true);
	expect(existsSync(path)).toBe(true);
	expect(catalog.read(record.id).chatLanes).toBeUndefined();
	await remove(record.id);
	expect(await readFile(join(path, "given.txt"), "utf8")).toBe("the person's work");
	expect(git(record.project, "for-each-ref", "refs/neuve/snapshots/")).toBe("");
});

async function storageHost(place: Awaited<ReturnType<typeof setup>>, script: string, isolates?: string) {
	const host = await startHost({ models: () => [{ provider: "faux", modelId: "coder", efforts: ["off"] }], config: {
		home: place.home, lanes: place.lanes, isolates, user: "owner", port: 0,
		...(isolates && process.env.NEUVE_TEST_MICROVM_RUNTIME === "kvm" ? { hosted: true, guestRuntime: "kvm" as const } : {}),
		environment: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), ACE_CONFIG_HOME: join(place.home, "settings"), NEUVE_TEST_SCRIPT: script, NEUVE_TEST_OFFERED_TOOLS: script + ".tools" },
		worker: [process.execPath, "--preload", join(import.meta.dir, "fixtures/memory-secrets.ts"), ...(process.env.NEUVE_TEST_TSCONFIG ? ["--tsconfig-override", process.env.NEUVE_TEST_TSCONFIG] : []), join(import.meta.dir, "worker.ts")],
	} });
	const client = new GatewayClient(host.url, host.token);
	await new Promise<void>(resolve => {
		const stop = client.subscribe(() => { if (client.status === "open") { stop(); resolve(); } });
		if (client.status === "open") { stop(); resolve(); }
	});
	const turn = async (id: string) => {
		const { submission } = await client.channel<{ submission: number }>(id, { op: "ask", author: "owner", text: "Check notes", attended: true });
		expect(await client.channel(id, { op: "wait", submission })).toBe("done");
	};
	return { host, client, turn };
}

for (const kind of ["forked", "relocated", "named", "sandboxed"]) test.skipIf(kind === "sandboxed" && !process.env.NEUVE_TEST_VM_FOLDER)(`a ${kind} worktree follows its chat and restores its draft when the same chat returns after purge`, async () => {
	const place = await setup();
	const fork = kind === "forked" || kind === "relocated";
	const isolates = kind === "sandboxed" ? join(place.home, "isolates") : undefined;
	if (isolates) await mkdir(isolates);
	if (isolates && process.env.NEUVE_TEST_MICROVM_RUNTIME === "kvm") {
		const directory = join(place.root, "budget");
		const engine = await hostBudget({ directory, threads: 2 });
		if (!engine) throw new Error("Could not start the disposable agent pool");
		const previous = process.env.NEUVE_BUDGET_DIRECTORY;
		process.env.NEUVE_BUDGET_DIRECTORY = directory;
		onTestFinished(async () => {
			await engine.close();
			if (previous === undefined) delete process.env.NEUVE_BUDGET_DIRECTORY;
			else process.env.NEUVE_BUDGET_DIRECTORY = previous;
		});
	}
	const name = fork ? `chat-${ROOT_CONVERSATION_ID}` : isolates ? "build-notes" : "notes";
	const script = join(place.root, "lanes.json");
	await writeFile(script, JSON.stringify([
		fork ? { text: "Source" } : { tool: "lane", args: { action: "start", name }, id: "switch" },
		{ tool: "write", args: { path: "notes.txt", content: isolates ? "Guest draft" : "Remember the draft" }, id: "write" },
		{ text: "Ready" },
		{ tool: "read", args: { path: "notes.txt" }, id: "read" },
		{ text: "Restored" },
	]));
	await writeFile(script + ".cursor", "0");
	const { host, client, turn } = await storageHost(place, script, isolates);
	let active: string | undefined;
	try {
		if (isolates) {
			const folder = await realpath(await mkdtemp(join(process.env.NEUVE_TEST_VM_FOLDER!, "lane ")));
			roots.push(folder);
			await configureVm({ op: "vm-configure", enabled: true, folder });
		}
		const source = catalog.create(place.project, undefined, "notes");
		if (isolates) active = source.id;
		if (kind === "relocated") {
			await turn(source.id);
			const moved = join(place.root, "more space");
			await rename(place.lanes, moved);
			await expect(client.request({ op: "fork", channel: source.id })).rejects.toThrow("Reconnect the lanes folder");
			await symlink(moved, place.lanes);
		} else if (!isolates) await rm(place.lanes, { recursive: true });
		if (kind === "forked") await turn(source.id);
		const { id, prefix } = fork ? await client.request<catalog.Listing>({ op: "fork", channel: source.id }) : source;
		await turn(id);
		const path = join(place.lanes, id, name);
		const draft = join(path, "notes.txt");
		await kill(id);
		const guest = chatRefs(id, ROOT_CONVERSATION_ID, path).work;
		if (isolates) {
			expect(git(place.project, "show", `${guest}:notes.txt`)).toBe("Guest draft");
			await writeFile(draft, "Remember the draft");
		}
		expect(await readFile(draft, "utf8")).toBe("Remember the draft");
		const view = await mapped();
		expect(view.problem).toBeUndefined();
		expect(view.worktrees).toHaveLength(2);
		const picked = view.worktrees.find(item => item.path === path)!;
		expect(picked).toMatchObject({ chat: ROOT_CONVERSATION_ID, branch: `${prefix}/${name}`, state: "ready" });
		expect((await cleanup([picked.key], "purge")).removed).toBe(1);
		expect(existsSync(path)).toBe(false);
		const snapshot = `refs/neuve/${isolates ? "host-snapshots" : "snapshots"}/${prefix}/${name}`;
		expect(git(place.project, "show", `${snapshot}:notes.txt`)).toBe("Remember the draft");
		if (isolates) {
			expect(catalog.read(id).chatLanes?.[name]?.path).toBe(path);
			const targets = (await vmStorage()).guests.map(g => g.key);
			expect(targets).toHaveLength(1);
			expect(await cleanupVms({ op: "vm-cleanup", action: "purge", targets, confirm: true })).toEqual({ removed: 1, kept: [] });
			expect(git(place.project, "show", `refs/neuve/snapshots/${prefix}/${name}:notes.txt`)).toBe("Guest draft");
		}
		await turn(id);
		if (isolates) {
			await kill(id);
			expect(git(place.project, "show", `${guest}:notes.txt`)).toBe("Guest draft");
		}
		expect(await readFile(draft, "utf8")).toBe("Remember the draft");
		expect(git(path, "status", "--porcelain")).toBe("?? notes.txt");
		expect(git(place.project, "for-each-ref", "refs/neuve/snapshots", "refs/neuve/host-snapshots")).toBe("");
		expect((await mapped()).worktrees.find(item => item.path === path)?.key).not.toBe(picked.key);
	} catch (error) {
		if (active) for (const name of ["host", "channel-" + active]) {
			const log = await readFile(join(place.home, "logs", name + ".jsonl"), "utf8").catch(() => "");
			for (const line of log.split("\n")) {
				if (line.includes('"event":"isolate.') && /"level":"(warn|error)"/.test(line)) console.error(line);
			}
		}
		throw error;
	} finally {
		try { if (active) await remove(active); }
		finally { client.close(); await host.close(); }
	}
}, kind === "sandboxed" ? 900_000 : 180_000);

test("an owner's messages and approvals reach a cloud channel without private worker fields", async () => {
	const place = await setup();
	const { host, client } = await storageHost(place, join(place.root, "unused"));
	const service = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch(request, server) { if (!server.upgrade(request)) return new Response(null, { status: 400 }); },
		websocket: { message(socket, message) {
			const { id, trace, ...body } = JSON.parse(String(message));
			socket.send(JSON.stringify({ id, ok: true, value: body }));
		} },
	});
	const domain = spyOn(tailnet, "domain").mockResolvedValue("fixture.ts.net");
	const key = spyOn(keys, "key").mockResolvedValue("fixture");
	try {
		const { id } = catalog.save(catalog.draft(place.project, undefined, "cloud", service.url.origin));
		const ask = { op: "ask", author: "owner", text: "Hello", attended: true } as const;
		const answer = { op: "approval-answer", author: "owner", requestId: "question", decision: "deny" } as const;
		const received = [await client.channel(id, ask), await client.channel(id, answer)];
		expect(RequestSchema.array().parse(received)).toEqual([ask, answer]);
	} finally {
		key.mockRestore();
		domain.mockRestore();
		client.close();
		await service.stop(true);
		await host.close();
	}
});

test("only the local owner's attended main chat can manage storage and each change needs its own answer", async () => {
	const place = await setup();
	const script = join(place.root, "storage.json");
	const chosen = join(place.root, "Work trees");
	await mkdir(chosen);
	const { host, client } = await storageHost(place, script);
	try {
		const old = catalog.create(place.project, undefined, "old");
		const lane = owned(old);
		const key = (await mapped()).worktrees[0]!.key;
		const record = catalog.create(place.project, undefined, "agent");
		const tool = "manage_storage";
		const run = async (args: unknown, attended: boolean, chat?: number) => {
			await writeFile(script, JSON.stringify([{ tool, args, id: crypto.randomUUID() }, { text: "Done" }]));
			await writeFile(script + ".cursor", "0");
			const { submission } = await client.channel<{ submission: number }>(record.id, {
				op: "ask", author: "owner", text: "Help with storage", attended, ...(chat && { chat }),
			});
			return client.channel(record.id, { op: "wait", submission });
		};
		const readOffer = async () => JSON.parse(await readFile(script + ".tools", "utf8"));
		const events: Event[] = [];
		type Prompt = Extract<Event, { kind: "approval-requests" }>["requests"][number];
		let next = Promise.withResolvers<Prompt>();
		await client.channel(record.id, { op: "watch", approvals: true }, { event(value) {
			events.push(value);
			if (value.kind !== "approval-requests") return;
			const open = value.requests.find(request => request.state.kind === "open");
			if (open) next.resolve(open);
		} });
		const decide = async (args: unknown, description: string, decision: "allow" | "deny") => {
			next = Promise.withResolvers<Prompt>();
			const done = run(args, true);
			const prompt = await Promise.race([next.promise, done.then(() => { throw new Error("Missing storage approval"); })]);
			expect(prompt.asked).toMatchObject({ kind: "server-prompt", server: "Storage" });
			if (prompt.asked.kind !== "server-prompt") throw new Error("Missing storage question");
			expect(prompt.asked.message).toContain(description);
			const answer = { op: "approval-answer" as const, author: "owner", requestId: prompt.requestId, decision };
			const other = await Connection.running(record.id);
			try { await expect(other!.request(answer)).rejects.toThrow("local owner"); }
			finally { other?.close(); }
			await client.channel(record.id, answer);
			expect(await done).toBe("done");
		};
		const budget = { action: "budget", gib: 4 };
		expect(HostRequestSchema.safeParse({ op: "channel", channel: record.id,
			request: { op: "ask", author: "owner", attended: true, text: "spoof", localOwner: true } }).success).toBe(false);
		expect(await run({ action: "inspect" }, true)).toBe("done");
		expect((await readOffer()).tools).toContain(tool);
		const result = events.find(event => event.kind === "result");
		expect(result?.error).toBe(false);
		expect(result?.text).toContain(lane.path);
		expect(result?.text).toContain("budgetBytes");
		expect((await mapped()).worktrees).toContainEqual(expect.objectContaining({ channel: record.name, chat: ROOT_CONVERSATION_ID, state: "busy" }));
		const usage = () => client.request<{ enabled: boolean; budgetBytes: number | null }>({ op: "vm-storage" });
		await decide(budget, "4 GiB", "deny");
		expect((await usage()).budgetBytes).toBeNull();
		await decide(budget, "4 GiB", "allow");
		expect((await usage()).budgetBytes).toBe(4 * 1024 ** 3);
		await decide({ action: "microvms", enabled: false }, "Turn off microVMs", "allow");
		expect((await usage()).enabled).toBe(false);
		await decide({ action: "folder", kind: "projects", folder: chosen }, chosen, "deny");
		expect(await client.request({ op: "folder" })).toBe("~/code");
		await decide({ action: "folder", kind: "projects", folder: chosen }, chosen, "allow");
		expect(await client.request({ op: "folder" })).toBe(chosen);
		await decide({ action: "folder", kind: "projects", folder: null }, "default folder", "allow");
		expect(await client.request({ op: "folder" })).toBe("~/code");
		await decide({ action: "folder", kind: "worktrees", folder: chosen }, chosen, "allow");
		expect(lanePreferences().lanesFolder).toBe(chosen);
		await decide({ action: "purge", kind: "worktrees", targets: [key] }, lane.branch, "deny");
		expect(existsSync(lane.path)).toBe(true);
		await decide({ action: "prune", kind: "worktrees", targets: [key] }, lane.branch, "allow");
		expect(existsSync(lane.path)).toBe(false);
		expect(await run({ action: "purge", kind: "worktrees", targets: [key] }, true)).toBe("done");
		expect(events.findLast(event => event.kind === "result")?.text).toContain("selection changed");
		expect(await run({ action: "budget", gib: null }, false)).toBe("done");
		expect((await readOffer()).tools).not.toContain(tool);
		const { chat: child } = await client.channel<{ chat: number }>(record.id, { op: "chat", author: "owner" });
		expect(await run({ action: "budget", gib: null }, true, child)).toBe("done");
		expect((await readOffer()).tools).not.toContain(tool);
		await client.channel(record.id, { op: "share", author: "owner", shared: true });
		expect(await run({ action: "budget", gib: null }, true)).toBe("done");
		expect((await readOffer()).tools).not.toContain(tool);
		expect((await usage()).budgetBytes).toBe(4 * 1024 ** 3);
	} finally { client.close(); await host.close(); }
}, 60_000);

test("native catalog creation reaches shell/files on first worker turn; archive/unarchive restores work, history and the Diff base", async () => {
	const place = await setup();
	const custom = join(place.root, "custom");
	await mkdir(custom);
	const script = join(place.root, "s.json");
	await writeFile(script, JSON.stringify([
		{ tool: "bash", args: { command: "pwd; git branch --show-current; git rev-parse --git-common-dir" }, id: "first-shell" },
		{ tool: "write", args: { path: "committed.txt", content: "keep me" }, id: "first-file" },
		{ tool: "lane", args: { action: "switch", name: `chat-${ROOT_CONVERSATION_ID}`, base: "main" }, id: "set-diff-base" },
		{ text: "First command done" },
		{ tool: "bash", args: { command: "pwd; cat committed.txt" }, id: "reopened-shell" },
		{ text: "Reopened successfully" },
	]));
	await writeFile(`${script}.cursor`, "0");
	const { host, client } = await storageHost(place, script);
	let record: catalog.Listing | undefined;
	try {
		expect(await client.request<Settings>({ op: "settings" })).toMatchObject({ lanesFolder: place.lanes, branchPrefix: "neuve" });
		await client.request({ op: "preferences", lanesFolder: custom, branchPrefix: "worker.Test" });
		expect(await client.request<Settings>({ op: "settings" })).toMatchObject({ lanesFolder: custom, branchPrefix: "worker.Test" });
		// The CLI's native `ace new` writes the catalog, not the extension create path.
		record = catalog.create(place.project, undefined, "ordinary");
		expect(record.lane).toBeUndefined();
		await client.request({ op: "preferences", lanesFolder: "", branchPrefix: "" });
		const before = { head: git(place.project, "rev-parse", "HEAD"), index: await readFile(join(place.project, ".git/index")), status: git(place.project, "status", "--porcelain") };
		const events: Event[] = [];
		await client.channel(record.id, { op: "watch", queue: true, progress: true }, { event: value => events.push(value) });
		const { submission } = await client.channel<{ submission: number }>(record.id, { op: "ask", author: "owner", text: "First write-capable turn" });
		expect(await client.channel(record.id, { op: "wait", submission })).toBe("done");
		const lane = catalog.read(record.id).chatLanes![`chat-${ROOT_CONVERSATION_ID}`]!;
		expect(lane.path).toBe(join(custom, record.id, `chat-${ROOT_CONVERSATION_ID}`));
		expect(git(lane.path, "branch", "--show-current")).toBe(`worker.Test/ordinary/chat-${ROOT_CONVERSATION_ID}`);
		expect(lane.base).toBe("refs/heads/main");
		expect((await client.channel<Changes>(record.id, { op: "changes" })).against).toBe("refs/heads/main");
		expect(JSON.stringify(events.filter(event => event.kind === "result"))).toContain(lane.path);
		expect(await readFile(join(lane.path, "committed.txt"), "utf8")).toBe("keep me");
		expect(git(place.project, "rev-parse", "HEAD")).toBe(before.head);
		expect(await readFile(join(place.project, ".git/index"))).toEqual(before.index);
		expect(git(place.project, "status", "--porcelain")).toBe(before.status);
		git(lane.path, "add", "committed.txt");
		git(lane.path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "committed work");
		const retained = git(lane.path, "rev-parse", "HEAD");
		await writeFile(join(lane.path, "committed.txt"), "edited, not committed");
		await writeFile(join(lane.path, "draft.txt"), "untracked");
		await client.request({ op: "archive", channel: record.id, archived: true });
		expect(existsSync(lane.path)).toBe(false);
		expect(git(place.project, "rev-parse", `refs/heads/${lane.branch}`)).toBe(retained);
		const snapshot = `refs/neuve/snapshots/${lane.branch}`;
		expect(git(place.project, "rev-parse", `${snapshot}^`)).toBe(retained);
		await client.request({ op: "archive", channel: record.id, archived: true });
		await client.request({ op: "archive", channel: record.id, archived: false });
		// As for a channel that left its isolates with commits its lane didn't take: the chat's clone of the lane is listed, and they wait at its ref.
		const waiting = chatRefs(record.id, ROOT_CONVERSATION_ID, lane.path).head;
		git(place.project, "update-ref", waiting, git(place.project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "made in the isolate"));
		await mkdir(join(place.home, "isolates", "clones"), { recursive: true });
		await writeFile(join(place.home, "isolates", "clones", `neuve-${new Bun.CryptoHasher("sha256").update(record.id).digest("hex").slice(0, 12)}-${ROOT_CONVERSATION_ID}`), `${lane.path}\0`);
		const again = await client.channel<{ submission: number }>(record.id, { op: "ask", author: "owner", text: "Read the retained work" });
		expect(await client.channel(record.id, { op: "wait", submission: again.submission })).toBe("done");
		expect(git(lane.path, "rev-parse", "HEAD")).toBe(retained);
		expect(await readFile(join(lane.path, "committed.txt"), "utf8")).toBe("edited, not committed");
		expect(await readFile(join(lane.path, "draft.txt"), "utf8")).toBe("untracked");
		expect(git(lane.path, "status", "--porcelain")).toBe("M committed.txt\n?? draft.txt");
		expect(git(place.project, "for-each-ref", snapshot)).toBe("");
		expect((await client.channel<Changes>(record.id, { op: "changes" })).against).toBe("refs/heads/main");
		const info = await client.channel<ChannelInfo>(record.id, { op: "info" });
		expect(info.chats[0]?.id).toBe(ROOT_CONVERSATION_ID);
		const replay: Event[] = [];
		await client.channel(record.id, { op: "watch" }, { event: event => replay.push(event) });
		expect(JSON.stringify(replay)).toContain("First command done");
		expect(JSON.stringify(replay)).toContain("Reopened successfully");
		// The chat's first shell call in the lane after the worker started said where those commits wait.
		expect(JSON.stringify(replay)).toContain(`It waits in the project's repository at:\\n${waiting} (the commits made in ${lane.path})`);
		await client.request({ op: "archive", channel: record.id, archived: true });
	} finally { client.close(); await host.close(); }
}, 60_000);

// A main-only merge must leave a plain review on the project. Real lane work must exclude main's commits.
test("a plain review uses the lane only when its fork-point diff contains work", async () => {
	const { record, project } = await local();
	const lane = owned(record);
	const name = `chat-${ROOT_CONVERSATION_ID}`;
	const gitCommit = (cwd: string, ...args: string[]) => git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args);
	await writeFile(join(project, "main.txt"), "main\n");
	git(project, "add", ".");
	gitCommit(project, "commit", "-qm", "advance main");
	const main = git(project, "rev-parse", "HEAD");
	const read = () => nativeHandoff(record.id, { kind: "project-branch" }, {
		chat: ROOT_CONVERSATION_ID, lane: { name, path: lane.path, base: "refs/heads/main" }, items: [],
	});
	gitCommit(lane.path, "merge", "--no-ff", "--no-edit", "main");
	await expect(read()).rejects.toThrow("The selected range has no commits to review");

	git(lane.path, "reset", "--hard", lane.base);
	await writeFile(join(lane.path, "lane.txt"), "lane\n");
	git(lane.path, "add", ".");
	gitCommit(lane.path, "commit", "-qm", "lane work");
	gitCommit(lane.path, "merge", "--no-edit", "main");
	const review = await read();
	expect(review).toMatchObject({ base: main, head: git(lane.path, "rev-parse", "HEAD"), lane: name, branch: lane.branch });
	expect(git(project, "log", "--format=%s", `${review.base}..${review.head}`).split("\n")).toEqual([expect.stringMatching(/^Merge branch /), "lane work"]);
});
