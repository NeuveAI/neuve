import { expect, mock, test } from "bun:test";

import type { Listing } from "@ace/host/protocol";

import { renderToStaticMarkup } from "react-dom/server";

import type { Item } from "../src/transcript";

mock.module("../src/host", () => ({ host: { channel: async () => undefined }, onOpen: () => () => {} }));
const { pendingQuestion, Question } = await import("../src/question");

const channel = { id: "c", host: "h", name: "c" } as Listing;
const planEnter = { call: "p1", name: "plan_enter", args: {} };
const question = {
	call: "q1",
	name: "question",
	args: { questions: [{ header: "Scope", question: "Which part?", multiple: false, options: [{ label: "All", description: "" }] }] },
};
const asking = { kind: "reply", key: "r", turn: 1, tools: [planEnter] } as unknown as Item;
const card = (call: typeof planEnter | typeof question) =>
	renderToStaticMarkup(<Question channel={channel} chat={1} call={call} user="me" mayAnswer />);

// Why: the plan_enter tool asks the person itself and takes only Yes or No; the channel drops
// written words and counts them as No. So its card is found as the waiting question and offers
// Yes and No with no written answer, while an ordinary question keeps one.
test("a waiting plan_enter call asks to switch to Plan mode with Yes and No only", () => {
	expect(pendingQuestion({ items: [asking], busy: true, turn: 1 })).toBe(planEnter);
	const asked = card(planEnter);
	expect(asked).toContain("Switch this chat to Plan mode?");
	expect(asked).toContain(">Yes<");
	expect(asked).toContain(">No<");
	expect(asked).not.toContain("Write a custom answer");
	expect(card(question)).toContain("Write a custom answer");
});

// Why: a run that ended with its question unanswered leaves the call without a result, and the next
// turn's run is under way before it writes a reply of its own.
test("a question left unanswered in one turn is not asked again in the next", () => {
	expect(pendingQuestion({ items: [asking], busy: true, turn: 2 })).toBeUndefined();
	expect(pendingQuestion({ items: [asking], busy: false, turn: 1 })).toBeUndefined();
});
