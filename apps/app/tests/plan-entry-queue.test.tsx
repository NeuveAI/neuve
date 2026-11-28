import { expect, mock, test } from "bun:test";

import type { QueuedMessage } from "@ace/channel/protocol";

import { renderToStaticMarkup } from "react-dom/server";

mock.module("../src/host", () => ({ host: { channel: async () => undefined }, onOpen: () => () => {} }));
const { apply } = await import("../src/transcript");
const { MessageQueue } = await import("../src/message-queue");
type Transcript = Parameters<typeof apply>[0];

const empty = () =>
	({ returned: [], withdrawn: [], items: [], queue: [], planComments: [], commentSends: [], busy: false }) as unknown as Transcript;
const person = (submission: number, text: string): QueuedMessage => ({ submission, author: "me", text, invoked: true });
// The channel's input that starts the turn after Plan mode turns on; no person wrote it.
const entered: QueuedMessage = { submission: 9, author: "neuve", text: "Plan mode is on", invoked: true, system: { kind: "neuve:plan:entered" } };
const shown = (state: Transcript) =>
	renderToStaticMarkup(<MessageQueue messages={state.queue} said={new Map()} people={{}} channels={new Map()} />);

// Why: the channel queues its Plan mode starting input like any message. It is no one's, so the
// queue the person sees leaves it out; counted, it would read "1 queued message" over an empty list.
test("a queued Plan mode starting input is left out of the queue the person sees", () => {
	const alone = apply(empty(), { kind: "queue", chat: 1, messages: [entered] });
	expect(shown(alone)).toBe("");
	const withPerson = apply(empty(), { kind: "queue", chat: 1, messages: [entered, person(5, "And this")] });
	expect(shown(withPerson)).toContain("1 queued message<");
	expect(shown(withPerson)).not.toContain("Plan mode is on");
});

// Why: Stop returns withdrawn messages to their authors' composers. The Plan mode starting input
// is no one's message, so only the person's message withdrawn beside it returns.
test("a withdrawn Plan mode starting input returns to no composer; the person's message does", () => {
	const state = apply(empty(), { kind: "queue", chat: 1, messages: [], withdrawn: [entered, person(5, "And this")] });
	expect(state.returned.map((message) => message.submission)).toEqual([5]);
});
