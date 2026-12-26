import { expect, mock, test } from "bun:test";

mock.module("../src/host", () => ({ host: { channel: async () => undefined }, onOpen: () => () => {} }));
const { apply } = await import("../src/transcript");
const { toEvents } = await import("../src/timeline");
type Transcript = Parameters<typeof apply>[0];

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
