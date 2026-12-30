import { afterEach, expect, spyOn, test } from "bun:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type Harness, type JsonObject, type JsonValue } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { SharedWork } from "@neuve/records-core/shared-work";
import { errorFrame, frameError, parseFrame } from "@ace/channel/frame";
import { RequestSchema } from "@ace/channel/parse";
import { applyOps, difference, type RequestedOp } from "@ace/channel/panel-change";
import { ChannelRefusal, STORAGE_TOOL, type Said } from "@ace/channel/protocol";
import { userContent } from "../../harness/src/chat-runtime/transcript";
import { PanelsDoc } from "../src/panels";
import { Fixture, isolateClaudeConfig, MODEL, OWNER, type Watch } from "./helpers";

let fixture: Fixture;
afterEach(async () => fixture?.dispose());
isolateClaudeConfig();

const canvas = { title: "Queue", source: "export default () => () => null", state: { jobs: {}, floor: 12 } };

async function toolResult(watch: Watch, name: string, args: JsonObject, chat?: number) {
	fixture.script(
		fauxAssistantMessage(fauxToolCall("live_canvas", args, { id: name }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Ready"),
	);
	const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: name, chat });
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	return watch.until("result", event => event.call === name);
}

async function call(watch: Watch, name: string, args: JsonObject) {
	const result = await toolResult(watch, name, args);
	expect(result.error, result.text).toBe(false);
	return JSON.parse(result.text);
}

async function open(options?: Parameters<typeof Fixture.create>[0], initial = canvas) {
	fixture = await Fixture.create(options);
	const watch = await fixture.watch({ op: "watch", panels: true });
	const created = await call(watch, "create", initial);
	expect(created).not.toHaveProperty("changes");
	const { id: panel, version } = created;
	expect(version).toBe(panel);
	const change = (author: string, id: string, action: RequestedOp[] | string, text = id) =>
		fixture.request({ op: "panel-change", panel, author, change: id, text, ...(typeof action === "string" ? { undoes: action } : { ops: action }) });
	return { watch, panel, change };
}

const suggestionText = "Raised the floor and set the cap";
const propose = (watch: Watch, id: string, name = "suggest", floor = 24) => call(watch, name, {
	id, change: { suggest: true, text: suggestionText, ops: [{ path: ["floor"], now: floor }, { path: ["cap"], now: 48 }] },
});
const settle = (panel: string, suggestion: string, keep: boolean, author = "jo") =>
	fixture.request({ op: "panel-change", panel, author, change: keep ? "keep" : "put-back", text: "Ignored", settles: { suggestion, keep } });

test("a suggestion leaves stored values alone and is readable after reopening the channel", async () => {
	const { watch, panel } = await open();
	const before = await watch.until("panel");
	expect(before.panel).not.toHaveProperty("suggestion");
	const proposed = await propose(watch, panel);
	expect(proposed.state).toEqual(canvas.state);
	const { id, at, ...suggestion } = proposed.suggestion;
	expect(typeof id).toBe("string");
	expect(typeof at).toBe("number");
	expect(suggestion).toEqual({
		by: before.panel.made.by,
		text: suggestionText,
		ops: [
			{ path: ["state", "floor"], now: 24, if: { value: 12 } },
			{ path: ["state", "cap"], now: 48, if: {} },
		],
	});
	await watch.stop();
	await fixture.restart();
	const replay = await fixture.watch({ op: "watch", panels: true });
	const current = await replay.until("panel");
	const extra = { ...current, panel: { ...current.panel, unknownField: 1 } };
	expect(parseFrame(JSON.stringify({ id: 1, event: extra }))).toEqual({ id: 1, event: current });
	expect(current.panel).toMatchObject({ state: canvas.state, changes: [], suggestion: proposed.suggestion });
	expect(await call(replay, "read", { id: panel })).toMatchObject({ state: canvas.state, suggestion: proposed.suggestion });
	await replay.stop();
});

test("Keep works with Agent access off and gives Undo and Redo to the person who kept it", async () => {
	const { watch, panel, change } = await open();
	const { suggestion } = await propose(watch, panel);
	await fixture.request({ op: "share", author: OWNER, shared: false });
	expect(await settle(panel, suggestion.id, true)).toEqual({ recorded: true });
	const kept = await watch.until("panel", event => event.panel.changes.length === 1);
	expect(parseFrame(JSON.stringify({ id: 1, event: kept }))).toEqual({ id: 1, event: kept });
	expect(kept.panel.suggestion).toBeUndefined();
	expect(kept.panel.state).toEqual({ ...canvas.state, floor: 24, cap: 48 });
	expect(kept.panel.changes[0]).toMatchObject({ id: "keep", by: suggestion.by, keptBy: "jo", text: suggestionText });
	expect(await change(OWNER, "others-undo", "keep")).toEqual({ recorded: false });
	expect(await change("jo", "undo", "keep")).toEqual({ recorded: true });
	const undone = await watch.until("panel", event => event.panel.changes.length === 2);
	expect(undone.panel.state).toEqual(canvas.state);
	expect(undone.panel.suggestion).toBeUndefined();
	expect(await change(OWNER, "others-redo", "undo")).toEqual({ recorded: false });
	expect(await change("jo", "redo", "undo")).toEqual({ recorded: true });
	expect((await watch.until("panel", event => event.panel.changes.at(-1)?.id === "redo")).panel.state)
		.toEqual({ ...canvas.state, floor: 24, cap: 48 });
	await watch.stop();
});

test("Put back records the person's decision without changing values or the interface version", async () => {
	const { watch, panel, change } = await open();
	const { suggestion } = await propose(watch, panel);
	await fixture.request({ op: "share", author: OWNER, shared: false });
	expect(await settle(panel, suggestion.id, false)).toEqual({ recorded: true });
	const text = `Put back “${suggestionText}”`;
	const putBack = await watch.until("panel", event => event.panel.changes.length === 1);
	expect(parseFrame(JSON.stringify({ id: 1, event: putBack }))).toEqual({ id: 1, event: putBack });
	expect(putBack.panel).toMatchObject({ state: canvas.state, changes: [{ id: "put-back", by: "jo", text, ops: [] }] });
	expect(putBack.panel.suggestion).toBeUndefined();
	expect(await change("jo", "undo", "put-back")).toEqual({ recorded: false });
	expect(await call(watch, "read", { id: panel })).toMatchObject({ version: panel, putBack: text, state: canvas.state });
	await watch.stop();
});

test.each([true, false])("an agent cannot settle a suggestion with keep=%s", async keep => {
	const { watch, panel } = await open();
	const { suggestion } = await propose(watch, panel);
	await expect(Promise.resolve().then(() => settle(panel, suggestion.id, keep, suggestion.by)))
		.rejects.toThrow("Only a person can keep or put back a suggestion.");
	expect(await call(watch, "read", { id: panel })).toMatchObject({ state: canvas.state, suggestion });
	await watch.stop();
});

test.each<[string, JsonObject, JsonValue, string]>([
	["source", { source: "export default () => () => 'new'" }, 24, "A suggestion changes values only."],
	["list", {}, [24], "Suggest values in records keyed by id, not lists."],
	["nested list", {}, { list: [24] }, "Suggest values in records keyed by id, not lists."],
])("live_canvas refuses a suggestion with %s", async (name, extra, now, reason) => {
	const { watch, panel: id } = await open();
	const ops = [{ path: ["floor"], now }];
	expect(await toolResult(watch, name, { id, version: id, ...extra, change: { suggest: true, text: "Set the floor", ops } }))
		.toMatchObject({ error: true, text: reason });
	expect(await call(watch, "read", { id })).toEqual({ id, version: id, ...canvas, changes: [] });
	await watch.stop();
});

test.each(["edit", "same value", "undo", "going back"])("a person's %s of a covered value drops the whole suggestion", async action => {
	const { watch, panel, change } = await open();
	if (action === "undo" || action === "going back") await change("jo", "raise", limits(16));
	const { suggestion } = await propose(watch, panel);
	let edit: RequestedOp[] | string = limits(action === "edit" ? 20 : 12);
	if (action === "undo") edit = "raise";
	if (action === "going back") {
		const { source, state } = (await watch.until("panel", event => !!event.panel.suggestion)).panel;
		edit = difference({ source, state }, { source: canvas.source, state: canvas.state });
		expect(edit).toEqual([{ path: ["state", "floor"], if: { value: 16 }, now: 12 }]);
	}
	expect(await change("jo", action, edit)).toEqual({ recorded: true });
	const current = await watch.until("panel", event => event.panel.changes.at(-1)?.id === action);
	expect(current.panel.suggestion).toBeUndefined();
	expect(current.panel.state).toEqual({ ...canvas.state, floor: action === "edit" ? 20 : 12 });
	expect(await settle(panel, suggestion.id, true)).toEqual({ recorded: false });
	await watch.stop();
});

test("a write to a covered parent drops the suggestion only when its guard matches", async () => {
	const { watch, panel: id, change } = await open({}, { ...canvas, state: { ...canvas.state, jobs: { a: 12 } } });
	const { suggestion } = await call(watch, "suggest", {
		id, change: { suggest: true, text: "Raised A", ops: [{ path: ["jobs", "a"], now: 24 }] },
	});
	const path = ["state", "jobs"];
	expect(await change("jo", "miss", [{ path, if: { value: { a: 99 } }, now: {} }])).toEqual({ recorded: false });
	expect((await call(watch, "still-open", { id })).suggestion).toEqual(suggestion);
	expect(await change("jo", "parent", [{ path, if: { value: { a: 12 } }, now: {} }])).toEqual({ recorded: true });
	expect(await call(watch, "dropped", { id })).not.toHaveProperty("suggestion");
	await watch.stop();
});

test("a change elsewhere leaves the suggestion open and replaced or settled suggestions cannot be kept", async () => {
	const { watch, panel, change } = await open();
	const first = (await propose(watch, panel)).suggestion;
	const { suggestion } = await propose(watch, panel, "replace-suggestion", 28);
	expect(suggestion.id).not.toBe(first.id);
	expect(await settle(panel, first.id, false)).toEqual({ recorded: false });
	await change("jo", "work", [{ path: ["state", "jobs", "a"], now: true }]);
	const current = await watch.until("panel", event => event.panel.changes.at(-1)?.id === "work");
	expect(current.panel.suggestion).toEqual(suggestion);
	expect(await settle(panel, suggestion.id, true)).toEqual({ recorded: true });
	expect(await settle(panel, suggestion.id, false)).toEqual({ recorded: false });
	expect((await watch.until("panel", event => event.panel.changes.at(-1)?.id === "keep")).panel.state)
		.toEqual({ jobs: { a: true }, floor: 28, cap: 48 });
	await watch.stop();
});

test("an agent's edit to a covered value drops the whole suggestion and allows Start", async () => {
	const { watch, panel: id } = await open();
	const { suggestion } = await propose(watch, id);
	const changed = await call(watch, "change", {
		id, change: { text: "Set the floor to 20", ops: [{ path: ["floor"], now: 20 }] },
	});
	expect(changed).not.toHaveProperty("suggestion");
	expect(changed.state).toEqual({ ...canvas.state, floor: 20 });
	expect(await settle(id, suggestion.id, true)).toEqual({ recorded: false });
	fixture.script(fauxAssistantMessage("Ready"));
	const { submission } = await fixture.request<{ submission: number }>(startRequest(id));
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	await watch.stop();
});

test("a suggestion with the values already stored succeeds and leaves the open suggestion alone", async () => {
	const { watch, panel: id } = await open();
	const same = { id, change: { suggest: true, text: "Set the floor to 12", ops: [{ path: ["floor"], now: 12 }] } };
	const message = "The canvas already has these values.";
	expect(await call(watch, "same", same)).toEqual({ id, title: canvas.title, state: canvas.state, message });
	const original = await propose(watch, id);
	expect(await call(watch, "same-again", same)).toEqual({ ...original, message });
	expect((await call(watch, "read", { id })).suggestion).toEqual(original.suggestion);
	await watch.stop();
});

test("a read reports Put back as the last settlement even with another suggestion open", async () => {
	const { watch, panel: id, change } = await open();
	const first = await propose(watch, id);
	await settle(id, first.suggestion.id, false);
	const unrelated = await call(watch, "elsewhere", { id, change: { text: "Added A", ops: [{ path: ["jobs", "a"], now: true }] } });
	expect(unrelated).not.toHaveProperty("putBack");
	expect(await call(watch, "read-put-back", { id })).toHaveProperty("putBack", `Put back “${suggestionText}”`);
	const { suggestion } = await propose(watch, id, "another-suggestion");
	expect(await call(watch, "read-open", { id })).toMatchObject({ suggestion, putBack: `Put back “${suggestionText}”` });
	await change("jo", "drop", limits(20));
	expect(await call(watch, "read-after-drop", { id })).toHaveProperty("putBack", `Put back “${suggestionText}”`);
	const next = await propose(watch, id, "suggest-again");
	expect(await settle(id, next.suggestion.id, true)).toEqual({ recorded: true });
	expect(await call(watch, "read-after-keep", { id })).not.toHaveProperty("putBack");
	await watch.stop();
});

const startRequest = (id: string, author = OWNER, text = "Run 20 more") =>
	({ op: "ask" as const, author, text, canvas: { id } });

test.each(["put back", "made"])("Start uses the canvas it received when a suggestion is %s during admission", async action => {
	let harness!: Harness;
	let pause = false;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { watch, panel } = await open({
		extension: { attach: async value => { harness = value; } },
		prepareModels: async () => {
			if (!pause) return;
			pause = false;
			entered.resolve();
			await release.promise;
		},
	});
	const { chat } = await fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	const other = await fixture.watch({ op: "watch", chat });
	const suggestion = action === "put back" ? (await propose(watch, panel)).suggestion : undefined;
	pause = true;
	const older = fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Check the queue" });
	try {
		await entered.promise;
		const start = fixture.request<{ submission: number }>(startRequest(panel));
		// The receipt's read is on the commit line before this barrier, while admission is still blocked.
		await harness.commit(() => {}, context);
		if (suggestion) {
			expect(await settle(panel, suggestion.id, false)).toEqual({ recorded: true });
		} else {
			const result = await toolResult(other, "suggest from the other chat", {
				id: panel, change: { suggest: true, text: suggestionText, ops: [{ path: ["floor"], now: 24 }] },
			}, chat);
			expect(result.error).toBe(false);
		}
		fixture.script(fauxAssistantMessage("Checked"), fauxAssistantMessage("Ran again"));
		release.resolve();
		if (suggestion) {
			await expect(start).rejects.toThrow("Keep or put back the suggestion first.");
			expect(watch.of("message").some(event => event.text === startRequest(panel).text)).toBe(false);
		} else {
			const { submission } = await start;
			expect(await fixture.request({ op: "wait", submission })).toBe("done");
		}
		expect(await fixture.request({ op: "wait", submission: (await older).submission })).toBe("done");
	} finally {
		release.resolve();
		await other.stop();
		await watch.stop();
	}
});

test.each(["at once", "while running", "while its agent's suggestion is open"])("two people starting the same canvas %s share one submission and result", async timing => {
	const { watch, panel } = await open();
	await fixture.request({ op: "share", author: OWNER, shared: true });
	const before = fixture.faux.state.callCount;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const suggesting = timing === "while its agent's suggestion is open";
	if (suggesting) {
		fixture.script(fauxAssistantMessage(fauxToolCall("live_canvas", {
			id: panel, change: { suggest: true, text: suggestionText, ops: [{ path: ["floor"], now: 24 }] },
		}), { stopReason: "toolUse" }));
	}
	fixture.script(async () => {
		entered.resolve();
		await release.promise;
		return fauxAssistantMessage("Finished 20 more");
	});
	try {
		const first = Promise.resolve().then(() => fixture.request<{ submission: number }>(startRequest(panel)));
		if (timing !== "at once") {
			await first;
			await entered.promise;
		}
		if (suggesting) await watch.until("panel", event => event.panel.suggestion?.text === suggestionText);
		const [one, two] = await Promise.all([first, Promise.resolve().then(() =>
			fixture.request<{ submission: number }>(startRequest(panel, "jo")))]);
		expect(two.submission).toBe(one.submission);
		release.resolve();
		expect(await Promise.all([one, two].map(({ submission }) => fixture.request({ op: "wait", submission })))).toEqual(["done", "done"]);
		expect(fixture.faux.state.callCount - before).toBe(suggesting ? 2 : 1);
		expect(watch.of("message").filter(event => event.text === "Run 20 more")).toHaveLength(1);
	} finally {
		release.resolve();
		await watch.stop();
	}
});

test("Starts with different canvases or words have separate submissions, and a finished Start can run again", async () => {
	const { watch, panel } = await open();
	const other = (await call(watch, "another", canvas)).id;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	fixture.script(async () => {
		entered.resolve();
		await release.promise;
		return fauxAssistantMessage("Ready");
	}, fauxAssistantMessage("Ready"), fauxAssistantMessage("Ready"), fauxAssistantMessage("Ready"));
	const ask = (id: string, text?: string) => fixture.request<{ submission: number }>(startRequest(id, OWNER, text));
	try {
		const first = await ask(panel);
		await entered.promise;
		const second = await ask(other);
		const third = await ask(panel, "Run fewer");
		const submissions = [first.submission, second.submission, third.submission];
		expect(new Set(submissions).size).toBe(3);
		release.resolve();
		expect(await Promise.all(submissions.map(submission => fixture.request({ op: "wait", submission })))).toEqual(["done", "done", "done"]);
		const again = await ask(panel);
		expect(again.submission).not.toBe(first.submission);
		expect(await fixture.request({ op: "wait", submission: again.submission })).toBe("done");
	} finally {
		release.resolve();
		await watch.stop();
	}
});

test("a second Start joins a queued submission, and a stopped Start can be sent again", async () => {
	const { watch, panel } = await open();
	await fixture.request({ op: "share", author: OWNER, shared: true });
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	fixture.script(async (_request, options) => {
		options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
		entered.resolve();
		await release.promise;
		return fauxAssistantMessage("First run");
	});
	try {
		await fixture.request({ op: "ask", author: OWNER, text: "Block the chat" });
		await entered.promise;
		const first = await fixture.request<{ submission: number; entry?: number }>(startRequest(panel));
		expect(first.entry).toBeUndefined();
		const joined = await fixture.request<{ submission: number }>(startRequest(panel, "jo"));
		expect(joined.submission).toBe(first.submission);
		const point = await fixture.request<{ submission: number }>({
			op: "ask", author: OWNER, text: "Why this?", canvas: { id: panel, part: "floor" },
		});
		const expected = [
			{ submission: first.submission, author: OWNER, text: "Run 20 more", invoked: true },
			{ submission: point.submission, author: OWNER, text: "Why this?", invoked: true,
				files: [{ name: "floor in Queue", text: `floor in Queue\nCanvas ${panel} › floor` }] },
		];
		const queued = await watch.until("queue", event => event.messages.some(message => message.submission === point.submission));
		await fixture.request({ op: "stop", author: OWNER });
		const returned = await watch.until("queue", event => !!event.withdrawn?.some(message => message.submission === point.submission));
		expect(parseFrame(JSON.stringify({ id: 1, event: queued }))).toMatchObject({ event: { messages: expected } });
		expect(parseFrame(JSON.stringify({ id: 1, event: returned }))).toMatchObject({ event: { withdrawn: expected } });
		expect(await fixture.request({ op: "wait", submission: first.submission })).toBe("unanswered");
		fixture.script(fauxAssistantMessage("Started again"));
		const next = await fixture.request<{ submission: number }>(startRequest(panel, "jo"));
		expect(next.submission).not.toBe(first.submission);
		expect(await fixture.request({ op: "wait", submission: next.submission })).toBe("done");
	} finally {
		release.resolve();
		await watch.stop();
	}
});

test.each(["while checking the chat", "while settling", "before another press"])("a Start joins work that ends %s", async when => {
	let harness!: Harness;
	const { watch, panel } = await open({ extension: { attach: async value => { harness = value; } } });
	const running = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const before = fixture.faux.state.callCount;
	let restore: (() => void) | undefined;
	fixture.script(async () => {
		running.resolve();
		await finish.promise;
		return fauxAssistantMessage("Done");
	}, fauxAssistantMessage("Ran again"));
	try {
		const first = await fixture.request<{ submission: number }>(startRequest(panel));
		await running.promise;
		if (when === "while settling") {
			const commit = SqliteStorage.prototype.commit;
			const spy = spyOn(SqliteStorage.prototype, "commit").mockImplementation(async function (writes, scope) {
				if (writes.some(write => write.type === "submission" && write.value.id === first.submission && write.value.status === "done")) {
					held.resolve();
					await release.promise;
				}
				return commit.call(this, writes, scope);
			});
			restore = () => spy.mockRestore();
			finish.resolve();
			await held.promise;
		} else {
			const conversation = harness.conversation.bind(harness);
			spyOn(harness, "conversation").mockImplementationOnce(async (id, scope) => {
				held.resolve();
				await release.promise;
				return conversation(id, scope);
			});
		}
		const second = fixture.request<{ submission: number }>(startRequest(panel));
		if (when === "while settling") release.resolve();
		else {
			await held.promise;
			finish.resolve();
		}
		expect(await fixture.request({ op: "wait", submission: first.submission })).toBe("done");
		const next = when === "before another press" ? fixture.request<{ submission: number }>(startRequest(panel)) : undefined;
		release.resolve();
		const joined = await second;
		expect(await fixture.request({ op: "wait", submission: joined.submission })).toBe("done");
		expect(joined.submission).toBe(first.submission);
		if (next) {
			const { submission } = await next;
			expect(submission).not.toBe(first.submission);
			expect(await fixture.request({ op: "wait", submission })).toBe("done");
		}
		expect(fixture.faux.state.callCount - before).toBe(next ? 2 : 1);
	} finally {
		finish.resolve();
		release.resolve();
		restore?.();
		await watch.stop();
	}
});

test("a Start joins a queued submission after restart without scanning on the press", async () => {
	const { watch, panel } = await open();
	const running = Promise.withResolvers<void>();
	fixture.script(async (_request, options) => {
		running.resolve();
		await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
		return fauxAssistantMessage("Done");
	});
	await fixture.request({ op: "ask", author: OWNER, text: "Block the chat" });
	await running.promise;
	const first = await fixture.request<{ submission: number; entry?: number }>(startRequest(panel));
	expect(first.entry).toBeUndefined();
	await watch.stop();
	fixture.options.resume = false;
	await fixture.restart();
	const scan = spyOn(SqliteStorage.prototype, "scanSubmissions");
	try {
		expect(await fixture.request(startRequest(panel))).toEqual(first);
		expect(scan).not.toHaveBeenCalled();
	} finally {
		scan.mockRestore();
	}
});

test.each(["running", "waiting for admission"])("Stop settles both Starts when the first is %s at the second press", async state => {
	let harness!: Harness;
	let hold = false;
	const admissionHeld = Promise.withResolvers<void>();
	const releaseAdmission = Promise.withResolvers<void>();
	const running = Promise.withResolvers<void>();
	const releaseRun = Promise.withResolvers<void>();
	const releaseReceipt = Promise.withResolvers<void>();
	const { watch, panel } = await open({
		extension: { attach: async value => { harness = value; } },
		prepareModels: async () => {
			if (!hold) return;
			hold = false;
			admissionHeld.resolve();
			await releaseAdmission.promise;
			throw new Error("Older admission failed");
		},
	});
	await fixture.request({ op: "share", author: OWNER, shared: true });
	const calls = fixture.faux.state.callCount;
	fixture.script(async (_request, options) => {
		options?.signal?.addEventListener("abort", () => releaseRun.resolve(), { once: true });
		running.resolve();
		await releaseRun.promise;
		return fauxAssistantMessage("Finished");
	}, fauxAssistantMessage("Ran again"));
	const holdOlder = () => {
		hold = true;
		return fixture.request({ op: "ask", author: OWNER, text: "Older request" }).catch((error: unknown) => error);
	};
	const press = (author: string) => fixture.request<{ submission: number }>(startRequest(panel, author));
	try {
		let first: ReturnType<typeof press>;
		let second: ReturnType<typeof press>;
		if (state === "running") {
			first = press(OWNER);
			await first;
			await running.promise;
			const older = holdOlder();
			await admissionHeld.promise;
			second = press("jo");
			// A receipt can return before the held admission. On the old path, Stop must run first.
			await Promise.race([second, Bun.sleep(300)]);
			await fixture.request({ op: "stop", author: OWNER });
			expect(await fixture.request({ op: "wait", submission: (await first).submission })).toBe("unanswered");
			releaseAdmission.resolve();
			expect(await older).toMatchObject({ message: "Older admission failed" });
		} else {
			const older = holdOlder();
			await admissionHeld.promise;
			const submission = harness.submission.bind(harness);
			const receipt = Promise.withResolvers<number>();
			spyOn(harness, "submission").mockImplementationOnce(async (id, scope) => {
				receipt.resolve(id);
				await releaseReceipt.promise;
				return submission(id, scope);
			});
			first = press(OWNER);
			second = press("jo");
			await harness.commit(() => {}, context);
			releaseAdmission.resolve();
			expect(await older).toMatchObject({ message: "Older admission failed" });
			await running.promise;
			await fixture.request({ op: "stop", author: OWNER });
			expect(await fixture.request({ op: "wait", submission: await receipt.promise })).toBe("unanswered");
			releaseReceipt.resolve();
		}
		const [one, two] = await Promise.all([first, second]);
		expect(two.submission).toBe(one.submission);
		expect(await fixture.request({ op: "wait", submission: two.submission })).toBe("unanswered");
		expect(fixture.faux.state.callCount - calls).toBe(1);
	} finally {
		releaseAdmission.resolve();
		releaseRun.resolve();
		releaseReceipt.resolve();
		await watch.stop();
	}
});

test("Agent access off refuses a teammate while the owner's identical Start is on its way", async () => {
	let hold = false;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { watch, panel } = await open({ prepareModels: async () => {
		if (!hold) return;
		entered.resolve();
		await release.promise;
	} });
	await fixture.request({ op: "share", author: OWNER, shared: false });
	fixture.script(fauxAssistantMessage("Owner's Start ran"));
	hold = true;
	const first = fixture.request<{ submission: number }>(startRequest(panel));
	try {
		await entered.promise;
		const teammate = fixture.request(startRequest(panel, "jo")).catch((error: unknown) => error);
		const refusedBeforeAdmission = await Promise.race([teammate, Bun.sleep(300)]);
		release.resolve();
		expect(await teammate).toMatchObject({ message: expect.stringContaining("Agent access is off in this channel") });
		expect(await fixture.request({ op: "wait", submission: (await first).submission })).toBe("done");
		expect(refusedBeforeAdmission).toBeInstanceOf(Error);
	} finally {
		release.resolve();
		await watch.stop();
	}
});

test("turning Agent access off refuses a teammate's Start waiting for admission", async () => {
	let harness!: Harness;
	let hold = false;
	const admissionHeld = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const received = Promise.withResolvers<void>();
	const { watch, panel } = await open({
		extension: { attach: async value => { harness = value; } },
		prepareModels: async () => {
			if (!hold) return;
			hold = false;
			admissionHeld.resolve();
			await release.promise;
			throw new Error("Older admission failed");
		},
	});
	await fixture.request({ op: "share", author: OWNER, shared: true });
	const calls = fixture.faux.state.callCount;
	fixture.script(fauxAssistantMessage("Unexpected Start"));
	hold = true;
	const older = fixture.request({ op: "ask", author: OWNER, text: "Older request" }).catch((error: unknown) => error);
	try {
		await admissionHeld.promise;
		const conversation = harness.conversation.bind(harness);
		spyOn(harness, "conversation").mockImplementationOnce((id, scope) => {
			// Start looks up the chat after its receipt access check.
			received.resolve();
			return conversation(id, scope);
		});
		const start = fixture.request(startRequest(panel, "jo")).catch((error: unknown) => error);
		await received.promise;
		await fixture.request({ op: "share", author: OWNER, shared: false });
		release.resolve();
		expect(await older).toMatchObject({ message: "Older admission failed" });
		const error = await start;
		expect(error).toBeInstanceOf(ChannelRefusal);
		expect(error).toMatchObject({
			reason: "agent_access_off",
			message: "Agent access is off in this channel, so only its owner, owner, can ask its agents.",
		});
		expect(fixture.faux.state.callCount).toBe(calls);
	} finally {
		release.resolve();
		await watch.stop();
	}
});

test("two Start subscribers get the original refusal and the next press succeeds", async () => {
	const refusal = new ChannelRefusal("routing_hold", "This model is unavailable.");
	let harness!: Harness;
	let refuse = false;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const joined = Promise.withResolvers<void>();
	fixture = await Fixture.create({
		extension: { attach: async value => { harness = value; } },
		prepareModels: async () => {
			if (!refuse) return;
			refuse = false;
			entered.resolve();
			await release.promise;
			throw refusal;
		},
	});
	const panel = "queue";
	await harness.commit(async tx => {
		(await tx.doc(PanelsDoc)).panels[panel] = {
			...canvas, id: panel, chat: ROOT_CONVERSATION_ID, call: "create",
			made: { by: `agent@${ROOT_CONVERSATION_ID}`, at: Date.now() }, changes: [],
		};
	}, context);
	await fixture.request({ op: "share", author: OWNER, shared: true });
	const run = SharedWork.prototype.run;
	const observe = spyOn(SharedWork.prototype, "run").mockImplementation(function (options) {
		return run.call(this, {
			...options,
			onEvent: event => {
				options.onEvent?.(event);
				if (options.scope === "canvas-start" && event.role === "waiter") joined.resolve();
			},
		});
	});
	const press = (author: string) => fixture.request(startRequest(panel, author)).catch((error: unknown) => error);
	refuse = true;
	fixture.script(fauxAssistantMessage("Ready after retry"));
	const before = fixture.faux.state.callCount;
	try {
		const first = press(OWNER);
		await entered.promise;
		const second = press("jo");
		await Promise.race([joined.promise, Bun.sleep(300)]);
		release.resolve();
		for (const error of await Promise.all([first, second])) {
			expect(error).toBe(refusal);
			const frame = parseFrame(JSON.stringify(errorFrame(1, error)));
			expect(frame).toEqual({ id: 1, ok: false, error: refusal.message, reason: refusal.reason });
			if ("ok" in frame && !frame.ok) {
				const client = frameError(frame);
				expect(client).toBeInstanceOf(ChannelRefusal);
				expect(client).toMatchObject({ message: refusal.message, reason: refusal.reason });
			}
		}
		expect(fixture.faux.state.callCount).toBe(before);
		const { submission } = await fixture.request<{ submission: number }>(startRequest(panel));
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		expect(fixture.faux.state.callCount).toBe(before + 1);
	} finally {
		release.resolve();
		observe.mockRestore();
	}
});

test("Start refuses an open suggestion, Agent access off, an agent author and an unknown canvas", async () => {
	const { watch, panel } = await open();
	const { suggestion } = await propose(watch, panel);
	const before = fixture.faux.state.callCount;
	const start = (id = panel, author = OWNER) => Promise.resolve().then(() => fixture.request(startRequest(id, author)));
	await expect(start()).rejects.toThrow("Keep or put back the suggestion first.");
	await settle(panel, suggestion.id, false);
	await fixture.request({ op: "share", author: OWNER, shared: false });
	await expect(start(panel, "jo")).rejects.toThrow("Agent access is off in this channel");
	await expect(start(panel, suggestion.by)).rejects.toThrow("Only a person can ask from a canvas.");
	await expect(start("unknown")).rejects.toThrow("Unknown canvas in this channel.");
	expect(fixture.faux.state.callCount).toBe(before);
	await watch.stop();
});

const modelCall = (id: string, args: JsonObject) =>
	fauxAssistantMessage(fauxToolCall("set_agent_model", { role: "main", ...args }, { id }), { stopReason: "toolUse" });

test("the words of a Start cannot authorize a model or effort change", async () => {
	const { watch, panel } = await open();
	const alternate = { provider: "another", modelId: "job-model" };
	fixture.scripted.models.setProvider(fauxProvider({ provider: alternate.provider, models: [{ id: alternate.modelId, reasoning: true }] }).provider);
	fixture.script(modelCall("model", { model: alternate }), modelCall("effort", { effort: "high" }), fauxAssistantMessage("Ready"));
	const { submission } = await fixture.request<{ submission: number }>(startRequest(panel, OWNER, "Use job-model with high effort."));
	for (const id of ["model", "effort"]) {
		expect(await watch.until("result", event => event.call === id)).toMatchObject({
			error: true, text: expect.stringContaining("The owner's latest message must name one available model or effort"),
		});
	}
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	expect((await fixture.channel.info()).chats[0]).toMatchObject({ model: MODEL });
	expect((await fixture.channel.info()).chats[0]?.pending).toBeUndefined();
	await watch.stop();
});

test("Point sends the canvas and part names but only the person's typed words can name an effort", async () => {
	const { watch, panel } = await open();
	const model = { ...fixture.faux.getModel(), thinkingLevelMap: { max: "max" } };
	fixture.scripted.models.setProvider({ ...fixture.faux.provider, getModels: () => [model] });
	fixture.script(request => {
		expect(JSON.stringify(request.messages.findLast(message => message.role === "user")?.content))
			.toContain(`max size in Queue\\nCanvas ${panel} › max size`);
		return modelCall("part", { effort: "max" });
	}, fauxAssistantMessage("Ready"), modelCall("typed", { effort: "max" }), fauxAssistantMessage("Ready"));
	const point = (text: string) => fixture.request<{ submission: number }>({
		op: "ask", author: OWNER, text, canvas: { id: panel, part: "max size" },
	});
	const first = await point("Why this value?");
	expect(await watch.until("result", event => event.call === "part")).toMatchObject({
		error: true, text: expect.stringContaining("no available effort"),
	});
	expect(await fixture.request({ op: "wait", submission: first.submission })).toBe("done");
	const next = await point("Use max effort.");
	expect(next.submission).not.toBe(first.submission);
	expect(await watch.until("result", event => event.call === "typed")).toMatchObject({ error: false });
	expect(await fixture.request({ op: "wait", submission: next.submission })).toBe("done");
	expect((await fixture.channel.info()).chats[0]?.pending).toEqual({ effort: "max" });
	await watch.stop();
});

test("Point keeps the local owner's storage access and Start does not grant it", async () => {
	const { watch, panel } = await open({ manageStorage: async () => ({}) });
	await fixture.request({ op: "share", author: OWNER, shared: false });
	const offered: boolean[] = [];
	const reply = (request: TranscriptContext) => {
		offered.push(getCurrentTools(request.messages).some(tool => tool.name === STORAGE_TOOL));
		return fauxAssistantMessage("Ready");
	};
	fixture.script(reply, reply, reply);
	const local = { op: "ask" as const, author: OWNER, text: "What is this?", attended: true, localOwner: true as const };
	for (const request of [local, { ...local, canvas: { id: panel, part: "floor" } }, { ...local, canvas: { id: panel } }]) {
		const { submission } = await fixture.channel.handle(request, () => {}) as { submission: number };
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
	}
	expect(offered).toEqual([true, true, false]);
	await watch.stop();
});

test.each(["Start", "Point"])("%s only notifies teammates named in the person's own words", async action => {
	const said: Said[] = [];
	const { watch, panel } = await open({ onSaid: event => said.push(event) }, { ...canvas, title: "Queue for @title" });
	fixture.script(fauxAssistantMessage("Ready"));
	const start = action === "Start";
	const request = start
		? startRequest(panel, OWNER, "Run this with @start")
		: { ...startRequest(panel, OWNER, "@typed Can you check this?"), canvas: { id: panel, part: "limits for @part" } };
	const before = said.length;
	const { submission } = await fixture.request<{ submission: number }>(request);
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	expect(watch.of("message").at(-1)?.text).toBe(request.text);
	expect(said.slice(before).map(event => event.mentions)).toEqual([start ? ["start"] : ["typed"]]);
	await watch.stop();
});

test.each([
	["title", "Queue\nby week", "floor", "floor in Queue by week"],
	["part", "Queue", "minimum\r\nsize", "minimum size in Queue"],
] as const)("Point folds line breaks in the %s of the attachment label and preserves the exact part", async (_label, title, part, name) => {
	const { watch, panel } = await open({}, { ...canvas, title });
	fixture.script(fauxAssistantMessage("Ready"));
	const text = "Why this value?";
	const { submission } = await fixture.request<{ submission: number }>({
		op: "ask", author: OWNER, text, canvas: { id: panel, part },
	});
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	expect(await watch.until("message", event => event.text === text))
		.toMatchObject({ files: [{ name, text: `${name}\nCanvas ${panel} › ${part}` }] });
	await watch.stop();
});

test("Start and Point pass the native parser and preserve text and attachments through export", async () => {
	const { watch, panel } = await open({}, { ...canvas, title: "Queue for @title" });
	const start = startRequest(panel, OWNER, "Run this with @start");
	const point = { ...startRequest(panel, OWNER, "@typed Can you check this?"), canvas: { id: panel, part: "limits for @part" } };
	const name = "limits for @part in Queue for @title";
	const attachment = { name, text: `${name}\nCanvas ${panel} › limits for @part` };
	const blocks: ReturnType<typeof userContent>[] = [];
	const reply = (request: TranscriptContext) => {
		blocks.push(userContent(request.messages.slice(request.messages.findLastIndex(message => message.role === "user"))));
		return fauxAssistantMessage("Ready");
	};
	fixture.script(reply, reply);
	for (const request of [start, point]) {
		const { submission } = await fixture.request<{ submission: number }>(request);
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
	}
	expect(blocks).toEqual([
		[{ type: "text", text: `${OWNER}: ${start.text}` }],
		[{ type: "text", text: `${OWNER}: ${point.text}` }, { type: "text", text: `<attachment name="${name}">\n${attachment.text}\n</attachment>` }],
	]);
	const posted = watch.of("message").slice(-2);
	expect(posted.map(event => parseFrame(JSON.stringify({ id: 1, event })))).toMatchObject([
		{ event: { text: start.text } },
		{ event: { text: point.text, files: [attachment] } },
	]);
	const seed = await fixture.channel.export();
	const imported = await Fixture.create();
	try {
		await imported.channel.import(seed);
		const replay = await imported.watch();
		expect(replay.of("message").slice(-2)).toMatchObject([{ text: start.text }, { text: point.text, files: [attachment] }]);
		await replay.stop();
	} finally {
		await imported.dispose();
		await watch.stop();
	}
});

test("two people pointing at the same part send separate questions to the canvas's chat", async () => {
	const { watch } = await open();
	const { chat } = await fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	const other = await fixture.watch({ op: "watch", chat, panels: true });
	fixture.script(fauxAssistantMessage(fauxToolCall("live_canvas", canvas, { id: "other-canvas" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Ready"), fauxAssistantMessage("First answer"), fauxAssistantMessage("Second answer"));
	const made = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, chat, text: "Open a canvas here" });
	expect(await fixture.request({ op: "wait", submission: made.submission })).toBe("done");
	const { panel } = await other.until("panel", event => event.panel.chat === chat);
	await fixture.request({ op: "share", author: OWNER, shared: true });
	const point = (author: string) => fixture.request<{ submission: number }>({
		op: "ask", author, text: "What is this?", canvas: { id: panel.id, part: "floor" },
	});
	const [one, two] = await Promise.all([point(OWNER), point("jo")]);
	expect(one.submission).not.toBe(two.submission);
	expect(await Promise.all([one, two].map(({ submission }) => fixture.request({ op: "wait", submission })))).toEqual(["done", "done"]);
	const text = "What is this?";
	const messages = other.of("message").filter(event => event.text === text);
	expect(messages.map(event => event.author)).toEqual([OWNER, "jo"]);
	expect(watch.of("message").some(event => event.text === text)).toBe(false);
	await other.stop();
	await watch.stop();
});

test("canvas asks and suggestion settlements refuse extra fields", () => {
	const ask = startRequest("canvas");
	const extras = {
		model: MODEL, automatic: false, effort: "high", mode: "ace", images: [], files: [], agents: [1], requestId: "client",
	};
	const change = { op: "panel-change", panel: "canvas", author: OWNER, change: "keep", text: "", settles: { suggestion: "s", keep: true } };
	expect(RequestSchema.parse(ask)).toEqual(ask);
	expect(RequestSchema.parse({ ...ask, canvas: { id: "canvas", part: "floor" }, attended: true })).toMatchObject({ attended: true });
	for (const [field, value] of Object.entries(extras)) {
		expect(() => RequestSchema.parse({ ...ask, [field]: value })).toThrow(`A canvas ask cannot include ${field}.`);
		expect(() => RequestSchema.parse({ ...ask, canvas: { ...ask.canvas, part: "floor" }, [field]: value }))
			.toThrow(`A canvas ask cannot include ${field}.`);
	}
	expect(() => RequestSchema.parse({ ...ask, canvas: { id: "canvas", seen: "old" } })).toThrow("seen");
	expect(RequestSchema.parse(change)).toEqual(change);
	for (const extra of [{ ops: [] }, { undoes: "old" }]) {
		expect(() => RequestSchema.parse({ ...change, ...extra })).toThrow("When keeping or putting back a suggestion, omit `ops` and `undoes`.");
	}
});

test("live_canvas gives agents the visual, suggestion and Start guidance in the tool", async () => {
	fixture = await Fixture.create();
	let tool: ReturnType<typeof getCurrentTools>[number] | undefined;
	fixture.script(request => {
		tool = getCurrentTools(request.messages).find(item => item.name === "live_canvas");
		return fauxAssistantMessage("Ready");
	});
	const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Show me the queue." });
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	expect(tool?.description).toBe([
		"Use a live canvas over prose or HTML to show visuals, try behaviours, or build and explore interfaces. Use it when people want to see or try values before choosing. Not for code questions or project changes. Create with title, source and state. People and agents edit shared values. A person's edit sends no chat message. Read by id before answering about a canvas or suggesting. Edit with id, change.text and change.ops. In preview(), change() and change.ops, write to the paths of the fields that changed. Replace with id, version from a read, source and change.text. Reply with canvas title and model assumptions.",
		"When asked what to choose on a canvas, use change.suggest: true. The person chooses Keep or Put back. Suggest values in records keyed by id.",
		"Call start(text) in a button's click handler, in the same turn as any change(). A later call from a timer or after a request can offer words for a refused edit. Ace shows the exact words for the person to send with Start.",
	].join("\n"));
	expect(tool?.parameters).toHaveProperty(
		"properties.change.properties.text.description",
		"Past-tense edit with new values. For suggestions, name each field and its proposed value.",
	);
	expect(tool?.parameters).toHaveProperty("properties.source.description", expect.stringContaining(
		"Use unique plain `data-part` names. Ace controls outside a named part default to `label`, `aria-label`, then child text. Give repeated controls distinct `data-part` names.",
	));
	expect(tool?.parameters).toHaveProperty(
		"properties.change.properties.part.description",
		"A `data-part` set by the canvas or an Ace control's own name outside a named part.",
	);
});

// Why: A stale write can lose a neighbour's work, and a missed undo can invent history.
test("concurrent changes keep both authors and only the last write to a field wins", async () => {
	const { watch, panel, change } = await open();
	await call(watch, "another", canvas);
	await Promise.all([
		change(OWNER, "raise", [{ path: ["state", "floor"], now: 24 }]),
		change("jo", "add", [{ path: ["state", "jobs", "a"], now: true }]),
	]);
	expect(await change("jo", "lower", [{ path: ["state", "floor"], now: 16 }])).toEqual({ recorded: true });
	expect(await change(OWNER, "undo", "raise")).toEqual({ recorded: false });
	const replay = await fixture.watch({ op: "watch", panels: true });
	expect(replay.of("panel")).toHaveLength(2);
	const current = replay.of("panel").find(event => event.panel.id === panel)!.panel;
	expect(current.state).toEqual({ jobs: { a: true }, floor: 16 });
	expect(current.changes).toHaveLength(3);
	expect(current.changes.filter(item => item.ops[0].path[1] === "floor")).toMatchObject([
		{ id: "raise", by: OWNER, ops: [{ path: ["state", "floor"], was: 12, now: 24 }] },
		{ id: "lower", by: "jo", ops: [{ path: ["state", "floor"], was: 24, now: 16 }] },
	]);
	await watch.until("panel", event => event.panel.changes.length === 3);
	expect(watch.of("panel").filter(event => event.panel.id !== panel)).toHaveLength(1);
	await replay.stop();
	await watch.stop();
});

// Why: A window that has not heard of a change would undo to the value from before it, losing that change.
test.each([OWNER, "jo"])("undo restores the floor and interface set by %s in another window", async other => {
	const { watch, change } = await open();
	const set = (floor: number) => [
		{ path: ["state", "floor"], now: floor },
		{ path: ["source"], now: `export default () => () => ${floor}` },
	];
	expect((await watch.until("panel")).panel.state.floor).toBe(12);
	await change(other, "first", set(32));
	await change(OWNER, "second", set(68));
	await change(OWNER, "undo", "second");
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 3);
	expect(panel.state.floor).toBe(32);
	expect(panel.source).toBe("export default () => () => 32");
	expect(panel.changes.map(({ id, by, undoes }) => [id, by, undoes])).toEqual([
		["first", other, undefined], ["second", OWNER, undefined], ["undo", OWNER, "second"],
	]);
	await change(OWNER, "redo", "undo");
	const { panel: redone } = await watch.until("panel", event => event.panel.changes.length === 4);
	expect(redone.state.floor).toBe(68);
	expect(redone.source).toBe("export default () => () => 68");
	await watch.stop();
});

test("undo keeps Jo's floor", async () => {
	const { watch, change } = await open();
	const path = ["state", "floor"];
	await change(OWNER, "raise", [{ path, now: 24 }]);
	await change("jo", "lower", [{ path, now: 16 }]);
	await change("jo", "back", [{ path, now: 24 }]);
	expect(await change(OWNER, "undo", "raise")).toEqual({ recorded: false });
	const replay = await fixture.watch({ op: "watch", panels: true });
	expect((await replay.until("panel")).panel.state.floor).toBe(24);
	await replay.stop();
	await watch.stop();
});

// Why: A change Jo took back must leave the previous floor available to undo.
test("undo restores the original floor after Jo undoes the intervening change", async () => {
	const { watch, change } = await open();
	const path = ["state", "floor"];
	await change(OWNER, "raise", [{ path, now: 24 }]);
	await change("jo", "lower", [{ path, now: 16 }]);
	await change("jo", "back", "lower");
	expect(await change(OWNER, "undo", "raise")).toEqual({ recorded: true });
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 4);
	expect(panel.state.floor).toBe(12);
	await watch.stop();
});

function limits(floor: number, cap?: number) {
	const ops = [{ path: ["state", "floor"], now: floor }];
	if (cap !== undefined) ops.push({ path: ["state", "cap"], now: cap });
	return ops;
}

test("the channel refuses Undo of Jo's edit but accepts going back", async () => {
	const { watch, change } = await open();
	await change("jo", "raise", limits(24));
	expect(await change(OWNER, "undo", "raise")).toEqual({ recorded: false });
	await change(OWNER, "back", limits(12));
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 2);
	expect(panel.changes.map(item => item.id)).toEqual(["raise", "back"]);
	expect(panel.state).toEqual(canvas.state);
	await watch.stop();
});

test("undo keeps Jo's floor when Jo undid only the caps", async () => {
	const { watch, change } = await open();
	await change(OWNER, "raise", limits(24));
	await change("jo", "low", limits(16, 40));
	await change("jo", "high", limits(24, 48));
	await change(OWNER, "higher", limits(32));
	await change("jo", "undo-high", "high");
	await change("jo", "undo-low", "low");
	await change(OWNER, "undo-higher", "higher");
	expect(await change(OWNER, "undo-raise", "raise")).toEqual({ recorded: false });
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 7);
	expect(panel.state).toEqual({ ...canvas.state, floor: 24 });
	await watch.stop();
});

test("Jo can undo the floor when only the cap was redone", async () => {
	const { watch, change } = await open();
	await change("jo", "raise", limits(24));
	await change(OWNER, "both", limits(16, 40));
	await change(OWNER, "undo-both", "both");
	await change("jo", "higher", limits(32));
	await change(OWNER, "redo", "undo-both");
	await change("jo", "undo-higher", "higher");
	expect(await change("jo", "undo-raise", "raise")).toEqual({ recorded: true });
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 7);
	expect(panel.state).toEqual({ ...canvas.state, cap: 40 });
	await watch.stop();
});

// A redo and a second undo can both refer to changes made before the other person pressed Undo.
test("Jo can redo after another person redoes and undoes the same field", async () => {
	const { watch, change } = await open();
	await change(OWNER, "raise", limits(24));
	await change(OWNER, "back", "raise");
	await change("jo", "higher", limits(32));
	await change("jo", "undo-higher", "higher");
	expect(await change(OWNER, "redo", "back")).toEqual({ recorded: true });
	expect(await change("jo", "blocked", "undo-higher")).toEqual({ recorded: false });
	await change(OWNER, "back-again", "raise");
	expect(await change("jo", "redo-higher", "undo-higher")).toEqual({ recorded: true });
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 7);
	expect(panel.state.floor).toBe(32);
	await watch.stop();
});

// Why: A second window can redo its missed undo if only the current value is checked.
test("a second window cannot redo its refused undo", async () => {
	const { watch, change } = await open();
	const path = ["state", "floor"];
	expect(await change(OWNER, "raise", [{ path, now: 24 }])).toEqual({ recorded: true });
	expect(await change(OWNER, "left", "raise")).toEqual({ recorded: true });
	expect(await change(OWNER, "right", "raise")).toEqual({ recorded: false });
	expect(await change(OWNER, "redo", "right")).toEqual({ recorded: false });
	const replay = await fixture.watch({ op: "watch", panels: true });
	const { panel } = await replay.until("panel");
	expect(panel.state.floor).toBe(12);
	expect(panel.changes.map(item => item.id)).toEqual(["raise", "left"]);
	await replay.stop();
	await watch.stop();
});

// Why: An undo that restored only a field must leave its parent available once Jo takes back the other edit.
test("undo removes the remaining job after a partial undo of its floor", async () => {
	const { watch, change } = await open();
	const path = ["state", "jobs", "a"];
	const job = { floor: 12, cap: 20 };
	await change(OWNER, "add", [{ path, now: job }, { path: [...path, "floor"], now: 24 }]);
	await change("jo", "raise", [{ path: [...path, "cap"], now: 30 }]);
	await change(OWNER, "undo-floor", "add");
	const partial = await watch.until("panel", event => event.panel.changes.length === 3);
	expect(partial.panel.state.jobs).toEqual({ a: { floor: 12, cap: 30 } });
	await change("jo", "undo-cap", "raise");
	const restored = await watch.until("panel", event => event.panel.changes.length === 4);
	expect(restored.panel.state.jobs).toEqual({ a: job });
	expect(await change(OWNER, "remove", "add")).toEqual({ recorded: true });
	const removed = await watch.until("panel", event => event.panel.changes.length === 5);
	expect(removed.panel.state).toEqual(canvas.state);
	await watch.stop();
});

// Removing the last job also removes its group. Jo’s new job keeps the group alive until Jo takes it back.
test("Redo finishes removing the empty group after Jo takes back the last job", async () => {
	const { watch, change } = await open();
	const jobs = ["state", "jobs"];
	const first = [...jobs, "a"];
	await change(OWNER, "add", [{ path: first, now: 12 }]);
	await change(OWNER, "remove", [{ path: first }, { path: jobs }]);
	await change(OWNER, "keep", "remove");
	await change("jo", "second", [{ path: [...jobs, "b"], now: 60 }]);
	await change(OWNER, "partial", "keep");
	const partial = await watch.until("panel", event => event.panel.changes.length === 5);
	expect(partial.panel.state.jobs).toEqual({ b: 60 });
	await change("jo", "back", "second");
	expect(await change(OWNER, "finish", "keep")).toEqual({ recorded: true });
	const finished = await watch.until("panel", event => event.panel.changes.length === 7);
	expect(finished.panel.state).not.toHaveProperty("jobs");
	await watch.stop();
});

// An edit to one field can block a record replacement without blocking another field in the same change.
test.each(["undo", "redo"])("%s can finish a record edit after Jo releases one field", async direction => {
	const { watch, change } = await open();
	const path = ["state", "jobs", "a"];
	const original = { floor: 12, cap: 16 };
	const raised = { floor: 24, cap: 40 };
	const redo = direction === "redo";
	const from = redo ? original : raised;
	const to = redo ? raised : original;
	await change(OWNER, "add", [{ path, now: original }]);
	await change(OWNER, "raise", [{ path: [...path, "floor"], now: 24 }, { path, now: raised }]);
	if (redo) await change(OWNER, "undo", "raise");
	const target = redo ? "undo" : "raise";
	await change("jo", "cap", [{ path: [...path, "cap"], now: 60 }]);
	expect(await change(OWNER, "partial", target)).toEqual({ recorded: true });
	const jobs = async (id: string) => (await watch.until("panel", event => event.panel.changes.at(-1)?.id === id)).panel.state.jobs;
	expect(await jobs("partial")).toEqual({ a: { floor: to.floor, cap: 60 } });
	await change("jo", "release", "cap");
	expect(await jobs("release")).toEqual({ a: { floor: to.floor, cap: from.cap } });
	expect(await change(OWNER, "finish", target)).toEqual({ recorded: true });
	expect(await jobs("finish")).toEqual({ a: to });
	await watch.stop();
});

// Why: A later field edit must not rewrite the saved item that a conditional undo compares.
test("undoing a field edit and then the addition restores the first state", async () => {
	const { watch, change } = await open();
	const path = ["state", "jobs", "a"];
	const start = [...path, "start"];
	await change(OWNER, "add", [{ path, now: { start: 0, name: "Build" }, if: {} }]);
	await change("jo", "move", [{ path: start, now: 4 }]);
	await change("jo", "back", "move");
	await change(OWNER, "remove", "add");
	const { panel } = await watch.until("panel", event => event.panel.changes.length === 4);
	expect(panel.state).toEqual(canvas.state);
	expect(panel.changes.slice(2).map(item => item.undoes)).toEqual(["move", "add"]);
	expect(panel.changes[0].ops).toStrictEqual([{ path, now: { start: 0, name: "Build" } }]);
	await watch.stop();
});

test("rejecting invalid canvas source leaves live updates and replay readable", async () => {
	const { watch, change } = await open();
	const path = ["source"];
	for (const op of [{ path }, { path, now: null }, { path, now: {} }]) {
		await expect(change(OWNER, "invalid", [...limits(48), op])).rejects.toThrow("Canvas source must be text");
	}
	const source = "export default () => () => 'ready'";
	await change(OWNER, "edit", [
		{ path, now: source },
		{ path: ["state", "jobs"] },
		{ path: ["state", "label"], now: null },
	]);
	const replay = await fixture.watch({ op: "watch", panels: true });
	for (const stream of [watch, replay]) {
		const event = await stream.until("panel", item => item.panel.changes.length > 0);
		expect(event.panel.source).toBe(source);
		expect(event.panel.state).toEqual({ floor: 12, label: null });
		expect(parseFrame(JSON.stringify({ id: 1, event }))).toEqual({ id: 1, event });
		await stream.stop();
	}
});

// Why: Local previews must keep untouched branches and see earlier operations without editing the shared state.
test("paths step only through objects and compare whole lists", () => {
	const state = { jobs: { a: [1, null] }, other: {} };
	const path = ["state", "jobs", "a"];
	const panel = { source: canvas.source, state };
	const result = applyOps(panel, [
		{ path: ["source"], now: "replacement", if: { value: "stale" } },
		{ path, now: null, if: { value: [1, null] } },
		{ path, if: { value: null } },
		{ path: [...path, "start"], now: 1, if: {} },
	]);
	expect(result.ops).toStrictEqual([{ path, was: [1, null], now: null }, { path, was: null }]);
	expect(result.source).toBe(canvas.source);
	expect(result.state.other).toBe(state.other);
	expect(result.state.jobs).toEqual({});
	expect(state.jobs.a).toEqual([1, null]);
	for (const bad of [[], ["state"], ["floor"], ["source", "key"], [...path, "0"], ["state", "missing", "key"]]) {
		expect(() => applyOps(panel, [{ path: bad, now: 2 }])).toThrow(JSON.stringify(bad));
	}
});

// Why: Replacing the interface can reset people's values or lose the agent's attribution and pointer.
test("live_canvas changes a value, replaces the source and reads the shared state", async () => {
	const { watch, panel: id, change: undo } = await open();
	const first = (await watch.until("panel")).panel;
	const by = `agent@${first.chat}`;
	expect(first).toMatchObject({ ...canvas, id, call: "create", made: { by }, changes: [] });
	const change = { text: "Raised the floor", ops: [{ path: ["floor"], now: 24 }], part: "floor" };
	const current = { id, title: canvas.title, state: { jobs: {}, floor: 24 } };
	const source = "export default () => ({ state }) => state.floor";
	expect(await toolResult(watch, "unknown", { id: "missing" })).toMatchObject({ error: true, text: "Unknown canvas in this channel." });
	const refused = await toolResult(watch, "refused", { id, version: id, source });
	expect(refused).toMatchObject({ error: true, text: "Say what you changed in change.text when you replace the interface." });
	expect(await call(watch, "unchanged", { id })).toEqual({ id, version: id, ...canvas, changes: [] });
	const replaced = await call(watch, "replace", { id, version: id, source, change });
	expect(watch.of("panel-pointer")).toEqual([{ kind: "panel-pointer", panel: id, chat: first.chat, author: by, window: by, part: "floor" }]);
	expect(await call(watch, "read", { id })).toEqual({ ...replaced, source, changes: [change.text] });
	const { panel } = await watch.until("panel", event => event.panel.source === source);
	expect(panel.changes).toMatchObject([
		{ by, text: change.text, ops: [
			{ path: ["state", "floor"], was: 12, now: 24 },
			{ path: ["source"], was: canvas.source, now: source },
		] },
	]);
	const [replacement] = panel.changes;
	expect(replaced).toEqual({ ...current, version: replacement.id });
	expect(await undo(OWNER, "undo", replacement.id)).toEqual({ recorded: true });
	expect(await call(watch, "restored", { id })).toEqual({ id, version: "undo", ...canvas, changes: [change.text, "undo"] });
	expect(await call(watch, "raise", { id, change })).toEqual(current);
	const updated = await call(watch, "interface", { id, version: "undo", source, change: { text: "Showed the floor", part: "floor" } });
	expect(watch.of("panel-pointer")).toHaveLength(3);
	expect(await call(watch, "updated", { id })).toEqual({ ...current, version: updated.version, source, changes: [change.text, "undo", "Showed the floor"] });
	await watch.stop();
});

const stale = "The interface has changed since the version you started from, so nothing was recorded; make your change to the current one below and send it with its version.";

// Why: Rewriting from memory after an undo can silently bring back an interface someone removed.
test("live_canvas skips the whole stale change and accepts an edit of the returned version", async () => {
	const { watch, panel: id, change: undo } = await open();
	const added = await call(watch, "add", { id, version: id, source: "export default () => () => 'Add'", change: { text: "Added a label" } });
	await undo(OWNER, "undo", added.version, "Undid “Added a label”");
	const state = { ...canvas.state, floor: 18 };
	const raised = await call(watch, "raise", { id, change: { text: "Raised the floor", ops: [{ path: ["floor"], now: 18 }] } });
	expect(raised).toEqual({ id, title: canvas.title, state });
	const edit = {
		id, source: "export default () => () => 'Queue'",
		change: { text: "Named the queue and raised the floor", ops: [{ path: ["floor"], now: 24 }], part: "floor" },
	};
	const outdated = await toolResult(watch, "stale", { ...edit, version: added.version });
	expect(outdated.error).toBe(false);
	const [message, json] = outdated.text.split("\n");
	expect(message).toBe(stale);
	const current = JSON.parse(json!);
	expect(current).toEqual({ id, version: "undo", ...canvas, state, changes: ["Added a label", "Undid “Added a label”"] });
	expect(await call(watch, "read", { id })).toEqual(current);
	expect(watch.of("panel-pointer")).toHaveLength(0);
	const retried = await call(watch, "retry", { ...edit, version: current.version });
	const { panel } = await watch.until("panel", event => event.panel.source === edit.source);
	expect(panel.changes.map(change => change.id)).toEqual([added.version, "undo", expect.any(String), retried.version]);
	expect(panel.state.floor).toBe(24);
	await watch.stop();
});

// Why: Without a version the tool cannot tell which interface the agent edited.
test("live_canvas returns the current interface when a rewrite omits its version", async () => {
	const { watch, panel: id, change } = await open();
	const result = await toolResult(watch, "missing", { id, source: "replacement", change: { text: "Replaced the interface" } });
	expect(result.error).toBe(false);
	const [message, json] = result.text.split("\n");
	expect(message).toBe(stale);
	expect(JSON.parse(json!)).toEqual({ id, version: id, ...canvas, changes: [] });
	const words = Array.from({ length: 11 }, (_, i) => `Showed “${i}”`);
	for (const [i, text] of words.entries()) {
		await change(OWNER, `edit-${i}`, [{ path: ["source"], now: `export default () => () => ${i}` }], text);
	}
	await change(OWNER, "raise", [{ path: ["state", "floor"], now: 24 }]);
	const current = await call(watch, "read", { id });
	expect(current).toMatchObject({ version: "edit-10", changes: words.slice(1) });
	const outdated = await toolResult(watch, "stale", { id, version: id, source: "replacement", change: { text: "Replaced the interface" } });
	expect(outdated.error).toBe(false);
	expect(JSON.parse(outdated.text.split("\n")[1]!)).toEqual(current);
	await watch.stop();
});

// Why: Sharing the send loop can leak typing across chats or replay a pointer as stored state.
test("pointers cross chats only for canvas watchers and typing stays in its own chat", async () => {
	const { watch, panel } = await open();
	const first = (await watch.until("panel")).panel;
	const { chat } = await fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	const other = await fixture.watch({ op: "watch", chat, panels: true, typing: true });
	const own = await fixture.watch({ op: "watch", typing: true });
	const point = { author: OWNER, window: "left", panel };
	await fixture.request({ op: "panel-pointer", ...point, part: "floor" });
	await fixture.request({ op: "panel-pointer", ...point });
	await fixture.request({ op: "typing", author: OWNER });
	expect(other.of("panel-pointer")).toEqual([
		{ kind: "panel-pointer", chat, ...point, part: "floor" }, { kind: "panel-pointer", chat, ...point },
	]);
	expect(own.of("panel-pointer")).toEqual([]);
	expect(own.of("panel")).toEqual([]);
	expect(own.of("typing")).toEqual([{ kind: "typing", chat: first.chat, author: OWNER }]);
	expect(other.of("typing")).toEqual([]);
	expect(watch.of("typing")).toEqual([]);
	const replay = await fixture.watch({ op: "watch", chat, panels: true });
	expect(replay.of("panel")).toStrictEqual([{ kind: "panel", chat, panel: first }]);
	expect(replay.of("panel-pointer")).toEqual([]);
	await Promise.all([watch.stop(), other.stop(), own.stop(), replay.stop()]);
});
