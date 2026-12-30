import { expect, test } from "bun:test";

import { placeLanes } from "../lanes";

const workspace = "/workspace";
const folder = "/Volumes/Work/lanes/c0ffee";

test("a lane in the channel's lanes folder moves into the workspace, linked from its old path", () => {
	expect(placeLanes([{ path: `${folder}/chat-1`, branch: "neuve/demo/chat-1" }], folder, undefined, workspace))
		.toEqual([{ lane: { path: `${folder}/chat-1`, branch: "neuve/demo/chat-1" }, at: "/workspace/lanes/channel/chat-1" }]);
});

test("the worktree the channel was given moves when the host sends it, and only then", () => {
	const given = "/Users/person/given";
	expect(placeLanes([{ path: given, branch: "person/given" }], folder, given, workspace))
		.toEqual([{ lane: { path: given, branch: "person/given" }, at: "/workspace/lanes/given" }]);
	expect(() => placeLanes([{ path: given, branch: "person/given" }], folder, undefined, workspace))
		.toThrow("Each lane must be in the channel's work lanes folder or be the worktree it was given");
});

for (const path of [
	"/etc/cron.d",
	`${folder}/a/b`,
	`${folder}/../escape`,
	`${folder}/..`,
	"/Volumes/Work/lanes/other-channel/chat-1",
	"/project/.lane/trees/demo/chat-1",
]) test(`a lane outside the channel's lanes folder is refused: ${path}`, () => {
	expect(() => placeLanes([{ path, branch: "neuve/demo/chat-1" }], folder, undefined, workspace))
		.toThrow("Each lane must be in the channel's work lanes folder or be the worktree it was given");
});

test("a lanes folder or given worktree inside the workspace, or relative, is refused", () => {
	for (const [lanes, given] of [["/workspace/lanes", undefined], ["relative", undefined], [folder, "/workspace/x"], ["/", undefined]] as const) {
		expect(() => placeLanes([], lanes, given, workspace)).toThrow("A work lanes folder or given worktree must be an absolute path outside the workspace");
	}
});

test("a branch name that isn't a plain ref is refused", () => {
	expect(() => placeLanes([{ path: `${folder}/chat-1`, branch: "neuve/../x;rm" }], folder, undefined, workspace))
		.toThrow("Invalid lane branch");
});
