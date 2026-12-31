// Why: unchanged lines are drawn from a second reading of the file. Lines put in the wrong place, or
// a change hidden in a row that calls them unchanged, look exactly like a correct diff.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reachesEnd, wholeFiles } from "../src/components/diff/whole-file";
import { parseDiff } from "../src/lib/highlighter";

let folder: string;
beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "whole-file-"));
});
afterAll(() => rm(folder, { recursive: true }));

const lines = (count: number) => Array.from({ length: count }, (_, line) => `line ${line + 1}\n`);

/** The patch Git writes from one text to another. */
async function patch(before: string, after: string, ...options: string[]) {
	await Bun.write(join(folder, "before.txt"), before);
	await Bun.write(join(folder, "after.txt"), after);
	return Bun.$`git diff --no-index ${options} before.txt after.txt`.cwd(folder).nothrow().text();
}

const whole = (before: string, after: string) => patch(before, after, "--unified=100000");

/** `count` lines with some of them replaced; an empty text takes the line away. */
function edited(count: number, edits: Record<number, string>) {
	return lines(count).map((line, index) => edits[index + 1] ?? line).join("");
}

test.each([
	["a changed line", edited(100, { 50: "changed\n" })],
	["lines added at the top", `new\nnewer\n${edited(100, {})}`],
	["lines taken from the top", edited(100, { 1: "", 2: "" })],
	["lines added between others", edited(100, { 40: "line 40\nnew\n", 80: "changed\n" })],
	["lines taken from between others", edited(100, { 40: "", 80: "" })],
	["a last line without a line break", edited(100, { 50: "changed\n", 100: "line 100" })],
])("both files are read back from %s", async (_, after) => {
	const before = lines(100).join("");
	const files = wholeFiles(parseDiff(await patch(before, after))!, await whole(before, after));
	expect([files?.oldFile?.contents, files?.newFile.contents]).toEqual([before, after]);
});

test.each([
	["on a line the diff shows", { 50: "changed again\n" }],
	["on a line the diff hides", { 50: "changed\n", 10: "changed too\n" }],
	["by a line above the diff's own", { 50: "changed\n", 10: "line 10\nnew\n" }],
])("nothing is read from a file changed since %s", async (_, edits) => {
	const before = lines(100).join("");
	const shown = parseDiff(await patch(before, edited(100, { 50: "changed\n" })))!;
	expect(wholeFiles(shown, await whole(before, edited(100, edits as Record<number, string>)))).toBeUndefined();
});

test("nothing is read when the version it is compared with has changed", async () => {
	const after = edited(100, { 50: "changed\n" });
	const shown = parseDiff(await patch(lines(100).join(""), after))!;
	expect(wholeFiles(shown, await whole(edited(100, { 10: "older\n" }), after))).toBeUndefined();
});

test.each([[50, false], [96, false], [98, true], [100, true]])("a change on line %d of 100 leaves no line hidden below it: %p", async (line, ends) => {
	const shown = parseDiff(await patch(lines(100).join(""), edited(100, { [line]: "changed\n" })))!;
	expect(reachesEnd(shown)).toBe(ends);
});
