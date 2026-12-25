import { existsSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { apply } from "@earendil-works/chord/delta";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { BuildsDoc } from "@ace/channel";
import { earlierCheckout, quote, RetainedWorktree } from "@ace/channel/git";
import { ensureLaneFolder, checkMissingWorktree, LanesDoc, lanePlans, planAssignments, relinkCheckout, separateRegistrations, worktreeExists, worktreeState } from "@ace/channel/external-lanes";
import { readAsItStandsAsync } from "@neuve/records-core/read-only";
import { SharedWork } from "@neuve/records-core/shared-work";
import { z } from "zod";

import * as catalog from "./catalog";
import { workspaceLanes } from "./lane-workspace";
import { failure, log } from "./log";
import { lanePreferences } from "./preferences";
import { verifyWorktree } from "./channel-create";
import { checkoutLink, git, gitWorktrees, prepareLaneRoot, workLanes, worktreeClaims, worktreeDirectory, worktreeKey } from "./projects";
import type { StoredWorktree, WorktreeStorage } from "./protocol";
import { hasTerminal } from "./terminals";
import { allocated, diskKey } from "./vm-storage";

export function prepareLaneFolder(directory: string) {
	return ensureLaneFolder(new NodeExecutionEnv({ cwd: dirname(directory) }), directory, BACKGROUND_CONTEXT, prepareLaneRoot);
}

/** Recovering a draft or removing its checkout must preserve work Git can hide from status. */
export async function hiddenEdits(path: string, removing = false) {
	const registration = await git(path, ["rev-parse", "--absolute-git-dir"]);
	if (registration.status !== 0) return "Git could not locate the worktree registration.";
	const dir = registration.stdout.replace(/\n$/, "");
	const { entries, reason } = await worktreeState(new NodeExecutionEnv({ cwd: path }), dir, BACKGROUND_CONTEXT);
	if (reason) return reason;
	// A submodule's history can live in the registration even after its working folder has gone.
	if (removing && entries.some(file => file.name === "modules")) throw new RetainedWorktree("Back up all files and push or back up local submodule commits first. To retire this checkout, use git worktree remove --force from the project. This deletes the local submodule history.");
	const files = await git(path, ["ls-files", "-v", "-z", "--sparse", "--stage"]);
	if (files.status !== 0) return "Git could not check the worktree index, so the worktree was kept.";
	// Git can report a clean worktree and remove files inside a submodule that was never initialized.
	if (removing) {
		for (const [, file] of files.stdout.matchAll(/(?:^|\0). 160000 [^\t\0]*\t([^\0]+)/g)) {
			if (!file || file.includes("\uFFFD")) return "Git could not identify a submodule folder, so the worktree was kept.";
			const empty = await readdir(join(path, file)).then(entries => !entries.length, error => error.code === "ENOENT");
			if (!empty) throw new RetainedWorktree(`Move the files in the submodule folder at ${join(path, file)} outside the worktree before removing it with Git.`);
		}
	}
	const absent: string[] = [];
	const kept = (file: string | undefined, flag = "skip-worktree") => `Git may be hiding edits to ${file}. Check the ${flag} flag before cleanup.`;
	for (const [, tag, file] of files.stdout.matchAll(/(?:^|\0)([a-zS]) [^\t\0]*\t([^\0]+)/g)) {
		if (tag === "S" && file && !file.includes("\uFFFD")) {
			const omitted = await lstat(join(path, file)).then(() => false, error => error.code === "ENOENT");
			if (omitted) {
				absent.push(file);
				continue;
			}
		}
		return kept(file, tag === "S" ? "skip-worktree" : "assume-unchanged");
	}
	if (!absent.length) return;
	// Git retains patterns after sparse checkout is disabled. A manual flag can hide a deletion inside the selection.
	const sparse = await git(path, ["config", "--bool", "core.sparseCheckout"]);
	if (sparse.status !== 0 || sparse.stdout.trim() !== "true") return kept(absent[0]);
	const included = await git(path, ["sparse-checkout", "check-rules", "-z"], [], undefined, undefined, absent.join("\0") + "\0");
	if (included.status !== 0) return "Git could not check the sparse selection. First clear skip-worktree on files you meant to delete. Then run git sparse-checkout disable in this worktree to restore all other skipped files. Save your changes before setting new rules.";
	if (included.stdout) return kept(included.stdout.split("\0", 1)[0]);
}

/** A detached or switched duplicate can be kept without losing the channel's other work. */
export async function checkChangedCheckout(project: string, path: string, count: number) {
	const link = await checkoutLink(path);
	if (link?.missing) throw new RetainedWorktree(`Git no longer has the index at ${link.missing}. Back up this folder before trying to recover its files.`);
	if (!link?.dir) return;
	if (count > 1) {
		await verifyWorktree(project, path);
		await separateRegistrations(new NodeExecutionEnv({ cwd: project }), path, BACKGROUND_CONTEXT, count, link.dir);
	} else {
		// A previous attempt can have separated this checkout before another lane stopped deletion.
		const rows = await git(project, ["worktree", "list", "--porcelain", "-z"]);
		if (!rows.stdout.includes(`\0locked ${earlierCheckout} for ${quote(path)}. `)) return;
	}
	throw new RetainedWorktree("This checkout is on another branch or a detached commit. Back up its files and commits before removing it with Git.");
}

async function checkWorkspace(path: string) {
	const workspaces = await workspaceLanes();
	const name = await worktreeClaims(workspaces.keys())(path);
	const scratch = name && workspaces.get(name);
	if (scratch) throw new Error(`A validation workspace at ${scratch} is using this worktree. Run neuve workspace lane stop from the worktree. If the record is damaged, confirm the workspace has stopped before moving its folder out of the validation directory. Then retry.`);
}

/** Storage cleanup and plan merges both leave a checkout that Git cannot remove safely. */
export async function checkRemoval(project: string, path: string, branch: string, count: number) {
	const env = new NodeExecutionEnv({ cwd: project });
	await checkWorkspace(path);
	const present = await worktreeExists(env, path, BACKGROUND_CONTEXT);
	if (!present && !await relinkCheckout(env, path, branch, count, BACKGROUND_CONTEXT)) throw new Error(`The worktree at ${path} is missing. Reconnect its drive or move it back before trying again.`);
	await verifyWorktree(project, path, branch);
	const hidden = await hiddenEdits(path, true);
	// A checkout elsewhere can keep its Git directory inside an ignored folder in this lane.
	const nested = Bun.spawn(["find", ".", "-mindepth", "2", "(", "-iname", ".git", "-prune", "-o", "-name", "HEAD", ")", "-print0"], { cwd: path, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
	const markers = await new Response(nested.stdout).text();
	if (await nested.exited !== 0 || markers.includes("\uFFFD")) throw new Error("The worktree could not be inspected, so it was kept.");
	const nestedAt = (dir: string) => new RetainedWorktree(`This worktree holds a nested repository at ${dir}. Back up local files and commits. For a download, follow your package manager’s removal instructions and check that the folder is gone.`);
	const folders: string[] = [];
	const registrations: string[] = [];
	const indexed = new Set<string>();
	for (const marker of markers.split("\0")) {
		if (!marker) continue;
		const dir = dirname(join(path, marker));
		if (!marker.endsWith("/HEAD")) throw nestedAt(dir);
		const entries = await readdir(dir);
		if (!entries.includes("objects") || !entries.includes("refs")) continue;
		if (entries.includes("gitdir") || entries.includes("commondir")) throw nestedAt(dir);
		if (entries.includes("worktrees")) registrations.push(join(dirname(marker), "worktrees"));
		const folder = join(dirname(marker), "/");
		folders.push(folder);
		if (entries.includes("index")) indexed.add(folder);
	}
	if (folders.length) {
		// The index also lists newly staged repositories. Only a committed fixture can be recovered from the branch.
		const literal = { GIT_LITERAL_PATHSPECS: "1" };
		// Git can precompose a filename that the Mac filesystem lists in decomposed form.
		const key = (file: string) => process.platform === "darwin" ? file.normalize("NFC") : file;
		const repository = (files: string) => {
			const first = key(files.split("\0", 1)[0]!);
			return nestedAt(join(path, folders.find(folder => first.startsWith(key(folder))) ?? first, "."));
		};
		// A committed test repository can include example worktrees. A new or changed registration may belong to a live checkout.
		if (registrations.length) {
			const links = await git(path, ["status", "--porcelain", "-z", "--ignored", "--untracked-files=all", "--", ...registrations], [], literal);
			if (links.status !== 0 || links.stderr) throw new Error("Git could not check for linked worktrees.");
			if (links.stdout) throw repository(links.stdout.slice(3));
		}
		const tracked = await git(path, ["ls-tree", "-z", "--name-only", "HEAD", "--", ...folders.map(folder => join(folder, "HEAD"))], [], literal);
		if (tracked.status !== 0) throw new Error("Git could not check for committed test repositories.");
		const fixtures = new Set(tracked.stdout.split("\0").map(key));
		// Even an ignored bare clone can be the only copy of a branch.
		const kept = folders.find(folder => !fixtures.has(key(join(folder, "HEAD"))));
		if (kept) throw nestedAt(join(path, kept, "."));
		// A separate working copy can keep its index here. Git omits even its empty storage directories.
		// In a bare fixture, a draft can save new objects unless the parent ignores them.
		for (const working of [true, false]) {
			const stores = folders.filter(folder => indexed.has(folder) === working);
			if (!stores.length) continue;
			const ignoredOnly = working ? [] : ["--ignored", "--exclude-standard"];
			const omitted = await git(path, ["ls-files", "-z", "--others", ...ignoredOnly, "--directory", "--", ...stores], [], literal);
			if (omitted.status !== 0 || omitted.stderr) throw new Error("Git could not check the files inside the test repositories.");
			if (omitted.stdout) throw repository(omitted.stdout);
		}
	}
	if (hidden) throw new Error(hidden);
	if (count > 1 && present) {
		const live = await realpath((await git(path, ["rev-parse", "--absolute-git-dir"])).stdout.replace(/\n$/, ""));
		await separateRegistrations(env, path, BACKGROUND_CONTEXT, count, live);
	}
}

/** A merged plan may prune only its own clean checkout. The caller retains the branch and mapping on refusal. */
export async function pruneMerged(env: ExecutionEnv, path: string, branch: string, supplied: Set<string>) {
	const project = env.cwd;
	try {
		if (await worktreeClaims(supplied)(path)) throw new Error("Another channel uses this worktree.");
		const missing = await lstat(path).then(() => false, error => error.code === "ENOENT");
		const key = await worktreeKey(path);
		const registration = (await gitWorktrees(project)).find(tree => tree.path === key);
		if (registration && (registration.branch !== branch || registration.locked)) throw new Error("The plan’s worktree registration changed or is locked.");
		if (missing) {
			await checkWorkspace(path);
			const folder = await lstat(dirname(path)).catch(error => {
				if (error.code !== "ENOENT") throw error;
			});
			if (folder && !folder.isDirectory()) throw new Error(`The channel folder at ${dirname(path)} was replaced. Restore it before pruning this checkout.`);
			if (registration && registration.registrations > 1) throw new Error(`Restore the original checkout at ${path} before removing duplicate Git registrations.`);
			if (!registration) return { status: 0, stdout: "", stderr: "" };
			// A disconnected drive is not evidence that a plan’s checkout was deleted.
			if (!folder) throw new Error(`Restore the channel folder at ${dirname(path)} before pruning this checkout.`);
			await checkMissingWorktree(env, path, branch, BACKGROUND_CONTEXT);
		} else await checkRemoval(project, path, branch, registration?.registrations ?? 1);
		return await git(project, ["worktree", "remove", "--", path], ["status.showUntrackedFiles=normal"]);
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
		const current = info?.isDirectory() && await worktreeDirectory(path);
		const link = current ? await lstat(join(path, ".git")).catch(() => undefined) : undefined;
		const state: StoredWorktree["state"] = !info ? "missing" : !current || !link?.isFile() ? "changed"
			: !managed ? "external" : !head || branch !== expected || (holder && holder.path !== path)
				|| (saved && (saved.path !== path || saved.branch !== branch)) ? "changed"
			: locked ? "locked" : busy || await active(path) ? "busy" : "ready";
		const key = diskKey("worktree", id, project, path, branch, head, chat, lane.registrations, info?.dev, info?.ino, info?.birthtimeMs, link?.ino, link?.size, link?.ctimeMs);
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
