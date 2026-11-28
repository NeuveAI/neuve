import { expect, mock, test } from "bun:test";

mock.module("../src/host", () => ({ host: { channel: async () => undefined }, onOpen: () => () => {} }));
const { apply, prepend } = await import("../src/transcript");
type Transcript = Parameters<typeof apply>[0];
type Event = Parameters<typeof apply>[1];

const message = (entry: number, text: string) =>
	({ kind: "message", chat: 1, entry, at: entry, author: "me", text, invoked: false }) as unknown as Event;

// Why: older turns now arrive as a page beside the watch instead of a fresh replay. The page must
// land above what is shown without touching what streamed meanwhile, and its cursor decides whether
// the chat's start was reached, which is what shows the channel's first line.
test("an older page lands above what is shown and carries the next cursor", () => {
	const live = [message(30, "Newest"), { kind: "live", chat: 1, older: true, before: 30 } as Event]
		.reduce(apply, { items: [], captions: {}, recaps: {}, typing: {}, draft: "Half a repl" } as unknown as Transcript);
	expect(live.before).toBe(30);
	const page = [message(10, "Older"), message(20, "Old"), { kind: "caption", chat: 1, calls: ["c"], text: "Read" } as Event];
	const merged = prepend(live, page, 10);
	expect(merged.items.map((item) => item.text)).toEqual(["Older", "Old", "Newest"]);
	expect(merged).toMatchObject({ before: 10, older: true, draft: "Half a repl", captions: { c: "Read" } });
	const start = prepend(merged, [message(1, "First")], undefined);
	expect(start.items[0]!.text).toBe("First");
	expect(start).toMatchObject({ older: false, before: undefined });
});
