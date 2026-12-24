import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { apply } from "@earendil-works/chord/delta";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { LanesDoc } from "@ace/channel/external-lanes";
import { readAsItStandsAsync } from "@neuve/records-core/read-only";
import { SharedWork } from "@neuve/records-core/shared-work";
import { z } from "zod";

import * as catalog from "./catalog";
import { workspaceLanes } from "./lane-workspace";
import { failure, log } from "./log";
import { lanePreferences } from "./preferences";
import { gitWorktrees, workLanes } from "./projects";
import type { StoredWorktree, WorktreeStorage } from "./protocol";
import { hasTerminal } from "./terminals";
import { allocated, diskKey } from "./vm-storage";

const lanes = z.object({ lanes: z.record(z.string(), z.object({ path: z.string(), chat: z.int().positive() })) });

/** Read only pi's current session document. Inspecting storage must never start a channel or create its database. */
async function holders(file: string): Promise<z.infer<typeof lanes>["lanes"]> {
	if (!existsSync(file)) return {};
	if (await realpath(file) !== file) throw new Error("The channel store is outside this workspace.");
	const { kind } = LanesDoc.definition;
	// A second lane can change the document with a delta. Read the checkpoint and its tail in one snapshot.
	const { value: [base, ...updates] } = await readAsItStandsAsync(file, db => db.prepare(`SELECT r.kind, r.version, r.content
		FROM documents d JOIN document_revisions r ON d.id = r.document_id
		WHERE d.kind IN (?, ?) AND d.retired_at IS NULL
		AND r.seq >= (SELECT max(seq) FROM document_revisions WHERE document_id = d.id AND kind = 'base')
		ORDER BY r.seq`).all(kind, JSON.stringify(kind)));
	if (!base) return {};
	if (base.kind !== "base" || updates.some(row => row.kind !== "delta" || row.version !== base.version)) {
		throw new Error("Cannot verify which chat holds this worktree.");
	}
	let value: unknown = JSON.parse(String(base.content));
	for (const row of updates) value = apply(value, JSON.parse(String(row.content)));
	return lanes.parse(value).lanes;
}

type Lane = Awaited<ReturnType<typeof workLanes>>[number];
type Entry = { id: string; lane: Lane; item: StoredWorktree };
type Inventory = { entries: Entry[]; problem?: string };
const reading = new SharedWork<Inventory>();

/** A matching branch alone never grants cleanup. Supplied worktrees and duplicate assignments stay read-only. */
async function channelEntries(record: catalog.Listing, listed: Awaited<ReturnType<typeof gitWorktrees>>,
	active: Set<string>, supplied: Set<string>, held = false): Promise<Entry[]> {
	const { id, name: channel, project } = record;
	const paths = catalog.paths(record);
	const folder = paths.lanes ?? join(paths.base, "lanes");
	const trees = await workLanes(project, folder, record.lane, listed);
	if (!trees.length) return [];
	const assignments = await holders(paths.storage);
	const busy = record.busy || !held && catalog.isWorkerAlive(id) || hasTerminal(id);
	return Promise.all(trees.map(async lane => {
		const { name, path, branch, head, locked } = lane;
		const holder = assignments[name];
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
			: !managed ? "external" : !head || branch !== `${record.prefix}/${name}` || (holder && holder.path !== path)
				|| (saved && (saved.path !== path || saved.branch !== branch)) ? "changed"
			: locked ? "locked" : busy || active.has(path) ? "busy" : "ready";
		const key = diskKey("worktree", id, project, path, branch, head, chat, info?.dev, info?.ino, info?.birthtimeMs, link?.ino, link?.size, link?.ctimeMs);
		const item: StoredWorktree = { key, channel, chat, project, folder: managed ? dirname(folder) : dirname(path),
			path, branch: branch ?? null, state, bytes: null };
		return { id, lane, item };
	}));
}

export const suppliedPaths = (records: catalog.Listing[]) =>
	new Set(records.flatMap(record => record.lane && !record.lane.hostCreated ? [record.project, record.lane.path] : [record.project]));

/** One Git listing per project, including previous lane locations. Never size a tree during VM admission. */
export async function worktreeInventory(measure: boolean): Promise<Inventory> {
	const { outcome } = await reading.run({
		scope: "worktree-storage", key: JSON.stringify([catalog.home, measure]),
		run: async () => {
			const records = catalog.list();
			const supplied = suppliedPaths(records);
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
	const entries = await channelEntries(record, await gitWorktrees(record.project), await workspaceLanes(), suppliedPaths(catalog.list()), true);
	const selected = entries.find(entry => entry.item.key === key);
	if (selected?.item.state !== "ready") throw new Error("The worktree changed or is in use. Refresh and check it again.");
	return selected.lane;
}
