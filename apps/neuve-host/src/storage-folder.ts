import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

import { config as ace } from "./config";
import { config, inside, LanesDirectory } from "./host-config";
import { lanePreferences } from "./preferences";
import { git } from "./projects";

/** Pick an existing parent outside checkouts and other managed data. Only a new private child is used. */
export async function storageParent(value: string) {
	const expanded = value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
	const folder = LanesDirectory.safeParse(expanded);
	if (!folder.success) throw new Error("Choose an existing folder for storage.");
	const path = folder.data;
	if ([config.home, ace.settings, config.lanes, lanePreferences().lanesFolder].some(root => root && inside(path, root))
		|| /\/Neuve (VMs|team)-[^/]+(?:\/|$)/.test(path)
		|| (await git(path, ["rev-parse", "--git-dir"])).status === 0) {
		throw new Error("Choose a folder outside the workspace state, work lanes and Git checkouts.");
	}
	return path;
}

/** Never recreate a missing store or follow a replacement link when a volume disappears. */
export function privateFolder(path: string, prefix: string): boolean {
	try {
		const info = lstatSync(path);
		if (!isAbsolute(path) || !basename(path).startsWith(prefix) || !info.isDirectory()
			|| info.uid !== process.getuid?.() || info.mode & 0o077 || realpathSync(path) !== path) return false;
		accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
		return true;
	} catch {
		return false;
	}
}
