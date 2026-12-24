import {extendModels} from "./model-availability";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, rm, rmdir } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai";

import { checkoutSubject, hiddenEdits, laneSnapshots, legacySubject } from "@ace/channel/external-lanes";
import type { GitCommand } from "@ace/channel/git";
import type { Changes, ChannelInfo, ModelRef } from "@ace/channel/protocol";
import { agentModels, available, choose, usable } from "@ace/channel/models";
import { endpointRef, isEndpoint } from "@neuve/runtime/routing";
import { readRouting } from "@neuve/runtime/routing-store";
import { SharedWork } from "@neuve/records-core/shared-work";

import * as catalog from "./catalog";
import { Connection, hostedAuth, request } from "./client";
import { frozen } from "./compute";
import { config } from "./config";
import { config as host, requireHostedIsolation, settleIsolates } from "./host-config";
import { chatRefs, clonedFolders, isolateName, mirrorOf, teardown, teardownChannel, type Teardown } from "./isolate";
import { channelContainer, cleanupCheck, inventory, prepareVmRemoval } from "./vm-storage";
import { acquireAgent } from "../../../packages/harness/src/budget/pool.ts";
import { forkLane } from "./fork-origin";
import { refusal } from "./http";
import { models as providers } from "./keys";
import { preference } from "./preferences";
import { verifyWorktree } from "./channel-create";
import { checkout, git, workLanes } from "./projects";
import { isInactive, type HostRequest, type VmCleanup, type WorktreeCleanup } from "./extension-protocol";
import { failure, log } from "./log";
import { stopLaneWorkspaces } from "./lane-workspace";
import { selectedLane, worktreeInventory } from "./worktree-storage";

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
		const left = await settled(record);
		const kept = [await disposeLanes(left), await disposeIsolates(left)].filter(Boolean).join("\n");
		return kept ? { ...left, kept } : left;
	}
	return record;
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
	const { supplied } = catalog.storageChannels();
	for (const { chat, cwd } of await clonedFolders(join(config.home, "isolates"), id)) {
		const { head, work } = chatRefs(id, chat, cwd);
		const commit = async (ref: string) => {
			const found = await git(record.project, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
			return found.status === 0 ? found.stdout.trim() : "";
		};
		const sent = await commit(head);
		const kept = (reason: string) => log("warn", "isolate.left.kept", { channel: id, chat, path: cwd, ref: head, reason });
		if (!sent) { kept("nothing sent"); continue; }
		const name = lanes && cwd.startsWith(`${lanes}/`) ? cwd.slice(lanes.length + 1) : "";
		if (!name || name.includes("/") || supplied.has(cwd)) { kept("not a lane the host made"); continue; }
		const branch = `${record.prefix || record.name}/${name}`;
		if (!existsSync(cwd)) {
			const { host, ref } = laneSnapshots(name, branch);
			if (await commit(host ?? ref)) { kept("work of its own"); continue; }
			await git(record.project, ["worktree", "add", "--", cwd, branch]);
		}
		if (!existsSync(join(cwd, ".git"))) { kept("no folder"); continue; }
		if ((await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() !== branch) { kept("on another branch"); continue; }
		// Do not let status.showUntrackedFiles=no hide the person's files from the restore.
		const own = await git(cwd, ["status", "--porcelain", "--untracked-files=all"], ["status.showUntrackedFiles=normal"]);
		if (own.status !== 0 || own.stdout.trim()) { kept("work of its own"); continue; }
		// Restore also honors sparse patterns and can skip files in a sent draft.
		const sparse = await git(cwd, ["config", "--bool", "--default=false", "--get", "core.sparseCheckout"]);
		if (sparse.status !== 0 || sparse.stdout.trim() !== "false") { kept("cannot restore a full draft into a sparse checkout"); continue; }
		const hidden = await hiddenEdits(args => git(cwd, args));
		if (hidden) { kept(hidden); continue; }
		if ((await git(cwd, ["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", sent])).status !== 0) { kept("the commits don't follow from it"); continue; }
		// A folder already ahead of the commits keeps its own; their working tree would undo them.
		const at = await git(cwd, ["rev-parse", "HEAD"]);
		const draft = await commit(work);
		const current = at.stdout.trim() === sent && draft && await commit(`${draft}^`) === sent;
		// Retire only the exact draft restored here. A later send must still be checked against the project.
		if (current) {
			// A file ignored only on the host is invisible to status. Restore would overwrite it.
			const added = await git(cwd, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", sent, draft, "--"]);
			let occupied = added.status !== 0;
			for (const file of added.stdout.split("\0")) {
				if (file && (file.includes("\uFFFD") || await lstat(join(cwd, file)).then(() => true, error => error.code !== "ENOENT"))) {
					occupied = true;
					break;
				}
			}
			if (occupied) { kept("a new draft file could replace work on the host"); continue; }
			const restored = await git(cwd, ["restore", `--source=${draft}`, "--worktree", "--", "."]);
			// A successful restore can skip sparse paths or leave a new file ignored by the host.
			if (restored.status !== 0 || await laneTree(cwd).catch(() => "") !== await saveGit(cwd, ["rev-parse", `${draft}^{tree}`])) {
				kept("the lane cannot save the full draft");
				continue;
			}
			const mirror = mirrorOf(join(config.home, "isolates"), record.project, channelContainer(record), isolateName(id, chat));
			const drop = ["update-ref", "--no-deref", "-d", work, draft] as const;
			if (!existsSync(mirror) || (await git(mirror, drop)).status === 0) await git(record.project, drop);
		}
		// A working tree not sent since the last commits stays in the VM.
		log("info", "isolate.left", { channel: id, chat, path: cwd, ...(current ? {} : { stale: work }) });
	}
	const { isolated: _, ...left } = catalog.read(id);
	catalog.write(left);
	return left;
}

/**
 * Finds whether the local VM runtime runs before a channel's lanes and isolates are cleaned up, and
 * moves a channel still isolated without it onto host folders first, so its chats' work is in
 * its lanes when they are saved.
 */
async function settled(record: catalog.Listing): Promise<catalog.Listing> {
	// A channel that left its isolates keeps its clone lists, and its VMs wait for the teardown.
	if (record.isolated || (await clonedFolders(join(config.home, "isolates"), record.id)).length) settleIsolates();
	return record.isolated && !host.isolates ? leaveIsolates(record.id) : record;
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
			root, ...removal, left: !record.isolated, channel: record.id, project: record.project, log,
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
			root: host.isolates, channel: id, project: record.project, chat, left: !record.isolated,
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

/** Save managed worktrees before removing them and report the first one that must stay mapped. */
async function disposeLanes(record: catalog.Listing): Promise<string | undefined> {
	// Without a lanes folder, any fork lanes lie inside the channel's own folder.
	const { lanes: directory, base } = catalog.paths(record);
	const folder = directory ?? join(base, "lanes");
	let kept: string | undefined;
	const retained = (path: string, error: unknown) => {
		log("warn", "lane.retained", { channel: record.id, path, ...failure(error) });
		kept ??= `Check ${path}. ${error instanceof Error ? error.message : String(error)}`;
	};
	const lanes = await workLanes(record.project, folder).catch(error => {
		retained(folder, error);
		return [];
	});
	const { supplied } = catalog.storageChannels();
	for (const lane of lanes) {
		if (supplied.has(lane.path) || !existsSync(lane.path)) continue;
		try { await disposeLane(record, lane, "purge"); }
		catch (error) { retained(lane.path, error); }
	}
	return kept;
}

async function disposeLane(record: catalog.Listing, { name, path, branch, locked, head }: Awaited<ReturnType<typeof workLanes>>[number], action: "prune" | "purge") {
	if (locked) throw new Error("This worktree is locked.");
	if (branch !== `${record.prefix}/${name}`) throw new Error("The work lane's Git registration changed, so it was kept");
	await verifyWorktree(record.project, path, branch);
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
	const hidden = await hiddenEdits(args => git(path, args), async file => {
		try { await lstat(join(path, file)); return false; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
			throw error;
		}
	});
	if (hidden) throw new Error(hidden);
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

async function saveGit(dir: string, args: GitCommand, config: string[] = [], env?: Record<string, string>) {
	const result = await git(dir, args, config, env);
	if (result.status !== 0) throw new Error(`Could not save the lane's work (${(result.stderr || result.stdout).trim()})`);
	return result.stdout.trim();
}

/** The tree a lane would keep on removal, built without changing the user’s index. */
async function laneTree(path: string): Promise<string> {
	const scratch = await mkdtemp(join(tmpdir(), "neuve-snapshot-"));
	try {
		const index = { GIT_INDEX_FILE: join(scratch, "index") };
		const listed = async (args: GitCommand) => {
			const result = await git(path, args);
			if (result.status !== 0) throw new Error(`Could not read the lane's changes (${result.stderr.trim()})`);
			return new Set(result.stdout.split("\0").filter(Boolean));
		};
		await saveGit(path, ["read-tree", "HEAD"], [], index);
		await saveGit(path, ["add", "-A"], [], index);
		// Files omitted by sparse checkout look deleted in the temporary index, but an existing file must match.
		if ((await git(path, ["diff", "--quiet", "--no-ext-diff", "--diff-filter=d", "--"], [], index)).status !== 0) {
			throw new Error("The snapshot may miss local changes. Check the sparse checkout before retrying.");
		}
		const tree = await saveGit(path, ["write-tree"], [], index);
		// A later ignore rule can hide a staged addition even when its bytes still match the index.
		const staged = await listed(["diff", "--cached", "--no-renames", "--name-only", "-z"]);
		if (staged.size && [...await listed(["diff", "--cached", "--no-renames", "--name-only", "-z", tree, "--"])].some(name => staged.has(name))) {
			throw new Error("The snapshot would lose staged changes, so the worktree was kept.");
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
		if (/^160000 /m.test(await saveGit(path, ["ls-tree", "-r", treeish]))) throw new Error("The lane holds a nested repository, so it was kept");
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

/**
 * Removes the channel and its clean worktrees. Lane branches stay in the project.
 */
export async function remove(id: string, author?: string): Promise<void> {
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
		const left = await settled(record);
		const removal = await prepareVmRemoval(left);
		const worktree = await disposeLanes(left);
		// Older forks can still be inside the channel after a different lanes folder is configured.
		const folder = join(base, "lanes");
		await rmdir(folder).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return;
			if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
			throw new Error(`The work lanes folder still contains files, so the channel was kept. Check ${folder} for hidden files. Move any remaining worktrees out with Git before deleting the channel.`);
		});
		if (worktree) throw new Error(`A worktree could not be removed, so the channel was kept. ${worktree}`);
		const kept = await disposeIsolates(left, removal);
		if (kept) throw new Error(`An isolate holds work that could not be saved, so the channel was kept.\n${kept}`);
		catalog.remove(id);
	} catch (error) {
		if (!hosted) catalog.unlock(id);
		throw error;
	}
}
