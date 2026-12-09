import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { FileReadError } from "@ace/channel/workspace";

function canonical(path: string) {
	return realpath(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
		if (error.code === "EACCES" || error.code === "EPERM") throw new FileReadError(403, "File access denied");
		throw error;
	});
}

/** Resolves a local chat's link to a canonical path inside its folder or project. */
export async function localChatFile({ cwd, project, path }: { cwd: string; project: string; path: string }) {
	const file = await canonical(resolve(cwd, path));
	if (file === undefined) throw new FileReadError(404, "No such file");
	for (const root of new Set([cwd, project])) {
		const directory = await canonical(root);
		if (directory === undefined) continue;
		const offset = relative(directory, file);
		if (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)) return file;
	}
	throw new FileReadError(403, "File outside the chat folder and project");
}
