// A post's receipt and the watch cursor must agree on where the message landed in the chat.
import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import type { MessagePosted } from "../src/protocol";
import { Fixture, MODEL, OWNER } from "./helpers";

let fixture: Fixture | undefined;
afterEach(async () => {
	await fixture?.dispose();
	fixture = undefined;
});

function say(channel: Fixture, text: string) {
	return channel.request<MessagePosted>({ op: "say", author: OWNER, text });
}

test.each(["say", "ask"] as const)("%s on an idle chat identifies the entry it posted", async (op) => {
	const channel = fixture = await Fixture.create();
	channel.script(fauxAssistantMessage("The answer"));
	const receipt = await channel.request<MessagePosted>({ op, author: OWNER, text: "Posted while idle" });
	expect(await channel.request({ op: "wait", submission: receipt.submission })).toBe("done");
	const watch = await channel.watch();
	await watch.stop();
	expect(receipt).toEqual({ submission: expect.any(Number), entry: expect.any(Number) });
	expect(watch.of("message")).toEqual([
		expect.objectContaining({ entry: receipt.entry, text: "Posted while idle" }),
	]);
});

test("say on a busy chat returns a submission with no entry", async () => {
	const channel = fixture = await Fixture.create();
	const finish = Promise.withResolvers<void>();
	channel.script(async () => {
		await finish.promise;
		return fauxAssistantMessage("Finished");
	});
	try {
		const watch = await channel.watch();
		await channel.request({ op: "ask", author: OWNER, text: "Start a run" });
		await watch.until("run", event => event.state === "start");
		const receipt = await say(channel, "Posted while busy");
		expect(receipt).toEqual({ submission: expect.any(Number) });
		const queue = await watch.until("queue", event => event.messages.some(message => message.text === "Posted while busy"));
		expect(queue.messages).toContainEqual(expect.objectContaining({ submission: receipt.submission, text: "Posted while busy" }));
		await watch.stop();
	} finally {
		finish.resolve();
	}
});

test("watch after an entry replays later messages and follows new ones", async () => {
	const channel = fixture = await Fixture.create();
	await say(channel, "Earlier message");
	const { entry } = await say(channel, "Anchor message");
	if (entry === undefined) throw new Error("The anchor was not placed.");
	await say(channel, "Replayed message");
	const watch = await channel.watch({ op: "watch", after: entry });
	await watch.until("live");
	expect(watch.of("message").map(event => event.text)).toEqual(["Replayed message"]);
	await say(channel, "Live message");
	await watch.until("message", event => event.text === "Live message");
	await watch.stop();
	expect(watch.of("message").map(event => event.text)).toEqual(["Replayed message", "Live message"]);
});

test("watch resumes from an entry that threshold compaction removed from the active transcript", async () => {
	const provider = fauxProvider({
		provider: MODEL.provider,
		models: [{ id: MODEL.modelId, contextWindow: 120_000 }],
		tokensPerSecond: 100_000,
	});
	const models = createModels();
	models.setProvider(provider.provider);
	let root: Conversation | undefined;
	const channel = fixture = await Fixture.create({ models, extension: {
		extensions: [],
		async attach(harness) { root = await harness.root(BACKGROUND_CONTEXT); },
	} });
	if (!root) throw new Error("Missing root chat");
	await root.configure({ model: MODEL }, BACKGROUND_CONTEXT);
	provider.setResponses(["First", "Second", "Summary", "Continued", "Later"].map(text => fauxAssistantMessage(text)));
	const { submission: first, entry: after } = await channel.request<MessagePosted>({
		op: "ask", author: OWNER, text: "Earlier text ".repeat(6_000),
	});
	if (after === undefined) throw new Error("The anchor was not placed.");
	expect(await channel.request({ op: "wait", submission: first })).toBe("done");
	for (const content of ["Middle text ".repeat(10_000), "Latest text ".repeat(18_667), "Continue"]) {
		const submission = await root.submit({ type: "input", content }, BACKGROUND_CONTEXT);
		expect((await submission.wait(BACKGROUND_CONTEXT)).status).toBe("done");
	}
	const { entries } = await root.context(BACKGROUND_CONTEXT);
	expect(entries.some(entry => entry.id === after)).toBe(false);

	const watch = await channel.watch({ op: "watch", after });
	await watch.stop();
	expect(watch.events.flatMap(event => {
		if (event.kind === "reply") return [event.text];
		if (event.kind === "message") return [event.text.split(" ", 1)[0]];
		return [];
	})).toEqual(["First", "Middle", "Second", "Latest", "Continued", "Continue", "Later"]);
});

test("watch refuses an entry from outside the chat", async () => {
	const channel = fixture = await Fixture.create();
	const { chat } = await channel.request<{ chat: number }>({ op: "chat", author: OWNER });
	const { entry } = await channel.request<MessagePosted>({ op: "say", chat, author: OWNER, text: "In another chat" });
	expect(entry).toBeNumber();
	await expect(channel.request({ op: "watch", after: entry })).rejects.toMatchObject({ reason: "entry_not_found" });
});
