import type { Context } from "@earendil-works/chord";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

export type GitCommand = readonly [subcommand: string, ...args: string[]];

/** Reftable stores these operation markers as refs instead of individual files. */
export const worktreeRootRefs = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_AUTOSTASH", "NOTES_MERGE_PARTIAL", "NOTES_MERGE_REF"] as const;

/** Git records these operations per checkout, even when status shows no changes. */
export const worktreeOperations: readonly string[] = [...worktreeRootRefs, "locked", "BISECT_LOG", "BISECT_START", "NOTES_EDITMSG", "sequencer", "rebase-apply", "rebase-merge"];

/** Git deletes these ref namespaces with their checkout. */
export const worktreeRefPrefixes = ["refs/worktree", "refs/bisect", "refs/rewritten"] as const;

/** Only a lock bearing this reason belongs to Neuve. A user lock always prevents cleanup. */
export const laneLock = "Neuve work lane";
export const addLane = ["worktree", "add", "--lock", "--reason", laneLock] as const;

/** Parse Git's NUL-delimited records so a newline in a path or lock reason stays in that field. */
export function parseWorktrees(output: string) {
	return output.split("\0\0").filter(block => block.startsWith("worktree ")).map(block => {
		const [worktree, ...fields] = block.split("\0");
		const lock = fields.find(field => field === "locked" || field.startsWith("locked "));
		return {
			path: worktree!.slice("worktree ".length),
			head: fields.find(field => field.startsWith("HEAD "))?.slice("HEAD ".length),
			branch: fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length),
			locked: lock !== undefined && lock !== `locked ${laneLock}`,
			managedLock: lock === `locked ${laneLock}`,
		};
	});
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

/** Remote names can contain slashes. Match the longest configured name before the branch. */
export function remoteBranch(remotes: string, ref: string) {
	const remote = remotes.split("\n").filter(name => name && ref.startsWith(`${name}/`))
		.sort((a, b) => b.length - a.length)[0];
	if (remote) return { remote, branch: ref.slice(remote.length + 1) };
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
		...(command === "worktree" && args[0] === "add" ? ["-c", "worktree.useRelativePaths=false"] : []),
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
	options: { cwd?: string; ok?: number[]; quiet?: boolean } = {},
): Promise<string> {
	const command = gitArgs(args).map(quote).join(" ");
	const shell = `GIT_LITERAL_PATHSPECS=1 GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git ${command}${options.quiet ? " 2>/dev/null" : ""}`;
	let output = "";
	const result = await env.exec(
		shell,
		{
			...(options.cwd ? { cwd: options.cwd } : {}),
			onOutput: (chunk) => (output += chunk),
		},
		context,
	);
	if (!result.ok) throw result.error;
	if (!(options.ok ?? [0]).includes(result.value.exitCode)) {
		throw new Error(output.trim() || `${shell} exited ${result.value.exitCode}`);
	}
	return output;
}
