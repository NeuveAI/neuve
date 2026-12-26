// Why: Undo sits one press from another person's work, and a wrong step would take it back for
// everyone. Nothing else checks which change a press takes, or that two quick changes both show.
import { expect, test } from "bun:test";

import { applyOps, type Panel, type RequestedOp } from "@ace/channel/panel-change";

import { type Asked, backStep, redoStep, undoStep, withChanges } from "../src/panel-state";

const INES = "ines@example.com";
const JONAS = "jonas@example.com";
const AGENT = "agent@1";

let made = 0;
/** Records a change as the channel does. */
function record(panel: Panel, by: string, { ops, text = "Changed it", undoes }: { ops: RequestedOp[]; text?: string; undoes?: string }): Panel {
	const applied = applyOps(panel.state, ops);
	return { ...panel, state: applied.state, changes: [...panel.changes, { id: `c${++made}`, by, at: made, text, ops: applied.ops, undoes }] };
}
const set = (key: string, now: number) => ({ ops: [{ path: [key], now }], text: `Set ${key} to ${now}` });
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
	const added = record(START, INES, { ops: [{ path: ["jobs", "a"], now: { start: 0 } }] });
	const panel = record(record(added, JONAS, { ops: [{ path: ["jobs", "a", "start"], now: 5 }] }), AGENT, set("floor", 24));
	expect(record(panel, INES, backStep(panel, added.changes[0]!.id)!).state).toEqual({ floor: 16, builds: 2, jobs: { a: { start: 0 } } });
	expect(record(panel, INES, backStep(panel, "bench")!).state).toEqual(START.state);
	expect(backStep(panel, panel.changes[2]!.id)).toBeUndefined();
});

test("two changes the channel has not confirmed both show", () => {
	const asked = [set("floor", 24), set("builds", 6)].map((change, index): Asked => ({ id: `${index}`, by: INES, at: 0, ...change }));
	expect(withChanges(START, asked).state).toEqual({ floor: 24, builds: 6, jobs: {} });
});
