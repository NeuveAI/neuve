import { existsSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { apply } from "@earendil-works/chord/delta";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { BuildsDoc } from "@ace/channel";
import { laneLock, worktreeOperations, worktreeRefPrefixes, worktreeRootRefs } from "@ace/channel/git";
import { ensureLaneFolder, LanesDoc, lanePlans, planAssignments } from "@ace/channel/external-lanes";
import { readAsItStandsAsync } from "@neuve/records-core/read-only";
import { SharedWork } from "@neuve/records-core/shared-work";
import { z } from "zod";

import * as catalog from "./catalog";
import { workspaceLanes } from "./lane-workspace";
import { failure, log } from "./log";
import { lanePreferences } from "./preferences";
import { verifyWorktree } from "./channel-create";
import { git, gitWorktrees, prepareLaneRoot, workLanes, worktreeClaims } from "./projects";
import type { StoredWorktree, WorktreeStorage } from "./protocol";
import { hasTerminal } from "./terminals";
import { allocated, diskKey } from "./vm-storage";

export function prepareLaneFolder(directory: string) {
	return ensureLaneFolder(new NodeExecutionEnv({ cwd: dirname(directory) }), directory, BACKGROUND_CONTEXT, prepareLaneRoot);
}

/** Git can report a clean status while edits are hidden or a checkout still owns pending work. */
export async function checkLocalWork(path: string, removing = false) {
	const registration = await git(path, ["rev-parse", "--absolute-git-dir"]);
	if (registration.status !== 0) throw new Error("Git could not locate the worktree.");
	const dir = registration.stdout.replace(/\n$/, "");
	const files = await readdir(dir);
	for await (const lock of new Bun.Glob("**/*.lock").scan(dir)) throw new Error(`Git has work in progress at ${join(dir, lock)}.`);
	const roots = files.includes("reftable") ? ["--include-root-refs", ...worktreeRootRefs] : [];
	const refs = await git(path, ["for-each-ref", "--count=1", "--format=%(refname)", ...roots, ...worktreeRefPrefixes]);
	if (refs.status !== 0) throw new Error("Could not check the worktree’s Git references.");
	const operation = refs.stdout.trim() || files.find(name => name !== "locked" && worktreeOperations.includes(name));
	if (operation) throw new Error(`Git has work in progress in this checkout (${operation}).`);
	const index = await git(path, ["ls-files", "-v", "-z", "--sparse", "--stage"]);
	if (index.status !== 0 || /(?:^|\0)[a-z] /.test(index.stdout)) throw new Error("Check assume-unchanged entries before retrying cleanup.");
	if (/(?:^|\0)S /.test(index.stdout) && (await git(path, ["config", "--bool", "core.sparseCheckout"])).stdout.trim() !== "true") {
		throw new Error("Git can hide work marked skip-worktree. Check those files before retrying.");
	}
	if (!removing) return;
	if (files.includes("modules")) throw new Error(`Git keeps submodule history at ${join(dir, "modules")}.`);
	for (const [, file] of index.stdout.matchAll(/(?:^|\0). 160000 [^\t\0]*\t([^\0]+)/g)) {
		if (!file || file.includes("\uFFFD")) throw new Error("Git could not identify a submodule folder.");
		const folder = join(path, file);
		const empty = await readdir(folder).then(entries => !entries.length, error => error.code === "ENOENT");
		if (!empty) throw new Error(`This worktree contains a submodule at ${folder}.`);
	}
}

/** Storage cleanup and plan merges use the same release path. Only Neuve's lock can be lifted. */
export async function removeWorktree(project: string, path: string, branch: string, save?: () => Promise<string | undefined>) {
	const workspaces = await workspaceLanes();
	const active = await worktreeClaims(workspaces.keys())(path);
	if (active) throw new Error(`A validation workspace at ${workspaces.get(active)} is using this worktree.`);
	const row = await verifyWorktree(project, path, branch);
	if (row.locked) throw new Error("This worktree is locked.");
	// Ignored nested and bare repositories may contain the only copy of a commit.
	const nested = Bun.spawn(["find", ".", "-mindepth", "2", "(", "-iname", ".git", "-prune", "-o", "-name", "HEAD", ")", "-print0"], { cwd: path, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
	const markers = await new Response(nested.stdout).text();
	if (await nested.exited !== 0 || markers.includes("\uFFFD")) throw new Error("Could not check for nested repositories.");
	for (const marker of markers.split("\0")) {
		if (!marker) continue;
		const folder = dirname(join(path, marker));
		if (marker.endsWith("/HEAD")) {
			if (!existsSync(join(folder, "objects")) || !existsSync(join(folder, "refs"))) continue;
			// A bare test fixture can be committed in full. An ignored object can be a private commit.
			const changed = await git(path, ["status", "--porcelain", "--ignored", "--untracked-files=all", "--", `:(literal)${folder}`]);
			if (changed.status === 0 && !changed.stdout) continue;
		}
		throw new Error(`This worktree contains a nested repository or submodule at ${folder}.`);
	}
	await checkLocalWork(path, true);
	const snapshot = await save?.();
	if (row.managedLock) {
		const unlocked = await git(project, ["worktree", "unlock", "--", path]);
		if (unlocked.status !== 0) throw new Error(unlocked.stderr.trim() || "Could not unlock this worktree.");
	}
	const result = await git(project, ["worktree", "remove", ...(snapshot ? ["--force"] : []), "--", path], ["status.showUntrackedFiles=normal"]);
	if (result.status !== 0 && row.managedLock) {
		const lock = await git(project, ["worktree", "lock", "--reason", laneLock, "--", path]);
		if (lock.status !== 0) result.stderr += `\nCould not restore the worktree lock at ${path}.`;
	}
	return { ...result, snapshot };
}

/** A merged plan keeps its branch and assignment when its checkout is unavailable. */
export async function pruneMerged(env: ExecutionEnv, path: string, branch: string, supplied: Set<string>) {
	try {
		if (await worktreeClaims(supplied)(path)) throw new Error("Another channel uses this worktree.");
		return await removeWorktree(env.cwd, path, branch);
	} catch (error) {
		return { status: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
	}
}

const lanes = z.object({ lanes: z.record(z.string(), z.object({ path: z.string(), chat: z.int().positive(), planChat: z.int().positive().optional() })) });

type Holders = Record<string, { path: string; chat: number; planChat?: number; planBranch?: string }>;

/** Read the lane and its plan at the same revision without starting a channel or creating its database. */
async function holders(file: string): Promise<Holders> {
	if (!existsSync(file)) return {};
	if (await realpath(file) !== file) throw new Error("The channel store is outside this workspace.");
	const { value } = await readAsItStandsAsync(file, db => {
		const current = (kind: string) => {
			const [base, ...updates] = db.prepare(`SELECT r.kind, r.version, r.content
				FROM documents d JOIN document_revisions r ON d.id = r.document_id
				WHERE d.kind IN (?, ?) AND d.retired_at IS NULL
				AND r.seq >= (SELECT max(seq) FROM document_revisions WHERE document_id = d.id AND kind = 'base')
				ORDER BY r.seq`).all(kind, JSON.stringify(kind));
			if (!base) return;
			if (base.kind !== "base" || updates.some(row => row.kind !== "delta" || row.version !== base.version)) {
				throw new Error("Cannot verify which chat holds this worktree.");
			}
			let state: unknown = JSON.parse(String(base.content));
			for (const row of updates) state = apply(state, JSON.parse(String(row.content)));
			return state;
		};
		const held: Holders = lanes.parse(current(LanesDoc.definition.kind) ?? { lanes: {} }).lanes;
		if (!Object.keys(held).some(name => name.startsWith("build-"))) return held;
		return planAssignments(held, lanePlans.parse(current(BuildsDoc.definition.kind) ?? { records: {} }));
	});
	return value;
}

/** The same recorded branch and chat govern inventory, explicit cleanup and channel removal. */
export async function assignedLanes(file: string, prefix: string, trees: Awaited<ReturnType<typeof workLanes>>) {
	const held = trees.length ? await holders(file) : {};
	return trees.map(tree => {
		const holder = held[tree.name];
		const expected = holder?.planBranch ?? `${prefix}/${tree.name}`;
		return { ...tree, holder, expected };
	});
}

type Lane = Awaited<ReturnType<typeof assignedLanes>>[number];
type Entry = { id: string; lane: Lane; item: StoredWorktree };
type Inventory = { entries: Entry[]; problem?: string };
const reading = new SharedWork<Inventory>();

/** A matching branch alone never grants cleanup. Supplied worktrees and duplicate assignments stay read-only. */
async function channelEntries(record: catalog.Listing, listed: Awaited<ReturnType<typeof gitWorktrees>>,
	active: ReturnType<typeof worktreeClaims>, supplied: ReturnType<typeof worktreeClaims>, held = false): Promise<Entry[]> {
	const { id, name: channel, project } = record;
	const paths = catalog.paths(record);
	const folder = paths.lanes ?? join(paths.base, "lanes");
	const trees = await assignedLanes(paths.storage, record.prefix, await workLanes(project, folder, record.lane, listed));
	const busy = record.busy || !held && catalog.isWorkerAlive(id) || hasTerminal(id);
	return Promise.all(trees.map(async lane => {
		const { name, path, branch, head, locked } = lane;
		const { holder, expected } = lane;
		const saved = record.chatLanes?.[name];
		const given = record.lane?.path === path;
		const managed = dirname(path) === folder && !await supplied(path)
			&& (given && record.lane?.hostCreated || saved?.path === path || holder?.path === path);
		const chat = holder?.path === path ? holder.chat : given ? ROOT_CONVERSATION_ID
			: saved?.path === path && /^chat-[1-9]\d*$/.test(name) ? Number(name.slice(5)) : null;
		const info = await lstat(path).catch(() => undefined);
		const current = info?.isDirectory() && (await lstat(dirname(path))).isDirectory();
		const link = current ? await lstat(join(path, ".git")).catch(() => undefined) : undefined;
		const state: StoredWorktree["state"] = !info ? "missing" : !current || !link?.isFile() ? "changed"
			: !managed ? "external" : !head || branch !== expected || (holder && holder.path !== path)
				|| (saved && (saved.path !== path || saved.branch !== branch)) ? "changed"
			: locked ? "locked" : busy || await active(path) ? "busy" : "ready";
		const key = diskKey("worktree", id, project, path, branch, head, chat, lane.managedLock, info?.dev, info?.ino, info?.birthtimeMs, link?.ino, link?.size, link?.ctimeMs);
		const item: StoredWorktree = { key, channel, chat, project, folder: managed ? dirname(folder) : dirname(path),
			path, branch: branch ?? null, state, bytes: null };
		return { id, lane, item };
	}));
}

/** One Git listing per project, including previous lane locations. Never size a tree during VM admission. */
export async function worktreeInventory(measure: boolean): Promise<Inventory> {
	const { outcome } = await reading.run({
		scope: "worktree-storage", key: JSON.stringify([catalog.home, measure]),
		run: async () => {
			const { records, supplied } = catalog.storageChannels();
			const active = worktreeClaims((await workspaceLanes()).keys());
			const external = worktreeClaims(supplied);
			const projects = new Map<string, Awaited<ReturnType<typeof gitWorktrees>>>();
			const entries: Entry[] = [];
			const failed: string[] = [];
			for (const record of records) {
				if (record.hosted || record.moving || record.compute) continue;
				try {
					let listed = projects.get(record.project);
					if (!listed) projects.set(record.project, listed = await gitWorktrees(record.project));
					const rows = await channelEntries(record, listed, active, external);
					for (const { item } of rows) {
						if (measure && item.state !== "missing" && item.state !== "changed") {
							item.bytes = await allocated(item.path).catch(() => null);
						}
					}
					entries.push(...rows);
				} catch (error) {
					log("warn", "worktree.inventory.failed", { channel: record.id, ...failure(error) });
					failed.push(record.name);
				}
			}
			const problem = failed.length ? `Could not read the worktrees for ${failed.map(name => "#" + name).join(", ")}.` : undefined;
			return { kind: "succeeded", value: { entries, ...(problem && { problem }) } };
		},
	});
	if (outcome.kind === "failed") throw outcome.error;
	return outcome.value;
}

export async function worktreeStorage(): Promise<WorktreeStorage> {
	const { entries, problem } = await worktreeInventory(true);
	return { folder: lanePreferences().lanesFolder || null, worktrees: entries.map(entry => entry.item), ...(problem && { problem }) };
}

/** Called only under the existing channel claim, immediately before saving or removing a lane. */
export async function selectedLane(record: catalog.Listing, key: string) {
	if (record.hosted || record.compute || record.moving || !catalog.owns(record.id)) throw new Error("This channel is unavailable.");
	const active = worktreeClaims((await workspaceLanes()).keys());
	const supplied = worktreeClaims(catalog.storageChannels().supplied);
	const entries = await channelEntries(record, await gitWorktrees(record.project), active, supplied, true);
	const selected = entries.find(entry => entry.item.key === key);
	if (selected?.item.state !== "ready") throw new Error("The worktree changed or is in use. Refresh and check it again.");
	return selected.lane;
}
