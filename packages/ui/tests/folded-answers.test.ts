import { expect, test } from "bun:test";

import { itemHeight } from "../src/components/timeline/layout";
import { titleFor, type ToolData } from "../src/components/blocks/tool-layout";
import { compile, type TimelineItem } from "../src/lib/timeline";
import type { Event } from "../src/types";

// Text is measured to lay it out; one width for every character is enough to say what fits.
Object.assign(globalThis, {
	OffscreenCanvas: class {
		getContext() {
			return { font: "", measureText: (text: string) => ({ width: text.length * 6 }) };
		}
	},
});

type TimelineGroup = Extract<TimelineItem, { kind: "group" }>;

const agent = (uid: string, at: number, content: unknown[]) => ({
	uid,
	created_at: at,
	type: "message",
	sender: { kind: "agent", value: "ace:agent" },
	content,
});
const tool = (id: string, more: object = {}) => ({ type: "tool", id, name: "bash", arguments: {}, status: "success", ...more });
const folded = (...tools: unknown[]) => {
	const events = [agent("a1", 0, tools), agent("a2", 9, [{ type: "text", text: "Done." }])];
	return compile(events as unknown as Event[]).find((item) => item.kind === "group") as TimelineGroup;
};
const denied = { requests: [{ answer: "Denied by you", text: "Asked to run a command" }] };

// Why: a folded turn hides its steps, so its line is the only place a denial inside it shows. A
// request that ran nothing must not be counted as a tool call there.
test("a folded turn says what was answered inside it and counts only the calls that ran", () => {
	const turn = (...tools: unknown[]) => folded(...tools).turn!;
	const asked = tool("r1", { ...denied, requestOnly: true });
	const mixed = turn(tool("t1", denied), asked, tool("t2"));
	expect([mixed.summary, mixed.answers]).toEqual(["Worked for 9 seconds, ran 2 tool calls", "2 denied by you"]);
	const only = turn(asked);
	expect([only.summary, only.answers]).toEqual(["Asked for permission", "1 denied by you"]);
});

// Why: on a phone the answers have pushed out the summary, their own end and the arrow. They go below
// the summary when they don't fit beside it, and a row that didn't count that would cut them off.
test("a folded turn is taller by its answers' own lines only when they don't fit beside its summary", () => {
	const answers = ["Allowed by you", "Denied by you", "Not answered"].map((answer) => ({ answer, text: "" }));
	const extra = (width: number, count: number) =>
		itemHeight(folded(tool("t1", { requests: answers.slice(0, count) })), new Map(), width)
		- itemHeight(folded(tool("t1")), new Map(), width);
	expect([extra(1000, 1), extra(1000, 3)]).toEqual([0, 0]);
	const line = extra(320, 1);
	expect(line).toBeGreaterThan(0);
	expect(extra(320, 3)).toBeGreaterThan(line);
});

// Why: a step nobody was asked about opens to its output, so its row is the only place its command can
// be read. A line missing there, or run into the next, is a command nobody can check.
test("a row holds every line of a command, with a mark where each one ends", () => {
	const args = "cd /repo\nrm -rf dist\r\nbun run build\n";
	const row = { id: "t", name: "bash", args, status: "success" } as ToolData;
	expect(titleFor(row)).toBe("bash cd /repo ↵ rm -rf dist ↵ bun run build");
	expect(titleFor(row, ", ")).toBe("bash cd /repo, rm -rf dist, bun run build");
});
