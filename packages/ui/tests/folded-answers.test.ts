import "./canvas";

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { groupHead, itemHeight, toBlocks } from "../src/components/timeline/layout";
import { detailsId, mark, record, titleFor, type ToolData } from "../src/components/blocks/tool-layout";
import { compile, type TimelineItem } from "../src/lib/timeline";
import { summarizeTools, toToolNode } from "../src/lib/tool-summary";
import type { Event, Tool } from "../src/types";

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
	const asked = tool("r1", { ...denied, unrun: true });
	const mixed = turn(tool("t1", denied), asked, tool("t2"));
	expect([mixed.summary, mixed.answers]).toEqual(["Worked for 9 seconds, ran 2 steps", "2 denied by you"]);
	const only = turn(asked);
	expect([only.summary, only.answers]).toEqual(["Asked for permission", "1 denied by you"]);
});

// Why: a line that says a command ran, above a request nobody answered, tells the reader the opposite of
// what happened. Each verb must come from a step that did it, and work under way must not read as done.
test("a group's words name only what its steps did", () => {
	const words = (...tools: Tool[]) => summarizeTools(tools.map(toToolNode));
	const step = (name: string, more: object = {}) => tool(name + JSON.stringify(more), { name, ...more }) as unknown as Tool;
	const [unrun, failed, running] = [{ unrun: true, status: "error" }, { status: "error" }, { status: "start" }];
	expect(words(step("bash", unrun))).toBe("");
	expect(words(step("bash"), step("bash", unrun))).toBe("Ran 1 command");
	expect(words(step("bash"), step("bash", failed))).toBe("Ran 2 commands, 1 step failed");
	expect(words(step("edit", { arguments: { path: "a.ts" } }), step("edit", { ...failed, arguments: { path: "b.ts" } }))).toBe("Edited 1 file, 1 step failed");
	expect(words(step("read", failed))).toBe("1 step failed");
	expect(words(step("bash"), step("read", running))).toBe("Ran 1 command, Exploring 1 file");
	const row = (name: string, status: string, unrun = false) => titleFor({ id: "t", name, args: "src/a.ts", status, unrun } as ToolData);
	expect([row("edit", "start"), row("edit", "success"), row("edit", "error"), row("edit", "error", true), row("edit", "stopped"), row("edit", "unknown")])
		.toEqual(["Editing src/a.ts", "Edited src/a.ts", ...Array(4).fill("Edit src/a.ts")]);
	const [stopped, unknown] = [{ status: "stopped" }, { status: "unknown" }];
	expect(words(step("bash"), step("bash", stopped), step("read", stopped))).toBe("Ran 1 command, 2 steps stopped");
	expect(words(step("bash"), step("bash", unknown))).toBe("Ran 1 command");
	expect(words(step("bash", { ...stopped, unrun: true }))).toBe("");
	const turn = (...more: object[]) => folded(...more.map((each, at) => tool(`c${at}`, each))).turn!.summary;
	expect(turn({}, stopped)).toBe("Worked for 9 seconds, ran 1 step, 1 step stopped");
	expect(turn({ ...stopped, requests: [{ answer: "Allowed by you" }] })).toBe("Worked for 9 seconds, 1 step stopped");
	expect(turn({}, unknown)).toBe("Worked for 9 seconds, ran 1 step");
	const says = (more: object) => [mark({ id: "t", name: "bash", ...more } as ToolData), record({ id: "t", name: "bash", ...more } as ToolData)];
	expect(says(failed)).toEqual(["Failed", ""]);
	expect(says(stopped)).toEqual([undefined, "Stopped"]);
	expect(says({ ...stopped, requests: [{ answer: "Allowed by you", at: "1:00 PM" }] })).toEqual([undefined, "Allowed by you, 1:00 PM · Stopped"]);
	expect(says({ ...stopped, unrun: true, requests: [{ answer: "Allowed by you", at: "1:00 PM" }] })).toEqual([undefined, "Allowed by you, 1:00 PM · Not run"]);
	expect(says(unknown)).toEqual([undefined, ""]);
	const allowed = [{ answer: "Allowed by you", allowed: true }];
	expect(says({ ...unrun, requests: allowed })).toEqual([undefined, "Allowed by you · Not run"]);
	expect(says({ ...unrun, ...denied })).toEqual([undefined, "Denied by you"]);
	// A row that is only a request had nothing to run.
	expect(says({ unrun: true, status: "success", requests: allowed })).toEqual([undefined, "Allowed by you"]);
	const files = folded(tool("w1", { name: "edit", arguments: { path: "a.ts" } }), tool("w2", { name: "edit", status: "error", arguments: { path: "b.ts" } })).turn!.files;
	expect(files.map(({ path }) => path)).toEqual(["a.ts"]);
});

// Why: a spinner over a command that waits for a permission says it is running before anyone allowed it.
test("a group is under way only while a step of it runs", () => {
	const running = (...tools: object[]) =>
		groupHead({ type: "tools", summary: "Used 1 tool", tools: tools.map((more, at) => toToolNode(tool(`g${at}`, more) as unknown as Tool)) } as Parameters<typeof groupHead>[0], 600).running;
	expect([running({}, { status: "start", unrun: true }), running({}, { status: "start" }), running({})]).toEqual([false, true, false]);
});

// Why: the space between a reply's words and its code is the code's own. Counted twice, it makes the row 8px
// taller than its reply.
test("a reply with code is as tall as its parts", () => {
	const item = folded(tool("t1"));
	const part = { measure: () => ({ height: 50, fit: 10 }), render: () => null };
	const height = (count: number) => itemHeight(item, new Map([["a2", Array(count).fill(part)]]), 600);
	expect(height(3) - height(1)).toBe(100);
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
	const args = "cd /repo\nrm -rf dist\nbun run build\n";
	const row = { id: "t", name: "bash", args, status: "success" } as ToolData;
	expect(titleFor(row)).toBe("cd /repo ↵ rm -rf dist ↵ bun run build");
	expect(titleFor(row, ", ")).toBe("cd /repo, rm -rf dist, bun run build");
});

// Why: a runtime's raw input can be a screen long. Shown in an opened step, it pushes the command, the
// answer and the result out of sight, so it takes one closed line until someone opens it.
test("an opened step keeps each request's raw input closed, and as tall as it is once opened", () => {
	const step = (lines: number, open: boolean) => {
		const id = `${lines} ${open}`;
		const request = { answer: "Allowed by you", text: "ls", details: Array(lines).fill("raw").join("\n"), partial: false };
		const ran = { ...toToolNode(tool(id) as unknown as Tool), args: "ls", result: "(no output)", requests: [request, request] };
		const pressed = new Set(open ? [detailsId(id, 0), detailsId(id, 1)] : []);
		return toBlocks({ kind: "tool-group", tools: [ran] }, new Set([id]), pressed)[0]!;
	};
	const height = (lines: number, open: boolean) => step(lines, open).measure(600).height;
	expect(height(60, false)).toBe(height(1, false));
	expect(height(60, true) - height(1, true)).toBe(2 * 59 * 20);
	const closed = renderToStaticMarkup(step(60, false).render(600));
	expect(closed.match(/<summary/g)).toHaveLength(2);
	expect(closed).not.toContain("raw");
	expect(renderToStaticMarkup(step(60, true).render(600))).toContain("raw");
});
