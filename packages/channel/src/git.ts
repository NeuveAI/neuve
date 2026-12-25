import { basename, dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";

export type GitCommand = readonly [subcommand: string, ...args: string[]];

/** Reftable stores these operation markers as refs instead of individual files. */
export const worktreeRootRefs = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_AUTOSTASH", "NOTES_MERGE_PARTIAL", "NOTES_MERGE_REF"] as const;

/** Git records these operations per checkout, even when status shows no changes. */
export const worktreeOperations: readonly string[] = [...worktreeRootRefs, "locked", "BISECT_LOG", "BISECT_START", "NOTES_EDITMSG", "sequencer", "rebase-apply", "rebase-merge"];

/** Git deletes these ref namespaces with their checkout. */
export const worktreeRefPrefixes = ["refs/worktree", "refs/bisect", "refs/rewritten"] as const;

/** Resolve the configured lanes folder on its volume. The channel and checkout beneath it must stay real directories. */
export function worktreeDisk(env: ExecutionEnv, context: Context) {
	return async (path: string, root = dirname(dirname(path))) => {
		const actual = await env.canonicalPath(path, context);
		if (!actual.ok) return undefined;
		if (actual.value === path) return path;
		for (const part of [path, dirname(path)]) {
			if (part === root) break;
			const entry = await env.fileInfo(part, context);
			if (!entry.ok || entry.value.kind === "symlink") return null;
		}
		return actual.value;
	};
}

type DiskPath = ReturnType<typeof worktreeDisk>;

/** Match Git's spelling even if only the lanes folder remains on disk. */
export async function worktreePath(path: string, disk: DiskPath, root = dirname(dirname(path))): Promise<string> {
	const actual = await disk(path, root);
	if (actual !== undefined || path === root) return actual ?? path;
	return join(await worktreePath(dirname(path), disk, root), basename(path));
}

/** The checkout must remain on disk, even if its external channel is deleted. */
export class RetainedWorktree extends Error {}

export async function gitWorktrees(env: ExecutionEnv, context: Context) {
	return (await git(env, ["rev-parse", "--path-format=absolute", "--git-path", "worktrees"], context)).replace(/\n$/, "");
}

/** Git can reuse a pruned worktree ID. Never read or change the index of the checkout that took its place. */
export async function worktreeLink(env: ExecutionEnv, path: string, context: Context) {
	const marker = join(path, ".git");
	const info = await env.fileInfo(marker, context);
	if (!info.ok && info.error.code === "not_found") return;
	const kind = getOrThrow(info).kind;
	if (kind === "symlink") throw new RetainedWorktree(`The Git file at ${marker} is a symbolic link. Restore the original Git file before reopening this worktree.`);
	if (kind !== "file") return;
	const value = /^gitdir: (.*?)\r?\n?$/s.exec(getOrThrow(await env.readTextFile(marker, context)))?.[1];
	if (!value) return;
	const dir = resolve(path, value);
	const location = await env.readTextFile(join(dir, "gitdir"), context);
	if (!location.ok && location.error.code === "not_found") {
		const current = await env.fileInfo(dir, context);
		if (!current.ok && current.error.code === "not_found") return { missing: dir };
		if (basename(dirname(dir)) !== "worktrees") return;
	}
	const target = resolve(dir, getOrThrow(location).replace(/\n$/, ""));
	const disk = worktreeDisk(env, context);
	if (basename(target) !== ".git" || dirname(target) !== path && await worktreePath(dirname(target), disk) !== await worktreePath(path, disk)) {
		throw new RetainedWorktree(`The Git index at ${path} belongs to ${dirname(target)}. Do not run Git in this folder. Back up your files, move the folder aside and reopen the chat.`);
	}
	return { dir: getOrThrow(await env.canonicalPath(dir, context)) };
}

export const earlierCheckout = "Neuve kept the earlier checkout";

/** Inventory and reopening read the same NUL-delimited Git registrations, including locks on missing checkouts. */
export async function worktreeEntries(output: string, disk: DiskPath) {
	return Promise.all(output.split("\0\0").filter(block => block.startsWith("worktree ")).map(async block => {
		const [worktree, ...fields] = block.split("\0");
		const flag = (name: string) => fields.some(field => field === name || field.startsWith(name + " "));
		const path = await worktreePath(worktree!.slice("worktree ".length), disk);
		// A pending separation still points to the original folder. Recovery verifies the entire lock before changing it.
		const pending = fields.some(field => field.startsWith(`locked ${earlierCheckout} for `) && !field.endsWith(` -- ${quote(path)}`));
		return {
			path,
			head: fields.find(field => field.startsWith("HEAD "))?.slice("HEAD ".length),
			branch: fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length),
			pending,
			locked: !pending && flag("locked"),
			...(flag("prunable") && { prunable: true }),
			...(flag("detached") && { detached: true }),
		};
	}));
}

/** A checkout can outlive two registrations for its path. No ordering tells us which one it uses. */
export async function worktreeList(output: string, env: ExecutionEnv, context: Context) {
	const trees = await worktreeEntries(output, worktreeDisk(env, context));
	return Promise.all(Array.from(Map.groupBy(trees, tree => tree.path).values(), async group => {
		const first = group[0]!;
		const agree = group.every(tree => tree.branch === first.branch && tree.head === first.head);
		let live = agree ? first : undefined;
		if (!agree) {
			const link = await worktreeLink(env, first.path, context).catch(() => undefined);
			if (link?.dir && dirname(link.dir) === await gitWorktrees(env, context)) {
				const ref = await git(env, ["symbolic-ref", "--quiet", "HEAD"], context, { gitDir: link.dir, ok: [0, 1] });
				live = group.find(tree => tree.branch && ref.trim() === `refs/heads/${tree.branch}`);
			}
		}
		return { ...first, branch: live?.branch, head: live?.head, registrations: group.length, locked: group.some(tree => tree.locked), pending: group.some(tree => tree.pending) };
	}));
}

/** Finds the merge base with a lane's base and, for a local branch, its configured upstream. */
export async function forkPoint(run: (args: GitCommand) => Promise<string>, head: string, base: string): Promise<string> {
	const local = "refs/heads/";
	const upstream = base.startsWith(local)
		? (await run(["rev-parse", "--verify", "--quiet", "--end-of-options", `${base.slice(local.length)}@{upstream}^{commit}`]).catch(() => "")).trim()
		: "";
	return (await run(["merge-base", "--", head, base, ...(upstream ? [upstream] : [])])).trim();
}

export function isBranchPrefix(value: string): boolean {
	return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(value)
		&& value !== "HEAD" && !value.includes("..") && !value.endsWith(".") && !value.endsWith(".lock");
}

// .gitmodules can override config defaults, so use flags for commands that can recurse.
const submoduleFlags = new Map<string, readonly string[]>([
	["diff", ["--ignore-submodules=dirty", "--submodule=short"]],
	["status", ["--ignore-submodules=dirty"]],
	["fetch", ["--no-recurse-submodules"]],
]);

export function gitArgs([command, ...args]: GitCommand, config: readonly string[] = []): string[] {
	if (!command || command.startsWith("-")) throw new Error("Expected a Git subcommand first");
	return [
		...config.flatMap(value => ["-c", value]),
		"-c", "core.fsmonitor=false",
		// A relative hooks path resolves inside the lane, where an agent writes.
		"-c", "core.hooksPath=/dev/null",
		"-c", "submodule.recurse=false",
		command, ...(submoduleFlags.get(command) ?? []), ...args,
	];
}

export function quote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Runs git and returns stdout. Pathspecs are literal so file names can't act as globs, reads take
 * no optional locks so they never contend with the agent's own git commands, and fetches fail
 * rather than wait on a credential prompt no one can answer.
 */
export async function git(
	env: ExecutionEnv,
	args: GitCommand,
	context: Context,
	options: { cwd?: string; gitDir?: string; ok?: number[]; quiet?: boolean; input?: string } = {},
): Promise<string> {
	const argv = gitArgs(args);
	if (options.gitDir) argv.unshift(`--git-dir=${options.gitDir}`);
	const command = argv.map(quote).join(" ");
	const shell = `GIT_LITERAL_PATHSPECS=1 GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git ${command}${options.quiet ? " 2>/dev/null" : ""}`;
	let output = "";
	// ExecutionEnv has no stdin option. Keep NUL-delimited paths out of the shell command and its argument limit.
	const scratch = options.input === undefined ? undefined : getOrThrow(await env.createTempDir("neuve-git-", context));
	const file = scratch && join(scratch, "input");
	let result;
	try {
		if (file && options.input !== undefined) getOrThrow(await env.writeFile(file, options.input, context));
		result = await env.exec(
			file ? `${shell} < ${quote(file)}` : shell,
			{
				...(options.cwd ? { cwd: options.cwd } : {}),
				onOutput: (chunk) => (output += chunk),
			},
			context,
		);
	} finally {
		if (scratch) await env.remove(scratch, { recursive: true, force: true }, BACKGROUND_CONTEXT);
	}
	if (!result.ok) throw result.error;
	if (!(options.ok ?? [0]).includes(result.value.exitCode)) {
		throw new Error(output.trim() || `${shell} exited ${result.value.exitCode}`);
	}
	return output;
}
