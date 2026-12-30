import { basename, dirname, join, resolve } from "node:path";

export type Lane = { path: string; branch: string };

/**
 * A moved channel's lanes, found by the rule its old host used (architecture record 0018): a lane
 * is directly in the channel's lanes folder, or is the worktree the channel was given. Each comes
 * back with where it lives in the workspace, which checkpoints keep; its old path links there.
 */
export function placeLanes(
	lanes: readonly Lane[],
	folder: string | undefined,
	given: string | undefined,
	workspace: string,
): { lane: Lane; at: string }[] {
	for (const path of [folder, given]) {
		if (path !== undefined && (path !== resolve(path) || path === "/" || path === workspace || path.startsWith(`${workspace}/`))) {
			throw new Error("A work lanes folder or given worktree must be an absolute path outside the workspace");
		}
	}
	return lanes.map((lane) => {
		const inFolder = folder !== undefined && dirname(lane.path) === folder;
		if (lane.path !== resolve(lane.path) || !(inFolder || lane.path === given)) {
			throw new Error("Each lane must be in the channel's work lanes folder or be the worktree it was given");
		}
		if (!/^[\w.-]+(\/[\w.-]+)*$/.test(lane.branch)) throw new Error(`Invalid lane branch ${lane.branch}`);
		return { lane, at: join(workspace, "lanes", inFolder ? join("channel", basename(lane.path)) : "given") };
	});
}
