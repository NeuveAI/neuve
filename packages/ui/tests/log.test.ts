import { expect, test } from "bun:test";

import "./canvas";
import { groupHead } from "../src/components/timeline/layout";
import { compile, type Log } from "../src/lib/timeline";
import type { Event } from "../src/types";

const T = 1_764_000_000;
const says = (uid: string, after: number, content: unknown[]) => ({
	type: "message", uid, created_at: T + after, sender: { kind: "agent", value: "agent@2" }, run: "r1", content,
});
const text = (value: string, note?: object) => ({ type: "text", text: value, ...note });
const step = (id: string) => ({ type: "tool", id, name: "bash", arguments: { command: id }, status: "completed" });
const events = [
	{ ...says("p1", 0, [text("Do the work")]), sender: { kind: "user", value: "owner" } },
	says("a1", 60, [text("Reading first."), step("one"), step("two")]),
	says("a2", 120, [step("three"), text("The channel restarted.", { note: "info", at: T + 130 })]),
	says("a3", 180, [text("It is ready."), text("Stopped by Ines.", { note: "stopped", at: T + 200 })]),
] as unknown as Event[];
const rows = (log: Log, working = false) =>
	compile(events, working, undefined, undefined, log).map((item) => {
		if (item.kind === "step") return [item.ts - T, item.step.type === "tools" ? item.step.tools.map((tool) => tool.id) : item.step.note ?? "words"];
		return item.kind === "group" ? [item.group.ts - T, item.turn?.final?.uid] : [item.kind];
	});

// Why: the log is where an agent's own words and what became of its work are read, each beside when it happened. What
// others wrote is read in the chat or the agent thread, and the day stands beside the times.
test("a log has a row for each group of steps, each thing the agent wrote and each note, and no message or day", () => {
	expect(rows("all")).toEqual([
		[60, "words"],
		[60, ["one", "two", "three"]],
		[130, "info"],
		[180, "a3"],
		[200, "stopped"],
	]);
	// Neuve's words are in the Chat tab.
	expect(rows("steps")).toEqual([[60, ["one", "two", "three"]]]);
});

// Why: only the step at the end of a run that goes on is the one it is at.
test("only the newest row of a log is live, and only while its agent works", () => {
	const live = (working: boolean) => compile(events.slice(0, 2), working, undefined, undefined, "all").map((item) => item.kind === "step" && item.live);
	expect(live(true)).toEqual([false, true]);
	expect(live(false)).toEqual([false, false]);
});

// Why: a landing stands between the calls of one group, and the same label twice reads as the work done twice.
test("a caption whose calls have a note between them names the first of the two rows", () => {
	const named = (id: string) => ({ ...step(id), caption: "Landed the change" });
	const split = [
		says("a1", 60, [named("land")]),
		says("a2", 61, [text("Landed 3f2a91c", { note: "landed", at: T + 61 })]),
		says("a3", 62, [named("tell"), text("It is in."), { ...step("last"), caption: "Told the reviewer" }]),
	] as unknown as Event[];
	expect(compile(split, true, undefined, undefined, "all").map((item) => item.kind === "step" && (item.step.type === "tools" ? item.step.caption ?? "no caption" : item.step.note ?? "words")))
		.toEqual(["Landed the change", "landed", "no caption", "words", "Told the reviewer"]);
});

// Why: a mark at the row's end says that a step failed. Saying it in the row's words as well reads as two failures, while how many did, and what
// else was done, is told nowhere else. The chat has no mark, so its words still say it.
test("a log's row counts its failed steps for its mark, and says how many only where that is more than one", () => {
	const ran = { ...step("one"), status: "success" };
	const failed = (id: string) => ({ ...step(id), name: "read", arguments: { path: id }, caption: "Checking the queue", status: "error" });
	const group = (log: Log | undefined, ...tools: unknown[]) =>
		compile([says("a1", 60, tools), says("a2", 61, [text("It is ready.")])] as unknown as Event[], false, undefined, undefined, log)
			.flatMap((item) => item.kind === "step" ? [item.step] : item.kind === "group" ? item.turn?.working ?? [] : [])
			.flatMap((item) => item.type === "tools" ? [[item.summary, item.log?.failed]] : []);
	expect(group("all", ran, failed("a"))).toEqual([["Ran 1 command", 1]]);
	expect(group("all", ran, failed("a"), failed("b"))).toEqual([["Ran 1 command, 2 steps failed", 2]]);
	expect(group("all", failed("a"))).toEqual([["", 1]]);
	expect(group(undefined, ran, failed("a"))).toEqual([["Ran 1 command, 1 step failed", undefined]]);
});

// Why: the name says what a row's steps were for. The counts beside it go under it before they cut it short.
test("the counts of a log's row stand beside its name only where the whole name fits", () => {
	const group = { type: "tools", id: "g", uid: "g", caption: "Adding the export action to the batch overview", summary: "Edited 1 file, Ran 1 command", tools: [], log: { failed: 1 } } as Parameters<typeof groupHead>[0];
	expect([groupHead(group, 440).below > 0, groupHead(group, 1200).below]).toEqual([true, 0]);
	expect(groupHead({ ...group, log: undefined }, 440).below).toBe(0);
});
