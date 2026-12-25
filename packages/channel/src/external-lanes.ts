import { basename, dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord";
import {
	configure,
	defineExtension,
	defineTool,
	type Extension,
	LiveDoc,
} from "@earendil-works/pi-durable";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";

import { z } from "zod";
import { BuildsDoc } from "./build";
import { earlierCheckout, git, type GitCommand, gitWorktrees, quote, RetainedWorktree, worktreeDisk, worktreeEntries, worktreeLink, worktreeList, worktreeOperations, worktreePath, worktreeRefPrefixes, worktreeRootRefs } from "./git";
import { digest } from "./requests";
import {
	checkWorkLaneName,
	ForeignLaneError,
	guard,
	laneArguments,
	LanesDoc,
	laneSnapshots,
	missingWorkLane,
	select,
	selectWorkLaneBase,
	type Selection,
} from "./lanes";

export { LanesDoc, laneSnapshots } from "./lanes";

/**
 * The initial channel name remains the lane prefix after a rename. `lanes` is the directory the
 * host gives this channel's lane worktrees, outside the project checkout. `env` reaches the
 * project's Git for lane operations.
 */
export type Place = {
	name: string;
	project: string;
	lanes: string;
	/** The host can restore its default directory or check the destination of a moved root. */
	ensureRoot?(root: string): void | Promise<void>;
	/** A plan's lanes have branches but no host worktrees. */
	isolated?: boolean;
	/** A checkout the host verified before removing it. */
	checkout?(name: string): string | undefined;
	env(cwd: string): ExecutionEnv;
};

/** Whether `cwd` is outside the project checkout, where ordinary tool environments are allowed. */
export function isPlaced(cwd: string, project: string): boolean {
	return cwd !== project && !cwd.startsWith(`${project}/`);
}

export function missingLanesFolder(root: string) {
	return new Error(`Reconnect the lanes folder at ${root} to open this worktree. If you deleted the folder, recreate it there after checking for work on other drives. For new channels, choose another folder in Settings under Storage.`);
}

/** Create only the channel directory. Git can duplicate a registration when the parent is missing. */
export async function ensureLaneFolder(env: ExecutionEnv, directory: string, context: Context, ensureRoot?: Place["ensureRoot"]) {
	const disk = worktreeDisk(env, context);
	const root = dirname(directory);
	const current = await disk(directory, root);
	if (current === directory) return;
	if (current === null) throw new Error(`The channel folder at ${directory} points elsewhere. Restore its original directory before trying again.`);
	await ensureRoot?.(root);
	if (current) return;
	if (!await disk(root, root)) throw missingLanesFolder(root);
	const created = await env.createDir(directory, { recursive: false }, context);
	if (!created.ok && !await disk(directory, root)) throw created.error;
}

async function addWorktree(env: ExecutionEnv, place: Place, context: Context, args: string[]) {
	await ensureLaneFolder(env, place.lanes, context, place.ensureRoot);
	await git(env, ["worktree", "add", ...args], context, { cwd: place.project });
}

export type WorktreeSource = { branch: string; base?: string };

/** Where lane `name` of a channel lives and which branch it works on. */
export function lanePlace({ lanes, name: prefix }: Pick<Place, "lanes" | "name">, name: string) {
	return { path: `${lanes}/${name}`, branch: `${prefix}/${name}` };
}

/** Finds a lane by its folder directly under the channel's lanes directory. */
export function laneAt(place: Pick<Place, "lanes" | "name"> | undefined, cwd: string) {
	if (!place || !cwd.startsWith(`${place.lanes}/`)) return;
	const name = cwd.slice(place.lanes.length + 1);
	if (name && !name.includes("/")) return { name, ...lanePlace(place, name) };
}

/** The branch a chat may push from its lane folder. */
export function pushBranch(place: Pick<Place, "lanes" | "name"> | undefined, cwd: string): string | undefined {
	const lane = laneAt(place, cwd);
	if (lane && !lane.name.startsWith("build-")) return lane.branch;
}

/** The host reads only the checkout assignments from a stopped plan. */
export const lanePlans = z.object({ records: z.record(z.string(), z.object({
	build: z.object({ branch: z.string().optional() }),
	starts: z.record(z.string(), z.object({
		lane: z.string(),
		brief: z.object({ chat: z.int().positive() }).optional(),
		worktree: z.object({ path: z.string(), branch: z.string() }).optional(),
	})),
})) });

/** A retry can move the plan branch without changing the lane name, folder or original plan agent. */
export function planAssignments<T extends { chat: number; path: string; planChat?: number }>(lanes: Record<string, T>, plans?: z.infer<typeof lanePlans>): Record<string, T & { planBranch?: string }> {
	if (!plans) return lanes;
	const current: Record<string, T & { planBranch?: string }> = { ...lanes };
	for (const { build, starts } of Object.values(plans.records)) {
		for (const { lane, brief, worktree } of Object.values(starts)) {
			const held = lanes[lane];
			if (held && (held.planChat ?? held.chat) === brief?.chat && worktree && held.path === worktree.path && worktree.branch === build.branch) {
				current[lane] = { ...held, planBranch: worktree.branch };
			}
		}
	}
	return current;
}

export type RecordedWorktree = { path: string; base?: string; hostCreated?: true; planBranch?: string };

/** The host keeps its own draft even when a plan’s sandbox uses the same branch name. */
export function checkoutDrafts(refs: ReturnType<typeof laneSnapshots>, isolated?: boolean) {
	const candidates = refs.host ? [refs.host] : [];
	if (!isolated || !refs.host) candidates.push(refs.ref);
	return candidates;
}

/** Branch names can be reused. A host draft names its original checkout without storing a machine path in Git. */
export async function checkoutSubject(path: string) {
	return `Snapshot of worktree ${await digest({ path })}`;
}

export const legacySubject = (branch: string) => `Snapshot of ${branch} before its lane was removed`;

/** Git subjects written at teardown or from the last working tree the guest sent to the host. */
export const teardownSubject = (path: string) => `Snapshot of ${path} before its isolate was torn down`;
export const sentPrefix = "Work last sent from ";
export const sentSubject = (path: string) => `${sentPrefix}${path}, saved while its isolate could not be torn down`;

async function checkoutDraft(env: ExecutionEnv, path: string, context: Context, drafts: string[], restore?: { branch: string; guest?: string }) {
	const pending = await git(env, ["for-each-ref", "--format=%(refname) %(objectname) %(parent) %(subject)", ...drafts], context, { cwd: path });
	if (!pending.trim()) return;
	const head = (await git(env, ["rev-parse", "HEAD"], context, { cwd: path })).trim();
	const subject = await checkoutSubject(path);
	const rows = pending.split("\n");
	for (const ref of drafts) {
		const row = rows.find(line => line.startsWith(ref + " "));
		if (!row) continue;
		const [, commit, parent, ...message] = row.split(" ");
		if (!commit || parent !== head) continue;
		const title = message.join(" ");
		if (title === subject || (restore && title === legacySubject(restore.branch))) return { ref, commit };
		if (ref === restore?.guest && (title === teardownSubject(path) || title === sentSubject(path))) return { ref, commit };
	}
}

/** A failed Git removal can leave a folder behind. Only a missing folder admits restoration. */
export async function worktreeExists(env: ExecutionEnv, path: string, context: Context, drafts?: string[]) {
	const marker = await env.exists(`${path}/.git`, context);
	if (!marker.ok) throw marker.error;
	if (!marker.value) {
		const folder = await env.exists(path, context);
		if (!folder.ok) throw folder.error;
		if (folder.value) throw new Error(`The folder at ${path} has no Git worktree. Move any remaining files and clear the folder before trying again.`);
		return false;
	}
	if (!await worktreeDisk(env, context)(path)) throw new Error(`The worktree at ${path} points elsewhere. Restore its original directory before trying again.`);
	if ((await worktreeLink(env, path, context))?.missing) return false;
	if (!drafts) return true;
	const saved = await checkoutDraft(env, path, context, drafts);
	if (saved) throw new Error(`The checkout at ${path} still has a saved draft at ${saved.ref}. Move any remaining files and clear the folder before trying again.`);
	return true;
}

/** A deletion hidden by the receiving checkout’s sparse patterns must stay deleted when the checkout widens. */
export async function restoreDraft(run: (args: GitCommand, input?: string) => Promise<string>, commit: string) {
	const deleted = await run(["diff", "--no-renames", "--name-only", "--diff-filter=D", "-z", "HEAD", commit, "--"]);
	if (deleted.includes("\uFFFD")) throw new Error("Cannot read the name of a deleted file. The draft was kept.");
	if (deleted) await run(["update-index", "--no-skip-worktree", "-z", "--stdin"], deleted);
	await run(["restore", `--source=${commit}`, "--worktree", "--", "."]);
}

/** A missing or clean checkout may still hold pending writes or the only ref to a commit. */
export async function worktreeState(env: ExecutionEnv, dir: string, context: Context, missing?: string) {
	const list = async (path: string) => {
		const result = await env.listDir(path, context);
		// Git status can release a lock between the directory read and the stat of its entries.
		const changed = result.ok ? result.value.some(file => file.name.endsWith(".lock")) : result.error.code === "not_found" && result.error.path?.endsWith(".lock");
		return getOrThrow(changed ? await env.listDir(path, context) : result);
	};
	const entries = await list(dir);
	const pending = entries.filter(file => file.name === "refs" || file.name === "reftable");
	let lock = entries.find(file => file.name.endsWith(".lock"));
	while (pending.length && !lock) {
		const next = pending.pop()!;
		if (next.name.endsWith(".lock")) lock = next;
		else if (next.kind === "directory") pending.push(...await list(next.path));
	}
	if (lock) return { entries, reason: `Git may have an operation in progress. If no Git command is running, back up ${lock.path} before removing the leftover lock and retrying.` };
	const roots = entries.some(file => file.name === "reftable") ? ["--include-root-refs", ...worktreeRootRefs] : [];
	const output = await git(env, ["for-each-ref", ...missing ? [] : ["--count=1"], "--format=%(objecttype) %(refname)", ...roots, ...worktreeRefPrefixes], context, { gitDir: dir });
	const refs = new Map<string, string>();
	for (const line of output.trim().split("\n")) {
		const [type, name] = line.split(" ");
		if (name && type) refs.set(name, type);
	}
	const ref = refs.keys().next().value;
	const operation = entries.find(file => worktreeOperations.includes(file.name))?.name ?? (ref && worktreeOperations.includes(ref) ? ref : undefined);
	if (operation === "locked") return { entries, reason: "This worktree is locked. Check why before using git worktree unlock in the project." };
	if (missing) {
		// Loose operation refs are files. A merge can have an autostash as well as a merge head.
		for (const name of ["MERGE_AUTOSTASH", "NOTES_MERGE_PARTIAL"]) if (entries.some(file => file.name === name)) refs.set(name, "commit");
		const save = [...refs].map(([name, type], i) => {
			const source = quote(`worktrees/${missing}/${name}`);
			return `git ${type === "commit" ? "branch" : "tag"} saved${i ? "-" + (i + 1) : ""} ${source}`;
		});
		const rebase = entries.find(file => file.name === "rebase-merge" || file.name === "rebase-apply");
		if (rebase) {
			const stash = await env.readTextFile(join(rebase.path, "autostash"), context);
			if (stash.ok && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(stash.value.trim())) save.push(`git branch saved-autostash ${stash.value.trim()}`);
			else if (stash.ok || stash.error.code !== "not_found") return { entries, reason: `Back up ${rebase.path} before removing this checkout. Git could not identify its autostash.` };
		}
		if (save.length) return { entries, reason: `Before removing this worktree, run ${save.join(" && ")} in the project. Choose unused names and check each saved item.` };
	}
	if (operation) return { entries, reason: `Git has an operation in progress (${operation}).${missing ? "" : " Finish or cancel it in that checkout before retrying."}` };
	if (ref) return { entries, reason: `Only this checkout holds the Git ref ${ref}. Save its work on a branch before removing the ref.` };
	return { entries };
}

const lockReason = (path: string, earlier: string) => `${earlierCheckout} for ${quote(path)}. Only after saving its work, run git worktree unlock -- ${quote(earlier)} && git worktree remove -- ${quote(earlier)}\n`;

/** Only this checkout and its retained indexes can share the branch. Another drive may be offline. */
async function branchInUse(env: ExecutionEnv, path: string, branch: string, context: Context, list?: string) {
	const output = list ?? await git(env, ["worktree", "list", "--porcelain", "-z"], context);
	if (!output.split("\0").includes(`branch refs/heads/${branch}`)) return false;
	const disk = worktreeDisk(env, context), key = await worktreePath(path, disk);
	for (const tree of await worktreeEntries(output, disk)) {
		if (tree.branch !== branch || tree.path === key) continue;
		const dir = dirname(tree.path);
		if (basename(tree.path) === "earlier" && dirname(dir) === await gitWorktrees(env, context) && !getOrThrow(await env.exists(tree.path, context))) {
			const link = await env.readTextFile(join(dir, "gitdir"), context);
			const file = link.ok && resolve(dir, link.value.replace(/\n$/, ""));
			if (file && basename(file) === ".git" && await worktreePath(dirname(file), disk) === tree.path) continue;
		}
		throw new Error(`The branch ${branch} is in use at ${tree.path}. If it is offline, reconnect its drive. Switch that worktree to another branch or move it back before trying again.`);
	}
	return true;
}

/** Match Git's backlink. Suffixes in administrative names don't identify the checkout. */
async function registrations(env: ExecutionEnv, path: string, context: Context) {
	const root = await gitWorktrees(env, context);
	if (getOrThrow(await env.fileInfo(root, context)).kind !== "directory") throw new Error("Check the project's Git worktree directory.");
	const disk = worktreeDisk(env, context), key = await worktreePath(path, disk);
	const matches: string[] = [];
	for (const entry of getOrThrow(await env.listDir(root, context))) {
		if (entry.kind !== "directory") continue;
		const dir = join(root, entry.name);
		const link = await env.readTextFile(join(dir, "gitdir"), context);
		if (!link.ok) continue;
		const file = resolve(dir, link.value.replace(/\n$/, ""));
		if (basename(file) === ".git" && await worktreePath(dirname(file), disk) === key) matches.push(dir);
	}
	return matches;
}

/** Never truncate Git's only record of a checkout's location. */
async function setLocation(env: ExecutionEnv, dir: string, path: string, context: Context, fresh = false) {
	const file = join(dir, "gitdir");
	if (!fresh && getOrThrow(await env.fileInfo(file, context)).kind !== "file") throw new Error(`Check the Git registration at ${dir}.`);
	const next = join(dir, crypto.randomUUID());
	getOrThrow(await env.writeFile(next, join(path, ".git") + "\n", context));
	getOrThrow(await env.renameFile(next, file, context));
}

/** Lock the old indexes before Git can prune a duplicate, even if the rebuild is interrupted. */
async function retainIndexes(env: ExecutionEnv, dirs: string[], path: string, context: Context) {
	for (const dir of dirs) {
		const earlier = join(dir, "earlier");
		if (getOrThrow(await env.exists(earlier, context))) throw new Error(`Check the earlier checkout at ${dir}.`);
		const file = join(dir, "locked");
		const reason = lockReason(path, earlier);
		const lock = await env.readTextFile(file, context);
		if (lock.ok && lock.value !== reason) throw new Error(`The worktree at ${path} is locked.`);
		if (!lock.ok) {
			if (lock.error.code !== "not_found") throw lock.error;
			// Exclusive creation also works on drives without hard links. An interrupted write leaves a lock.
			const result = getOrThrow(await env.exec(`set -C; printf '%s' ${quote(reason)} > ${quote(file)}`, {}, context));
			if (result.exitCode !== 0) throw new Error(`Check the lock at ${file}.`);
		}
	}
}

/** Give each old index its own location. Git can reconnect a moved checkout and still knows about staged files. */
export async function separateRegistrations(env: ExecutionEnv, path: string, context: Context, count: number, live?: string) {
	const dirs = await registrations(env, path, context);
	if (dirs.length !== count || live && !dirs.includes(live)) throw new Error(`Check the Git registrations for ${path} and retry.`);
	const earlier = dirs.filter(dir => dir !== live);
	await retainIndexes(env, earlier, path, context);
	for (const dir of earlier) await setLocation(env, dir, join(dir, "earlier"), context);
}

/** Git can prune the live registration of a doubled path. Restore just its missing index from HEAD without checking out files. */
export async function relinkCheckout(env: ExecutionEnv, path: string, branch: string, count: number, context: Context) {
	const missing = (await worktreeLink(env, path, context))?.missing;
	if (!missing) return;
	const dirs = await registrations(env, path, context);
	const root = dirs[0] && dirname(dirs[0]);
	if (!root || dirs.length !== count || getOrThrow(await env.canonicalPath(dirname(missing), context)) !== root) return;
	await branchInUse(env, path, branch, context);
	await retainIndexes(env, dirs, path, context);
	const scratch = getOrThrow(await env.createTempDir("neuve-index-", context));
	try {
		const empty = join(scratch, crypto.randomUUID());
		await git(env, ["worktree", "add", "--no-checkout", "--detach", "--", empty, `refs/heads/${branch}`], context);
		const live = (await git(env, ["rev-parse", "--absolute-git-dir"], context, { cwd: empty })).replace(/\n$/, "");
		if (dirname(live) !== root || basename(live) !== basename(empty) || basename(live) === basename(missing)) throw new Error(`Check the Git registration for ${path}.`);
		await git(env, ["read-tree", "HEAD"], context, { cwd: empty });
		// Keep the temporary checkout out of Git's branch list until it points at the right folder.
		getOrThrow(await env.remove(join(live, "gitdir"), { force: false }, context));
		await git(env, ["symbolic-ref", "HEAD", `refs/heads/${branch}`], context, { gitDir: live });
		await setLocation(env, live, path, context, true);
		// Publish the rebuilt registration only after Git has written a complete index.
		getOrThrow(await env.renameFile(live, missing, context));
		for (const dir of dirs) await setLocation(env, dir, join(dir, "earlier"), context);
		// Git discarded any sparse selection with the index. Show the deletions before a save can capture them.
		if (await git(env, ["ls-files", "--deleted", "-z"], context, { cwd: path })) {
			throw new RetainedWorktree(`Neuve rebuilt the Git index at ${path}. Git sees missing files as deletions. Review git status and restore any files omitted by a sparse checkout before retrying.`);
		}
		return true;
	} finally {
		await env.remove(scratch, { recursive: true, force: true }, context);
	}
}

/** A missing worktree can leave staged work and submodule history in its Git registration. */
export async function checkMissingWorktree(env: ExecutionEnv, path: string, branch: string, context: Context) {
	const kept = new Error(`Git may still hold staged work for ${path}. If you moved the folder, move it back there. If its drive is disconnected, reconnect it. Only if you deleted the folder, Git is idle and you no longer need any staged work, private refs or submodule history, run git worktree remove -- ${quote(path)} in the project and retry.`);
	const dirs = await registrations(env, path, context);
	if (dirs.length !== 1) throw kept;
	const gitDir = dirs[0]!;
	const { entries: state, reason } = await worktreeState(env, gitDir, context, basename(gitDir)).catch(() => { throw kept; });
	if (reason) throw new Error(`${reason} ${kept.message}`);
	if (state.some(file => file.name === "modules")) throw new Error(`Git still holds submodule history at ${join(gitDir, "modules")}. Reconnect the drive or return the checkout to ${path}. If you deleted it, back up that history and any staged work first. Only then run git worktree remove -- ${quote(path)} in the project.`);
	if (!state.some(file => file.name === "index" && file.kind === "file")) throw kept;
	if ((await git(env, ["symbolic-ref", "--quiet", "HEAD"], context, { gitDir }).catch(() => "")).trim() !== `refs/heads/${branch}`) throw kept;
	await git(env, ["diff-index", "--cached", "--quiet", "--no-ext-diff", "--ignore-submodules=none", "HEAD", "--"], context, { gitDir }).catch(() => { throw kept; });
}

export async function buildWorktree(place: Place, name: string, context: Context, source?: WorktreeSource, recorded?: RecordedWorktree) {
	const env = place.env(place.project);
	const { path, branch: original } = lanePlace(place, name);
	const branch = recorded?.planBranch ?? original;
	if (recorded && recorded.path !== path) throw new ForeignLaneError("The recorded work lane is outside its host-owned location.");
	const refs = laneSnapshots(name, branch);
	const commitAt = async (ref: string) => (await git(env, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], context, { cwd: place.project, ok: [0, 1] })).trim();
	// A separate host snapshot also identifies older checkouts and survives a channel leaving isolation.
	const draft = recorded && refs.host ? await commitAt(refs.host) : "";
	const checkout = recorded && (recorded.hostCreated || (refs.host && place.checkout?.(name) === path));
	if (place.isolated && refs.host && !checkout && !draft) {
		const existing = await commitAt(`refs/heads/${branch}`);
		if (recorded) {
			if (!existing) throw new Error(`The recorded branch ${branch} is missing.`);
			return { path, branch, base: recorded.base ?? existing };
		}
		const { base, commit } = await select(env, place.project, source && `refs/heads/${source.branch}`, context);
		if (existing && existing !== commit) {
			throw new Error(`Branch ${branch} already exists without a recorded lane; it was not adopted.`);
		}
		if (!existing) await git(env, ["update-ref", `refs/heads/${branch}`, commit, ""], context, { cwd: place.project });
		return { path, branch, base: source?.base ?? base };
	}
	const drafts = checkoutDrafts(refs, place.isolated);
	const exists = await worktreeExists(env, path, context, drafts);
	if (exists || recorded) {
		const worktrees = await git(env, ["worktree", "list", "--porcelain", "-z"], context, { cwd: place.project });
		const disk = worktreeDisk(env, context), key = await worktreePath(path, disk);
		const registration = (await worktreeList(worktrees, env, context)).find(tree => tree.path === key);
		const found = registration?.branch === branch ? registration : undefined;
		const locked = registration?.locked;
		const relinked = !exists && recorded && registration && !locked && !registration.prunable
			&& await relinkCheckout(env, path, branch, registration.registrations, context);
		if (!exists && !relinked && registration && (!found || locked)) {
			const help = `Git still has a locked or changed worktree at ${path}. Reconnect the drive or move the folder back. Run git worktree list --porcelain in the project to check its branch and lock.`;
			if (locked) throw new Error(`${help} Only if you deleted the folder and know why it was locked, run git worktree unlock -- ${quote(path)} in the project and retry.`);
			const head = registration.head;
			const save = registration.detached && head && /^[0-9a-f]+$/.test(head) ? ` Save the detached commit first with git branch saved-head ${head}. Choose an unused name and verify the branch.` : "";
			const recovery = await checkMissingWorktree(env, path, branch, context).then(() => "", error => error instanceof Error ? error.message : String(error));
			throw new Error(`${help}${save} ${recovery}`);
		}
		if (exists || relinked) {
			// Git may have created the worktree before the channel could record it.
			if (!relinked && !found) throw new Error("The worktree path is already in use.");
			if (!exists && !await worktreeExists(env, path, context, drafts)) throw new Error(`Check the worktree at ${path}.`);
			const base = recorded?.base ?? source?.base ?? (await select(env, place.project, source && `refs/heads/${source.branch}`, context)).base;
			return { path, branch, base };
		}
		// Archive removes the folder, not its branch or the chat's durable lane assignment.
		const head = await commitAt(`refs/heads/${branch}`);
		if (!head) throw new Error(`The recorded branch ${branch} is missing.`);
		const inUse = await branchInUse(env, path, branch, context, worktrees);
		const prunable = found?.prunable;
		if (found?.pending || prunable && found.registrations > 1) await separateRegistrations(env, path, context, found.registrations);
		else if (prunable) await checkMissingWorktree(env, path, branch, context);
		// Git counts a missing checkout as using the branch.
		await addWorktree(env, place, context, [...(inUse ? ["-f"] : []), path, branch]);
		// Only a fresh registration can take an older host draft or bring a sandbox's branch back to the host.
		const restore = found ? undefined : { branch, ...(!place.isolated && refs.host && { guest: refs.ref }) };
		const saved = await checkoutDraft(env, path, context, checkoutDrafts(refs, place.isolated), restore);
		if (saved) {
			await restoreDraft((args, input) => git(env, args, context, { cwd: path, input, quiet: args[0] === "diff" }), saved.commit);
			await git(env, ["update-ref", "-d", saved.ref, saved.commit], context, { cwd: place.project });
		}
		return { path, branch, base: recorded?.base ?? head };
	}
	// An unrecorded branch with no matching worktree is not an interrupted creation we can prove.
	const collision = await git(env, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`], context, { cwd: place.project });
	if (collision.split("\n").includes(`refs/heads/${branch}`)) throw new Error(`Branch ${branch} already exists without a recorded worktree; it was not adopted.`);
	// Without a source, every lane starts where the lane tool's does: the checkout's HEAD.
	const { base, commit } = await select(env, place.project, source && `refs/heads/${source.branch}`, context);
	await addWorktree(env, place, context, ["-b", branch, path, commit]);
	return { path, branch, base: source?.base ?? base };
}

export function lanes(place: Place): Extension {
	return defineExtension({
		name: "ace-lanes",
		tools: [
			defineTool({
				...laneArguments,
				description:
					"Start a work lane (an isolated Git worktree and branch outside the project checkout) for a new unit of work, switch to an existing work lane, or list work lanes. A new work lane starts from the project checkout's HEAD unless base names a branch, tag, or commit; a remote branch such as origin/release is fetched first. The work lane's Diff compares against that base. Passing base for an existing work lane only changes what its Diff compares against; it never moves the worktree. Starting or switching makes the work lane your working directory.",
				// A rerun reuses its memoized base and finds the worktree it created.
				replay: "safe",
				executionMode: "sequential",
				execute: async (args, api, context) => {
					const env = place.env(place.project);
					if (args.action === "list") {
						const state = await api.snapshot(LanesDoc, context);
						const names = Object.keys(state?.lanes || {});
						return { content: [{ type: "text", text: names.join("\n") || "No work lanes yet." }] };
					}
					checkWorkLaneName(args);
					const { action, name, base } = args;
					const { path: created, branch: original } = lanePlace(place, name);
					const held = (await api.snapshot(LanesDoc, context))?.lanes ?? {};
					const recorded = planAssignments(held, name.startsWith("build-") ? await api.snapshot(BuildsDoc, context) : undefined)[name];
					const branch = recorded?.planBranch ?? original;
					const previous = recorded?.path || created;
					const drafts = previous === created ? checkoutDrafts(laneSnapshots(name, branch), place.isolated) : undefined;
					const exists = await worktreeExists(env, previous, context, drafts);
					const restore = action === "switch" && !exists;
					const path = exists || restore ? previous : created;
					if (restore) {
						const tip = await git(env, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], context, { cwd: place.project, ok: [0, 1] });
						if (!tip.trim()) throw missingWorkLane(args);
						if (path !== created) throw new ForeignLaneError("The recorded work lane is outside its host-owned location.");
					}
					await guard(
						recorded?.chat,
						api.conversationId,
						(chat) => api.snapshot(LiveDoc, chat, context),
						args,
					);
					// The selection is durable before the worktree exists, so a rerun after a crash doesn't
					// fetch again.
					let selection = await api.memo<Selection>("selection", context);
					if (!selection && (base || (!exists && (!restore || !recorded?.base)))) {
						selection = await api.memo(
							"selection",
							await selectWorkLaneBase(env, place.project, args, context),
							context,
						);
					}
					const started = action === "start" && !exists;
					if (started) await addWorktree(env, place, context, ["-b", branch, path, selection!.commit]);
					if (restore) {
						await buildWorktree(place, name, context, undefined, recorded ?? { path });
					}
					// Another chat can take the lane while this call fetches, so ownership is checked again
					// where it is claimed, and the lane keeps the base committed by then.
					const target = await api.commit(async (tx) => {
						const doc = await tx.doc(LanesDoc);
						const current = doc.lanes[name];
						await guard(current?.chat, api.conversationId, (chat) => tx.doc(LiveDoc, chat), args);
						const target = selection?.base || current?.base;
						const planChat = recorded?.planBranch && recorded.path === path ? recorded.planChat ?? recorded.chat : undefined;
						doc.lanes[name] = {
							chat: api.conversationId,
							path,
							...(target ? { base: target } : {}),
							...(planChat && planChat !== api.conversationId ? { planChat } : {}),
							...(started || (current?.hostCreated && current.path === path) ? { hostCreated: true as const } : {}),
						};
						await configure(tx, api.conversationId, { cwd: path });
						return target;
					}, context);
					const verb = started ? "Started" : "Switched to";
					const from = started ? ` from ${selection!.commit.slice(0, 12)}` : "";
					const against = target ? `. Its Diff compares against ${target}` : "";
					return {
						content: [{
							type: "text",
							text: `${verb} work lane ${name} on branch ${branch}${from} at ${path}${against}`,
						}],
					};
				},
			}),
		],
	});
}
