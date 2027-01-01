import type { FileDiffLoadedFiles, FileDiffMetadata } from "@workspace/diffs";

import { parseDiff } from "../../lib/highlighter";

/** The unchanged lines Git shows around a change, unless the file starts or ends sooner. */
const CONTEXT = 3;

/** Whether a patch as Git writes it shows its file's last line, so that nothing is hidden below its last hunk. */
export function reachesEnd({ hunks }: FileDiffMetadata) {
	let last = hunks.at(-1);
	let tail = last?.hunkContent.at(-1);
	return !last || last.noEOFCRAdditions || last.noEOFCRDeletions
		|| tail?.type !== "context" || tail.lines < CONTEXT;
}

/**
 * The two files `shown` compares, read from the patch that holds all their lines. Undefined when
 * `shown` is no longer what separates them, because the file changed after it was read.
 */
export function wholeFiles(shown: FileDiffMetadata, whole: string): FileDiffLoadedFiles | undefined {
	let sides = parseDiff(whole);
	if (!sides) return undefined;
	let { deletionLines: before, additionLines: after } = sides;
	let made: string[][] = [];
	let at = 0;
	for (let hunk of shown.hunks) {
		// A hunk that takes no lines names the line it comes after.
		let start = hunk.deletionCount ? hunk.deletionStart - 1 : hunk.deletionStart;
		let end = start + hunk.deletionCount;
		for (let line = start; line < end; line++) {
			if (before[line] !== shown.deletionLines[hunk.deletionLineIndex + line - start]) return undefined;
		}
		made.push(
			before.slice(at, start),
			shown.additionLines.slice(hunk.additionLineIndex, hunk.additionLineIndex + hunk.additionCount),
		);
		at = end;
	}
	made.push(before.slice(at));
	let contents = after.join("");
	if (made.flat().join("") !== contents) return undefined;
	return {
		oldFile: { name: shown.prevName ?? shown.name, contents: before.join("") },
		newFile: { name: shown.name, contents },
	};
}
