import {extendModels} from "./model-availability";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readdir, rm, rmdir, stat } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai";

import { checkoutSubject, laneSnapshots, legacySubject, missingLanesFolder, restoreDraft } from "@ace/channel/external-lanes";
import { type GitCommand, RetainedWorktree } from "@ace/channel/git";
import type { Changes, ChannelInfo, ModelRef } from "@ace/channel/protocol";
import { agentModels, available, choose, usable } from "@ace/channel/models";
import { endpointRef, isEndpoint } from "@neuve/runtime/routing";
import { readRouting } from "@neuve/runtime/routing-store";
import { SharedWork } from "@neuve/records-core/shared-work";

import * as catalog from "./catalog";
import { Connection, hostedAuth, request } from "./client";
import { frozen } from "./compute";
import { config } from "./config";
import { config as host, inside, requireHostedIsolation, settleIsolates } from "./host-config";
import { chatRefs, clonedChats, clonedFolders, isolateName, mirrorOf, sentDraftRef, teardown, teardownChannel, type Teardown } from "./isolate";
import { channelContainer, cleanupCheck, inventory, prepareVmRemoval } from "./vm-storage";
import { acquireAgent } from "../../../packages/harness/src/budget/pool.ts";
import { forkLane } from "./fork-origin";
import { refusal } from "./http";
import { models as providers } from "./keys";
import { preference } from "./preferences";
import { verifyWorktree } from "./channel-create";
import { checkout, git, workLanes, worktreeClaims } from "./projects";
import { isInactive, type HostRequest, type VmCleanup, type WorktreeCleanup } from "./extension-protocol";
import { failure, log } from "./log";
import { stopLaneWorkspaces } from "./lane-workspace";
import { assignedLanes, checkChangedCheckout, checkRemoval, hiddenEdits, prepareLaneFolder, selectedLane, worktreeInventory } from "./worktree-storage";

export function parseModel(value: string): ModelRef {
	const split = value.indexOf("/");
	if (split < 0 && isEndpoint(value)) {
		const endpoint = readRouting().endpoints.find(e => "endpoint:" + e.id === value);
		if (!endpoint?.verified) throw new Error("Choose a tested endpoint from the models list.");
		return endpointRef(endpoint);
	}
	if (split < 1) throw new Error("A model is written provider/id, such as openai/gpt-6-astra");
	return { provider: value.slice(0, split), modelId: value.slice(split + 1) };
}

export function modelName({ provider, modelId }: ModelRef) {
	return isEndpoint(provider) ? provider.split(":", 2).join(":") : provider + "/" + modelId;
}

/** Agent choices for the dashboard and command line. */
export async function models(): Promise<ModelRef[]> {
	return agentModels(await extendModels(available(providers())), readRouting());
}

export function modelOverride() {
	return config.model ? parseModel(config.model) : undefined;
}

/** Keep a missing server's identity so admission holds instead of sending its work to another account. */
export async function defaultModel(
	models: Models = providers(),
	workspace?: () => ModelRef | undefined | Promise<ModelRef | undefined>,
	listed?: (ref: ModelRef) => boolean,
): Promise<ModelRef> {
	for (const read of [modelOverride, preference]) {
		const ref = read();
		if (!ref) continue;
		if (isEndpoint(ref.provider) || (listed ? listed(ref) : await usable(models, ref).catch(() => false))) return ref;
	}
	return await workspace?.() ?? choose(models);
}

/** The Git top level containing `dir`, which needs a commit for lanes to start from. */
export async function project(dir: string): Promise<string> {
	dir = resolve(dir === "~" ? homedir() : dir.startsWith("~/") ? homedir() + dir.slice(1) : dir);
	if (!existsSync(dir)) throw new Error(`${dir} doesn't exist.`);
	const result = await git(dir, ["rev-parse", "--show-toplevel"]);
	if (result.status === null) throw new Error("Git is unavailable. Check Settings → Neuve Helper.");
	if (result.status !== 0) {
		throw new Error(`${dir} is not a Git repository. Initialize Git to start channels in it.`);
	}
	if ((await git(dir, ["rev-parse", "--verify", "-q", "HEAD"])).status !== 0) {
		throw new Error(`${dir} has no commits yet. Commit its files to start channels in it.`);
	}
	return result.stdout.trim();
}

/** Hosted channels are always reachable; local ones run while their worker does. */
export function isRunning(id: string): boolean {
	if (catalog.read(id).hosted) return true;
	return existsSync(catalog.paths(id).socket) && catalog.isWorkerAlive(id);
}

export { isWorkerAlive } from "./catalog";

/** Check the saved execution mode before stopping a worker, changing state or contacting a service. */
function managedRecord(id: string): catalog.Listing {
	const record = catalog.read(id);
	requireHostedIsolation(record);
	return record;
}

/** What the hosting service stores for a channel whose workspace is this host. */
export function hostedConfig(record: catalog.Listing) {
	return {
		version: 2,
		id: record.id,
		name: record.name,
		prefix: record.prefix,
		named: record.named,
		owner: record.owner,
		project: record.project,
		lanes: catalog.paths(record.id).lanes,
		model: record.model,
		workspace: `host:${hostname()}`,
	};
}

/**
 * Forks a channel into a new sibling channel in its project, seeded with the source's summary and
 * a link back to it. The root chat's lane continues in a new lane from its current commit, where
 * uncommitted work stays behind. The source is only read, never written.
 */
export async function fork(id: string, author: string): Promise<catalog.Listing> {
	const source = managedRecord(id);
	if (source.compute) {
		throw new Error(
			"Cloud compute channels can't be forked yet: their lanes are in the container.",
		);
	}
	const connection = await Connection.open(id);
	let info: ChannelInfo;
	let changes: Changes;
	try {
		[info, changes] = await Promise.all([
			connection.request<ChannelInfo>({ op: "info" }),
			connection.request<Changes>({ op: "changes" }),
		]);
	} catch (error) {
		const folder = catalog.paths(source).lanes;
		if (folder && !existsSync(dirname(folder))) throw missingLanesFolder(dirname(folder));
		throw error;
	} finally {
		connection.close();
	}
	const root = info.chats.find((chat) => chat.id === ROOT_CONVERSATION_ID);
	const record = catalog.fork(source, root?.model || source.model);
	const path = changes.lane ? await forkLane(record, changes.head, changes.lane) : undefined;
	const lane = changes.lane && path
		? {
			name: changes.lane,
			path,
			hostCreated: true as const,
			// The source's comparison base includes its work in the fork's Diff.
			base: changes.against ?? changes.base,
		}
		: undefined;
	const saved = catalog.save(lane ? { ...record, lane } : record);
	await (await import("./runtime-hooks")).runtimeHooks().onFork?.(id, record.id);
	await request(record.id, { op: "say", author, text: seed(info, changes, lane) });
	return saved;
}

function seed(info: ChannelInfo, changes: Changes, lane: { name: string } | undefined): string {
	const lines = [`Forked from #${info.name} (channel ${info.id}).`];
	if (info.summary) lines.push("", info.summary);
	if (lane) {
		const dirty = changes.dirs?.length
			|| changes.files.some((file) => file.state === "uncommitted" || file.state === "untracked");
		lines.push(
			"",
			`Lane ${lane.name} continues from ${changes.branch || "its lane"} at ${
				changes.head.slice(0, 12)
			}.${dirty ? " Its uncommitted changes stayed in the source." : ""}`,
		);
	}
	return lines.join("\n");
}

export async function kill(id: string, author?: string): Promise<void> {
	const { hosted, compute, owner } = managedRecord(id);
	const body = { op: "kill", author: author ?? owner } as const;
	if (hosted) {
		if (compute && await frozen(id)) return;
		return request<void>(id, body);
	}
	const connection = await Connection.running(id);
	if (!connection) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			(async () => {
				await connection.request(body);
				// The reply only confirms the abort; the worker closes sockets after storage and tools.
				await connection.closed;
			})(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`Channel ${id} did not close within 10 seconds`)),
					10_000,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
		connection.close();
	}
}

/** Archive or reopen a channel. Archive reports why a worktree or isolate was kept. */
export async function archive(
	id: string,
	archived: boolean,
	stopWorkspaces = stopLaneWorkspaces,
	author?: string,
): Promise<catalog.Listing & { kept?: string }> {
	if (archived) await kill(id, author);
	const record = { ...managedRecord(id), archived };
	catalog.write(record);
	if (archived && !record.hosted && !record.compute) {
		await stopChannelLaneWorkspaces(record, stopWorkspaces);
		const { left, offline } = await settled(record);
		const kept = [offline, (await disposeLanes(left)).kept, await disposeIsolates(left)].filter(Boolean).join("\n");
		return kept ? { ...left, kept } : left;
	}
	return record;
}

/** Restore can replace an ignored file or a link anywhere above it. Stop at the first missing component. */
async function roomForDraft(cwd: string, sent: string, draft: string) {
	const added = await git(cwd, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", sent, draft, "--"]);
	if (added.status !== 0 || added.stdout.includes("\uFFFD")) return false;
	for (const file of added.stdout.split("\0").filter(Boolean)) {
		let path = cwd;
		for (const part of file.split("/")) {
			path = join(path, part);
			const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : null);
			if (entry === undefined) break;
			if (!entry?.isDirectory() || path === join(cwd, file)) return false;
		}
	}
	return true;
}

/**
 * Moves an isolated channel whose VM runtime is gone onto host folders, for good. Only
 * a lane the host made moves, known by its folder and its branch, as archiving knows it: it takes
 * the commits its chat's clone last sent, then that clone's working tree when it was last sent on
 * those commits. A plan's lane, only a branch while isolated, is checked out first. Every other
 * folder is the person's and is never touched; a lane holding work of its own, one on another
 * branch, and one those commits don't follow from keep what they have. Each folder kept is logged
 * with the ref its commits wait at. The clones stay in their stopped VMs until the channel is
 * archived or deleted with the container back.
 */
export async function leaveIsolates(id: string): Promise<catalog.Listing> {
	if (host.hosted) throw new Error("Hosted chats cannot move to host folders");
	const record = catalog.read(id);
	const lanes = catalog.paths(record).lanes;
	const supplied = worktreeClaims(catalog.storageChannels().supplied);
	for (const { chat, cwd } of await clonedFolders(join(config.home, "isolates"), id)) {
		const { head, work } = chatRefs(id, chat, cwd);
		const commit = async (ref: string) => {
			const found = await git(record.project, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
			return found.status === 0 ? found.stdout.trim() : "";
		};
		const sent = await commit(head);
		const kept = (reason: string, error?: unknown) => log("warn", "isolate.left.kept", { channel: id, chat, path: cwd, ref: head, reason, ...(error ? failure(error) : {}) });
		if (!sent) { kept("nothing sent"); continue; }
		const name = lanes && cwd.startsWith(`${lanes}/`) ? cwd.slice(lanes.length + 1) : "";
		if (!lanes || !name || name.includes("/") || await supplied(cwd)) { kept("not a lane the host made"); continue; }
		const branch = `${record.prefix || record.name}/${name}`;
		if (!existsSync(cwd)) {
			const { host, ref } = laneSnapshots(name, branch);
			if (await commit(host ?? ref)) { kept("work of its own"); continue; }
			await prepareLaneFolder(lanes);
			await git(record.project, ["worktree", "add", "--", cwd, branch]);
		}
		if (!existsSync(join(cwd, ".git"))) { kept("no folder"); continue; }
		try { await verifyWorktree(record.project, cwd); }
		catch (error) { kept("not the original worktree", error); continue; }
		if ((await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() !== branch) { kept("on another branch"); continue; }
		// Do not let status.showUntrackedFiles=no hide the person's files from the restore.
		const own = await git(cwd, ["status", "--porcelain", "--untracked-files=all"], ["status.showUntrackedFiles=normal"]);
		if (own.status !== 0 || own.stdout.trim()) { kept("work of its own"); continue; }
		try {
			const hidden = await hiddenEdits(cwd);
			if (hidden) { kept(hidden); continue; }
		} catch (error) {
			kept("Git could not check for local work", error);
			continue;
		}
		if ((await git(cwd, ["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", sent])).status !== 0) { kept("the commits don't follow from it"); continue; }
		// A folder already ahead of the commits keeps its own; their working tree would undo them.
		const at = await git(cwd, ["rev-parse", "HEAD"]);
		const draft = await commit(work);
		const current = at.stdout.trim() === sent && draft && await commit(`${draft}^`) === sent;
		// A successful restore can skip sparse paths or leave a new file ignored by the host.
		if (current) {
			const restored = await roomForDraft(cwd, sent, draft) && await restoreDraft((args, input) => saveGit(cwd, args, [], undefined, input), draft).then(() => true, () => false);
			if (!restored || await laneTree(cwd).catch(() => "") !== await saveGit(cwd, ["rev-parse", `${draft}^{tree}`])) {
				const ref = sentDraftRef(id, chat, cwd, draft);
				const saved = await git(record.project, ["update-ref", "--no-deref", ref, draft, ""]);
				if (saved.status !== 0 && await commit(ref) !== draft) { kept("the full draft could not be saved"); continue; }
				log("info", "isolate.left.saved", { channel: id, chat, path: cwd, ref });
			}
			// Retire exactly the work the lane or its separate recovery ref now holds.
			const mirror = mirrorOf(join(config.home, "isolates"), record.project, channelContainer(record), isolateName(id, chat));
			const drop = ["update-ref", "--no-deref", "-d", work, draft] as const;
			if (!existsSync(mirror) || (await git(mirror, drop)).status === 0) await git(record.project, drop);
		}
		// A working tree not sent since the last commits stays in the VM.
		log("info", "isolate.left", { channel: id, chat, path: cwd, ...(current ? {} : { stale: work }) });
	}
	const left = { ...catalog.read(id), isolated: false };
	catalog.write(left);
	return left;
}

/**
 * Finds whether the local VM runtime runs before a channel's lanes and isolates are cleaned up, and
 * moves a channel still isolated without it onto host folders first, so its chats' work is in
 * its lanes when they are saved.
 */
async function settled(record: catalog.Listing): Promise<{ left: catalog.Listing; offline?: string }> {
	// A channel that left its isolates keeps its clone lists, and its VMs wait for the teardown.
	if (record.isolated || (await clonedFolders(join(config.home, "isolates"), record.id)).length) settleIsolates();
	if (!record.isolated || host.isolates) return { left: record };
	// An absent lanes drive leaves sent work in Git, without moving the channel to the host.
	const folder = catalog.paths(record).lanes;
	if (folder && !await stat(dirname(folder)).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	})) {
		return { left: record, offline: `The lanes folder at ${dirname(folder)} is offline. Its worktrees were left untouched.` };
	}
	return { left: await leaveIsolates(record.id) };
}

/** A missing flag with a remaining clone list identifies a move that predates mirror retirement. */
function leftIsolates(record: catalog.Listing) {
	return record.isolated === undefined ? "legacy" as const : !record.isolated;
}

/**
 * Returns the reason for each isolate kept. Archive waits for a missing runtime.
 * Delete can leave a VM on an absent drive only after saving each chat's sent work.
 */
async function disposeIsolates(record: catalog.Listing, removal = { absent: !host.isolates, abandon: false }): Promise<string | undefined> {
	try {
		const lanes = catalog.paths(record.id).lanes;
		const root = host.isolates ?? join(config.home, "isolates");
		const kept = await teardownChannel({
			admit: acquireAgent,
			root, ...removal, left: leftIsolates(record), channel: record.id, project: record.project, log,
			container: channelContainer(record),
			// As the channel's worker names them, so a lane's snapshot is keyed by its branch.
			...(host.lanes && lanes ? { lanes: { lanes, name: record.prefix || record.name } } : {}),
		});
		return kept.size ? [...kept].map(([chat, reason]) => `The isolate of chat ${chat} was kept: ${reason}`).join("\n") : undefined;
	} catch (error) {
		log("warn", "isolate.retained", { channel: record.id, ...failure(error) });
		return `The channel's isolates could not be torn down: ${error instanceof Error ? error.message : String(error)}`;
	}
}

const cleaning = new SharedWork<Teardown>();

/** Reuse the channel's owner. An attached worker must also forget its in-memory clone list. */
async function releaseVm(id: string, chat: number, key: string, action: "prune" | "purge"): Promise<Teardown> {
	const connection = await Connection.running(id);
	if (connection) {
		try {
			return await connection.request<Teardown>({ op: "release-vm", chat, action, key });
		} finally {
			connection.close();
		}
	}
	if (!catalog.lock(id)) return { kept: "The channel is busy." };
	try {
		const record = catalog.read(id);
		if (!catalog.owns(id) || record.busy || record.moving || record.hosted || record.compute || !host.isolates) {
			return { kept: "The channel is unavailable or busy." };
		}
		const lanes = catalog.paths(id).lanes;
		return await teardown({
			root: host.isolates, channel: id, project: record.project, chat, left: leftIsolates(record),
			container: channelContainer(record), log, admit: acquireAgent,
			cleanup: cleanupCheck(record, chat, action, key),
			...(host.lanes && lanes ? { lanes: { lanes, name: record.prefix || record.name } } : {}),
		});
	} finally {
		catalog.unlock(id);
	}
}

type CleanupRequest = Extract<HostRequest, { op: "vm-cleanup" | "worktree-cleanup" }>;

/** Check the whole selection before removing anything. Concurrent callers share the result for each generation. */
async function cleanupSelected<T, Label extends object>(
	{ op, action, confirm, targets }: CleanupRequest,
	read: () => Promise<T[]>,
	identify: (entry: T) => { key: string; label: Label },
	release: (entry: T) => Promise<Teardown>,
) {
	if (action === "purge" && !confirm) throw new Error("Confirm the purge first.");
	const selected = new Set(targets);
	const entries = (await read()).filter(entry => selected.has(identify(entry).key));
	if (selected.size !== entries.length) throw new Error("Storage has changed. Refresh and check the selection again.");
	const kept: (Label & { reason: string })[] = [];
	let removed = 0;
	for (const entry of entries) {
		const { key, label } = identify(entry);
		try {
			const { outcome } = await cleaning.run({
				scope: op, key: `${action}:${key}`,
				run: async () => ({ kind: "succeeded", value: await release(entry) }),
			});
			if (outcome.kind === "failed") throw outcome.error;
			if (outcome.value.kept) kept.push({ ...label, reason: outcome.value.kept });
			else removed++;
		} catch (error) {
			kept.push({ ...label, reason: error instanceof Error ? error.message : "Could not remove this item." });
		}
	}
	log("info", op === "vm-cleanup" ? "vm.cleanup" : "worktree.cleanup", { action, removed, kept: kept.length });
	return { removed, kept };
}

export function cleanupVms(request: Extract<CleanupRequest, { op: "vm-cleanup" }>): Promise<VmCleanup> {
	return cleanupSelected(request, async () => (await inventory()).disks,
		({ guest: { key, channel, chat } }) => ({ key, label: { channel, chat } }),
		async ({ guest: { state, chat, key }, record, unmanaged }) => {
			if (state === "kept") throw new Error("The runtime no longer has this guest. Its files have been kept for recovery.");
			if (state !== "stopped") throw new Error(`This guest is ${state}.`);
			if (unmanaged) throw new Error("The disk was moved outside Neuve. Its files have been left in place.");
			return releaseVm(record.id, chat, key, request.action);
		});
}

/** The channel claim excludes a worker starting between the final check and Git's removal. */
export function cleanupWorktrees(request: Extract<CleanupRequest, { op: "worktree-cleanup" }>): Promise<WorktreeCleanup> {
	return cleanupSelected(request, async () => (await worktreeInventory(false)).entries,
		({ item: { key, path } }) => ({ key, label: { path } }),
		async ({ id, item: { state, key } }) => {
			if (state !== "ready") throw new Error(`The worktree is ${state}.`);
			if (!catalog.lock(id)) throw new Error("This channel is busy.");
			try {
				const record = catalog.read(id);
				const lane = await selectedLane(record, key);
				await disposeLane(record, lane, request.action);
				return {};
			} finally { catalog.unlock(id); }
		});
}

async function stopChannelLaneWorkspaces(record: catalog.Listing, stop = stopLaneWorkspaces): Promise<void> {
	const paths = new Set(Object.values(record.chatLanes ?? {}).map(lane => lane.path));
	if (record.lane) paths.add(record.lane.path);
	const warn = (error: unknown) => log("warn", "lane.workspace.retained", { channel: record.id, ...failure(error) });
	try {
		await stop([...paths], warn);
	} catch (error) {
		warn(error);
	}
}

/** Report retained paths separately from work that still needs its channel to recover. */
async function disposeLanes(record: catalog.Listing): Promise<{ kept?: string; blocked?: string }> {
	// Without a lanes folder, any fork lanes lie inside the channel's own folder.
	const { lanes: directory, base } = catalog.paths(record);
	const folder = directory ?? join(base, "lanes");
	// An external checkout outlives a missing project. Leave it intact, and never treat an access error as absence.
	if (await lstat(record.project).then(() => false, error => error.code === "ENOENT")) return {};
	const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return [];
	});
	if (!entries.some(entry => entry.isDirectory() || entry.isSymbolicLink())) return {};
	const kept: string[] = [];
	let blocked: string | undefined;
	const retained = (path: string, error: unknown) => {
		log("warn", "lane.retained", { channel: record.id, path, ...failure(error) });
		const message = `Kept ${path}. ${error instanceof Error ? error.message : String(error)}`;
		kept.push(message);
		if (!(error instanceof RetainedWorktree) || inside(path, base)) blocked ??= message;
	};
	const lanes = await workLanes(record.project, folder).then(trees => assignedLanes(catalog.paths(record).storage, record.prefix, trees)).catch(error => {
		retained(folder, error);
		return [];
	});
	const supplied = worktreeClaims(catalog.storageChannels().supplied);
	for (const lane of lanes) {
		if (await supplied(lane.path) || !existsSync(lane.path)) continue;
		try { await disposeLane(record, lane, "purge"); }
		catch (error) { retained(lane.path, error); }
	}
	return { kept: kept.join("\n") || undefined, blocked };
}

async function disposeLane(record: catalog.Listing, { name, path, branch, locked, head, holder, expected, registrations }: Awaited<ReturnType<typeof assignedLanes>>[number], action: "prune" | "purge") {
	if (locked) throw new Error("This worktree is locked.");
	if (holder && holder.path !== path) throw new Error(`This chat uses a different worktree at ${holder.path}. Check its location before retrying.`);
	if (branch !== expected) await checkChangedCheckout(record.project, path, registrations);
	if (!branch) throw new Error(`Finish any rebase or bisect in progress first. Keep any detached commits on a branch before switching back to ${expected}.`);
	if (branch !== expected) throw new Error(`The work lane's Git registration changed. If you renamed the branch, rename it back to ${expected}. Otherwise, switch back to that branch.`);
	await checkRemoval(record.project, path, branch, registrations);
	// Do not let status.showUntrackedFiles=no hide work from Git's removal check.
	const visible = ["status.showUntrackedFiles=normal"];
	const status = await git(path, ["status", "--porcelain", "--untracked-files=all"], visible);
	if (status.status !== 0) throw new Error(status.stderr.trim() || "Git could not read the work lane's status");
	if (action === "prune" && status.stdout.trim()) throw new Error("The worktree has unsaved changes. Purge can save them first.");
	const refs = laneSnapshots(name, branch);
	const ref = record.isolated && refs.host ? refs.host : refs.ref;
	// An older named checkout can share a plan's naming pattern. Once removed, its branch alone cannot tell them apart.
	if (record.isolated && refs.host && head && !record.chatLanes?.[name]) {
		const current = catalog.read(record.id);
		catalog.write({ ...current, chatLanes: { ...current.chatLanes, [name]: { path, branch, base: head } } });
	}
	const snapshot = status.stdout.trim() ? await snapshotLane(record.project, path, ref) : undefined;
	if (!snapshot) {
		const saved = await git(path, ["for-each-ref", "--format=%(parent) %(subject)", ref]);
		if (saved.status !== 0 || saved.stdout.trim() === `${head} ${legacySubject(branch)}`) {
			throw new Error(`Check the earlier draft at ${ref} in Git before removing this worktree.`);
		}
	}
	const removed = await git(record.project, ["worktree", "remove", ...(snapshot ? ["--force"] : []), "--", path], visible);
	if (removed.status !== 0) {
		if (snapshot) {
			// Git can forget a worktree and delete part of it even when removal fails.
			const intact = await verifyWorktree(record.project, path, branch).then(
				async () => (await git(path, ["diff", "--quiet", snapshot, "--"])).status === 0,
				() => false,
			);
			if (!intact) throw new Error(`The draft is saved in Git at ${ref}. Check the remaining folder at ${path} and move any files you need before clearing it.`);
			await git(record.project, ["update-ref", "-d", ref, snapshot]);
		}
		throw new Error((removed.stderr || removed.stdout).trim() || "Git could not remove the work lane");
	}
	if (existsSync(path)) throw new Error("Git reported removal but the work lane folder remains");
	log("info", "lane.removed", { channel: record.id, path, branch, ...(snapshot ? { snapshot } : {}) });
}

async function saveGit(dir: string, args: GitCommand, config: string[] = [], env?: Record<string, string>, input?: string) {
	const result = await git(dir, args, config, env, undefined, input);
	if (result.status !== 0) throw new Error(`Could not save the lane's work (${(result.stderr || result.stdout).trim()})`);
	return args.includes("-z") ? result.stdout : result.stdout.trim();
}

/** The tree a lane would keep on removal, built without changing the user’s index. */
async function laneTree(path: string): Promise<string> {
	const scratch = await mkdtemp(join(tmpdir(), "neuve-snapshot-"));
	try {
		const index = { GIT_INDEX_FILE: join(scratch, "index") };
		const diff = (...args: string[]) => saveGit(path, ["diff", "--no-renames", "--name-only", "-z", ...args], ["diff.autoRefreshIndex=false"]);
		const listed = async (...args: string[]) => new Set((await diff(...args)).split("\0").filter(Boolean));
		// Only the live index distinguishes a deletion from a file omitted by sparse checkout.
		const deleted = await diff("--diff-filter=D", "--");
		if (deleted.includes("\uFFFD")) throw new Error("Cannot read the name of a deleted file. The worktree was kept.");
		await saveGit(path, ["read-tree", "HEAD"], [], index);
		if (deleted) await saveGit(path, ["update-index", "--force-remove", "-z", "--stdin"], [], index, deleted);
		await saveGit(path, ["add", "-A"], [], index);
		// Files omitted by sparse checkout look deleted in the temporary index, but an existing file must match.
		if ((await git(path, ["diff", "--quiet", "--no-ext-diff", "--diff-filter=d", "--"], [], index)).status !== 0) {
			throw new Error("The snapshot may miss local changes. Check the sparse checkout before retrying.");
		}
		const tree = await saveGit(path, ["write-tree"], [], index);
		// A later ignore rule can hide a staged addition even when its bytes still match the index.
		const staged = await listed("--cached");
		if (staged.size && [...await listed("--cached", tree, "--")].some(name => staged.has(name))) {
			throw new Error("The snapshot would lose staged changes. Commit them or save a binary patch outside the worktree before unstaging, then retry.");
		}
		// The cached diff omits files marked with git add -N, even when a later ignore rule hides them.
		const intent = await listed("--diff-filter=A", "--");
		if (intent.size) {
			const missing = [...await listed("--cached", "--ita-visible-in-index", "--diff-filter=A", tree, "--")].find(name => intent.has(name));
			if (missing) throw new Error(`The snapshot could not verify ${missing}, marked with git add -N. Commit the file or correct the ignore rule before retrying.`);
		}
		return tree;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

/**
 * Saves a lane's uncommitted and untracked work, as Codex does before it deletes a worktree: a commit
 * on top of the lane's HEAD, built in a temporary index and kept at the worktree's own ref.
 * Re-adding the lane from its branch restores it. Ignored files are not kept.
 */
async function snapshotLane(project: string, path: string, ref: string): Promise<string> {
	const tree = await laneTree(path);
	// A nested repository or submodule is only a pointer in a commit; its own files and history
	// would be lost, so such a lane is kept for Git's own removal check.
	for (const treeish of [tree, "HEAD"]) {
		if (/^160000 /m.test(await saveGit(path, ["ls-tree", "-r", treeish]))) throw new RetainedWorktree("This worktree tracks a submodule. Save its work separately and commit the parent changes before removing the worktree with Git.");
	}
	const commit = await saveGit(path, ["commit-tree", tree, "-p", "HEAD", "-m", await checkoutSubject(path)],
		["user.name=Neuve", "user.email=neuve@localhost"]);
	// Created only when absent, so an earlier snapshot that was never restored is not replaced.
	if ((await git(project, ["update-ref", ref, commit, ""])).status !== 0) {
		throw new Error(`Git could not save the draft. Check for an earlier snapshot at ${ref}. The worktree was kept.`);
	}
	if (await saveGit(project, ["rev-parse", "--verify", ref]) !== commit) throw new Error("The lane's snapshot was not saved");
	return commit;
}

/** Dormant workers retire only once idle, so only a live worker can have work in progress. */
async function busy(id: string): Promise<boolean> {
	const { hosted, compute } = managedRecord(id);
	if (compute && await frozen(id)) return false;
	const connection = hosted ? await Connection.hosted(hosted, id) : await Connection.running(id);
	if (!connection) return false;
	try {
		const { chats } = await connection.request<ChannelInfo>({ op: "info" });
		return chats.some((chat) => chat.busy);
	} finally {
		connection.close();
	}
}

/** Archives a project's inactive channels on this host, judged by this host's clock; returns their IDs. */
export async function archiveInactive(root: string): Promise<string[]> {
	const now = Date.now();
	const inactive = catalog.list().filter((record) => !record.archived && isInactive(record, now));
	const roots = await Promise.all(inactive.map((record) => checkout(record.project)));
	const open = inactive.filter((_, index) => roots[index]!.root === root);
	const idle = await Promise.all(open.map(async ({ id }) => (await busy(id)) ? undefined : id));
	const ids = idle.filter((id) => id !== undefined);
	await Promise.all(ids.map((id) => archive(id, true)));
	return ids;
}

/**
 * Kills the worker and keeps its lock, so a client still watching the channel cannot start another
 * worker over storage being removed. A worker that started before the lock is killed in turn.
 */
async function hold(id: string, author?: string): Promise<void> {
	for (let wait = 50; wait < 5000; wait *= 2) {
		await kill(id, author);
		if (catalog.lock(id)) return;
		await Bun.sleep(wait);
	}
	throw new Error("The channel's worker kept restarting; try deleting it again");
}

/** Remove a channel and report external checkouts retained with their Git history. */
export async function remove(id: string, author?: string): Promise<string | undefined> {
	const record = managedRecord(id);
	const { hosted, compute } = record;
	if (compute) {
		// The service's DELETE also deletes the channel and ends its run, which a frozen channel
		// (a failed start) would refuse to the host's own kill.
		const response = await fetch(`${hosted}/workspaces/${id}`, {
			method: "DELETE",
			headers: await hostedAuth(),
		});
		if (!response.ok) {
			const reason = await refusal(response, "Cloud compute");
			throw new Error(`${reason} The channel and its cloud workspace were kept.`);
		}
	} else if (hosted) {
		await kill(id, author);
		const response = await fetch(`${hosted}/channels/${id}`, {
			method: "DELETE",
			headers: await hostedAuth(),
		});
		if (!response.ok && response.status !== 404) {
			throw new Error(
				`${await refusal(response, "The hosting service")} The channel was not deleted.`,
			);
		}
	} else {
		await hold(id, author);
		await stopChannelLaneWorkspaces(record);
	}
	try {
		const base = catalog.dir(id);
		const { left, offline } = await settled(record);
		const removal = await prepareVmRemoval(left);
		const worktrees = await disposeLanes(left);
		if (worktrees.blocked) throw new Error(`A worktree could not be removed, so the channel was kept. ${worktrees.blocked}`);
		// Older forks can still be inside the channel after a different lanes folder is configured.
		const folder = join(base, "lanes");
		await rmdir(folder).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return;
			if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
			throw new Error(`The work lanes folder still contains files, so the channel was kept. Check ${folder} for hidden files. Back up any worktrees and their submodule history before removing them with Git.`);
		});
		const sandbox = removal.absent && left.vmStore && (await clonedChats(host.isolates ?? join(config.home, "isolates"), id)).length
			? `Sandbox storage at ${left.vmStore} was left untouched. Check that location for work the sandbox did not send.` : undefined;
		const kept = await disposeIsolates(left, removal);
		if (kept) throw new Error(`An isolate holds work that could not be saved, so the channel was kept.\n${kept}`);
		catalog.remove(id);
		return [offline, worktrees.kept, sandbox].filter(Boolean).join("\n") || undefined;
	} catch (error) {
		if (!hosted) catalog.unlock(id);
		throw error;
	}
}
