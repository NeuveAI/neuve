import { expect, test } from "bun:test";
import type { Channel } from "@ace/channel";
import { ConversationBusy, ROOT_CONVERSATION_ID as chat, type CommitChange, type Harness, type Submission } from "@earendil-works/pi-durable";
import type { PushFailure } from "../src/isolate";
import { pushNotes } from "../src/push-notes";

const refused = { cwd: "/clone", id: "refused", text: "\nYour commits did not reach the host:\nThe door refused the push.\n" };
const remote = { cwd: "/clone", id: "remote", text: "\nThe host could not push main to the project's remote:\nGit rejected the update.\n" };

function fixture() {
	const waiting: PushFailure[] = [];
	const late: PushFailure[] = [];
	const submissions = new Map<string, Parameters<Channel["submitInput"]>[1]>();
	const logs: string[] = [];
	let observe: ((publication: { changes: readonly CommitChange[] }) => void) | undefined;
	const state = { busy: false, busyOnSubmit: false, available: true, found: true, harnessGone: false };
	const harness = {
		subscribeCommits(listener: typeof observe) { observe = listener; return () => { observe = undefined; }; },
		async conversation() {
			if (state.harnessGone) throw new Error("The harness is closed.");
			return state.found ? { id: chat } : undefined;
		},
		async snapshot() { return state.busy ? { run: {} } : {}; },
		async commit<T>(read: (tx: { submissionByRequest(chat: number, id: string): Promise<unknown> }) => T) {
			return read({ submissionByRequest: async (_, id) => submissions.get(id) });
		},
	};
	const submitInput = (async (_handle, input, _context, canSubmit) => {
		if (!canSubmit()) return;
		if (state.busyOnSubmit) {
			expect(input.whenBusy).toBe("reject");
			throw new ConversationBusy(chat);
		}
		expect(input.requestId).toBeDefined();
		expect(submissions.has(input.requestId!)).toBe(false);
		submissions.set(input.requestId!, input);
		return {} as Submission;
	}) as Channel["submitInput"];
	const isolates = {
		async idle() { waiting.push(...late.splice(0)); },
		untold(_chat: number, take: (failure: PushFailure) => boolean = () => true) {
			const read = [...waiting];
			waiting.splice(0, waiting.length, ...read.filter((failure) => !take(failure)));
			return read;
		},
	};
	return {
		waiting, late, submissions, logs, state,
		stop() {
			observe?.({ changes: [{ type: "submission", value: { id: 1, conversationId: chat, type: "input", status: "unanswered", reason: "aborted" } } as CommitChange] });
		},
		async open() {
			const notes = pushNotes(isolates, () => state.available, (_, event) => { logs.push(event); });
			const feed = await notes.feed(harness as unknown as Harness, submitInput);
			return { idle: () => notes.onIdle(chat), close: feed.close };
		},
	};
}

test.each([["door", refused], ["remote", remote]] as const)("idle submits the exact lost push failure once on retry (%s)", async (_, failure) => {
	const f = fixture();
	let feed = await f.open();
	f.late.push(failure);
	await feed.idle();
	expect([...f.submissions.values()].map(({ content }) => content)).toEqual([
		`[Neuve system note] ${failure.text.trim()} Tell the person what failed.`,
	]);
	expect(f.waiting).toEqual([]);
	await feed.close();
	feed = await f.open();
	f.late.push(failure);
	await feed.idle();
	expect(f.submissions.size).toBe(1);
	expect(f.waiting).toEqual([]);
	await feed.close();
});

test.each(["already running", "became busy at admission"])("idle leaves the failure for a newer turn (%s)", async (scenario) => {
	const f = fixture();
	const feed = await f.open();
	f.state.busy = scenario === "already running";
	f.state.busyOnSubmit = !f.state.busy;
	f.late.push(refused);
	await feed.idle();
	expect(f.submissions.size).toBe(0);
	expect(f.waiting).toEqual([refused]);
	await feed.close();
});

test.each(["archived", "stopped", "missing chat", "closed feed", "closed harness"])("idle skips an unavailable push note (%s)", async (scenario) => {
	const f = fixture();
	const feed = await f.open();
	if (scenario === "archived") f.state.available = false;
	if (scenario === "stopped") f.stop();
	if (scenario === "missing chat") f.state.found = false;
	if (scenario === "closed feed") await feed.close();
	if (scenario === "closed harness") f.state.harnessGone = true;
	f.late.push(refused);
	await feed.idle();
	expect(f.submissions.size).toBe(0);
	expect(f.logs).toEqual([scenario === "closed harness" ? "isolate.push.note.failed" : "isolate.push.note.skipped"]);
	await feed.close();
});

test("idle reports a failure that landed during the turn's last reply once", async () => {
	const f = fixture();
	const feed = await f.open();
	f.waiting.push(refused);
	await feed.idle();
	await feed.idle();
	expect([...f.submissions.values()].map(({ content }) => content)).toEqual([
		`[Neuve system note] ${refused.text.trim()} Tell the person what failed.`,
	]);
	expect(f.waiting).toEqual([]);
	await feed.close();
});

test("idle reports two separate lost outcomes with identical failure text", async () => {
	const f = fixture();
	const feed = await f.open();
	f.late.push(refused);
	await feed.idle();
	f.late.push({ ...refused, id: "second-refusal" });
	await feed.idle();
	const notes = [...f.submissions.values()].map(({ content }) => content);
	expect(notes).toHaveLength(2);
	expect(notes[1]).toBe(notes[0]);
	expect(f.waiting).toEqual([]);
	await feed.close();
});

test("idle puts distinct late failure texts in one note and its turn ends without another note", async () => {
	const f = fixture();
	const feed = await f.open();
	const rejected = { ...refused, id: "rejected", text: "\nYour commits did not reach the host:\nGit rejected the objects.\n" };
	f.late.push(refused, remote, rejected, { ...refused, cwd: "/other-clone", id: "same-text" });
	await feed.idle();
	expect([...f.submissions.values()].map(({ content }) => content)).toEqual([
		`[Neuve system note] ${[refused, remote, rejected].map(({ text }) => text.trim()).join("\n\n")} Tell the person what failed.`,
	]);
	expect(f.waiting).toEqual([]);
	await feed.idle();
	expect(f.submissions.size).toBe(1);
	await feed.close();
});
