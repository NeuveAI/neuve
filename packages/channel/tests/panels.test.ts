import { afterEach, expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { parseFrame } from "@ace/channel/frame";
import { applyOps, type RequestedOp } from "@ace/channel/panel-change";
import { Fixture, isolateClaudeConfig, OWNER, type Watch } from "./helpers";

let fixture: Fixture;
afterEach(async () => fixture?.dispose());
isolateClaudeConfig();

const canvas = { title: "Queue", source: "export default () => () => null", state: { jobs: {}, floor: 12 } };

async function toolResult(watch: Watch, name: string, args: JsonObject) {
	fixture.script(
		fauxAssistantMessage(fauxToolCall("live_canvas", args, { id: name }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Ready"),
	);
	const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: name });
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	return watch.until("result", event => event.call === name);
}

async function call(watch: Watch, name: string, args: JsonObject) {
	const result = await toolResult(watch, name, args);
	expect(result.error, result.text).toBe(false);
	return JSON.parse(result.text);
}

async function open() {
	fixture = await Fixture.create();
	const watch = await fixture.watch({ op: "watch", panels: true });
	const created = await call(watch, "create", canvas);
	expect(created).not.toHaveProperty("changes");
	const { id: panel, version } = created;
	expect(version).toBe(panel);
	const change = (author: string, id: string, action: RequestedOp[] | string, text = id) =>
		fixture.request({ op: "panel-change", panel, author, change: id, text, ...(typeof action === "string" ? { undoes: action } : { ops: action }) });
	return { watch, panel, change };
}

// Why: A stale write can lose a neighbour's work, and a missed undo can invent history.
test("concurrent changes keep both authors and only the last write to a field wins", async () => {
	const { watch, panel, change } = await open();
	await call(watch, "another", canvas);
	await Promise.all([
		change(OWNER, "raise", [{ path: ["state", "floor"], now: 24 }]),
		change("jo", "add", [{ path: ["state", "jobs", "a"], now: true }]),
	]);
	expect(await change("jo", "lower", [{ path: ["state", "floor"], now: 16 }])).toEqual({ recorded: true });
	expect(await change(OWNER, "undo", "raise")).toEqual({ recorded: false });
	const replay = await fixture.watch({ op: "watch", panels: true });
	expect(replay.of("panel")).toHaveLength(2);
	const current = replay.of("panel").find(event => event.panel.id === panel)!.panel;
	expect(current.state).toEqual({ jobs: { a: true }, floor: 16 });
	expect(current.changes).toHaveLength(3);
	expect(current.changes.filter(item => item.ops[0].path[1] === "floor")).toMatchObject([
		{ id: "raise", by: OWNER, ops: [{ path: ["state", "floor"], was: 12, now: 24 }] },
		{ id: "lower", by: "jo", ops: [{ path: ["state", "floor"], was: 24, now: 16 }] },
	]);
	await watch.until("panel", event => event.panel.changes.length === 3);
	expect(watch.of("panel").filter(event => event.panel.id !== panel)).toHaveLength(1);
	await replay.stop();
	await watch.stop();
});

// Why: A window that has not heard of a change would undo to the value from before it, losing that change.
test.each([OWNER, "jo"])("undo restores the floor and interface set by %s in another window", async other => {
	const { watch, change } = await open();
	const set = (floor: number) => [
		{ path: ["state", "floor"], now: floor },
		{ path: ["source"], now: `export default () => () => ${floor}` },
	];
	expect((await watch.until("panel")).panel.state.floor).toBe(12);
	await change(other, "first", set(32));
	await change(OWNER, "second", set(68));
	await change(OWNER, "undo", "second");
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 3);
	expect(panel.state.floor).toBe(32);
	expect(panel.source).toBe("export default () => () => 32");
	expect(panel.changes.map(({ id, by, undoes }) => [id, by, undoes])).toEqual([
		["first", other, undefined], ["second", OWNER, undefined], ["undo", OWNER, "second"],
	]);
	await change(OWNER, "redo", "undo");
	const { panel: redone } = await watch.until("panel", event => event.panel.changes.length === 4);
	expect(redone.state.floor).toBe(68);
	expect(redone.source).toBe("export default () => () => 68");
	await watch.stop();
});

test("undo keeps Jo's floor", async () => {
	const { watch, change } = await open();
	const path = ["state", "floor"];
	await change(OWNER, "raise", [{ path, now: 24 }]);
	await change("jo", "lower", [{ path, now: 16 }]);
	await change("jo", "back", [{ path, now: 24 }]);
	expect(await change(OWNER, "undo", "raise")).toEqual({ recorded: false });
	const replay = await fixture.watch({ op: "watch", panels: true });
	expect((await replay.until("panel")).panel.state.floor).toBe(24);
	await replay.stop();
	await watch.stop();
});

// Why: A change Jo took back must leave the previous floor available to undo.
test("undo restores the original floor after Jo undoes the intervening change", async () => {
	const { watch, change } = await open();
	const path = ["state", "floor"];
	await change(OWNER, "raise", [{ path, now: 24 }]);
	await change("jo", "lower", [{ path, now: 16 }]);
	await change("jo", "back", "lower");
	expect(await change(OWNER, "undo", "raise")).toEqual({ recorded: true });
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 4);
	expect(panel.state.floor).toBe(12);
	await watch.stop();
});

function limits(floor: number, cap?: number) {
	const ops = [{ path: ["state", "floor"], now: floor }];
	if (cap !== undefined) ops.push({ path: ["state", "cap"], now: cap });
	return ops;
}

test("the channel refuses Undo of Jo's edit but accepts going back", async () => {
	const { watch, change } = await open();
	await change("jo", "raise", limits(24));
	expect(await change(OWNER, "undo", "raise")).toEqual({ recorded: false });
	await change(OWNER, "back", limits(12));
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 2);
	expect(panel.changes.map(item => item.id)).toEqual(["raise", "back"]);
	expect(panel.state).toEqual(canvas.state);
	await watch.stop();
});

test("undo keeps Jo's floor when Jo undid only the caps", async () => {
	const { watch, change } = await open();
	await change(OWNER, "raise", limits(24));
	await change("jo", "low", limits(16, 40));
	await change("jo", "high", limits(24, 48));
	await change(OWNER, "higher", limits(32));
	await change("jo", "undo-high", "high");
	await change("jo", "undo-low", "low");
	await change(OWNER, "undo-higher", "higher");
	expect(await change(OWNER, "undo-raise", "raise")).toEqual({ recorded: false });
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 7);
	expect(panel.state).toEqual({ ...canvas.state, floor: 24 });
	await watch.stop();
});

test("Jo can undo the floor when only the cap was redone", async () => {
	const { watch, change } = await open();
	await change("jo", "raise", limits(24));
	await change(OWNER, "both", limits(16, 40));
	await change(OWNER, "undo-both", "both");
	await change("jo", "higher", limits(32));
	await change(OWNER, "redo", "undo-both");
	await change("jo", "undo-higher", "higher");
	expect(await change("jo", "undo-raise", "raise")).toEqual({ recorded: true });
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 7);
	expect(panel.state).toEqual({ ...canvas.state, cap: 40 });
	await watch.stop();
});

// A redo and a second undo can both refer to changes made before the other person pressed Undo.
test("Jo can redo after another person redoes and undoes the same field", async () => {
	const { watch, change } = await open();
	await change(OWNER, "raise", limits(24));
	await change(OWNER, "back", "raise");
	await change("jo", "higher", limits(32));
	await change("jo", "undo-higher", "higher");
	expect(await change(OWNER, "redo", "back")).toEqual({ recorded: true });
	expect(await change("jo", "blocked", "undo-higher")).toEqual({ recorded: false });
	await change(OWNER, "back-again", "raise");
	expect(await change("jo", "redo-higher", "undo-higher")).toEqual({ recorded: true });
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 7);
	expect(panel.state.floor).toBe(32);
	await watch.stop();
});

// Why: A second window can redo its missed undo if only the current value is checked.
test("a second window cannot redo its refused undo", async () => {
	const { watch, change } = await open();
	const path = ["state", "floor"];
	expect(await change(OWNER, "raise", [{ path, now: 24 }])).toEqual({ recorded: true });
	expect(await change(OWNER, "left", "raise")).toEqual({ recorded: true });
	expect(await change(OWNER, "right", "raise")).toEqual({ recorded: false });
	expect(await change(OWNER, "redo", "right")).toEqual({ recorded: false });
	const replay = await fixture.watch({ op: "watch", panels: true });
	const { panel } = await replay.until("panel");
	expect(panel.state.floor).toBe(12);
	expect(panel.changes.map(item => item.id)).toEqual(["raise", "left"]);
	await replay.stop();
	await watch.stop();
});

// Why: An undo that restored only a field must leave its parent available once Jo takes back the other edit.
test("undo removes the remaining job after a partial undo of its floor", async () => {
	const { watch, change } = await open();
	const path = ["state", "jobs", "a"];
	const job = { floor: 12, cap: 20 };
	await change(OWNER, "add", [{ path, now: job }, { path: [...path, "floor"], now: 24 }]);
	await change("jo", "raise", [{ path: [...path, "cap"], now: 30 }]);
	await change(OWNER, "undo-floor", "add");
	const partial = await watch.until("panel", event => event.panel.changes.length === 3);
	expect(partial.panel.state.jobs).toEqual({ a: { floor: 12, cap: 30 } });
	await change("jo", "undo-cap", "raise");
	const restored = await watch.until("panel", event => event.panel.changes.length === 4);
	expect(restored.panel.state.jobs).toEqual({ a: job });
	expect(await change(OWNER, "remove", "add")).toEqual({ recorded: true });
	const removed = await watch.until("panel", event => event.panel.changes.length === 5);
	expect(removed.panel.state).toEqual(canvas.state);
	await watch.stop();
});

// Removing the last job also removes its group. Jo’s new job keeps the group alive until Jo takes it back.
test("Redo finishes removing the empty group after Jo takes back the last job", async () => {
	const { watch, change } = await open();
	const jobs = ["state", "jobs"];
	const first = [...jobs, "a"];
	await change(OWNER, "add", [{ path: first, now: 12 }]);
	await change(OWNER, "remove", [{ path: first }, { path: jobs }]);
	await change(OWNER, "keep", "remove");
	await change("jo", "second", [{ path: [...jobs, "b"], now: 60 }]);
	await change(OWNER, "partial", "keep");
	const partial = await watch.until("panel", event => event.panel.changes.length === 5);
	expect(partial.panel.state.jobs).toEqual({ b: 60 });
	await change("jo", "back", "second");
	expect(await change(OWNER, "finish", "keep")).toEqual({ recorded: true });
	const finished = await watch.until("panel", event => event.panel.changes.length === 7);
	expect(finished.panel.state).not.toHaveProperty("jobs");
	await watch.stop();
});

// An edit to one field can block a record replacement without blocking another field in the same change.
test.each(["undo", "redo"])("%s can finish a record edit after Jo releases one field", async direction => {
	const { watch, change } = await open();
	const path = ["state", "jobs", "a"];
	const original = { floor: 12, cap: 16 };
	const raised = { floor: 24, cap: 40 };
	const redo = direction === "redo";
	const from = redo ? original : raised;
	const to = redo ? raised : original;
	await change(OWNER, "add", [{ path, now: original }]);
	await change(OWNER, "raise", [{ path: [...path, "floor"], now: 24 }, { path, now: raised }]);
	if (redo) await change(OWNER, "undo", "raise");
	const target = redo ? "undo" : "raise";
	await change("jo", "cap", [{ path: [...path, "cap"], now: 60 }]);
	expect(await change(OWNER, "partial", target)).toEqual({ recorded: true });
	const jobs = async (id: string) => (await watch.until("panel", event => event.panel.changes.at(-1)?.id === id)).panel.state.jobs;
	expect(await jobs("partial")).toEqual({ a: { floor: to.floor, cap: 60 } });
	await change("jo", "release", "cap");
	expect(await jobs("release")).toEqual({ a: { floor: to.floor, cap: from.cap } });
	expect(await change(OWNER, "finish", target)).toEqual({ recorded: true });
	expect(await jobs("finish")).toEqual({ a: to });
	await watch.stop();
});

// Why: A later field edit must not rewrite the saved item that a conditional undo compares.
test("undoing a field edit and then the addition restores the first state", async () => {
	const { watch, change } = await open();
	const path = ["state", "jobs", "a"];
	const start = [...path, "start"];
	await change(OWNER, "add", [{ path, now: { start: 0, name: "Build" }, if: {} }]);
	await change("jo", "move", [{ path: start, now: 4 }]);
	await change("jo", "back", "move");
	await change(OWNER, "remove", "add");
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 4);
	expect(panel.state).toEqual(canvas.state);
	expect(panel.changes.slice(2).map(item => item.undoes)).toEqual(["move", "add"]);
	expect(panel.changes[0].ops).toStrictEqual([{ path, now: { start: 0, name: "Build" } }]);
	await watch.stop();
});

test("rejecting invalid canvas source leaves live updates and replay readable", async () => {
	const { watch, change } = await open();
	const path = ["source"];
	for (const op of [{ path }, { path, now: null }, { path, now: {} }]) {
		await expect(change(OWNER, "invalid", [...limits(48), op])).rejects.toThrow("Canvas source must be text");
	}
	const source = "export default () => () => 'ready'";
	await change(OWNER, "edit", [
		{ path, now: source },
		{ path: ["state", "jobs"] },
		{ path: ["state", "label"], now: null },
	]);
	const replay = await fixture.watch({ op: "watch", panels: true });
	for (const stream of [watch, replay]) {
		const event = await stream.until("panel", item => item.panel.changes.length > 0);
		expect(event.panel.source).toBe(source);
		expect(event.panel.state).toEqual({ floor: 12, label: null });
		expect(parseFrame(JSON.stringify({ id: 1, event }))).toEqual({ id: 1, event });
		await stream.stop();
	}
});

// Why: Local previews must keep untouched branches and see earlier operations without editing the shared state.
test("paths step only through objects and compare whole lists", () => {
	const state = { jobs: { a: [1, null] }, other: {} };
	const path = ["state", "jobs", "a"];
	const panel = { source: canvas.source, state };
	const result = applyOps(panel, [
		{ path: ["source"], now: "replacement", if: { value: "stale" } },
		{ path, now: null, if: { value: [1, null] } },
		{ path, if: { value: null } },
		{ path: [...path, "start"], now: 1, if: {} },
	]);
	expect(result.ops).toStrictEqual([{ path, was: [1, null], now: null }, { path, was: null }]);
	expect(result.source).toBe(canvas.source);
	expect(result.state.other).toBe(state.other);
	expect(result.state.jobs).toEqual({});
	expect(state.jobs.a).toEqual([1, null]);
	for (const bad of [[], ["state"], ["floor"], ["source", "key"], [...path, "0"], ["state", "missing", "key"]]) {
		expect(() => applyOps(panel, [{ path: bad, now: 2 }])).toThrow(JSON.stringify(bad));
	}
});

// Why: Replacing the interface can reset people's values or lose the agent's attribution and pointer.
test("live_canvas changes a value, replaces the source and reads the shared state", async () => {
	const { watch, panel: id, change: undo } = await open();
	const first = (await watch.until("panel")).panel;
	const by = `agent@${first.chat}`;
	expect(first).toMatchObject({ ...canvas, id, call: "create", made: { by }, changes: [] });
	const change = { text: "Raised the floor", ops: [{ path: ["floor"], now: 24 }], part: "floor" };
	const current = { id, title: canvas.title, state: { jobs: {}, floor: 24 } };
	const source = "export default () => ({ state }) => state.floor";
	expect(await toolResult(watch, "unknown", { id: "missing" })).toMatchObject({ error: true, text: "Unknown canvas in this channel." });
	const refused = await toolResult(watch, "refused", { id, version: id, source });
	expect(refused).toMatchObject({ error: true, text: "Say what you changed in change.text when you replace the interface." });
	expect(await call(watch, "unchanged", { id })).toEqual({ id, version: id, ...canvas, changes: [] });
	const replaced = await call(watch, "replace", { id, version: id, source, change });
	expect(watch.of("panel-pointer")).toEqual([{ kind: "panel-pointer", panel: id, chat: first.chat, author: by, window: by, part: "floor" }]);
	expect(await call(watch, "read", { id })).toEqual({ ...replaced, source, changes: [change.text] });
	const { panel } = await watch.until("panel", event => event.panel.source === source);
	expect(panel.changes).toMatchObject([
		{ by, text: change.text, ops: [
			{ path: ["state", "floor"], was: 12, now: 24 },
			{ path: ["source"], was: canvas.source, now: source },
		] },
	]);
	const [replacement] = panel.changes;
	expect(replaced).toEqual({ ...current, version: replacement.id });
	expect(await undo(OWNER, "undo", replacement.id)).toEqual({ recorded: true });
	expect(await call(watch, "restored", { id })).toEqual({ id, version: "undo", ...canvas, changes: [change.text, "undo"] });
	expect(await call(watch, "raise", { id, change })).toEqual(current);
	const updated = await call(watch, "interface", { id, version: "undo", source, change: { text: "Showed the floor", part: "floor" } });
	expect(watch.of("panel-pointer")).toHaveLength(3);
	expect(await call(watch, "updated", { id })).toEqual({ ...current, version: updated.version, source, changes: [change.text, "undo", "Showed the floor"] });
	await watch.stop();
});

const stale = "The interface has changed since the version you started from, so nothing was recorded; make your change to the current one below and send it with its version.";

// Why: Rewriting from memory after an undo can silently bring back an interface someone removed.
test("live_canvas skips the whole stale change and accepts an edit of the returned version", async () => {
	const { watch, panel: id, change: undo } = await open();
	const added = await call(watch, "add", { id, version: id, source: "export default () => () => 'Add'", change: { text: "Added a label" } });
	await undo(OWNER, "undo", added.version, "Undid “Added a label”");
	const state = { ...canvas.state, floor: 18 };
	const raised = await call(watch, "raise", { id, change: { text: "Raised the floor", ops: [{ path: ["floor"], now: 18 }] } });
	expect(raised).toEqual({ id, title: canvas.title, state });
	const edit = {
		id, source: "export default () => () => 'Queue'",
		change: { text: "Named the queue and raised the floor", ops: [{ path: ["floor"], now: 24 }], part: "floor" },
	};
	const outdated = await toolResult(watch, "stale", { ...edit, version: added.version });
	expect(outdated.error).toBe(false);
	const [message, json] = outdated.text.split("\n");
	expect(message).toBe(stale);
	const current = JSON.parse(json!);
	expect(current).toEqual({ id, version: "undo", ...canvas, state, changes: ["Added a label", "Undid “Added a label”"] });
	expect(await call(watch, "read", { id })).toEqual(current);
	expect(watch.of("panel-pointer")).toHaveLength(0);
	const retried = await call(watch, "retry", { ...edit, version: current.version });
	const { panel } = await watch.until("panel", event => event.panel.source === edit.source);
	expect(panel.changes.map(change => change.id)).toEqual([added.version, "undo", expect.any(String), retried.version]);
	expect(panel.state.floor).toBe(24);
	await watch.stop();
});

// Why: Without a version the tool cannot tell which interface the agent edited.
test("live_canvas returns the current interface when a rewrite omits its version", async () => {
	const { watch, panel: id, change } = await open();
	const result = await toolResult(watch, "missing", { id, source: "replacement", change: { text: "Replaced the interface" } });
	expect(result.error).toBe(false);
	const [message, json] = result.text.split("\n");
	expect(message).toBe(stale);
	expect(JSON.parse(json!)).toEqual({ id, version: id, ...canvas, changes: [] });
	const words = Array.from({ length: 11 }, (_, i) => `Showed “${i}”`);
	for (const [i, text] of words.entries()) {
		await change(OWNER, `edit-${i}`, [{ path: ["source"], now: `export default () => () => ${i}` }], text);
	}
	await change(OWNER, "raise", [{ path: ["state", "floor"], now: 24 }]);
	const current = await call(watch, "read", { id });
	expect(current).toMatchObject({ version: "edit-10", changes: words.slice(1) });
	const outdated = await toolResult(watch, "stale", { id, version: id, source: "replacement", change: { text: "Replaced the interface" } });
	expect(outdated.error).toBe(false);
	expect(JSON.parse(outdated.text.split("\n")[1]!)).toEqual(current);
	await watch.stop();
});

// Why: Sharing the send loop can leak typing across chats or replay a pointer as stored state.
test("pointers cross chats only for canvas watchers and typing stays in its own chat", async () => {
	const { watch, panel } = await open();
	const first = (await watch.until("panel")).panel;
	const { chat } = await fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	const other = await fixture.watch({ op: "watch", chat, panels: true, typing: true });
	const own = await fixture.watch({ op: "watch", typing: true });
	const point = { author: OWNER, window: "left", panel };
	await fixture.request({ op: "panel-pointer", ...point, part: "floor" });
	await fixture.request({ op: "panel-pointer", ...point });
	await fixture.request({ op: "typing", author: OWNER });
	expect(other.of("panel-pointer")).toEqual([
		{ kind: "panel-pointer", chat, ...point, part: "floor" }, { kind: "panel-pointer", chat, ...point },
	]);
	expect(own.of("panel-pointer")).toEqual([]);
	expect(own.of("panel")).toEqual([]);
	expect(own.of("typing")).toEqual([{ kind: "typing", chat: first.chat, author: OWNER }]);
	expect(other.of("typing")).toEqual([]);
	expect(watch.of("typing")).toEqual([]);
	const replay = await fixture.watch({ op: "watch", chat, panels: true });
	expect(replay.of("panel")).toStrictEqual([{ kind: "panel", chat, panel: first }]);
	expect(replay.of("panel-pointer")).toEqual([]);
	await Promise.all([watch.stop(), other.stop(), own.stop(), replay.stop()]);
});
