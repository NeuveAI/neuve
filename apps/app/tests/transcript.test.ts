import { expect, mock, test } from "bun:test";

mock.module("../src/host", () => ({ host: { channel: async () => undefined }, onOpen: () => () => {} }));
const { apply } = await import("../src/transcript");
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
