import { expect, test } from "bun:test";

import { compile, turnKey } from "../src/lib/timeline";
import type { Event } from "../src/types";

// Why: older pages put a long turn's earlier steps at its top. What the person opened in a finished
// turn is kept under this key, so if it moved with the turn's first row the turn would fold shut
// each time a page landed.
const t0 = 1_764_000_000;
const person = {
	type: "message", uid: "p1", created_at: t0, sender: { kind: "user", value: "owner" },
	content: [{ type: "text", text: "Do the work" }],
};
const agent = Array.from({ length: 40 }, (_, i) => ({
	type: "message", uid: `a${i}`, created_at: t0 + 10 + i * 5, sender: { kind: "agent", value: "neuve" }, run: "r1",
	content: [{ type: "text", text: `step ${i}` }],
}));
const keys = (events: unknown[]) =>
	compile(events as Event[]).flatMap((item) => item.kind === "group" ? [turnKey(item.group, item.turn)] : []);

test("a finished turn keeps its key as older steps join it", () => {
	expect(keys(agent.slice(25))).toEqual(["a39"]);
	expect(keys(agent.slice(10))).toEqual(["a39"]);
	expect(keys([person, ...agent])).toEqual(["p1", "a39"]);
});

// Why: a long tool call leaves minutes between two steps of one run.
test("a run is one group however long a step takes", () => {
	const step = (uid: string, minute: number) => ({ ...agent[0], uid, created_at: t0 + minute * 60, run: "1" });
	expect(compile([step("a1", 0), step("a2", 6)] as Event[]).filter((item) => item.kind === "group")).toHaveLength(1);
});
