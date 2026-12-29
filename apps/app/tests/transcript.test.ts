import { expect, mock, test } from "bun:test";

import { CANVAS_TOOL } from "@ace/channel/protocol";

mock.module("../src/host", () => ({ host: { channel: async () => undefined }, onOpen: () => () => {} }));
const { apply } = await import("../src/transcript");
const { statusOf, toEvents } = await import("../src/timeline");
const { withCards } = await import("../src/review-card");
type Transcript = Parameters<typeof apply>[0];
type Item = Transcript["items"][number];

// Why: the transcript copies a result field by field, so a time it doesn't name is lost without an error.
test("a step keeps its result's time, and shows none when an older channel sent none", () => {
	const result = (at?: number) => {
		let state = { items: [] } as unknown as Transcript;
		state = apply(state, { kind: "tool", chat: 1, at: 1, model: "m", call: "c", name: "read", args: {} });
		state = apply(state, { kind: "result", chat: 1, ...(at === undefined ? {} : { at }), call: "c", error: false, text: "" });
		return state.items.flatMap((item) => item.kind === "reply" ? item.tools.map((tool) => tool.result) : []);
	};
	expect(result(2)).toEqual([{ at: 2, error: false, text: "" }]);
	expect(result()).toStrictEqual([{ error: false, text: "" }]);
});

// Why: the channel marks a call that was cut short as an error too, and says why beside it. Reading only
// the error calls work that a person, a restart or a handoff ended a failure of its own.
test("a call that was cut short is stopped, and one with no result says nothing of how it ended", () => {
	const status = (busy: boolean, ended?: object, why?: string) => {
		let state = { items: [] } as unknown as Transcript;
		state = apply(state, { kind: "tool", chat: 1, at: 1, model: "m", call: "c", name: "bash", args: {} });
		if (ended) state = apply(state, { kind: "result", chat: 1, at: 2, call: "c", error: true, text: why ? `half of it\n<harness>\n[error] ${why}\n</harness>` : "half of it\n", ...ended });
		return toEvents(state.items, "t", busy, { text: "" }, {}, new Map(), {}, {}, {}, () => undefined)
			.flatMap((event) => event.type === "message" ? event.content.flatMap((part) => part.type === "tool" ? [part.status] : []) : [])[0];
	};
	expect([
		status(false, { stopped: true }, "Tool bash was aborted"),
		status(false, { interrupted: true }, "Tool bash was interrupted and may have partially run"),
		status(false, { handoff: true }, "Stopped: #worker sent a message to this chat."),
	]).toEqual(["stopped", "stopped", "stopped"]);
	expect([status(false, {}, "Command exited with code 1"), status(false, { error: false }), status(true), status(false)]).toEqual(["error", "success", "start", "unknown"]);
	// Its request already says that the stop left it unanswered.
	expect(statusOf({ call: "c", name: "bash", args: {}, unrun: true, result: { error: true, text: "", stopped: true } }, false)).toBe("error");
});

// Why: a call the channel refused before it began is stored as an error, so only its mark tells it from one that failed.
test("a call the channel says never began is not run and keeps the reason", () => {
	const why = "<harness>\n[error] Tool call blocked: Ask the owner.\n</harness>";
	const step = (name: string, mark?: object) => {
		let state = { items: [] } as unknown as Transcript;
		state = apply(state, { kind: "tool", chat: 1, at: 1, model: "m", call: "c", name, args: {} });
		state = apply(state, { kind: "result", chat: 1, at: 2, call: "c", error: true, text: why, ...mark });
		return toEvents(state.items, "t", false, { text: "" }, {}, new Map(), {}, {}, {}, () => undefined, {})
			.flatMap((event) => event.type === "message" ? event.content.flatMap((part) => part.type === "tool" ? [[part.unrun, part.result?.content]] : []) : [])[0];
	};
	expect(step("edit")).toEqual([undefined, why]);
	// Neuve's own tools say an error in words of their own, which would hide the reason.
	for (const name of ["edit", "missing_tool", "neuve_review_branch", "neuve_review_status", CANVAS_TOOL]) expect([name, step(name, { unrun: true })]).toEqual([name, [true, why]]);
});

// Why: the chat works as a whole, so a call an earlier turn left without a result would read as running again.
test("a call with no result is under way only in the turn that is", () => {
	const items = [1, 2].map((turn): Item => ({
		kind: "reply", key: `t${turn}`, turn, at: turn, model: "m", text: "", tools: [{ call: `c${turn}`, name: "neuve_review_branch", args: {} }],
	}));
	const events = toEvents(items, "t", true, { text: "", turn: 2 }, {}, new Map(), {}, {}, {}, () => undefined, {});
	expect(events.flatMap((event) => event.type === "message" ? event.content.flatMap((part) => part.type === "tool" ? [part.status] : []) : [])).toEqual(["unknown", "start"]);
	expect(withCards(events, items, {}, new Map(), "t", true, true, undefined, undefined, 2).flatMap((event) => event.type === "neuve:review:card" ? [event.uid] : [])).toEqual(["review:c2"]);
});

// Why: the input that starts planning draws no row, so only its turn keeps what follows out of the block before.
test("planning's first calls and its streaming text are drawn in planning's own turn", () => {
	const call = (call: string, turn: number) =>
		({ kind: "tool", chat: 1, at: turn, model: "m", call, name: "read", args: {}, turn }) as const;
	const entered = {
		kind: "message", chat: 1, entry: 5, at: 5, author: "unknown", text: "Plan mode is on.",
		invoked: true, system: { kind: "neuve:plan:entered" }, turn: 5,
	} as const;
	const drawn = (...events: Parameters<typeof apply>[1][]) => {
		const state = events.reduce(apply, { items: [], typing: {}, draft: "" } as unknown as Transcript);
		return toEvents(
			state.items, "t", true, { text: state.draft, turn: state.turn }, {}, new Map(), {}, {}, {}, () => undefined,
		).map((event) => event.type === "message" && event.run);
	};
	expect(drawn(call("offer", 1), entered, { kind: "delta", chat: 1, text: "Looking" })).toEqual(["1", "5"]);
	expect(drawn(call("offer", 1), entered, call("first", 5), call("second", 5))).toEqual(["1", "5"]);
});
