import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, GenerationTask, type Harness, hook, InboxDoc, LiveDoc, MemoryStorage, ROOT_CONVERSATION_ID, StorageRejected, type StorageWrite } from "@earendil-works/pi-durable";
import { git } from "../../../apps/neuve-host/src/projects";
import { Channel, type Options } from "../src/channel";
import { EventSchema } from "../src/frame";
import { parseRequest } from "../src/parse";
import { ChatModesDoc } from "../src/plan-mode";
import type { ChannelInfo, ChannelPermissions, ChatMode, Event, Plan, Request, RunEnd } from "../src/protocol";
import { faux, Fixture, isolateClaudeConfig, MODEL, OWNER, scratch, scratchEnv, until, type Watch } from "./helpers";

// Both composers send through this parser before admission.
test("an ask carries only a recognized chat mode through the parser", () => {
	for (const mode of ["plan", "ace"] satisfies ChatMode[]) {
		expect(parseRequest({ op: "ask", text: "Draft a plan", mode }, "member")).toEqual({
			op: "ask", author: "member", text: "Draft a plan", mode,
		});
	}
	expect(() => parseRequest({ op: "ask", text: "Draft a plan", mode: "write" }, "member")).toThrow("at mode");
});

const planFiles: NonNullable<Options["planFiles"]> = { stage: async () => {}, read: async (_file, _hash, bytes) => bytes };
const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
isolateClaudeConfig();

async function memoryChannel(options: Partial<Options> = {}) {
	const root = await scratch();
	roots.push(root);
	const project = join(root, "checkout");
	await mkdir(project);
	const fake = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }, { id: "alternate" }], tokensPerSecond: 500 });
	const models = createModels();
	models.setProvider(fake.provider);
	const captions = faux().models;
	const channel = await Channel.open({
		id: "plan", name: "Plan", owner: OWNER, project, models,
		storage: new MemoryStorage(), model: MODEL, env: cwd => scratchEnv(cwd, root),
		directory: { self: { id: "plan", name: "Plan" }, list: async () => [], deliver: async () => {} },
		log: () => {},
		...options,
		// Captions and recaps use the available model, so give them their own responses.
		extension: { extensions: [], ...options.extension, nonTurnModels: () => captions },
	});
	const request = (input: Request) => channel.handle(input, () => {});
	const ask = (fields: Pick<Extract<Request, { op: "ask" }>, "chat" | "mode" | "model" | "requestId"> = {}) =>
		request({ op: "ask", author: OWNER, text: "Inspect the repo", ...fields });
	const wait = async (receipt: unknown) => {
		if (!receipt || typeof receipt !== "object" || !("submission" in receipt) || typeof receipt.submission !== "number") {
			throw new Error("No submission was admitted");
		}
		return request({ op: "wait", submission: receipt.submission });
	};
	return { channel, fake, request, ask, wait };
}

// Listing the writer alone lets a planning agent deliver its plan as an ordinary reply.
test("only planning requests tell the agent to deliver a plan or revision with one standalone call", async () => {
	const run = await memoryChannel({ planFiles });
	const prompts: string[] = [];
	const tools: string[][] = [];
	try {
		for (const mode of ["plan", "ace"] satisfies ChatMode[]) {
			run.fake.appendResponses([request => {
				prompts.push(getCurrentSystemPrompt(request.messages));
				tools.push(getCurrentTools(request.messages).map(tool => tool.name));
				return fauxAssistantMessage("Ready");
			}]);
			expect(await run.wait(await run.ask({ mode }))).toBe("done");
		}
		const instruction = "When ready, deliver the full plan or revision in one `plan_write` call on its own. That ends the turn.";
		expect(prompts[0]).toContain(instruction);
		expect(prompts[1]).not.toContain(instruction);
		expect(tools[0]).toContain("plan_write");
		expect(tools[0]).not.toContain("plan_enter");
		expect(tools[1]).not.toContain("plan_write");
		expect(tools[1]).toContain("plan_enter");
		expect(prompts[1]).not.toContain("Plans for the person to approve are written in Plan mode");
	} finally {
		await run.channel.close();
	}
});

// The Codex bridge reads this exact symbol on the model request. Hooks may copy the messages.
test("the channel sends the Codex planning marker after request hooks", async () => {
	let dropDecision = false;
	const run = await memoryChannel({
		extension: {
			extensions: [defineExtension({
				name: "copy-request-messages",
				hooks: [hook(GenerationTask, {
					beforeRequest: ({ messages }) => ({
						messages: structuredClone(dropDecision ? messages.slice(0, -1) : messages),
					}),
				})],
			})],
		},
	});
	try {
		const markers: boolean[] = [];
		for (const mode of ["ace", "plan", "ace"] satisfies ChatMode[]) {
			run.fake.appendResponses([request => {
				markers.push(request.messages.some(message =>
					message.role === "system" && Reflect.get(message, Symbol.for("neuve.chat.plan-request")) === true));
				return fauxAssistantMessage("Ready");
			}]);
			expect(await run.wait(await run.ask({ mode }))).toBe("done");
		}
		expect(markers).toEqual([false, true, false]);
		dropDecision = true;
		run.fake.appendResponses([fauxAssistantMessage("The model should not be called")]);
		expect(await run.wait(await run.ask({ mode: "plan" }))).toBe("unanswered");
		expect(run.fake.state.callCount).toBe(3);
	} finally {
		await run.channel.close();
	}
});

// Reject the batch containing the submission. A mode change committed apart from it would survive
// the refusal.
test("a rejected submission keeps the chat mode and lets the same request retry", async () => {
	class RefusingStorage extends MemoryStorage {
		refuse = true;
		override commit(writes: readonly StorageWrite[], context: Context) {
			if (this.refuse && writes.some(write => write.type === "submission")) {
				throw new StorageRejected("Fixture rejected submission");
			}
			return super.commit(writes, context);
		}
	}
	const storage = new RefusingStorage();
	const run = await memoryChannel({ storage });
	try {
		const ask = { mode: "plan" as const, requestId: "mode-change", model: { ...MODEL, modelId: "alternate" } };
		await expect(run.ask(ask)).rejects.toThrow("Fixture rejected submission");
		expect((await run.channel.info()).chats[0]).toMatchObject({ mode: "ace", busy: false, model: MODEL });
		storage.refuse = false;
		run.fake.appendResponses([fauxAssistantMessage("Ready")]);
		expect(await run.wait(await run.ask(ask))).toBe("done");
		expect((await run.channel.info()).chats[0]).toMatchObject({ mode: "plan", model: ask.model });
	} finally {
		await run.channel.close();
	}
});

test("file policy waits for a refused mode change to roll back", async () => {
	let harness: Harness | undefined;
	const access = Promise.withResolvers<(context: Context) => Promise<boolean>>();
	const paused = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const run = await memoryChannel({
		feed: async value => { harness = value; return { close: async () => {}, pending: () => false }; },
		planFileAccess: (env, planning) => { access.resolve(planning); return env; },
	});
	try {
		run.fake.appendResponses([fauxAssistantMessage("Planning")]);
		expect(await run.wait(await run.ask({ mode: "plan" }))).toBe("done");
		const conversation = await harness?.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		if (!harness || !conversation) throw new Error("Missing fixture conversation");
		const readMode = await access.promise;
		const selectConversation = spyOn(harness, "conversation").mockResolvedValue(conversation);
		const submit = spyOn(conversation, "submit").mockImplementation(async () => {
			paused.resolve();
			await release.promise;
			throw new StorageRejected("Fixture refused the ask");
		});
		try {
			const refused = run.ask({ mode: "ace" }).catch((error: unknown) => error);
			await paused.promise;
			const policy = readMode(BACKGROUND_CONTEXT);
			// This transaction runs after the policy read's first lookup and before admission settles.
			const staged = await harness.commit(async tx =>
				(await tx.doc(ChatModesDoc)).chats[ROOT_CONVERSATION_ID], BACKGROUND_CONTEXT);
			expect(staged).toBe("ace");
			expect(await Promise.race([policy, Promise.resolve("waiting")])).toBe("waiting");
			release.resolve();
			expect(await refused).toMatchObject({ message: "Fixture refused the ask" });
			expect(await policy).toBe(true);
		} finally {
			release.resolve();
			submit.mockRestore();
			selectConversation.mockRestore();
		}
	} finally {
		await run.channel.close();
	}
});

// Pi may keep a queued passive write when an earlier run aborts. It still belongs before the ask.
test("a mode-changing ask admits previously queued work in order", async () => {
	let harness: Harness | undefined;
	const run = await memoryChannel({
		feed: async value => { harness = value; return { close: async () => {}, pending: () => false }; },
	});
	try {
		if (!harness) throw new Error("Missing fixture harness");
		const chat = ROOT_CONVERSATION_ID;
		await harness.commit(async tx => {
			const inbox = await tx.doc(InboxDoc, chat);
			const olderInput = await tx.createSubmission({ conversationId: chat, type: "input", status: "queued" });
			inbox.items.push({ id: olderInput.id, mode: "followUp", content: "Earlier input" });
			const passive = await tx.createSubmission({ conversationId: chat, type: "write", status: "queued" });
			inbox.items.push({
				id: passive.id, mode: "write",
				entry: { kind: "fixture.write", model: [{ role: "user", content: "Passive write", timestamp: 1 }] },
			});
		}, BACKGROUND_CONTEXT);
		let inputs: unknown[] = [];
		run.fake.appendResponses([request => {
			inputs = request.messages.flatMap(message => message.role === "user" ? [message.content] : []);
			return fauxAssistantMessage("Ready");
		}]);
		expect(await run.wait(await run.ask({ mode: "plan" }))).toBe("done");
		expect(inputs).toEqual(["Passive write", "Earlier input", "owner: Inspect the repo"]);
	} finally {
		await run.channel.close();
	}
});

// A child can receive its own message after the parent run that created it is over.
test("a busy child blocks an idle parent's mode change", async () => {
	const run = await memoryChannel();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	try {
		run.fake.appendResponses([
			fauxAssistantMessage(fauxToolCall("subagent", { task: "Read the repo" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Child ready"), fauxAssistantMessage("Parent ready"),
		]);
		expect(await run.wait(await run.ask())).toBe("done");
		const child = (await run.channel.info()).chats.find(chat => chat.parent === ROOT_CONVERSATION_ID);
		if (!child) throw new Error("No child chat was created");
		run.fake.appendResponses([async () => {
			started.resolve();
			await finish.promise;
			return fauxAssistantMessage("Child finished");
		}]);
		const receipt = await run.ask({ chat: child.id });
		await started.promise;
		const parent = (await run.channel.info()).chats.find(chat => chat.id === ROOT_CONVERSATION_ID);
		expect(parent).toMatchObject({ busy: false, mode: "ace" });
		await expect(run.ask({ mode: "plan" })).rejects.toThrow("a chat it started is busy");
		expect((await run.channel.info()).chats.find(chat => chat.id === ROOT_CONVERSATION_ID)?.mode).toBe("ace");
		finish.resolve();
		expect(await run.wait(receipt)).toBe("done");
	} finally {
		finish.resolve();
		await run.channel.close();
	}
});

// Wait for pi's persisted partial, then stop before it can write a final reply.
test("a stopped partial reply keeps the mode it ran in", async () => {
	let harness: Harness | undefined;
	const run = await memoryChannel({
		feed: async value => { harness = value; return { close: async () => {}, pending: () => false }; },
	});
	try {
		const events: Event[] = [];
		await run.channel.handle({ op: "watch" }, event => events.push(event));
		run.fake.appendResponses([fauxAssistantMessage("Draft ".repeat(2_000))]);
		const receipt = await run.ask({ mode: "plan" });
		await until(async () => (await harness?.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT))?.generation?.message);
		await run.request({ op: "stop", author: OWNER });
		expect(await run.wait(receipt)).toBe("unanswered");
		const reply = await until(() => events.find(event => event.kind === "reply" && event.stopped));
		expect(EventSchema.parse(reply)).toMatchObject({ mode: "plan", stopped: true });

		run.fake.appendResponses([fauxAssistantMessage("Ready")]);
		expect(await run.wait(await run.ask({ mode: "ace" }))).toBe("done");
		const replay: Event[] = [];
		await run.channel.handle({ op: "watch" }, event => replay.push(event));
		expect(replay.find(event => event.kind === "reply" && event.stopped)).toMatchObject({ mode: "plan" });
	} finally {
		await run.channel.close();
	}
});

const question = (id: string) => fauxAssistantMessage(fauxToolCall("question", {
	questions: [{
		header: "Approach", question: "Which approach?",
		options: [{ label: "Small", description: "" }, { label: "Large", description: "" }],
		multiple: false,
	}],
}, { id }), { stopReason: "toolUse" });

const enterPlan = () => fauxAssistantMessage(fauxToolCall("plan_enter", {}, { id: "enter-plan" }), { stopReason: "toolUse" });

async function waitForPlanQuestion(watch: Watch, runs: RunEnd[]) {
	await watch.until("tool", event => event.call === "enter-plan");
	expect(await until(() => runs.some(run => run.outcome === "question") ? "waiting"
		: watch.of("result").some(event => event.call === "enter-plan") ? "finished" : undefined)).toBe("waiting");
}

test.each(["live", "replayed", "published"] as const)("Plan mode entry keeps the person's credit when %s", async delivery => {
	const runs: RunEnd[] = [];
	const fixture = await Fixture.create({
		onRun: run => runs.push(run),
		planFiles,
	});
	const watch = await fixture.watch();
	const text = "Make a plan";
	const note = "Plan mode is on.";
	try {
		fixture.script(
			enterPlan(),
			fauxAssistantMessage("Planning now"),
		);
		await fixture.request({ op: "ask", author: OWNER, text });
		await waitForPlanQuestion(watch, runs);
		await fixture.request({ op: "answer", author: OWNER, call: "enter-plan", answers: [{ choices: [0] }] });
		await watch.until("reply", event => event.text === "Planning now");
		if (delivery === "published") {
			const done = await until(() => {
				const completed = runs.filter(run => run.outcome === "done");
				return completed.length === 2 && completed[1];
			}, 15_000, "both completed runs");
			expect(done).toMatchObject({ author: OWNER, outcome: "done" });
			expect(done.system).toBeUndefined();
			return;
		}
		let transcript = watch;
		if (delivery === "replayed") {
			await watch.stop();
			await fixture.restart();
			transcript = await fixture.watch();
		}
		try {
			const human = await transcript.until("message", event => event.text === text);
			expect(EventSchema.parse(human)).toMatchObject({ author: OWNER });
			expect(human.system).toBeUndefined();
			const entry = await transcript.until("message", event => event.text.includes(note));
			expect(EventSchema.parse(entry)).toMatchObject({ system: { kind: "neuve:plan:entered" } });
		} finally {
			if (transcript !== watch) await transcript.stop();
		}
	} finally {
		await watch.stop();
		await fixture.dispose();
	}
});

test("reopening retries a Plan mode input whose submission was interrupted", async () => {
	let interrupt = false;
	let preparations = 0;
	const runs: RunEnd[] = [];
	const interruption = "Interrupted before submitting the Plan mode input";
	const fixture = await Fixture.create({
		planFiles,
		onRun: run => runs.push(run),
		prepareModels: async () => {
			preparations++;
			if (interrupt) throw new Error(interruption);
		},
	});
	try {
		const question = await fixture.watch();
		fixture.script(enterPlan());
		await fixture.request({ op: "ask", author: OWNER, text: "Make a plan" });
		await waitForPlanQuestion(question, runs);
		interrupt = true;
		await fixture.request({ op: "answer", author: OWNER, call: "enter-plan", answers: [{ choices: [0] }] });
		await until(() => fixture.log.find(entry => entry.event === "plan.mode.reconcile"), 15_000, "the interrupted input");
		await question.stop();
		const restartLog = fixture.log.length;
		await fixture.restart();
		expect(await fixture.request<ChannelInfo>({ op: "info" })).toMatchObject({ chats: [{ mode: "plan", busy: false }] });
		const failure = await until(() => fixture.log.slice(restartLog).find(entry => entry.event === "plan.mode.reconcile"));
		expect(failure).toMatchObject({ level: "error", fields: { error: interruption } });

		interrupt = false;
		fixture.script(fauxAssistantMessage("Planning after reopening"));
		const beforeAdministration = preparations;
		fixture.options.resume = false;
		await fixture.restart();
		expect(await fixture.request<ChannelInfo>({ op: "info" })).toMatchObject({ chats: [{ mode: "plan", busy: false }] });
		await fixture.channel.close();
		expect(preparations).toBe(beforeAdministration);
		expect(fixture.faux.state.callCount).toBe(1);

		fixture.options.resume = true;
		await fixture.restart();
		const watch = await fixture.watch();
		await watch.until("reply", event => event.text === "Planning after reopening", 2_000);
		await watch.stop();
		await fixture.restart();
		const replay = await fixture.watch();
		expect(replay.of("message").filter(event => event.text.startsWith("[Neuve system note]"))).toEqual([
			expect.objectContaining({ system: { kind: "neuve:plan:entered" } }),
		]);
		expect(fixture.faux.state.callCount).toBe(2);
		await replay.stop();
	} finally {
		await fixture.dispose();
	}
});

test("a waiting Plan mode question can be answered after reopening", async () => {
	const runs: RunEnd[] = [];
	const fixture = await Fixture.create({ planFiles, onRun: run => runs.push(run) });
	try {
		const watch = await fixture.watch();
		fixture.script(enterPlan(), fauxAssistantMessage("Planning after the answer."));
		await fixture.request({ op: "ask", author: OWNER, text: "Make a plan" });
		await waitForPlanQuestion(watch, runs);
		await watch.stop();
		await fixture.restart();

		const replay = await fixture.watch();
		await fixture.request({ op: "answer", author: OWNER, call: "enter-plan", answers: [{ choices: [0] }] });
		expect(await replay.until("reply", event => event.text === "Planning after the answer.")).toMatchObject({ mode: "plan" });
		expect(replay.of("tool").filter(event => event.name === "plan_enter")).toHaveLength(1);
		await replay.stop();
	} finally {
		await fixture.dispose();
	}
});

test.each(["Yes", "No", "skip", "message"] as const)("Plan mode follows the person's response of %s", async response => {
	const runs: RunEnd[] = [];
	let harness: Harness | undefined;
	const fixture = await Fixture.create({
		planFiles,
		onRun: run => runs.push(run),
		feed: async value => { harness = value; return { close: async () => {}, pending: () => false }; },
	});
	const watch = await fixture.watch({ op: "watch", plans: true });
	const text = "Make a plan to add a settings shortcut";
	try {
		fixture.script(enterPlan(), request => {
			if (response !== "Yes") return fauxAssistantMessage("Continuing in this chat.");
			expect(request.messages.findLast(message => message.role === "user")?.content).toContain("Plan mode is on");
			const tools = getCurrentTools(request.messages).map(tool => tool.name);
			expect(tools).toContain("plan_write");
			expect(tools).not.toContain("plan_enter");
			return fauxAssistantMessage(fauxToolCall("plan_write", { text: "# Settings shortcut" }, { id: "write-plan" }), { stopReason: "toolUse" });
		});
		const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text });
		await waitForPlanQuestion(watch, runs);
		expect((await fixture.channel.info()).chats[0]).toMatchObject({ mode: "ace", busy: true });

		const target = { author: OWNER, call: "enter-plan" };
		if (response === "Yes") {
			const refusal = "Choose Yes or No for Plan mode.";
			await expect(fixture.request({ op: "answer", author: OWNER, text: "Yes, plan it" })).rejects.toThrow(refusal);
			await expect(fixture.request({ op: "answer", ...target, answers: [{ custom: "No, fix the flag instead" }] })).rejects.toThrow(refusal);
			// Only a person answers the Plan mode card; an agent's Yes is refused.
			await expect(fixture.request({ op: "answer", ...target, author: "agent@other", answers: [{ choices: [0] }] })).rejects.toThrow("Only a person");
		}
		if (response === "message") await fixture.request({ op: "ask", author: OWNER, text: "Keep going here." });
		else if (response === "skip") await fixture.request({ op: "skip", ...target });
		else await fixture.request({ op: "answer", ...target, answers: [{ choices: [response === "Yes" ? 0 : 1] }] });

		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		if (response === "Yes") {
			expect(await watch.until("result", event => event.call === "enter-plan")).toMatchObject({ error: false });
			expect(await watch.until("agent", event => event.mode === "plan")).toMatchObject({ chat: ROOT_CONVERSATION_ID });
			const { plans } = await watch.until("plans", event => event.plans.length > 0);
			expect(plans[0]).toMatchObject({ call: "write-plan", title: "Settings shortcut", state: "draft" });
			await until(async () => (await fixture.channel.info()).chats[0]?.busy === false);
			expect((await fixture.channel.info()).chats[0]).toMatchObject({ mode: "plan", busy: false });
			expect(watch.of("message").filter(event => event.text === text)).toHaveLength(1);
			expect(fixture.log.filter(entry => entry.event === "plan.mode.entered")).toEqual([{
				level: "info", event: "plan.mode.entered",
				fields: { channel: "one", chat: ROOT_CONVERSATION_ID, previousChatMode: "ace", chatMode: "plan" },
			}]);
		} else {
			expect(await watch.until("reply", event => event.text === "Continuing in this chat.")).toMatchObject({ mode: "ace" });
			expect(await watch.until("result", event => event.call === "enter-plan")).toMatchObject({
				error: false, text: "The person kept this chat as it is.",
			});
			expect((await fixture.channel.info()).chats[0]).toMatchObject({ mode: "ace", busy: false });
			if (!harness) throw new Error("Missing fixture harness");
			const modes = await harness.snapshot(ChatModesDoc, BACKGROUND_CONTEXT);
			expect(modes?.pendingEntries?.[ROOT_CONVERSATION_ID]).toBeUndefined();
		}
	} finally {
		await watch.stop();
		await fixture.dispose();
	}
});

test("a child chat is offered tools without the Plan mode switch", async () => {
	const run = await memoryChannel({ planFiles });
	let tools: string[] = [];
	let refusal: unknown;
	try {
		run.fake.appendResponses([
			fauxAssistantMessage(fauxToolCall("subagent", { task: "Read the repo" }), { stopReason: "toolUse" }),
			request => {
				tools = getCurrentTools(request.messages).map(tool => tool.name);
				// A child's model that calls the switch anyway is refused by the tool itself.
				return fauxAssistantMessage(fauxToolCall("plan_enter", {}), { stopReason: "toolUse" });
			},
			request => {
				refusal = request.messages.findLast(message => message.role === "toolResult");
				return fauxAssistantMessage("Child ready");
			},
			fauxAssistantMessage("Parent ready"),
		]);
		expect(await run.wait(await run.ask())).toBe("done");
		expect((await run.channel.info()).chats.find(chat => chat.parent === ROOT_CONVERSATION_ID)?.mode).toBe("ace");
		expect(tools.filter(name => name === "read" || name === "plan_enter")).toEqual(["read"]);
		expect(refusal).toMatchObject({ isError: true, content: [{ text: "Plan mode can only be offered in the person's own chat." }] });
	} finally {
		await run.channel.close();
	}
});

test("a build agent's chat is offered questions without the Plan mode switch", async () => {
	const fixture: Fixture = await Fixture.create({
		planFiles,
		build: {
			share: (_key, run) => run(),
			git,
			worktree: async () => ({ ...fixture.lane, branch: fixture.lane.name }),
		},
	});
	const watch = await fixture.watch({ op: "watch", plans: true, builds: true });
	let tools: string[] = [];
	try {
		fixture.script(
			fauxAssistantMessage(fauxToolCall("plan_write", { text: "# Settings shortcut" }), { stopReason: "toolUse" }),
			request => {
				tools = getCurrentTools(request.messages).map(tool => tool.name);
				return fauxAssistantMessage("Implemented.");
			},
		);
		const { submission } = await fixture.request<{ submission: number }>({
			op: "ask", author: OWNER, mode: "plan", text: "Make a plan",
		});
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		const { plans: [plan] } = await watch.until("plans", event => event.plans.length > 0);
		if (!plan) throw new Error("No plan was drafted");
		await fixture.request<Plan>({ op: "plan-approve", author: OWNER, plan: plan.id, hash: plan.hash });
		const event = await watch.until("builds", event => event.builds[0]?.agents[0]?.state === "done");
		const agent = event.builds[0]?.agents[0];
		expect(agent?.role).toBe("implementer");
		expect((await fixture.channel.info()).chats.find(chat => chat.id === agent?.chat)?.parent).toBeUndefined();
		expect(tools.filter(name => name === "question" || name === "plan_enter")).toEqual(["question"]);
	} finally {
		await watch.stop();
		await fixture.dispose();
	}
});

// A question keeps the actual pi run busy while a person's second message crosses the same ingress.
test.each([OWNER, "teammate"])("%s can keep, but cannot switch, a busy chat's mode", async (author) => {
	const fixture = await Fixture.create();
	try {
		if (author !== OWNER) await fixture.request({ op: "share", author: OWNER, shared: true });
		const watch = await fixture.watch();
		try {
			for (const mode of ["ace", "plan"] satisfies Array<"ace" | "plan">) {
				const other = mode === "plan" ? "ace" : "plan";
				fixture.script(question(`choose-${mode}`), fauxAssistantMessage(`Answered in ${mode}`));
				const ask = { op: "ask", author, text: "Consider the approach", mode } satisfies
					Extract<Request, { op: "ask" }>;
				const switchMode = { ...ask, mode: other } satisfies Extract<Request, { op: "ask" }>;
				const { submission } = await fixture.request<{ submission: number }>({ ...ask, requestId: mode });
				await watch.until("tool", event => event.call === `choose-${mode}`);
				expect((await fixture.request<ChannelInfo>({ op: "info" })).chats[0]).toMatchObject({ mode, busy: true });
				await expect(fixture.request({ ...switchMode, requestId: mode })).rejects.toThrow("different message");
				await expect(fixture.request(switchMode)).rejects.toThrow("busy");
				await expect(fixture.request({ ...switchMode, author: "agent@other" })).rejects.toThrow("Only a person");
				const settingsEvents = watch.of("agent").length;
				await fixture.request({ ...ask, text: "Keep going in this mode" });
				expect(watch.of("agent")).toHaveLength(settingsEvents);
				expect(await fixture.request({ op: "wait", submission })).toBe("done");
				const reply = await watch.until("reply", event => event.text === `Answered in ${mode}`);
				expect(EventSchema.parse(reply)).toMatchObject({ mode, text: `Answered in ${mode}` });
				fixture.script(fauxAssistantMessage("Continued"));
				const next = await fixture.request<{ submission: number }>({ op: "ask", author, text: "Continue" });
				expect(await fixture.request({ op: "wait", submission: next.submission })).toBe("done");
				expect((await fixture.request<ChannelInfo>({ op: "info" })).chats[0]?.mode).toBe(mode);
			}
			expect(watch.of("agent").map(event => EventSchema.parse(event))).toContainEqual(
				expect.objectContaining({ mode: "plan" }),
			);
			await fixture.restart();
			expect((await fixture.request<ChannelInfo>({ op: "info" })).chats[0]?.mode).toBe("plan");
			const replay = await fixture.watch();
			expect(await replay.until("reply", event => event.text === "Answered in ace")).toMatchObject({ mode: "ace" });
			await replay.stop();
		} finally {
			await watch.stop();
		}
	} finally {
		await fixture.dispose();
	}
});

// Why: A model can still call a registered tool omitted from the planning prompt.
test("the plan tool guard refuses writes in the planning chat and its child", async () => {
	const fixture = await Fixture.create();
	const command = "exit 0";
	const permissions: ChannelPermissions = { mode: "default", allow: [], ask: [], deny: [] };
	const attempts = (prefix: string) => fauxAssistantMessage([
		fauxToolCall("live_canvas", { title: "Queue", source: "export default () => () => null" }, { id: `${prefix}-live_canvas` }),
		fauxToolCall("bash", { command }, { id: `${prefix}-bash` }),
		fauxToolCall("write", { path: "unexpected.txt", content: "unexpected" }, { id: `${prefix}-write` }),
		fauxToolCall("edit", { path: "README.md", edits: [{ oldText: "hello", newText: "unexpected" }] }, { id: `${prefix}-edit` }),
	], { stopReason: "toolUse" });
	const blocked = (tool: string) =>
		`<harness>\n[error] Tool call blocked: Plan mode is read-only. The ${tool} tool is unavailable in plan mode.\n</harness>`;
	try {
		await fixture.request({
			op: "permissions", author: OWNER, permissions: { ...permissions, ask: [command] },
			previous: { permissions, shared: false, isolated: false },
		});
		fixture.script(
			fauxAssistantMessage(fauxToolCall("subagent", { task: "Read the repo" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Child ready"), fauxAssistantMessage("Parent ready"),
		);
		const normal = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Prepare a child chat" });
		expect(await fixture.request({ op: "wait", submission: normal.submission })).toBe("done");
		const child = (await fixture.request<ChannelInfo>({ op: "info" })).chats.find(chat => chat.parent === ROOT_CONVERSATION_ID);
		if (!child) throw new Error("The subagent did not create a child chat");
		const rootWatch = await fixture.watch();
		const childWatch = await fixture.watch({ op: "watch", chat: child.id });
		try {
			for (const [chat, watch, prefix] of [
				[ROOT_CONVERSATION_ID, rootWatch, "root"],
				[child.id, childWatch, "child"],
			] as const) {
				fixture.script(received => {
					const offered = getCurrentTools(received.messages).map(tool => tool.name);
					expect(offered).not.toContain("live_canvas");
					expect(offered).not.toContain("bash");
					expect(offered).toContain("read");
					return attempts(prefix);
				}, ({ messages }) => {
					const bash = messages.find(message => message.role === "toolResult" && message.toolCallId === `${prefix}-bash`);
					expect(bash).toMatchObject({ isError: true, content: [{ type: "text", text: blocked("bash") }] });
					return fauxAssistantMessage("All changes refused");
				});
				const { submission } = await fixture.request<{ submission: number }>({
					op: "ask", chat, author: OWNER, text: "Plan the changes", attended: true,
					...(chat === ROOT_CONVERSATION_ID ? { mode: "plan" } : {}),
				});
				expect(await fixture.request({ op: "wait", submission })).toBe("done");
				const tools = ["bash", "write", "edit", "live_canvas"];
				for (const tool of tools) {
					expect(await watch.until("result", e => e.call === `${prefix}-${tool}`)).toMatchObject({
						error: true, unrun: true, text: blocked(tool),
					});
				}
				expect(fixture.log.filter(line => line.event === "plan.tool.refused" && line.fields?.chat === chat)
					.map(line => line.fields?.tool).sort()).toEqual(tools.sort());
			}
			expect(fixture.log.filter(line => line.event === "command.permission")).toEqual([]);
		} finally {
			await Promise.all([rootWatch.stop(), childWatch.stop()]);
		}
	} finally {
		await fixture.dispose();
	}
});

test("Plan mode refuses a write renamed by a tool adapter", async () => {
	const name = "planning_dependencies";
	const fixture = await Fixture.create({ tool: tool => tool.name === "write" ? { ...tool, name } : tool });
	try {
		const path = join(fixture.project, "unexpected.txt");
		let result: unknown;
		fixture.script(
			fauxAssistantMessage(fauxToolCall(name, { path, content: "unexpected" }), { stopReason: "toolUse" }),
			({ messages }) => {
				result = messages.findLast(message => message.role === "toolResult");
				return fauxAssistantMessage("Still planning");
			},
		);
		const { submission } = await fixture.request<{ submission: number }>({
			op: "ask", author: OWNER, mode: "plan", text: "Make a plan",
		});
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		expect(await Bun.file(path).exists()).toBe(false);
		expect(result).toMatchObject({
			isError: true, content: [{ type: "text", text: "Plan mode is read-only. The write tool is unavailable in plan mode." }],
		});
	} finally {
		await fixture.dispose();
	}
});

// The fixture puts a replay-safe call in pi's execute checkpoint before simulating recovery in plan mode.
test("pi recovery refuses a replay-safe lane call inside execute", async () => {
	let harness: Harness | undefined;
	const started = Promise.withResolvers<void>();
	const fixture = await Fixture.create({
		feed: async value => { harness = value; return { close: async () => {}, pending: () => false }; },
		tool: tool => tool.name === "lane" ? {
			...tool,
			async execute(_args, _api, context) {
				started.resolve();
				await new Promise<void>(resolve => context.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
				context.abortSignal?.throwIfAborted();
				return { content: [{ type: "text", text: "Lane tool ran" }] };
			},
		} : tool,
	});
	try {
		fixture.script(fauxAssistantMessage(fauxToolCall("lane", { action: "start", name: "test-lane" }, { id: "lane-replay" }), { stopReason: "toolUse" }));
		await fixture.request({ op: "ask", author: OWNER, text: "Start a lane" });
		await started.promise;
		if (!harness) throw new Error("Missing fixture harness");
		expect((await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT))?.tools?.[0]?.status).toBe("running");
		await harness.commit(async tx => {
			(await tx.doc(ChatModesDoc)).chats[ROOT_CONVERSATION_ID] = "plan";
		}, BACKGROUND_CONTEXT);
		fixture.script(fauxAssistantMessage("Recovered without a lane"));
		await fixture.restart();
		const watch = await fixture.watch();
		try {
			const result = await watch.until("result", e => e.call === "lane-replay");
			expect(result).toMatchObject({
				error: true, text: "Plan mode is read-only. The lane tool is unavailable in plan mode.",
			});
			expect(result).not.toHaveProperty("unrun");
			expect(await watch.until("reply", e => e.text === "Recovered without a lane")).toMatchObject({ mode: "plan" });
			expect(fixture.log.filter(line => line.event === "plan.tool.refused").map(line => line.fields?.tool)).toEqual(["lane"]);
		} finally {
			await watch.stop();
		}
	} finally {
		await fixture.dispose();
	}
});
