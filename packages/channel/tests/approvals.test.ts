// Refusals, message delivery, and wait marks must agree with the committed approval record.
import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { type ConversationId, type Harness, LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { ApprovalRequestsDoc, ATTENDED_SECTION } from "../src/approvals";
import type { Options } from "../src/channel";
import { stop } from "../src/room";
import { MessagesDoc } from "../src/messages";
import { QuestionsDoc } from "../src/questions";
import type { ApprovalRequest, ChannelInfo, HistoryPage, Request, RunEnd } from "../src/protocol";
import { Fixture, isolateClaudeConfig, OWNER, until } from "./helpers";

isolateClaudeConfig();
const root = ROOT_CONVERSATION_ID;
const people = () => ({ [OWNER]: "Ines" });
const question = () => fauxAssistantMessage(fauxToolCall("question", { questions: [{
	header: "Choice", question: "Which option?", options: [{ label: "First", description: "Use the first option" }], multiple: false,
}] }, { id: "question" }), { stopReason: "toolUse" });
const record = (requestId: string, state: ApprovalRequest["state"] = { kind: "open" }, openedAt = 1): ApprovalRequest => ({
	requestId, callId: "same-work", work: "command", input: { command: "pwd" }, asked: { kind: "unrecognised" }, openedAt, state,
});

async function channel(options: Pick<Options, "onRun" | "people"> = {}, stop?: (harness: Harness, chat: ConversationId) => Promise<void>) {
	let harness!: Harness;
	const fixture = await Fixture.create({ ...options, extension: {
		extensions: [],
		attach(bound, admission) {
			harness = bound;
			admission.requestAttendance?.(provider => provider === "faux");
			admission.onApprovalAnswer?.(async (_chat, _answer, record) => {
				await record();
				return true;
			});
			if (stop) admission.onStop?.(chat => stop(bound, chat));
		},
	} });
	const open = (...requests: ApprovalRequest[]) => harness.commit(async tx => {
		(await tx.doc(ApprovalRequestsDoc, root)).requests.push(...requests);
	}, context);
	const answer = (requestId: string, author = OWNER, decision: "allow" | "deny" = "allow") =>
		fixture.request({ op: "approval-answer", author, requestId, decision });
	const ask = (text: string, fields: Partial<Pick<Extract<Request, { op: "ask" }>, "chat" | "attended" | "requestId" | "author">> = {}) =>
		fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text, ...fields });
	const wait = ({ submission }: { submission: number }) => fixture.request({ op: "wait", submission });
	return { fixture, harness, open, answer, ask, wait };
}

test("approval refusals check the author first and preserve the recorded response", async () => {
	const { fixture, open, answer, harness } = await channel({ people });
	try {
		await fixture.request({ op: "share", author: OWNER, shared: false });
		await open(record("closed", { kind: "closed", reason: "runtime-resolved" }), record("open"));
		await expect(answer("missing", "agent@other")).rejects.toThrow("Only a person can answer this request.");
		await expect(answer("missing", "teammate")).rejects.toThrow("Agent access is off in this channel, so only its owner, Ines, can ask its agents.");
		await expect(answer("missing")).rejects.toThrow("This request could not be found in this chat.");
		await expect(answer("closed")).rejects.toThrow("This request was withdrawn before an answer.");
		expect((await harness.snapshot(ApprovalRequestsDoc, root, context))?.requests[1]?.state).toEqual({ kind: "open" });
		await answer("open", OWNER, "deny");
		await expect(answer("open")).rejects.toThrow(/^This request already has an answer\. It was Deny\.$/);
		const requests = (await harness.snapshot(ApprovalRequestsDoc, root, context))?.requests;
		expect(requests?.map(({ state }) => state)).toEqual([
			{ kind: "closed", reason: "runtime-resolved" },
			{ kind: "answered", by: OWNER, label: "Ines", at: expect.any(Number), decision: "deny" },
		]);
		await fixture.request({ op: "share", author: OWNER, shared: true });
		await open(record("shared"));
		await answer("shared", "teammate");
		await expect(answer("shared", OWNER, "deny")).rejects.toThrow(/^This request already has an answer\. It was Allow\.$/);
	} finally { await fixture.dispose(); }
});

test("an answer and a close race for one state in the same document", async () => {
	const { fixture, open, answer, harness } = await channel();
	try {
		await open(record("race"));
		const [answered, closed] = await Promise.allSettled([answer("race"), harness.commit(async tx => {
			const pending = (await tx.doc(ApprovalRequestsDoc, root)).requests[0]!;
			if (pending.state.kind !== "open") return false;
			pending.state = { kind: "closed", reason: "turn-ended" };
			return true;
		}, context)]);
		const state = (await harness.snapshot(ApprovalRequestsDoc, root, context))?.requests[0]?.state;
		if (closed.status === "fulfilled" && closed.value) {
			expect(answered).toMatchObject({ status: "rejected", reason: { message: "This request closed when its turn ended." } });
			expect(state).toEqual({ kind: "closed", reason: "turn-ended" });
		} else {
			expect(closed).toEqual({ status: "fulfilled", value: false });
			expect(answered.status).toBe("fulfilled");
			expect(state).toMatchObject({ kind: "answered", by: OWNER, decision: "allow" });
		}
	} finally { await fixture.dispose(); }
});

test("only opted-in watches get complete approval snapshots at attach and on changes", async () => {
	const { fixture, open, answer } = await channel();
	try {
		const optedOut = await fixture.watch();
		const optedIn = await fixture.watch({ op: "watch", approvals: true });
		try {
			expect(optedIn.of("approval-requests")).toEqual([{ kind: "approval-requests", chat: root, requests: [] }]);
			await open(record("last", undefined, 2), record("first"));
			await optedIn.until("approval-requests", event => event.requests.length === 2);
			await answer("first");
			const event = await optedIn.until("approval-requests", event => event.requests[0]?.state.kind === "answered");
			expect(event.requests.map(request => request.requestId)).toEqual(["first", "last"]);
			const attached = await fixture.watch({ op: "watch", approvals: true });
			try { expect(attached.of("approval-requests")).toEqual([event]); }
			finally { await attached.stop(); }
			expect(optedOut.of("approval-requests")).toEqual([]);
		} finally { await Promise.all([optedOut.stop(), optedIn.stop()]); }
	} finally { await fixture.dispose(); }
});

test("a person's invocation dismisses both waits and reaches the same chat", async () => {
	const runs: RunEnd[] = [];
	const { fixture, open, ask, wait, answer, harness } = await channel({ people, onRun: run => runs.push(run) });
	try {
		const watch = await fixture.watch({ op: "watch", approvals: true });
		try {
			fixture.script(question(), fauxAssistantMessage("Message received."));
			const work = await ask("Ask a question");
			await until(async () => (await harness.snapshot(QuestionsDoc, root, context))?.questions.question);
			await open(record("waiting"), record("also-waiting"));
			await answer("also-waiting");
			await until(() => runs.some(run => run.outcome === "question"));
			expect(runs.map(run => run.outcome)).toEqual(["question"]);
			await ask("Continue without the approval");
			const event = await watch.until("approval-requests", event => event.requests[0]?.state.kind === "closed");
			expect(event.requests[0]?.state).toEqual({ kind: "closed", reason: "message", by: OWNER, label: "Ines", at: expect.any(Number) });
			expect(await wait(work)).toBe("done");
			expect(await watch.until("message", message => message.text === "Continue without the approval")).toMatchObject({ author: OWNER });
			expect(await watch.until("result", result => result.call === "question")).toMatchObject({ text: expect.stringContaining("Ines sent a message") });
			await expect(answer("waiting")).rejects.toThrow(/^This request closed because a message was sent instead\.$/);
		} finally { await watch.stop(); }
	} finally { await fixture.dispose(); }
});

test("a plain message leaves both waits open and an agent invocation dismisses only the question", async () => {
	const { fixture, open, ask, wait, harness } = await channel();
	try {
		const watch = await fixture.watch({ op: "watch", approvals: true });
		try {
			fixture.script(question(), fauxAssistantMessage("Agent message received."));
			const work = await ask("Ask a question");
			await until(async () => (await harness.snapshot(QuestionsDoc, root, context))?.questions.question);
			await open(record("waiting"));
			await fixture.request({ op: "say", author: OWNER, text: "A plain message" });
			await ask("Continue on the question", { author: "agent@other" });
			expect(await watch.until("result", result => result.call === "question")).toMatchObject({
				text: "Not answered: agent@other sent a message to this chat instead. Read it before asking again.",
			});
			expect(await wait(work)).toBe("done");
			expect((await harness.snapshot(ApprovalRequestsDoc, root, context))?.requests[0]?.state).toEqual({ kind: "open" });
		} finally { await watch.stop(); }
	} finally { await fixture.dispose(); }
});

test("Stop awaits the bridge before it aborts the conversation", async () => {
	const { fixture, ask, open, harness, wait, answer } = await channel(undefined, async (harness, chat) => {
		expect((await harness.snapshot(LiveDoc, chat, context))?.run).toBeDefined();
		await harness.commit(async tx => {
			const { requests } = await tx.doc(ApprovalRequestsDoc, chat);
			for (const request of requests) if (request.state.kind === "open") request.state = { kind: "closed", reason: "stopped" };
		}, context);
	});
	try {
		fixture.script(question());
		const work = await ask("Ask a question");
		await until(async () => (await harness.snapshot(QuestionsDoc, root, context))?.questions.question);
		await open(record("waiting"));
		await fixture.request({ op: "stop", author: OWNER });
		expect(await wait(work)).toBe("unanswered");
		await expect(answer("waiting")).rejects.toThrow("This request closed when the chat was stopped.");
	} finally { await fixture.dispose(); }
});

test("attendance changes on a busy chat, persists when omitted, and stays local to the chat", async () => {
	const { fixture, ask, wait, harness } = await channel();
	const markers: (string | null | undefined)[] = [];
	const read = (messages: readonly Message[]) => {
		const marker = messages.findLast(message => message.role === "system" && Object.hasOwn(message.sections ?? {}, ATTENDED_SECTION));
		markers.push(marker?.role === "system" ? marker.sections?.[ATTENDED_SECTION] : undefined);
	};
	try {
		fixture.script(request => { read(request.messages); return question(); }, fauxAssistantMessage("Continued"));
		const first = await ask("Start");
		await until(async () => (await harness.snapshot(QuestionsDoc, root, context))?.questions.question);
		const steer = await ask("Continue", { attended: true, requestId: "same-ask" });
		await expect(ask("Continue", { attended: false, requestId: "same-ask" })).rejects.toThrow("already used for a different message");
		await expect(ask("Set attendance", { author: "agent@other", attended: false })).rejects.toThrow("Only a person can set the chat's attendance.");
		expect(await wait(first)).toBe("done");
		expect(await wait(steer)).toBe("done");
		fixture.script(request => { read(request.messages); return fauxAssistantMessage(fauxToolCall("subagent", { task: "Read the repo" }), { stopReason: "toolUse" }); },
			request => { read(request.messages); return fauxAssistantMessage("Child ready"); }, fauxAssistantMessage("Parent ready"));
		expect(await wait(await ask("Start a child"))).toBe("done");
		expect((await fixture.request<ChannelInfo>({ op: "info" })).chats.some(chat => chat.parent === root)).toBe(true);
		fixture.script(request => { read(request.messages); return fauxAssistantMessage("CLI ready"); });
		expect(await wait(await ask("Continue from the CLI", { attended: false }))).toBe("done");
		expect(markers).toEqual(["false", "true", "false", "false"]);
	} finally { await fixture.dispose(); }
});

const list = { op: "watch", channelApprovals: true } as const;

test("listing an empty channel writes nothing and follows new chats and answers for both readers", async () => {
	const { fixture, harness } = await channel({ people });
	try {
		const readers = await Promise.all([fixture.watch(list), fixture.watch(list)]);
		for (const reader of readers) expect(reader.events).toEqual([{ kind: "live", chat: root }]);
		expect(await harness.snapshot(ApprovalRequestsDoc, root, context)).toBeUndefined();
		const empty = await fixture.watch({ op: "watch", approvals: true });
		await empty.stop();
		const { chat } = await fixture.request<{ chat: ConversationId }>({ op: "chat", author: OWNER });
		await harness.commit(async tx => {
			(await tx.doc(ApprovalRequestsDoc, chat)).requests.push(record("new"));
		}, context);
		for (const reader of readers) expect(await reader.until("approval-requests")).toMatchObject({ chat, requests: [record("new")] });
		await fixture.request({ op: "approval-answer", chat, author: OWNER, requestId: "new", decision: "allow" });
		for (const reader of readers) {
			const update = await reader.until("approval-requests", event => event.requests[0]?.state.kind === "answered");
			expect(update.requests[0]?.state).toMatchObject({ by: OWNER, label: "Ines", decision: "allow" });
			await reader.stop();
		}
	} finally { await fixture.dispose(); }
});

test("the first list includes old closures and ended subagents alongside open and answered requests", async () => {
	const { fixture, harness, ask, wait, open, answer } = await channel();
	try {
		fixture.script(fauxAssistantMessage(fauxToolCall("subagent", { task: "Read" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Finished"), fauxAssistantMessage("Done"));
		await wait(await ask("Start a child"));
		const child = (await fixture.request<ChannelInfo>({ op: "info" })).chats.find(chat => chat.parent === root)!;
		expect(child.busy).toBe(false);
		const closed = record("old", { kind: "closed", reason: "stopped" });
		await harness.commit(async tx => {
			(await tx.doc(ApprovalRequestsDoc, child.id as ConversationId)).requests.push(closed);
		}, context);
		await open(record("yes"), record("no"), record("waiting"));
		await answer("yes");
		await answer("no", OWNER, "deny");
		const watch = await fixture.watch(list);
		await watch.stop();
		expect(watch.events.map(event => event.kind)).toEqual(["approval-requests", "approval-requests", "live"]);
		const requests = (chat: number) => watch.of("approval-requests").find(event => event.chat === chat)!.requests;
		expect(requests(child.id)).toEqual([closed]);
		expect(requests(root).map(request => request.state.decision ?? request.state.kind)).toEqual(["allow", "deny", "open"]);
	} finally { await fixture.dispose(); }
});

test("late steps and results update one current message, and compaction hides only the steps", async () => {
	const { fixture, harness, ask, wait, open, answer } = await channel();
	try {
		fixture.script(fauxAssistantMessage("Ready"));
		await wait(await ask("Start"));
		const ordinary = await fixture.watch();
		const { entry } = ordinary.of("message")[0]!;
		await ordinary.stop();
		const watch = await fixture.watch(list);
		const requests = ["bad", "good", "denied", "prompt"].map(callId => ({ ...record(callId, undefined, Date.now()), callId }));
		await open(...requests);
		expect((await watch.until("approval-requests")).history?.origins.prompt).toEqual({ message: entry });
		for (const id of ["bad", "good", "denied"]) await answer(id, OWNER, id === "denied" ? "deny" : "allow");
		const calls = ["work-bad", "good", "denied"];
		await harness.commit(tx => tx.appendEntry(root, {
			kind: "pi.assistant", model: [fauxAssistantMessage(calls.map(id => fauxToolCall("read", {}, { id })))],
		}), context);
		const linked = await watch.until("approval-requests", event => !!event.history?.origins.bad?.step);
		expect(linked.history?.messages).toHaveLength(1);
		expect(linked.history?.origins.bad?.step).toEqual({ entry: expect.any(Number), call: "work-bad" });
		for (const toolCallId of calls.toReversed()) {
			await harness.commit(tx => tx.appendEntry(root, {
				kind: "pi.tool-result", data: { diagnostics: [] },
				model: [{ role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text: "private output" }],
					isError: toolCallId !== "good", timestamp: Date.now() }],
			}), context);
		}
		const final = await watch.until("approval-requests", event => !!event.history?.origins.bad?.step?.failed);
		expect(JSON.stringify(final)).not.toContain("private output");
		for (const id of ["good", "denied"]) {
			expect(final.history?.origins[id]?.step?.result).toBeNumber();
			expect(final.history?.origins[id]?.step).not.toHaveProperty("failed");
		}
		expect(final.history?.origins.bad?.step?.result).toBeNumber();
		await fixture.request({ op: "edit", author: OWNER, entry, text: "Changed" });
		const edited = await watch.until("approval-requests", event => !!event.history?.messages[0]?.edited);
		expect(edited.history?.messages[0]?.text).toBe("Changed");
		await harness.commit(tx => tx.appendEntry(root, { kind: "pi.reset", head: "self" }), context);
		const hidden = await watch.until("approval-requests", event => event.history?.messages[0]?.text === "Changed" && !event.history.origins.bad?.step);
		expect(hidden.history?.origins.bad).toEqual({ message: entry });
		await fixture.request({ op: "delete", author: OWNER, entry });
		const deleted = await watch.until("approval-requests", event => !!event.history?.messages[0]?.deleted);
		expect(deleted.history?.messages[0]?.text).toBe("");
		expect(deleted.history?.messages[0]).not.toHaveProperty("edited");
		await watch.stop();
		const reopened = await fixture.watch(list);
		await reopened.stop();
		expect(reopened.of("approval-requests")[0]).toEqual(deleted);
	} finally { await fixture.dispose(); }
});

test("a step after a second message keeps the turn shown by the transcript", async () => {
	const { fixture, ask, open, wait } = await channel();
	try {
		const start = Promise.withResolvers<void>();
		fixture.script(async () => { await start.promise; return fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" }); },
			fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }, { id: "same-work" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"));
		const ordinary = await fixture.watch();
		const work = await ask("First");
		await ordinary.until("message");
		await ask("Second");
		start.resolve();
		await wait(work);
		const tool = await ordinary.until("tool", event => event.call === "same-work");
		await ordinary.stop();
		await open(record("step"));
		const watch = await fixture.watch(list);
		await watch.stop();
		expect(tool.turn).toBe(ordinary.of("message")[0]!.entry);
		expect(watch.of("approval-requests")[0]?.history?.origins.step?.message).toBe(tool.turn);
	} finally { await fixture.dispose(); }
});

test.each([
	["an answer committed during the first read supersedes the older list for both subscribers", false, true],
	["an answer during the second window's first read updates the already open list too", true, true],
	["two windows sharing an unchanged first read each receive the list before live", false, false],
] as const)("%s", async (_, alreadyOpen, storeAnswer) => {
	const { fixture, harness, open, answer } = await channel();
	const snapshot = harness.snapshot;
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	try {
		await open(record("race"));
		const existing = alreadyOpen ? await fixture.watch(list) : undefined;
		let reads = 0;
		harness.snapshot = new Proxy(snapshot, { async apply(read, receiver, args) {
			const value = await Reflect.apply(read, receiver, args);
			if (args[0] === ApprovalRequestsDoc && ++reads === 1) {
				paused.resolve();
				await resume.promise;
			}
			return value;
		} });
		const first = existing ?? fixture.watch(list);
		const second = fixture.watch(list);
		await paused.promise;
		if (storeAnswer) await answer("race");
		resume.resolve();
		for (const watch of await Promise.all([first, second])) {
			if (watch !== existing) expect(watch.events.map(event => event.kind)).toEqual(["approval-requests", "live"]);
			expect(watch.of("approval-requests").at(-1)?.requests[0]?.state).toMatchObject(
				storeAnswer ? { kind: "answered", by: OWNER } : { kind: "open" },
			);
			await watch.stop();
		}
	} finally {
		resume.resolve();
		harness.snapshot = snapshot;
		await fixture.dispose();
	}
});

test("through reads the final stored result when Stop leaves no later reply", async () => {
	const { fixture, harness, open } = await channel();
	try {
		await open(record("stopped", { kind: "closed", reason: "stopped" }));
		await harness.commit(async tx => {
			await tx.appendEntry(root, { kind: "pi.assistant", model: [fauxAssistantMessage(fauxToolCall("read", {}, { id: "same-work" }))] });
			await tx.appendEntry(root, stop(OWNER, Date.now(), false));
			await tx.appendEntry(root, {
				kind: "pi.tool-result", data: { diagnostics: [{ code: "aborted" }] },
				model: [{ role: "toolResult", toolCallId: "same-work", toolName: "read",
					content: [{ type: "text", text: "Stopped reading" }], isError: true, timestamp: Date.now() }],
			});
		}, context);
		const watch = await fixture.watch(list);
		await watch.stop();
		const through = watch.of("approval-requests")[0]!.history!.origins.stopped!.step!.result!;
		const latest = await harness.commit(tx => tx.scanEntries({ conversationId: root }, 1), context);
		expect(latest.items[0]?.id).toBe(through);
		const history = await fixture.request<HistoryPage>({ op: "history", through, turns: 1 });
		expect(history.events.at(-1)).toMatchObject({ kind: "result", call: "same-work", text: "Stopped reading", stopped: true });
	} finally { await fixture.dispose(); }
});

test("unrelated tool results after requests are linked do not restart the history read", async () => {
	const { fixture, harness, open } = await channel();
	const snapshot = harness.snapshot;
	try {
		await open(record("pending"));
		let reads = 0;
		harness.snapshot = new Proxy(snapshot, { async apply(read, receiver, args) {
			const value = await Reflect.apply(read, receiver, args);
			if (args[0] === MessagesDoc && ++reads === 1) {
				for (const toolCallId of ["other", "another"]) {
					await harness.commit(tx => tx.appendEntry(root, {
						kind: "pi.tool-result", data: { diagnostics: [] },
						model: [{ role: "toolResult", toolCallId, toolName: "read", content: [], isError: false, timestamp: Date.now() }],
					}), context);
				}
			}
			return value;
		} });
		const watch = await fixture.watch(list);
		await watch.stop();
		expect(watch.of("approval-requests")[0]?.requests).toEqual([record("pending")]);
		expect(reads).toBe(1);
	} finally {
		harness.snapshot = snapshot;
		await fixture.dispose();
	}
});

for (const matching of [false, true]) {
	test(matching ? "a listed step's result committed during the scan appears in the first list"
		: "unrelated results committed during each page do not start a second scan", async () => {
		const { fixture, harness, open } = await channel();
		const conversation = harness.conversation;
		try {
			await open(record("pending"));
			await harness.commit(async tx => {
				for (const id of ["same-work", "other"]) {
					await tx.appendEntry(root, { kind: "pi.assistant", model: [fauxAssistantMessage(fauxToolCall("read", {}, { id }))] });
				}
			}, context);
			const chat = (await harness.conversation(root, context))!;
			const read = chat.entries.bind(chat);
			let scans = 0;
			let commits = 0;
			let result: number | undefined;
			chat.entries = async (filter, _limit, cursor, ctx) => {
				if (cursor === undefined) scans++;
				const page = await read(filter, 1, cursor, ctx);
				if (scans === 1) {
					const toolCallId = matching && !commits ? "same-work" : `other-${commits}`;
					const entry = await harness.commit(tx => tx.appendEntry(root, {
						kind: "pi.tool-result", data: { diagnostics: [] },
						model: [{ role: "toolResult", toolCallId, toolName: "read", content: [], isError: false, timestamp: Date.now() }],
					}), context);
					if (toolCallId === "same-work") result = entry.id;
					commits++;
				}
				return page;
			};
			harness.conversation = async () => chat;
			const watch = await fixture.watch(list);
			await watch.stop();
			expect(commits).toBeGreaterThanOrEqual(2);
			expect(scans).toBe(1);
			const step = watch.of("approval-requests")[0]?.history?.origins.pending?.step;
			expect(step?.call).toBe("same-work");
			expect(step?.result).toBe(result);
		} finally {
			harness.conversation = conversation;
			await fixture.dispose();
		}
	});
}

test("an edit committed during the entry scan replaces the old text before live", async () => {
	const { fixture, harness, ask, wait, open } = await channel();
	const conversation = harness.conversation;
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	try {
		fixture.script(fauxAssistantMessage("Ready"), fauxAssistantMessage("Later"));
		await wait(await ask("Original"));
		const ordinary = await fixture.watch();
		const { entry, at } = ordinary.of("message")[0]!;
		await ordinary.stop();
		await wait(await ask("Unrelated"));
		await open(record("prompt", undefined, at));
		const chat = (await harness.conversation(root, context))!;
		const read = chat.entries.bind(chat);
		chat.entries = async (...args) => {
			const page = await read(...args);
			paused.resolve();
			await resume.promise;
			return page;
		};
		harness.conversation = async () => chat;
		const watching = fixture.watch(list);
		await paused.promise;
		await fixture.request({ op: "edit", author: OWNER, entry, text: "Current" });
		resume.resolve();
		const watch = await watching;
		await watch.stop();
		expect(watch.events.at(-1)?.kind).toBe("live");
		expect(watch.of("approval-requests").at(-1)?.history?.messages).toMatchObject([{ entry, text: "Current" }]);
		await fixture.request({ op: "edit", author: OWNER, entry, text: "While away" });
		const resumed = await fixture.watch(list);
		await resumed.stop();
		expect(resumed.of("approval-requests")[0]?.history?.messages).toMatchObject([{ entry, text: "While away" }]);
	} finally {
		harness.conversation = conversation;
		resume.resolve();
		await fixture.dispose();
	}
});

test("failed history reads are logged and leave the request available to answer", async () => {
	const { fixture, harness, open, answer } = await channel();
	const conversation = harness.conversation;
	try {
		await open(record("available"));
		harness.conversation = async () => { throw new Error("Cannot read messages"); };
		const watch = await fixture.watch(list);
		harness.conversation = conversation;
		expect(watch.of("approval-requests")).toEqual([{ kind: "approval-requests", chat: root, requests: [record("available")] }]);
		expect(fixture.log.some(row => row.event === "approvals.history")).toBe(true);
		await harness.commit(tx => tx.appendEntry(root, {
			kind: "pi.assistant", model: [fauxAssistantMessage(fauxToolCall("read", {}, { id: "same-work" }))],
		}), context);
		await answer("available");
		const answered = await watch.until("approval-requests", event => event.requests[0]?.state.kind === "answered");
		expect(answered.history?.origins.available?.step?.call).toBe("same-work");
		await watch.stop();
	} finally {
		harness.conversation = conversation;
		await fixture.dispose();
	}
});

test("a reconnect during an answer read includes edits made while no one watched", async () => {
	const { fixture, harness, ask, wait, open, answer } = await channel();
	const snapshot = harness.snapshot;
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	try {
		fixture.script(fauxAssistantMessage("Ready"));
		await wait(await ask("Original"));
		await open(record("pending", undefined, Date.now()));
		const first = await fixture.watch(list);
		const entry = first.of("approval-requests")[0]!.history!.messages[0]!.entry;
		harness.snapshot = new Proxy(snapshot, { async apply(read, receiver, args) {
			const value = await Reflect.apply(read, receiver, args);
			if (args[0] === MessagesDoc) {
				paused.resolve();
				await resume.promise;
			}
			return value;
		} });
		await answer("pending");
		await paused.promise;
		await first.stop();
		await fixture.request({ op: "edit", author: OWNER, entry, text: "Revised" });
		const reconnect = fixture.watch(list);
		resume.resolve();
		const second = await reconnect;
		await second.stop();
		expect(second.of("approval-requests")[0]?.history?.messages[0]?.text).toBe("Revised");
	} finally {
		harness.snapshot = snapshot;
		resume.resolve();
		await fixture.dispose();
	}
});
