import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { GitCommand } from "@ace/channel/git";
import * as catalog from "./catalog";
import { config, inside } from "./host-config";
import { git, gitWorktrees, worktreeClaims, worktreeKey } from "./projects";
import type {LaneAssignment} from "./extension-protocol";
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
async function output(dir: string, args: GitCommand): Promise<string> {
	const result = await git(dir, args);
	if (result.status !== 0) {
		throw new Error((result.stderr || result.stdout).trim() || `git ${args[0]} failed`);
	}
	return result.stdout.trim();
}

/** The repository's shared Git directory, which every worktree of one repository names. */
const common = async (dir: string) =>
	realpathSync(await output(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));

/** Check the checkout itself. Git's list can still contain a registration for a replaced folder. */
export async function verifyWorktree(project: string, path: string, branch?: string) {
	if (!lstatSync(dirname(path)).isDirectory() || !lstatSync(path).isDirectory()) throw new Error(`The worktree at ${path} points elsewhere.`);
	const key = await worktreeKey(path);
	if (realpathSync(await output(path, ["rev-parse", "--show-toplevel"])) !== key) {
		throw new Error(`${path} is not the top of a Git worktree`);
	}
	if (await common(path) !== await common(project)) {
		throw new Error(`${path} is not a worktree of ${project}`);
	}
	if (!lstatSync(join(path, ".git")).isFile()) throw new Error(`Expected a linked Git worktree at ${path}.`);
	const matches = (await gitWorktrees(project)).filter(tree => tree.path === path || tree.path === key);
	const row = matches[0];
	if (matches.length !== 1 || !row) throw new Error(`Git does not list a unique worktree at ${path}.`);
	if (branch && (row.branch !== branch || await output(path, ["symbolic-ref", "HEAD"]) !== `refs/heads/${branch}`)) {
		throw new Error("The checkout is on a different branch.");
	}
	return row;
}

/** A branch's full ref name, or else the commit `revision` names. */
async function base(dir: string, revision: string): Promise<string> {
	const full = await git(dir, ["rev-parse", "--verify", "--symbolic-full-name", "--end-of-options", revision]);
	const name = full.status === 0 ? full.stdout.trim() : "";
	if (/^refs\/(heads|tags|remotes)\//.test(name)) return name;
	return output(dir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`])
		.catch(() => {
			throw new Error(`No branch, tag, or commit named ${revision}`);
		});
}

/**
 * The root chat's lane for a new channel: the worktree `requested` names, once it proves to be a
 * worktree of the project's repository outside the checkout.
 */
export async function lane(
	record: catalog.Listing,
	requested: LaneAssignment,
): Promise<{ name: string; path: string; base: string }> {
	const against = await base(record.project, requested.base || "HEAD");
	if (!NAME.test(requested.name)) throw new Error("A lane name must be lowercase kebab-case");
	if (!isAbsolute(requested.path) || !existsSync(requested.path)) {
		throw new Error(`There's no worktree at ${requested.path}`);
	}
	const path = realpathSync(requested.path);
	if (!statSync(path).isDirectory()) throw new Error(`${requested.path} is not a folder`);
	if (inside(path, record.project) || inside(record.project, path)) {
		throw new Error("A lane must be a worktree outside the project checkout");
	}
	if (inside(path, config.home)) throw new Error("A lane can't be inside the host's state");
	await verifyWorktree(record.project, path);
	const channels = catalog.list();
	const claimed = worktreeClaims(channels.flatMap(other => other.lane ? [other.lane.path] : []));
	const saved = await claimed(path);
	const taken = saved && channels.find(other => other.lane?.path === saved);
	if (taken) throw new Error(`Channel ${taken.name} already started in ${requested.path}`);
	return { name: requested.name, path, base: against };
}


/** Neuve's coding isolation policy is composed after ordinary native channel admission. */
export async function assign(record: catalog.Listing, requested: LaneAssignment): Promise<catalog.Listing> {
	try {
		const assigned = await lane(record, requested);
		catalog.write({ ...record, lane: { ...assigned, hostCreated: false } });
		return catalog.read(record.id);
	} catch (error) {
		catalog.remove(record.id);
		throw error;
	}
}
