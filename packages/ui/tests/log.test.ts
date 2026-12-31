import { expect, test } from "bun:test";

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
	compile(events, working, undefined, log).map((item) => {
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
	const live = (working: boolean) => compile(events.slice(0, 2), working, undefined, "all").map((item) => item.kind === "step" && item.live);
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
	expect(compile(split, true, undefined, "all").map((item) => item.kind === "step" && (item.step.type === "tools" ? item.step.caption ?? "no caption" : item.step.note ?? "words")))
		.toEqual(["Landed the change", "landed", "no caption", "words", "Told the reviewer"]);
});
