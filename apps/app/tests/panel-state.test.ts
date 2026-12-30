// Why: Undo sits one press from another person's work, and a wrong step would take it back for
// everyone. Nothing else checks which change a press takes, that two quick changes both show, or
// whose pointers a window draws.
import { expect, jest, test } from "bun:test";

import { applyChange, type Panel, type RequestedChange } from "@ace/channel/panel-change";
import { CANVAS_MOVED_ON, CANVAS_TOOL } from "@ace/channel/protocol";
import { JSDOM } from "jsdom";

import { panelTool } from "../src/panel-card";
import { type Asked, backStep, redoStep, suggestedState, takePanelEvent, undoStep, usePointers, WINDOW, withChanges } from "../src/panel-state";

const INES = "ines@example.com";
const JONAS = "jonas@example.com";
const AGENT = "agent@1";

let made = 0;
/** Records a change as the channel does. */
function record(panel: Panel, by: string, { text = "Changed it", ...asked }: RequestedChange & { text?: string }): Panel {
	const applied = applyChange(panel, asked);
	return { ...panel, ...applied, changes: [...panel.changes, { id: `c${++made}`, by, at: made, text, ops: applied.ops, undoes: asked.undoes }] };
}
const set = (key: string, now: number) => ({ ops: [{ path: ["state", key], now }], text: `Set ${key} to ${now}` });
const START: Panel = {
	id: "bench", title: "Bench", chat: 1, call: "call", made: { by: AGENT, at: 0 }, source: "", state: { floor: 16, builds: 2, jobs: {} }, changes: [],
};
const undo = (panel: Panel, user: string) => record(panel, user, undoStep(panel, user)!);
const redo = (panel: Panel, user: string) => record(panel, user, redoStep(panel, user)!);

test("undo takes back the agent's change and leaves another person's", () => {
	const panel = record(record(START, AGENT, set("floor", 24)), JONAS, set("builds", 6));
	const back = undo(panel, INES);
	expect(back.state).toEqual({ floor: 16, builds: 6, jobs: {} });
	expect(undoStep(back, INES)).toBeUndefined();
});

test("undo leaves a value someone has changed since", () => {
	const panel = record(record(START, INES, set("floor", 24)), JONAS, set("floor", 32));
	expect(undoStep(panel, INES)).toBeUndefined();
	const same = record(panel, JONAS, set("floor", 24));
	expect(undoStep(same, INES)).toBeUndefined();
	expect(undo(undo(undo(same, JONAS), JONAS), INES).state).toEqual(START.state);
});

test("a change undone only in part can still have the rest undone", () => {
	const both = record(START, INES, { ops: [...set("floor", 24).ops, ...set("builds", 6).ops] });
	// Jonas's floor keeps Ines's undo to builds, until Jonas takes that floor back.
	const back = undo(undo(record(both, JONAS, set("floor", 32)), INES), JONAS);
	expect(back.state).toEqual({ floor: 24, builds: 2, jobs: {} });
	expect(undoStep(back, INES)?.undoes).toBe(both.changes[0]!.id);
	const rest = undo(back, INES);
	expect(rest.state).toEqual(START.state);
	expect(undoStep(rest, INES)).toBeUndefined();
});

test("undo twice, redo twice, and a new change ends redo", () => {
	const panel = record(record(START, INES, set("floor", 24)), INES, set("builds", 6));
	const back = undo(undo(panel, INES), INES);
	expect(back.state).toEqual(START.state);
	const again = redo(back, INES);
	expect(again.state).toEqual({ floor: 24, builds: 2, jobs: {} });
	expect(redo(again, INES).state).toEqual(panel.state);
	expect(redoStep(redo(again, INES), INES)).toBeUndefined();
	expect(undo(redo(again, INES), INES).state).toEqual(again.state);
	expect(redoStep(record(back, INES, set("floor", 8)), INES)).toBeUndefined();
});

test("going back removes an added item that someone else has edited", () => {
	const added = record(START, INES, { ops: [{ path: ["state", "jobs", "a"], now: { start: 0 } }] });
	const panel = record(record(added, JONAS, { ops: [{ path: ["state", "jobs", "a", "start"], now: 5 }] }), AGENT, set("floor", 24));
	expect(record(panel, INES, backStep(panel, added.changes[0]!.id)!).state).toEqual({ floor: 16, builds: 2, jobs: { a: { start: 0 } } });
	expect(record(panel, INES, backStep(panel, "bench")!).state).toEqual(START.state);
	expect(backStep(panel, panel.changes[2]!.id)).toBeUndefined();
});

test("undo, redo and going back take the agent's new interface with the values it set", () => {
	const panel = record(START, AGENT, { ops: [...set("floor", 24).ops, { path: ["source"], now: "buttons" }], text: "Used buttons" });
	const held = ({ source, state }: Panel) => ({ source, state });
	const back = undo(panel, INES);
	expect(held(back)).toEqual(held(START));
	expect(held(redo(back, INES))).toEqual(held(panel));
	expect(held(record(panel, INES, backStep(panel, "bench")!))).toEqual(held(START));
	const drawn = record(START, AGENT, { ops: [{ path: ["source"], now: "buttons" }] });
	expect(record(drawn, INES, backStep(drawn, "bench")!).source).toBe(START.source);
});

test("going back and forth between two interfaces grows the canvas by the same amount each time", () => {
	const [first, second] = ["sliders ", "buttons "].map((text) => text.repeat(2000));
	let panel = record({ ...START, source: first! }, AGENT, { ops: [{ path: ["source"], now: second! }] });
	const id = panel.changes[0]!.id;
	const sizes = Array.from({ length: 20 }, (_, turn) => {
		panel = record(panel, INES, backStep(panel, turn % 2 ? id : "bench")!);
		expect(panel.source).toBe(turn % 2 ? second! : first!);
		return JSON.stringify(panel).length;
	});
	const steps = sizes.slice(1).map((size, index) => size - sizes[index]!);
	expect(Math.max(...steps) - Math.min(...steps)).toBeLessThan(100);
});

test("undo and redo of a going back leave a value another person changed since", () => {
	const panel = record(record(START, AGENT, { ops: [...set("floor", 24).ops, { path: ["source"], now: "buttons" }] }), AGENT, set("builds", 6));
	const back = record(panel, INES, backStep(panel, "bench")!);
	expect(back.changes.at(-1)!.ops.map(({ path }) => path.join("."))).toEqual(["source", "state.floor", "state.builds"]);
	const moved = record(back, JONAS, set("builds", 9));
	const undone = undo(moved, INES);
	expect(undone).toMatchObject({ source: "buttons", state: { floor: 24, builds: 9 } });
	expect(redo(undone, INES)).toMatchObject({ source: START.source, state: { floor: 16, builds: 9 } });
});

test("going back to a line that went back names what that line names", () => {
	const set24 = record(START, INES, set("floor", 24));
	const id = set24.changes[0]!.id;
	const start = record(set24, INES, backStep(set24, "bench")!);
	const again = record(start, INES, backStep(start, id)!);
	expect(again.changes.at(-1)!.text).toBe("Went back to “Set floor to 24”");
	expect(backStep(again, start.changes.at(-1)!.id)!.text).toBe("Went back to the start");
	const moved = record(again, INES, set("floor", 8));
	expect(backStep(moved, again.changes.at(-1)!.id)!.text).toBe("Went back to “Set floor to 24”");
});

const SUGGESTED: Panel = { ...START, suggestion: { id: "s", by: AGENT, at: 0, text: "Raise the floor", ops: [{ path: ["state", "floor"], now: 24 }] } };
/** The canvas once `by` has settled its suggestion, before the channel has said so. */
const settle = (panel: Panel, by: string, keep: boolean, id = `k${++made}`): Asked[] =>
	[{ id, at: made, text: "Settled", settles: { suggestion: "s", keep }, ...(keep ? { by: panel.suggestion!.by, keptBy: by } : { by }) }];

test("a suggestion is no value until it is kept, and then it is its keeper's to take back, not everyone's", () => {
	expect(SUGGESTED.state.floor).toBe(16);
	expect(suggestedState(SUGGESTED)).toEqual({ floor: 24, builds: 2, jobs: {} });
	const kept = withChanges(SUGGESTED, settle(SUGGESTED, INES, true));
	expect(kept.state).toEqual({ floor: 24, builds: 2, jobs: {} });
	expect(kept.suggestion).toBeUndefined();
	expect(undoStep(kept, JONAS)).toBeUndefined();
	expect(undo(kept, INES).state).toEqual(START.state);
	// Jonas has taken back a change of his own, which one Ines kept after it does not make his last.
	const back = undo(record(START, JONAS, set("builds", 6)), JONAS);
	const later = { ...back, suggestion: SUGGESTED.suggestion };
	expect(redo(withChanges(later, settle(later, INES, true)), JONAS).state).toEqual({ floor: 24, builds: 6, jobs: {} });
});

test("putting a suggestion back leaves a line that ends no Redo and is nothing to undo", () => {
	const back = undo(record(START, INES, set("builds", 6)), INES);
	const open = { ...back, suggestion: SUGGESTED.suggestion };
	const put = withChanges(open, settle(open, INES, false));
	expect(put.suggestion).toBeUndefined();
	expect(put.changes.at(-1)!.ops).toEqual([]);
	expect(undoStep(put, INES)).toBeUndefined();
	expect(redo(put, INES).state).toEqual({ floor: 16, builds: 6, jobs: {} });
	// Another suggestion has taken its place, so this press settles nothing.
	const next = { ...open, suggestion: { ...open.suggestion!, id: "t" } };
	expect(withChanges(next, settle(open, INES, false))).toEqual(next);
});

test("two changes the channel has not confirmed both show", () => {
	const asked = [set("floor", 24), set("builds", 6)].map((change, index): Asked => ({ id: `${index}`, by: INES, at: 0, ...change }));
	expect(withChanges(START, asked).state).toEqual({ floor: 24, builds: 6, jobs: {} });
});

test("a window hides its own pointer, and one that stops reporting goes", async () => {
	const { window } = new JSDOM("");
	Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
	const { act, createElement } = await import("react");
	const { createRoot } = await import("react-dom/client");
	const box = window.document.createElement("div");
	const root = createRoot(box);
	const Names = () => usePointers("bench").map(([, { author }]) => author).join();
	const point = (window: string, author: string, part?: string) =>
		act(() => takePanelEvent("channel", { kind: "panel-pointer", chat: 1, author, window, panel: "bench", part }));
	jest.useFakeTimers();
	try {
		act(() => root.render(createElement(Names)));
		point(WINDOW, INES, "floor");
		expect(box.textContent).toBe("");
		point("other", JONAS, "floor");
		expect(box.textContent).toBe(JONAS);
		act(() => void jest.advanceTimersByTime(6000));
		expect(box.textContent).toBe("");
		point("other", JONAS, "floor");
		point("other", JONAS);
		expect(box.textContent).toBe("");
	} finally {
		jest.useRealTimers();
		act(() => root.unmount());
	}
});

test("a change to an interface that had moved on reads as a read, never as a change made", () => {
	const row = (text: string, error = false) =>
		panelTool({ call: "a", name: CANVAS_TOOL, args: { id: "bench", source: "x", change: { text: "Added a button" } }, result: { text, error } });
	expect(row(`${CANVAS_MOVED_ON}\n{}`)).toEqual({ name: "Read canvas", summary: undefined, result: CANVAS_MOVED_ON });
	expect(row("{}")).toEqual({ name: "Change canvas", summary: "Added a button", result: "" });
	expect(row("Unknown canvas in this channel.", true)).toEqual({ name: "Change canvas", summary: "Added a button", result: "Unknown canvas in this channel." });
});
