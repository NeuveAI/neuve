import type { DiffViewFile } from "./types";

/** Grouped files can repeat a path, so their identity includes the group. */
export function fileKey({ group, file }: DiffViewFile) {
	return group ? `${group}/${file}` : file;
}

/** What a binary file or a summarized directory shows in place of line counts. */
export function kindOf({ binary, note }: DiffViewFile) {
	return note || (binary ? "Binary" : undefined);
}

export function basename(path: string) {
	return path.slice(path.lastIndexOf("/") + 1);
}

/** The whole path, and what changed in it. */
export function tooltip(file: DiffViewFile) {
	return `${file.from ? `${file.from} -> ` : ""}${file.file} (${kindOf(file) ?? `+${file.adds} −${file.dels}`})`;
}
