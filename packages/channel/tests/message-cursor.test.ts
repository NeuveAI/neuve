// A post's receipt and the watch cursor must agree on where the message landed in the chat.
import { afterEach, expect, test } from "bun:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { MessagePosted } from "../src/protocol";
import { Fixture, OWNER } from "./helpers";

let fixture: Fixture | undefined;
afterEach(async () => {
	await fixture?.dispose();
	fixture = undefined;
});

function say(channel: Fixture, text: string) {
	return channel.request<MessagePosted>({ op: "say", author: OWNER, text });
}

test("say on an idle chat identifies the entry it posted", async () => {
	const channel = fixture = await Fixture.create();
	const receipt = await say(channel, "Posted while idle");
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

test("watch refuses an entry from outside the chat", async () => {
	const channel = fixture = await Fixture.create();
	const { chat } = await channel.request<{ chat: number }>({ op: "chat", author: OWNER });
	const { entry } = await channel.request<MessagePosted>({ op: "say", chat, author: OWNER, text: "In another chat" });
	expect(entry).toBeNumber();
	await expect(channel.request({ op: "watch", after: entry })).rejects.toMatchObject({ reason: "entry_not_found" });
});
