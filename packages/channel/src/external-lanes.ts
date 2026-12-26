import { dirname, join } from "node:path";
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
import { addLane, git, laneLock, parseWorktrees } from "./git";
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
	return new Error(`Reconnect the lanes folder at ${root} and retry.`);
}

/** Check the selected root and reject redirected channel folders before Git creates the worktree. */
export async function ensureLaneFolder(env: ExecutionEnv, directory: string, context: Context, ensureRoot?: Place["ensureRoot"]) {
	const root = dirname(directory);
	await ensureRoot?.(root);
	if (!getOrThrow(await env.exists(root, context))) throw missingLanesFolder(root);
	const folder = await env.fileInfo(directory, context);
	if (folder.ok && folder.value.kind !== "directory") throw new Error(`The channel folder at ${directory} points elsewhere.`);
	if (!folder.ok && folder.error.code !== "not_found") throw folder.error;
}

async function addWorktree(env: ExecutionEnv, place: Place, context: Context, args: string[]) {
	await ensureLaneFolder(env, place.lanes, context, place.ensureRoot);
	await git(env, [...addLane, ...args], context, { cwd: place.project });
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

/** A missing checkout that Git still lists may be on a disconnected drive. Only Git can release it. */
export async function registeredWorktree(env: ExecutionEnv, path: string, context: Context, branch?: string, drafts?: string[]) {
	const root = dirname(dirname(path));
	const checked = await env.canonicalPath(path, context);
	if (!checked.ok && checked.error.code !== "not_found") throw checked.error;
	const location = checked.ok ? checked.value : path;
	const records = parseWorktrees(await git(env, ["worktree", "list", "--porcelain", "-z"], context));
	const matching = records.filter(row => row.path === location || row.path === path);
	if (checked.ok && !matching.length) {
		for (const row of records) {
			const resolved = await env.canonicalPath(row.path, context);
			if (resolved.ok && resolved.value === location) matching.push(row);
		}
	}
	const row = matching[0];
	if (!checked.ok) {
		if (!row) return false;
		if (!getOrThrow(await env.exists(root, context))) throw missingLanesFolder(root);
		throw new Error(`Worktree unavailable at ${path}. Reconnect the drive or return the folder and retry. If you deleted it, check git worktree list in the project before removing its registration.`);
	}
	const changed = new Error(`Git no longer lists the expected worktree at ${path}. Check its location and branch.`);
	if (matching.length !== 1 || !row) throw changed;
	if (branch && (getOrThrow(await env.fileInfo(dirname(path), context)).kind !== "directory"
		|| getOrThrow(await env.fileInfo(path, context)).kind !== "directory")) throw changed;
	const marker = await env.fileInfo(join(path, ".git"), context);
	if (!marker.ok || marker.value.kind !== "file") throw changed;
	const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"] as const;
	const [project, checkout] = await Promise.all([
		git(env, common, context),
		git(env, [...common, "--symbolic-full-name", "HEAD"], context, { cwd: path }),
	]).catch(() => { throw changed; });
	if (checkout !== project + (row.branch ? `refs/heads/${row.branch}` : "HEAD") + "\n") throw changed;
	if (drafts) {
		const saved = await checkoutDraft(env, path, context, drafts);
		if (saved) throw new Error(`The checkout at ${path} still has a saved draft at ${saved.ref}. Check the remaining files before retrying.`);
	}
	if (branch && row.branch === branch && !row.locked && !row.managedLock) await git(env, ["worktree", "lock", "--reason", laneLock, "--", path], context);
	return row;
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
	const current = await registeredWorktree(env, path, context, branch, drafts);
	if (current) {
		if (current.branch !== branch) throw new Error("The worktree path is already in use.");
		const base = recorded?.base ?? source?.base ?? (await select(env, place.project, source && `refs/heads/${source.branch}`, context)).base;
		return { path, branch, base };
	}
	if (recorded) {
		// Archive removes the checkout through Git and keeps the branch and the chat assignment.
		const head = await commitAt(`refs/heads/${branch}`);
		if (!head) throw new Error(`The recorded branch ${branch} is missing.`);
		await addWorktree(env, place, context, ["--", path, branch]);
		const saved = await checkoutDraft(env, path, context, drafts, { branch, ...(!place.isolated && refs.host && { guest: refs.ref }) });
		if (saved) {
			await git(env, ["restore", `--source=${saved.commit}`, "--worktree", "--", "."], context, { cwd: path });
			// A sparse checkout can hide a tracked file the draft deleted. Git still sees it as added against the draft.
			await git(env, ["diff", "--quiet", "--no-renames", "--diff-filter=A", saved.commit, "--"], context, { cwd: path }).catch(() => {
				throw new Error(`Git could not confirm all deletions at ${path}. The draft remains at ${saved.ref}. Check the sparse checkout before continuing.`);
			});
			await git(env, ["update-ref", "-d", saved.ref, saved.commit], context, { cwd: place.project });
		}
		return { path, branch, base: recorded.base ?? head };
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
					const exists = await registeredWorktree(env, previous, context, previous === created ? branch : undefined, drafts);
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
