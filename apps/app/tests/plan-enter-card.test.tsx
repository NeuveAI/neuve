import { expect, mock, test } from "bun:test";

import type { Listing } from "@ace/host/protocol";

import { renderToStaticMarkup } from "react-dom/server";

mock.module("../src/host", () => ({ host: { channel: async () => undefined }, onOpen: () => () => {} }));
const { pendingQuestion, Question } = await import("../src/question");

const channel = { id: "c", host: "h", name: "c" } as Listing;
const planEnter = { call: "p1", name: "plan_enter", args: {} };
const question = {
	call: "q1",
	name: "question",
	args: { questions: [{ header: "Scope", question: "Which part?", multiple: false, options: [{ label: "All", description: "" }] }] },
};
const card = (call: typeof planEnter | typeof question) =>
	renderToStaticMarkup(<Question channel={channel} chat={1} call={call} user="me" mayAnswer />);

// Why: the plan_enter tool asks the person itself and takes only Yes or No; the channel drops
// written words and counts them as No. So its card is found as the waiting question and offers
// Yes and No with no written answer, while an ordinary question keeps one.
test("a waiting plan_enter call asks to switch to Plan mode with Yes and No only", () => {
	expect(pendingQuestion([planEnter], true)).toBe(planEnter);
	const asked = card(planEnter);
	expect(asked).toContain("Switch this chat to Plan mode?");
	expect(asked).toContain(">Yes<");
	expect(asked).toContain(">No<");
	expect(asked).not.toContain("Write a custom answer");
	expect(card(question)).toContain("Write a custom answer");
});
