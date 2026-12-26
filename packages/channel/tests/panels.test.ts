import { afterEach, expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { applyOps, type RequestedOp } from "@ace/channel/panel-change";
import { Fixture, isolateClaudeConfig, OWNER, type Watch } from "./helpers";

let fixture: Fixture;
afterEach(async () => fixture?.dispose());
isolateClaudeConfig();

const canvas = { title: "Queue", source: "export default () => () => null", state: { jobs: {}, floor: 12 } };

async function call(watch: Watch, name: string, args: JsonObject) {
	fixture.script(
		fauxAssistantMessage(fauxToolCall("live_canvas", args, { id: name }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Ready"),
	);
	const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: name });
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	const result = await watch.until("result", event => event.call === name);
	expect(result.error, result.text).toBe(false);
	return JSON.parse(result.text);
}

async function open() {
	fixture = await Fixture.create();
	const watch = await fixture.watch({ op: "watch", panels: true });
	const { id: panel } = await call(watch, "create", canvas);
	const change = (author: string, id: string, ops: RequestedOp[], undoes?: string) =>
		fixture.request({ op: "panel-change", panel, author, change: id, text: id, ops, undoes });
	return { watch, panel, change };
}

// Why: A stale write can lose a neighbour's work, and a retry or a missed undo can invent history.
test("concurrent changes keep both authors and only the last write to a field wins", async () => {
	const { watch, panel, change } = await open();
	await call(watch, "another", canvas);
	await Promise.all([
		change(OWNER, "raise", [{ path: ["floor"], now: 24 }]),
		change("jo", "add", [{ path: ["jobs", "a"], now: true }]),
	]);
	const replace = () => change("jo", "lower", [{ path: ["floor"], now: 16 }]);
	expect(await replace()).toEqual({ recorded: true });
	expect(await replace()).toEqual({ recorded: true });
	expect(await change(OWNER, "undo", [{ path: ["floor"], now: 12, if: { value: 24 } }], "raise")).toEqual({ recorded: false });
	const replay = await fixture.watch({ op: "watch", panels: true });
	expect(replay.of("panel")).toHaveLength(2);
	const current = replay.of("panel").find(event => event.panel.id === panel)!.panel;
	expect(current.state).toEqual({ jobs: { a: true }, floor: 16 });
	expect(current.changes).toHaveLength(3);
	expect(current.changes.filter(item => item.ops[0].path[0] === "floor")).toMatchObject([
		{ id: "raise", by: OWNER, ops: [{ path: ["floor"], was: 12, now: 24 }] },
		{ id: "lower", by: "jo", ops: [{ path: ["floor"], was: 24, now: 16 }] },
	]);
	await watch.until("panel", event => event.panel.changes.length === 3);
	expect(watch.of("panel").filter(event => event.panel.id !== panel)).toHaveLength(1);
	await replay.stop();
	await watch.stop();
});

// Why: A later field edit must not rewrite the saved item that a conditional undo compares.
test("undoing a field edit and then the addition restores the first state", async () => {
	const { watch, change } = await open();
	const path = ["jobs", "a"];
	const start = [...path, "start"];
	await change(OWNER, "add", [{ path, now: { start: 0, name: "Build" }, if: {} }]);
	await change("jo", "move", [{ path: start, now: 4 }]);
	await change("jo", "back", [{ path: start, now: 0, if: { value: 4 } }], "move");
	await change(OWNER, "remove", [{ path, if: { value: { name: "Build", start: 0 } } }], "add");
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 4);
	expect(panel.state).toEqual(canvas.state);
	expect(panel.changes.slice(2).map(item => item.undoes)).toEqual(["move", "add"]);
	expect(panel.changes[0].ops).toStrictEqual([{ path, now: { start: 0, name: "Build" } }]);
	await watch.stop();
});

// Why: Local previews must keep untouched branches and see earlier operations without editing the shared state.
test("paths step only through objects and compare whole lists", () => {
	const state = { jobs: { a: [1, null] }, other: {} };
	const path = ["jobs", "a"];
	const result = applyOps(state, [
		{ path, now: null, if: { value: [1, null] } },
		{ path, if: { value: null } },
		{ path: [...path, "start"], now: 1, if: {} },
	]);
	expect(result.ops).toStrictEqual([{ path, was: [1, null], now: null }, { path, was: null }]);
	expect(result.state.other).toBe(state.other);
	expect(result.state.jobs).toEqual({});
	expect(state.jobs.a).toEqual([1, null]);
	for (const bad of [[], [...path, "0"], ["missing", "key"]]) {
		expect(() => applyOps(state, [{ path: bad, now: 2 }])).toThrow(JSON.stringify(bad));
	}
});

// Why: Replacing the interface can reset people's values or lose the agent's attribution and pointer.
test("live_canvas changes a value, replaces the source and reads the shared state", async () => {
	const { watch, panel: id } = await open();
	const first = (await watch.until("panel")).panel;
	const by = `agent@${first.chat}`;
	expect(first).toMatchObject({ ...canvas, id, call: "create", made: { by }, changes: [] });
	const change = { text: "Raised the floor", ops: [{ path: ["floor"], now: 24 }], part: "floor" };
	const current = { id, title: canvas.title, state: { jobs: {}, floor: 24 } };
	expect(await call(watch, "raise", { id, change })).toEqual(current);
	expect(watch.of("panel-pointer")).toEqual([{ kind: "panel-pointer", panel: id, chat: first.chat, author: by, window: by, part: "floor" }]);
	const source = "export default () => ({ state }) => state.floor";
	expect(await call(watch, "replace", { id, source })).toEqual(current);
	expect(await call(watch, "read", { id })).toEqual({ ...current, source });
	expect(await call(watch, "read-with-title", { id, title: "Other" })).toEqual({ ...current, source });
	expect((await watch.until("panel", event => event.panel.source === source)).panel.changes).toMatchObject([
		{ by, text: change.text, ops: [{ path: ["floor"], was: 12, now: 24 }] },
	]);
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
