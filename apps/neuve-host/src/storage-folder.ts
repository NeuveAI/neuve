import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute } from "node:path";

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
