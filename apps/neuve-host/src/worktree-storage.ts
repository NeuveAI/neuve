import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { apply } from "@earendil-works/chord/delta";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { BuildsDoc } from "@ace/channel";
import { LanesDoc } from "@ace/channel/external-lanes";
import { readAsItStandsAsync } from "@neuve/records-core/read-only";
import { SharedWork } from "@neuve/records-core/shared-work";
import { z } from "zod";

import * as catalog from "./catalog";
import { workspaceLanes } from "./lane-workspace";
import { failure, log } from "./log";
import { lanePreferences } from "./preferences";
import { verifyWorktree } from "./channel-create";
import { git, gitWorktrees, workLanes } from "./projects";
import type { StoredWorktree, WorktreeStorage } from "./protocol";
import { hasTerminal } from "./terminals";
import { allocated, diskKey } from "./vm-storage";

/** Git trusts these index flags even during removal. Only a verified omission in a sparse checkout can be skipped. */
export async function hiddenEdits(path: string) {
	const files = await git(path, ["ls-files", "-v", "-z", "--sparse"]);
	if (files.status !== 0) return "Git could not check the worktree index, so the worktree was kept.";
	for (const [, tag, file] of files.stdout.matchAll(/(?:^|\0)([a-zS]) ([^\0]+)/g)) {
		if (tag === "S" && file && !file.includes("\uFFFD")) {
			const omitted = await lstat(join(path, file)).then(() => false, error => error.code === "ENOENT");
			if (omitted) continue;
		}
		return `Git may be hiding edits to ${file}. Check the ${tag === "S" ? "skip-worktree" : "assume-unchanged"} flag before cleanup.`;
	}
}

/** Storage cleanup and plan merges both leave a checkout that Git cannot remove safely. */
export async function checkRemoval(project: string, path: string, branch: string) {
	await verifyWorktree(project, path, branch);
	// A merge, cherry-pick or revert in progress lives in Git's own state, which removal would drop, even with no file changed.
	for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
		if ((await git(path, ["rev-parse", "--quiet", "--verify", ref])).status === 0) throw new Error(`The lane has a ${ref.split("_")[0]!.toLowerCase().replace("cherry", "cherry-pick")} in progress, so it was kept`);
	}
	// A cherry-pick or revert series paused between commits, or a stopped git am, keeps only a folder in Git's state.
	for (const state of ["sequencer", "rebase-apply"]) {
		const found = await git(path, ["rev-parse", "--path-format=absolute", "--git-path", state]);
		if (found.status !== 0 || existsSync(found.stdout.trim())) throw new Error("The lane has a cherry-pick, revert or git am in progress, so it was kept");
	}
	// Git can omit a nested repository inside an ignored folder or a folder with tracked files.
	const nested = Bun.spawn(["find", ".", "-mindepth", "2", "-iname", ".git", "-print", "-quit"], { cwd: path, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
	if (await nested.exited !== 0) throw new Error("The worktree could not be inspected, so it was kept.");
	if (await new Response(nested.stdout).text()) throw new Error("The lane holds a nested repository, so it was kept");
	const hidden = await hiddenEdits(path);
	if (hidden) throw new Error(hidden);
}

/** A merged plan may prune only its own clean checkout. The caller retains the branch and mapping on refusal. */
export async function pruneMerged(project: string, path: string, branch: string, supplied: Set<string>) {
	try {
		if (supplied.has(path)) throw new Error("Another channel uses this worktree.");
		await checkRemoval(project, path, branch);
		return await git(project, ["worktree", "remove", "--", path], ["status.showUntrackedFiles=normal"]);
	} catch (error) {
		return { status: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
	}
}

const lanes = z.object({ lanes: z.record(z.string(), z.object({ path: z.string(), chat: z.int().positive() })) });

const plans = z.object({ records: z.record(z.string(), z.object({
	build: z.object({ branch: z.string().optional() }),
	starts: z.record(z.string(), z.object({
		lane: z.string(),
		brief: z.object({ chat: z.int().positive() }).optional(),
		worktree: z.object({ path: z.string(), branch: z.string() }).optional(),
	})),
})) });
type Holders = Record<string, { path: string; chat: number; branch?: string }>;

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
		// A retry renames the first implementer’s branch but keeps the original lane and checkout.
		if (!Object.keys(held).some(name => name.startsWith("build-"))) return held;
		const builds = plans.parse(current(BuildsDoc.definition.kind) ?? { records: {} });
		for (const { build, starts } of Object.values(builds.records)) {
			for (const { lane, brief, worktree } of Object.values(starts)) {
				const holder = held[lane];
				if (holder && holder.chat === brief?.chat && worktree && holder.path === worktree.path && worktree.branch === build.branch) {
					holder.branch = worktree.branch;
				}
			}
		}
		return held;
	});
	return value;
}

/** The same recorded branch and chat govern inventory, explicit cleanup and channel removal. */
export async function assignedLanes(file: string, prefix: string, trees: Awaited<ReturnType<typeof workLanes>>) {
	const held = trees.length ? await holders(file) : {};
	return trees.map(tree => {
		const holder = held[tree.name];
		const expected = holder?.branch ?? `${prefix}/${tree.name}`;
		return { ...tree, holder, expected };
	});
}

type Lane = Awaited<ReturnType<typeof assignedLanes>>[number];
type Entry = { id: string; lane: Lane; item: StoredWorktree };
type Inventory = { entries: Entry[]; problem?: string };
const reading = new SharedWork<Inventory>();

/** A matching branch alone never grants cleanup. Supplied worktrees and duplicate assignments stay read-only. */
async function channelEntries(record: catalog.Listing, listed: Awaited<ReturnType<typeof gitWorktrees>>,
	active: Set<string>, supplied: Set<string>, held = false): Promise<Entry[]> {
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
		const managed = dirname(path) === folder && !supplied.has(path)
			&& (given && record.lane?.hostCreated || saved?.path === path || holder?.path === path);
		const chat = holder?.path === path ? holder.chat : given ? ROOT_CONVERSATION_ID
			: saved?.path === path && /^chat-[1-9]\d*$/.test(name) ? Number(name.slice(5)) : null;
		const info = await lstat(path).catch(() => undefined);
		const current = info?.isDirectory() && await realpath(path).catch(() => undefined) === path;
		const link = current ? await lstat(join(path, ".git")).catch(() => undefined) : undefined;
		const state: StoredWorktree["state"] = !info ? "missing" : !current || !link?.isFile() ? "changed"
			: !managed ? "external" : !head || branch !== expected || (holder && holder.path !== path)
				|| (saved && (saved.path !== path || saved.branch !== branch)) ? "changed"
			: locked ? "locked" : busy || active.has(path) ? "busy" : "ready";
		const key = diskKey("worktree", id, project, path, branch, head, chat, info?.dev, info?.ino, info?.birthtimeMs, link?.ino, link?.size, link?.ctimeMs);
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
			const active = await workspaceLanes();
			const projects = new Map<string, Awaited<ReturnType<typeof gitWorktrees>>>();
			const entries: Entry[] = [];
			const failed: string[] = [];
			for (const record of records) {
				if (record.hosted || record.moving || record.compute) continue;
				try {
					let listed = projects.get(record.project);
					if (!listed) projects.set(record.project, listed = await gitWorktrees(record.project));
					const rows = await channelEntries(record, listed, active, supplied);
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
	const entries = await channelEntries(record, await gitWorktrees(record.project), await workspaceLanes(), catalog.storageChannels().supplied, true);
	const selected = entries.find(entry => entry.item.key === key);
	if (selected?.item.state !== "ready") throw new Error("The worktree changed or is in use. Refresh and check it again.");
	return selected.lane;
}
