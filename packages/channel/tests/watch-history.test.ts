import { afterEach, expect, test } from "bun:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { parseFrame } from "../src/frame";
import { RequestSchema } from "../src/parse";
import type { Event, HistoryPage } from "../src/protocol";
import type { SeedChat, SeedItem } from "../src/seed";
import { Fixture, OWNER } from "./helpers";

let fixture: Fixture | undefined;
afterEach(async () => {
	await fixture?.dispose();
	fixture = undefined;
});

const message = (text: string): SeedItem => ({ author: OWNER, text, at: "2026-11-20T09:00:00Z" });
const reply = (content: Parameters<typeof fauxAssistantMessage>[0]): SeedItem => ({
	agent: { kind: "pi.assistant", model: [fauxAssistantMessage(content)] },
});

async function seed(chat: SeedChat) {
	const channel = fixture = await Fixture.create();
	await channel.channel.import({ format: "ace-seed", version: 1, name: "history", chats: [chat] });
	return channel;
}

test("reconnecting and exporting keep messages in order across a full page of stored entries", async () => {
	const texts = Array.from({ length: 258 }, (_, i) => `Message ${i}`);
	const channel = await seed({ items: texts.map(message) });
	const full = await channel.watch();
	await full.stop();
	const resumed = await channel.watch({ op: "watch", after: full.of("message")[0]!.entry });
	await resumed.stop();
	expect(resumed.of("message").map(event => event.text)).toEqual(texts.slice(1));
	expect((await channel.channel.export()).chats[0]!.items.map(item => "text" in item && item.text)).toEqual(texts);
});

test("a failed typing listener drops out without affecting other chats or subscriptions", async () => {
	const channel = await seed({ items: [message("Hello")] });
	const { chat } = await channel.request<{ chat: number }>({ op: "chat", author: OWNER });
	let attempts = 0;
	const failed = await channel.channel.handle({ op: "watch", typing: true }, event => {
		if (event.kind !== "typing") return;
		attempts++;
		throw new Error("Disconnected");
	}) as { stop(): Promise<unknown> };
	const subscribed = await channel.watch({ op: "watch", typing: true });
	const other = await channel.watch({ op: "watch", chat, typing: true });
	const quiet = await channel.watch({ op: "watch", actions: false });
	for (const author of [OWNER, "teammate"]) await channel.request({ op: "typing", author });
	const { entry } = subscribed.of("message")[0]!;
	await channel.request({ op: "react", author: OWNER, entry, emoji: "👍" });
	await Promise.all([failed.stop(), subscribed.stop(), other.stop(), quiet.stop()]);
	expect(attempts).toBe(1);
	expect(subscribed.of("typing").map(event => event.author)).toEqual([OWNER, "teammate"]);
	expect(subscribed.of("reactions")).toHaveLength(1);
	for (const watch of [other, quiet]) {
		expect(watch.of("typing")).toEqual([]);
		expect(watch.of("reactions")).toEqual([]);
	}
});

test("watch replays the requested suffix and keeps full history available to existing clients", async () => {
	const texts = Array.from({ length: 12 }, (_, i) => `Message ${i + 1}`);
	const calls = texts.map((_, i) => `read-${i + 1}`);
	const channel = await seed({
		items: texts.flatMap((text, i) => [message(text), reply(fauxToolCall("read", { path: "README.md" }, { id: calls[i] }))]),
		captions: {
			groups: Object.fromEntries(calls.map(call => [call, { calls: [call], text: `Caption ${call}`, done: true }])),
			recaps: Object.fromEntries(calls.map(call => [call, { calls: [call], text: `Recap ${call}` }])),
		},
	});
	const request = { op: "watch", turns: 10 } as const;
	const recent = await channel.watch(request);
	const current = await recent.until("live");
	await recent.stop();
	expect(recent.of("message").map(event => event.text)).toEqual(texts.slice(2));
	expect(recent.of("caption").map(event => event.calls)).toEqual(calls.slice(2).map(call => [call]));
	expect(recent.of("recap").map(event => event.calls)).toEqual(calls.slice(2).map(call => [call]));
	expect(parseFrame(JSON.stringify({ id: 0, event: current }))).toEqual({ id: 0, event: { kind: "live", chat: 1, older: true, before: recent.of("message")[0]!.entry } });
	expect(RequestSchema.parse(request)).toEqual(request);
	for (const turns of [0, -1, 1.5, "10"]) {
		expect(RequestSchema.safeParse({ ...request, turns }).success).toBe(false);
	}

	const expanded = await channel.watch({ op: "watch", turns: 30 });
	const full = await channel.watch();
	await expanded.stop();
	await full.stop();
	expect(expanded.of("live")).toEqual([{ kind: "live", chat: 1 }]);
	expect(expanded.events).toEqual(full.events);
	expect(full.of("message").map(event => event.text)).toEqual(texts);
	expect(full.of("caption").map(event => event.calls)).toEqual(calls.map(call => [call]));
	expect(full.of("recap").map(event => event.calls)).toEqual(calls.map(call => [call]));
});

test("history follows the watch cursor back to the start with each page's captions and recaps", async () => {
	const calls = ["first", "second", "third"];
	const channel = await seed({
		items: calls.flatMap(call => [message(call), reply(fauxToolCall("read", {}, { id: call }))]),
		captions: {
			groups: Object.fromEntries(calls.map(call => [call, { calls: [call], text: `Caption ${call}`, done: true }])),
			recaps: Object.fromEntries(calls.map(call => [call, { calls: [call], text: `Recap ${call}` }])),
		},
	});
	const flags = { captions: true, actions: true, stops: true };
	const watch = await channel.watch({ op: "watch", turns: 1, ...flags });
	const live = await watch.until("live");
	const { entry } = watch.of("message")[0]!;
	expect(live.before).toBe(entry);
	const second = await channel.request<HistoryPage>({ op: "history", chat: live.chat, before: live.before!, turns: 1, ...flags });
	const first = await channel.request<HistoryPage>({ op: "history", chat: live.chat, before: second.before!, turns: 1, ...flags });
	await watch.stop();
	for (const [page, call] of [[second, "second"], [first, "first"]] as const) {
		expect(page.events).toEqual([
			expect.objectContaining({ kind: "message", text: call }),
			expect.objectContaining({ kind: "tool", call }),
			{ kind: "caption", chat: live.chat, calls: [call], text: `Caption ${call}` },
			{ kind: "recap", chat: live.chat, calls: [call], text: `Recap ${call}` },
		]);
	}
	expect(second.before).toBe(second.events.find(event => event.kind === "message")?.entry);
	expect(first).not.toHaveProperty("before");
});

// A reply kept across compaction must stay with its original question.
// The second request's recent tail is about 13,000 tokens, below the 20,000-token keep window.
// The third request reaches about 194,000 tokens, triggering blocking compaction and keeping the second turn.
test("watch and older history preserve the live turn after compaction", async () => {
	const channel = fixture = await Fixture.create();
	const ask = (text: string) => channel.request({ op: "ask", author: OWNER, text });
	channel.script(
		async () => { await ask("Second? ".repeat(4_000)); return fauxAssistantMessage("First"); },
		fauxAssistantMessage("Second"),
		fauxAssistantMessage("Summary"),
		fauxAssistantMessage("Third"),
	);
	const live = await channel.watch();
	await ask("First? ".repeat(93_000));
	const { entry, turn } = await live.until("reply", event => event.text === "Second");
	await ask("Third? ".repeat(10_500));
	await live.until("reply", event => event.text === "Third");
	await live.stop();
	expect(channel.log.some(row => row.event === "chat.compacted")).toBe(true);
	const reopened = await channel.watch();
	await reopened.stop();
	const before = live.of("message")[2]!.entry;
	const history = await channel.request<HistoryPage>({ op: "history", before, turns: 2 });
	const replayed = (events: Event[]) => events.filter(event => event.kind === "reply").find(reply => reply.entry === entry)?.turn;
	expect(turn).toBe(live.of("message")[1]!.entry);
	expect([replayed(reopened.events), replayed(history.events)]).toEqual([turn, turn]);
});

// Loading older steps must keep the same turn even when its starting message is outside the page.
test("a steer joins the running turn and a message queued behind the final answer starts its own", async () => {
	const channel = fixture = await Fixture.create();
	const ask = (text: string) => channel.request({ op: "ask", author: OWNER, text });
	const read = (text: string) => fauxAssistantMessage([
		fauxText(text), fauxToolCall("read", { path: "README.md" }),
	], { stopReason: "toolUse" });
	const start = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	channel.script(
		async () => { await start.promise; return read("Reading"); },
		read("Checking"),
		async () => {
			await finish.promise;
			await ask("Next");
			return fauxAssistantMessage("Done");
		},
		fauxAssistantMessage("Next answer"),
	);
	const live = await channel.watch();
	await ask("Start");
	const { entry: first } = await live.until("message");
	const resumed = await channel.watch({ op: "watch", after: first });
	await ask("Join");
	start.resolve();
	await live.until("reply", event => event.text === "Checking");
	const recent = await channel.watch({ op: "watch", turns: 1 });
	finish.resolve();
	for (const watch of [live, resumed, recent]) {
		await watch.until("reply", event => event.text === "Next answer");
		await watch.stop();
	}
	const { entry: next } = live.of("message")[2]!;
	const history = await channel.request<HistoryPage>({ op: "history", before: next, turns: 1 });
	const turns = (events: Event[]) => events.filter(event =>
		event.kind === "message" || event.kind === "reply" || event.kind === "tool"
	).map(event => {
		expect(parseFrame(JSON.stringify({ id: 0, event }))).toEqual({ id: 0, event });
		return [event.kind, event.turn];
	});
	const joined = [["message", first], ["reply", first], ["tool", first], ["reply", first]];
	const following = [["message", next], ["reply", next]];
	const tail = [["reply", first], ["tool", first], ...joined, ...following];
	expect(turns(live.events)).toEqual([["message", first], ...tail]);
	expect(turns(resumed.events)).toEqual(tail);
	expect(turns(recent.events)).toEqual([...joined, ...following]);
	expect(turns(history.events)).toEqual(joined);
});

// A longer request must always return more, or a person scrolling up past a long agent turn sees nothing load.
test("the replay cap cuts inside a long turn, and every larger request returns more", async () => {
	const replies = Array.from({ length: 110 }, (_, i) => `Reply ${i + 1}`);
	const channel = await seed({ items: [message("Long turn"), ...replies.map(reply)] });
	const recent = await channel.watch({ op: "watch", turns: 1 });
	await recent.stop();
	expect(recent.of("live")).toEqual([{ kind: "live", chat: 1, older: true, before: recent.of("reply")[0]!.entry }]);
	expect(recent.of("reply").map(event => event.text)).toEqual(replies.slice(60));

	const { submission } = await channel.request<{ submission: number }>({ op: "say", author: OWNER, text: "Next turn" });
	await channel.request({ op: "wait", submission });
	const expanded = await channel.watch({ op: "watch", turns: 2 });
	const whole = await channel.watch({ op: "watch", turns: 3 });
	await expanded.stop();
	await whole.stop();
	expect(expanded.of("live")).toEqual([{ kind: "live", chat: 1, older: true, before: expanded.of("reply")[0]!.entry }]);
	expect(expanded.of("message").map(event => event.text)).toEqual(["Next turn"]);
	expect(expanded.of("reply").map(event => event.text)).toEqual(replies.slice(11));
	expect(whole.of("live")).toEqual([{ kind: "live", chat: 1 }]);
	expect(whole.of("message").map(event => event.text)).toEqual(["Long turn", "Next turn"]);
});

test("a cap on a tool result keeps its call and result together in the watch replay", async () => {
	const batch = Array.from({ length: 55 }, (_, i) => `batch-${i + 1}`);
	const tail = Array.from({ length: 24 }, (_, i) => `tail-${i + 1}`);
	const tool = (id: string) => fauxToolCall("read", {}, { id });
	const result = (call: string): SeedItem => ({
		agent: {
			kind: "pi.tool-result",
			data: { diagnostics: [] },
			model: [{ role: "toolResult", toolCallId: call, toolName: "read", content: [], isError: false, timestamp: 0 }],
		},
	});
	const channel = await seed({
		items: [message("Long turn"), reply(batch.map(tool)), ...batch.map(result), ...tail.flatMap(call => [reply(tool(call)), result(call)]), reply("Done")],
	});
	const watch = await channel.watch({ op: "watch", turns: 1 });
	const { before } = await watch.until("live");
	const page = await channel.request<HistoryPage>({ op: "history", before: before!, turns: 1 });
	await watch.stop();
	expect(watch.of("tool").map(event => event.call)).toEqual([...batch, ...tail]);
	expect(watch.of("result").map(event => event.call)).toEqual([...batch, ...tail]);
	expect(page.events).toEqual([expect.objectContaining({ kind: "message", text: "Long turn" })]);
	expect(page).not.toHaveProperty("before");
});

test("a replayed message shows its latest edit even with actions disabled", async () => {
	const channel = await seed({ items: [message("Older"), message("Original text")] });
	const full = await channel.watch();
	await full.stop();
	const original = full.of("message").find(event => event.text === "Original text")!;
	const older = full.of("message").find(event => event.text === "Older")!;
	await channel.request({ op: "edit", author: OWNER, entry: older.entry, text: "Older edited" });
	for (const text of ["First edit", "Final edit"]) {
		await channel.request({ op: "edit", author: OWNER, entry: original.entry, text });
	}
	const recent = await channel.watch({ op: "watch", turns: 1, actions: false });
	await recent.stop();
	expect(recent.of("message").map(({ entry, text }) => ({ entry, text }))).toEqual([
		{ entry: original.entry, text: "Final edit" },
	]);
	expect(recent.of("edited")).toEqual([]);
	const page = await channel.request<HistoryPage>({ op: "history", chat: 1, before: original.entry, turns: 1, actions: false });
	expect(page.events).toEqual([expect.objectContaining({ kind: "message", entry: older.entry, text: "Older edited" })]);
});

test("history needs exactly one inclusive or exclusive end", () => {
	const page = { op: "history", turns: 1 };
	expect(RequestSchema.safeParse(page).success).toBe(false);
	expect(RequestSchema.safeParse({ ...page, before: 2, through: 2 }).success).toBe(false);
	expect(RequestSchema.parse({ ...page, through: 2 })).toEqual({ ...page, through: 2 });
});

test("through includes the chosen result even when other calls finished first", async () => {
	const calls = ["slow", "fast"];
	const channel = await seed({ items: [
		message("Read both"), reply(calls.map(id => fauxToolCall("read", {}, { id }))),
		...calls.toReversed().map(call => ({ agent: {
			kind: "pi.tool-result", data: { diagnostics: [] },
			model: [{ role: "toolResult" as const, toolCallId: call, toolName: "read", content: [fauxText(call)], isError: false, timestamp: 0 }],
		} })),
		reply("Finished"),
	] });
	const watch = await channel.watch();
	await watch.stop();
	const through = watch.of("reply").at(-1)!.entry - 1;
	const page = (through: number) => channel.request<HistoryPage>({ op: "history", through, turns: 1 });
	expect((await page(through)).events.at(-1)).toMatchObject({ kind: "result", call: "slow", text: "slow" });
	expect(await page(through + 100)).toEqual({ events: [] });
});
