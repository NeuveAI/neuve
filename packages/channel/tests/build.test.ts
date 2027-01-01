import { setChatMode } from "../src/plan-mode";
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, type FauxResponseStep } from "@earendil-works/pi-ai";
import { defineDoc, ROOT_CONVERSATION_ID, type ConversationId, type Harness, type SubmissionId, type ToolRegistration } from "@earendil-works/pi-durable";
import { SharedWork } from "../../records-core/src/shared-work";
import { TURN_CANCELLED, TURN_RETRY_FAILURE } from "@neuve/records-schema/turn-recovery";
import { emptyRouting } from "@neuve/runtime/routing";
import { chatRefs, isolateName, teardown } from "../../../apps/neuve-host/src/isolate";
import { planScopeRead } from "../../../apps/neuve-host/src/worker-runtime";
import { pushNotes } from "../../../apps/neuve-host/src/push-notes";
import { git as hostGit, workLanes } from "../../../apps/neuve-host/src/projects";
import { assignedLanes, pruneMerged } from "../../../apps/neuve-host/src/worktree-storage";
import { policy } from "../../harness/src/chat-runtime/transcript";
import { ApprovalRequestsDoc } from "../src/approvals";
import { Builds, BuildsDoc, type BuildHost } from "../src/build";
import { buildWorktree, checkoutSubject } from "../src/external-lanes";
import { EventSchema } from "../src/frame";
import { quote } from "../src/git";
import { LanesDoc } from "../src/lanes";
import { PlansDoc } from "../src/plan";
import { text as messageText } from "../src/room";
import { ReviewCardsDoc, type ReviewCard } from "../src/review-cards";
import type { AgentStartArgs, Build, Changes, HistoryPage, MessagePosted, Plan, Request, RunEnd, Said } from "../src/protocol";
import { Fixture, git, MODEL, OWNER, scratchEnv, until, type Watch } from "./helpers";

const context = BACKGROUND_CONTEXT;
const planText = "# Export retries\n\nKeep the retry in the export queue.";
const revisedText = "# Export retries, revised\n\nKeep the retry in the export queue until delivery.";
const startReviewerGuidance = "Once you push your work, use agent_start to start the plan's reviewer.";
const publishedReviewGuidance = "The pull request becomes ready only after the plan's reviewer approves the work and their Neuve review publishes.";
const postReviewPushGuidance = "If you push a new head to the plan's branch after the plan's Neuve review has published, use agent_message to ask the plan's reviewer to review the new head and request a fresh Neuve review once they approve it.";
const tool = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
	fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
const question = (id: string) => fauxAssistantMessage(fauxToolCall("question", {
	questions: [{
		header: "Exports", question: "Which exports?", multiple: false,
		options: [{ label: "New", description: "Review new exports." }],
	}],
}, { id }), { stopReason: "toolUse" });

const fixtures: Fixture[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.dispose(); });

async function setup(options: {
	people?: Fixture["options"]["people"];
	hosted?: boolean;
	withoutQuery?: boolean;
	query?: Parameters<typeof planScopeRead>[2];
	beforeWorktree?(): Promise<void>;
	beforeSharedResult?(): Promise<void>;
	onSharedWait?(): void;
	onStep?(step: string, fields?: Record<string, unknown>): void;
	pulls?: BuildHost["pulls"];
	isolates?: Omit<NonNullable<BuildHost["isolates"]>, "repository">;
	/** Runs before each host Git call, to change the repository between a check and its use. */
	beforeGit?: (dir: string, args: readonly string[]) => void | Promise<void>;
	branches?: string;
	onPlans?: Fixture["options"]["onPlans"];
	feed?: Fixture["options"]["feed"];
	nonTurnModels?: Fixture["options"]["nonTurnModels"];
	routing?: Fixture["options"]["routing"];
	wrapTool?(tool: ToolRegistration): ToolRegistration;
} = {}) {
	const files = new Map<string, Uint8Array>();
	const work = new SharedWork<unknown>();
	const worktrees: Awaited<ReturnType<typeof buildWorktree>>[] = [];
	const said: Said[] = [];
	const runs: RunEnd[] = [];
	let harness!: Harness;
	let read: ReturnType<typeof planScopeRead>;
	const host: BuildHost = {
		async share<T>(key: string, run: () => Promise<T>) {
			const { outcome } = await work.run({
				scope: "build", key,
				onEvent: ({ role }) => { if (role === "waiter") options.onSharedWait?.(); },
				async run() {
					const value = await run();
					if (options.beforeSharedResult) await options.beforeSharedResult();
					return { kind: "succeeded", value };
				},
			});
			if (outcome.kind === "failed") throw outcome.error;
			return outcome.value as T;
		},
		async git(dir, args, config) {
			await options.beforeGit?.(dir, args);
			return hostGit(dir, args, config);
		},
		branches: options.branches ?? "one",
		async worktree(...[target, source, named]) {
			await options.beforeWorktree?.();
			const name = typeof target === "string" ? target : `chat-${target.chat}`;
			const recorded = typeof target === "string" ? named : target.recorded;
			const result = await buildWorktree({
				isolated: !!options.isolates, name: "one", project: fixture.project, lanes: fixture.lanes, env: cwd => scratchEnv(cwd, fixture.root),
			}, name, context, source, recorded);
			// Looking up an existing branch-only lane on a later turn does not create another lane.
			if (!named) worktrees.push(result);
			return result;
		},
		...(options.withoutQuery ? {} : { query: { sessionId: "one", read: request => read(request) } }),
		pulls: options.pulls,
	};
	const fixture = await Fixture.create({
		planFiles: {
			async stage(file, _hash, bytes) { files.set(file, bytes); },
			async read(file, _hash, bytes) { return files.get(file) ?? bytes; },
		},
		build: options.hosted ? undefined : host,
		...(options.people && { people: options.people }),
		extension: { extensions: [], attach(value, admission) {
			harness = value;
			admission.onApprovalAnswer?.(async (_chat, _answer, record) => { await record(); return true; });
		} },
		tool: options.wrapTool,
		...(options.nonTurnModels ? { nonTurnModels: options.nonTurnModels } : {}),
		...(options.routing ? { routing: options.routing } : {}),
		log: (_level, step, fields) => options.onStep?.(step, fields),
		onSaid: value => said.push(value),
		onRun: value => runs.push(value),
		onPlans: options.onPlans,
		feed: options.feed,
	});
	fixtures.push(fixture);
	if (options.isolates) host.isolates = { ...options.isolates, repository: fixture.project };
	const plans = join(fixture.root, "plans");
	read = planScopeRead(fixture.project, plans, options.query ?? (async ({ question }) => ({ query: question })));
	const watch = await fixture.watch({ op: "watch", plans: true, builds: true, approvals: true });
	const draft = async (text: string) => {
		const call = crypto.randomUUID();
		fixture.script(tool("plan_write", { text }, call));
		const receipt = await fixture.request<{ submission: number }>({
			op: "ask", author: OWNER, mode: "plan", model: MODEL, effort: "high", text: "Write the plan.",
		});
		expect(await fixture.request({ op: "wait", submission: receipt.submission })).toBe("done");
		const { plans } = await watch.until("plans", event => event.plans.some(plan => plan.call === call));
		return plans.find(plan => plan.call === call)!;
	};
	const approve = (plan: Plan, author = OWNER) =>
		fixture.request<Plan>({ op: "plan-approve", author, plan: plan.id, hash: plan.hash });
	return {
		fixture, watch, draft, approve, worktrees, said, runs,
		get harness() { return harness; },
		useHost() { fixture.options.build = host; },
		plans,
	};
}

async function buildAt(watch: Watch, index: number, kind: Build["state"]["kind"]): Promise<Build> {
	const event = await watch.until("builds", event => event.builds[index]?.state.kind === kind);
	return event.builds[index]!;
}

function watchAgentThread(run: Awaited<ReturnType<typeof setup>>) {
	const chat = run.watch.of("builds").at(-1)?.agentThread;
	if (chat === undefined) throw new Error("Missing agent thread");
	return run.fixture.watch({ op: "watch", chat });
}

function sentMessage(from: number, to: number, text: string) {
	return expect.objectContaining({ author: `agent@${from}`, to: `agent@${to}`, at: expect.any(Number), text });
}

// The planning chat's binding remains independent from the new implementer's task rule.
test("an approved plan admits its implementer on the configured route only once", async () => {
	const config = emptyRouting();
	const model = { provider: "worker", modelId: "builder" };
	config.policy.enabled = true;
	config.policy.rules = [{ name: "Builds", purpose: "implement", complexity: "complex", prefer: [model], fallback: "hold" }];
	const { fixture, watch, draft, approve } = await setup({ routing: () => config });
	const worker = fauxProvider({
		provider: model.provider, models: [{ id: model.modelId, reasoning: true }], tokensPerSecond: 100_000,
	});
	fixture.scripted.models.setProvider(worker.provider);
	worker.setResponses([fauxAssistantMessage("Ready")]);
	const plan = await draft(planText);
	await Promise.all([approve(plan), approve(plan)]);
	const build = await buildAt(watch, 0, "started");
	const chat = build.agents[0]!.chat;
	const agent = await fixture.watch({ op: "watch", chat });
	await agent.until("reply", reply => reply.text === "Ready");
	expect((await fixture.channel.info()).chats).toMatchObject([
		{ model: MODEL, decision: { source: "pin", task: { purpose: "plan" } } },
		{ model, effort: "high", decision: { rule: "Builds", task: { purpose: "implement" } } },
	]);
	expect(worker.state.callCount).toBe(1);
});

test("moving an isolated channel to the host keeps restrictions but requires fresh grants", async () => {
	const { fixture } = await setup({ isolates: door().isolates });
	const previous = { shared: false, isolated: true, permissions: { mode: "default" as const, deny: [], ask: [], allow: [] } };
	const permissions = { mode: "full-access" as const, deny: ["git push *"], ask: ["bun run *"], allow: ["git *"] };
	const save = { op: "permissions" as const, author: OWNER, previous, permissions };
	await fixture.request(save);
	await fixture.restart();
	expect(await fixture.channel.info()).toMatchObject({ isolated: true, permissions });
	delete fixture.options.build!.isolates;
	await fixture.restart();
	expect(await fixture.channel.info()).toMatchObject({
		isolated: false, permissions: { mode: "default", allow: [], ask: permissions.ask, deny: permissions.deny },
	});
	await expect(fixture.request({ ...save, previous: { ...previous, permissions } })).rejects.toThrow("access changed");
});

// The assigned push is part of the approved work. A different destination is a separate decision.
test("the default policy lets a plan push its own work lane and skips another branch", async () => {
	const { fixture, watch, draft, approve, worktrees } = await setup();
	const origin = join(fixture.root, "scratch origin");
	git(fixture.project, "clone", "--bare", "-q", fixture.project, origin);
	git(fixture.project, "remote", "add", "origin", origin);
	const plan = await draft(planText);
	fixture.script(
		tool("bash", { command: "printf draft > README.md" }, "draft"),
		tool("bash", { command: "git checkout ." }, "discard"),
		tool("bash", { command: "git push origin HEAD:unassigned" }, "other"),
		() => tool("bash", { command: "git push -u origin " + worktrees[0]!.branch }, "own"),
		fauxAssistantMessage("Done."),
	);
	await approve(plan);
	const chat = (await buildAt(watch, 0, "started")).agents[0]!.chat;
	const agent = await fixture.watch({ op: "watch", chat, approvals: true });
	try {
		expect(await agent.until("result", event => event.call === "own")).toMatchObject({ error: false });
		expect(await agent.until("result", event => event.call === "other")).toMatchObject({ error: true });
		expect(await agent.until("result", event => event.call === "discard")).toMatchObject({ error: true });
		expect(await readFile(join(worktrees[0]!.path, "README.md"), "utf8")).toBe("draft");
		expect(git(origin, "branch", "--list", "unassigned").trim()).toBe("");
		expect(git(origin, "rev-parse", worktrees[0]!.branch).trim()).toBe(git(worktrees[0]!.path, "rev-parse", "HEAD").trim());
		expect(agent.of("approval-requests").at(-1)?.requests).toEqual([]);
	} finally { await agent.stop(); }
});

test("the approved plan's implementer inherits channel rules without inheriting coordinator authority", async () => {
	const { fixture, watch, draft, approve, worktrees } = await setup();
	await fixture.request({ op: "permissions", author: OWNER,
		previous: { shared: false, isolated: false, permissions: { mode: "default", deny: [], ask: [], allow: [] } }, permissions: {
		mode: "full-access", deny: ["touch denied"], ask: ["touch ask"], allow: ["touch *"],
	} });
	const plan = await draft(planText);
	expect(fixture.channel.coordinates(ROOT_CONVERSATION_ID)).toBe(false);
	fixture.script(tool("bash", { command: "touch denied" }, "denied"), tool("bash", { command: "touch ask" }, "ask"),
		tool("bash", { command: "touch allowed" }, "allowed"), fauxAssistantMessage("Done."));
	await approve(plan);
	const build = await buildAt(watch, 0, "started");
	const chat = build.agents[0]!.chat;
	expect(fixture.channel.coordinates(ROOT_CONVERSATION_ID)).toBe(true);
	expect(fixture.channel.coordinates(chat)).toBe(false);
	const agent = await fixture.watch({ op: "watch", chat, approvals: true });
	try {
		expect(await agent.until("result", event => event.call === "allowed")).toMatchObject({ error: false });
		for (const name of ["denied", "ask"]) {
			expect(await agent.until("result", event => event.call === name)).toMatchObject({ error: true });
			expect(await Bun.file(join(worktrees[0]!.path, name)).exists()).toBe(false);
		}
		expect(await Bun.file(join(worktrees[0]!.path, "allowed")).exists()).toBe(true);
		expect(agent.of("approval-requests").at(-1)?.requests).toEqual([]);
	} finally { await agent.stop(); }
});

// Approval can succeed while the brief, role, inherited settings, or write access silently fail.
test("approval starts one ownerless implementer with the marked brief and write access", async () => {
	const run = await setup();
	const { fixture, watch, draft, approve } = run;
	const finish = Promise.withResolvers<void>();
	try {
		const plan = await draft(planText);
		fixture.script(tool("write", { path: "implemented.txt", content: "worktree only" }, "implement-write"), async () => {
			await finish.promise;
			return fauxAssistantMessage("Implemented.");
		});
		const [approval, retry] = await Promise.all([approve(plan), approve(plan)]);
		expect(retry).toEqual(approval);
		expect(await approve(plan)).toEqual(approval);
		const build = await buildAt(watch, 0, "started");
		const chat = build.agents[0]!.chat;
		expect(build.agents).toEqual([{ chat, role: "implementer", state: "running", started: expect.any(Number) }]);
		const [worktree] = run.worktrees;
		expect(run.worktrees).toHaveLength(1);
		expect(git(worktree!.path, "branch", "--show-current").trim()).toBe(worktree!.branch);
		expect(git(worktree!.path, "rev-parse", "HEAD").trim()).toBe(git(fixture.project, "rev-parse", "HEAD").trim());
		const agent = await fixture.watch({ op: "watch", chat, builds: true, approvals: true });
		const brief = await agent.until("message");
		expect(brief).toMatchObject({ author: "unknown", invoked: true, system: { kind: "neuve:build:brief", build: build.id } });
		for (const text of [plan.title, plan.hash, worktree!.path, worktree!.branch, "agent_start", "agent_message", "Load the Neuve skill."]) {
			expect(brief.text).toContain(text);
		}
		expect(brief.text).toContain(planText);
		expect(brief.text).toContain(startReviewerGuidance);
		expect(brief.text).toContain(publishedReviewGuidance);
		expect(brief.text).toContain("Do not run gh pr create, gh pr ready or gh pr merge yourself.");
		expect(brief.text).toContain(postReviewPushGuidance);
		expect(brief.text).toContain("Ask for your scope with neuve_query");
		expect(brief.text).not.toContain("neuve query");
		expect(brief.text).not.toContain(run.plans);
		const { file } = (await run.harness.snapshot(PlansDoc, context))!.chats[ROOT_CONVERSATION_ID]![0]!;
		expect(brief.text).not.toContain(file);
		expect(brief).not.toHaveProperty("mode");
		expect(await agent.until("result", event => event.call === "implement-write")).toMatchObject({ error: false });
		expect(await readFile(join(worktree!.path, "implemented.txt"), "utf8")).toBe("worktree only");
		const info = await fixture.channel.info();
		expect(info).toMatchObject({ chats: [
			{ id: 1, mode: "ace", model: MODEL, effort: "high" },
			{ id: chat, mode: "ace", model: MODEL, effort: "high", cwd: worktree!.path, build: { id: build.id, role: "implementer" } },
		] });
		expect(info.chats[1]).not.toHaveProperty("parent");
		expect(watch.of("builds").map(event => event.builds[0]?.state.kind)).toEqual([undefined, "starting", "starting", "starting", "started"]);
	expect(agent.of("builds")).toEqual([{ kind: "builds", chat, builds: [build], messages: [], agentThread: expect.any(Number) }]);
		expect(agent.of("message")).toEqual([brief]);
		expect(agent.of("approval-requests").flatMap(event => event.requests)).toEqual([]);
		expect(agent.of("tool").map(event => event.name)).toEqual(["write"]);
		finish.resolve();
		await agent.until("reply", event => event.text === "Implemented.");
		fixture.script(
			tool("write", { path: "planning.txt", content: "approved" }, "planning-write"),
			fauxAssistantMessage("The approved chat can write."),
		);
		const receipt = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Try writing." });
		await fixture.request({ op: "wait", submission: receipt.submission });
		expect(await watch.until("result", event => event.call === "planning-write")).toMatchObject({ error: false });
		expect(await readFile(join(fixture.lane.path, "planning.txt"), "utf8")).toBe("approved");
		await fixture.channel.close();
		expect(run.said.filter(value => value.chat === chat)).toEqual([]);
		expect(run.runs.filter(value => value.chat === chat)).toEqual([]);
	} finally {
		finish.resolve();
	}
});

test("a new plan starts from the checkout's HEAD, even when origin's default branch is elsewhere", async () => {
	const { fixture, watch, draft, approve, worktrees } = await setup();
	const origin = join(fixture.root, "scratch origin");
	git(fixture.root, "clone", "--bare", "-q", fixture.project, origin);
	const checkoutHead = git(fixture.project, "rev-parse", "HEAD").trim();
	const elsewhere = git(fixture.project, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Origin's default branch").trim();
	git(fixture.project, "remote", "add", "origin", origin);
	git(fixture.project, "push", "-q", origin, `${elsewhere}:refs/heads/main`);
	git(fixture.project, "update-ref", "refs/remotes/origin/main", elsewhere);
	git(fixture.project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

	const plan = await draft(planText);
	fixture.script(fauxAssistantMessage("Started."));
	await approve(plan);
	const build = await buildAt(watch, 0, "started");
	const [worktree] = worktrees;
	expect(build.branch).toBe(worktree!.branch);
	expect(worktree!.base).toBe(git(fixture.project, "symbolic-ref", "HEAD").trim());
	expect(git(worktree!.path, "rev-parse", "HEAD").trim()).toBe(checkoutHead);
});

for (const retry of ["the same plan", "an identical copy"]) {
	// A failed worktree could leave an approved plan with no agent, or a retry could create a second build.
	test(`approving ${retry} retries a failed build and reuses a started or stopped build`, async () => {
		let fail = true;
		const run = await setup({ async beforeWorktree() { if (fail) throw new Error("Worktree unavailable"); } });
		const { fixture, watch, draft, approve } = run;
		const first = await draft(planText);
		await approve(first);
		const failed = await buildAt(watch, 0, "failed");
		expect(failed).toMatchObject({ state: { detail: "The implementer's worktree could not be created." }, agents: [] });
		const plan = retry === "the same plan" ? first : await draft(planText);
		fail = false;
		fixture.script(fauxAssistantMessage("Brief read."));
		expect(await approve(plan)).toMatchObject({ state: "approved" });
		await until(() => fixture.channel.isIdle());
		const started = watch.of("builds").at(-1)?.builds;
		expect(started).toMatchObject([{ id: failed.id, plan: { id: first.id }, state: { kind: "started" } }]);
		const { chat } = started![0]!.agents[0]!;
		const transcript = await fixture.watch({ op: "watch", chat });
		expect(transcript.of("reply").at(-1)?.text).toBe("Brief read.");

		await approve(await draft(planText));
		await fixture.request({ op: "build-stop", author: OWNER, build: failed.id });
		await approve(await draft(planText));
		await until(() => fixture.channel.isIdle());
		const attached = await fixture.watch({ op: "watch", builds: true });
		expect((await attached.until("builds")).builds).toMatchObject([{ id: failed.id, state: { kind: "stopped" } }]);
		expect((await fixture.channel.info()).chats.map(chat => chat.id)).toEqual([1, chat]);
		expect(run.worktrees).toHaveLength(1);
	});
}

// A restart can appear to recover while quietly creating a second worktree, chat, or brief.
for (const step of ["build.worktree", "build.chat"]) {
	test(`reopen finishes a start interrupted at ${step} once`, async () => {
		const closing = Promise.withResolvers<Promise<void>>();
		let interrupt = true;
		const run = await setup({
			onStep(event) {
				if (interrupt && event === step) {
					interrupt = false;
					closing.resolve(run.fixture.channel.close());
				}
			},
		});
		const plan = await run.draft(planText);
		run.fixture.script(fauxAssistantMessage("Brief read."));
		await run.approve(plan);
		await closing.promise;
		await run.fixture.restart();
		const watch = await run.fixture.watch({ op: "watch", builds: true });
		const build = await buildAt(watch, 0, "started");
		const chat = build.agents[0]!.chat;
		const agent = await run.fixture.watch({ op: "watch", chat });
		await agent.until("reply", event => event.text === "Brief read.");
		expect(agent.of("message")).toHaveLength(1);
		expect(agent.of("message")[0]?.system).toEqual({ kind: "neuve:build:brief", build: build.id });
		expect((await run.fixture.channel.info()).chats.map(chat => chat.id)).toEqual([1, chat]);
		expect(run.worktrees).toHaveLength(1);
	});
}

// A prior approval can be mistaken for an unfinished start even though it has no build record.
test("reapproving an older approval starts nothing, including after reopening", async () => {
	const run = await setup({ hosted: true });
	const plan = await run.draft(planText);
	const approved = await run.approve(plan);
	await run.harness.commit(tx => tx.retireDoc(BuildsDoc), context);
	run.useHost();
	await run.fixture.restart();
	expect(await run.approve(plan)).toEqual(approved);
	await until(() => run.fixture.channel.isIdle());
	const watch = await run.fixture.watch({ op: "watch", builds: true });
	expect(watch.of("builds")).toEqual([{ kind: "builds", chat: 1, builds: [], messages: [] }]);
	expect((await run.fixture.channel.info()).chats.map(chat => chat.id)).toEqual([1]);
	expect(run.worktrees).toEqual([]);
});

// A channel can otherwise appear to approve normally while starting unattended work.
for (const mode of ["hosted", "shared", "legacy"] as const) {
	test(`approval records the unavailable build in a ${mode} channel`, async () => {
		const run = await setup({ hosted: mode === "hosted" });
		const plan = await run.draft(planText);
		let watch = run.watch;
		if (mode === "shared") await run.fixture.request({ op: "share", author: OWNER, shared: true });
		if (mode === "legacy") {
			const settings = defineDoc({
				kind: "ace.settings", scope: "session", version: 2, initial: () => ({ shared: false, desktop: false }),
			});
			await run.harness.commit(tx => tx.retireDoc(settings), context);
			await run.fixture.restart();
			watch = await run.fixture.watch({ op: "watch", builds: true });
		}
		await run.approve(plan, mode === "legacy" ? "teammate" : OWNER);
		expect(await buildAt(watch, 0, "unavailable")).toMatchObject({
			state: { kind: "unavailable", reason: mode === "hosted" ? "hosted" : "shared" }, agents: [],
		});
		expect((await run.fixture.channel.info()).chats.map(chat => chat.id)).toEqual([1]);
		expect(run.worktrees).toEqual([]);
	});
}

// A plan approved while shared could stay approved without ever reaching an implementer.
test("unsharing while the host pauses sandboxes waits for one build brief on resume", async () => {
	const { fixture, watch, draft, approve, worktrees } = await setup();
	const plan = await draft(planText);
	await fixture.request({ op: "share", author: OWNER, shared: true });
	await approve(plan);
	await buildAt(watch, 0, "unavailable");
	const calls = fixture.faux.state.callCount;
	let paused = true;
	fixture.options.build!.paused = () => paused;
	fixture.script(fauxAssistantMessage("Brief read."));
	await fixture.request({ op: "share", author: OWNER, shared: false });
	await until(() => fixture.channel.isIdle());
	expect(worktrees).toEqual([]);
	expect(fixture.faux.state.callCount).toBe(calls);
	paused = false;
	await Promise.all([fixture.channel.resumeBuilds(), fixture.channel.resumeBuilds()]);
	await until(() => fixture.channel.isIdle());
	expect(worktrees).toHaveLength(1);
	expect(fixture.faux.state.callCount).toBe(calls + 1);
	const build = await buildAt(watch, 0, "started");
	expect(build.agents).toHaveLength(1);
	const transcript = await fixture.watch({ op: "watch", chat: build.agents[0]!.chat });
	expect(transcript.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
});

test("unsharing starts the build approved while shared and sends one brief", async () => {
	const run = await setup();
	const { fixture, watch, draft, approve } = run;
	const plan = await draft(planText);
	await fixture.request({ op: "share", author: OWNER, shared: true });
	await approve(plan);
	const unavailable = await buildAt(watch, 0, "unavailable");
	expect(unavailable).toMatchObject({ state: { reason: "shared" }, agents: [] });
	await approve(plan);
	await until(() => fixture.channel.isIdle());
	expect(run.worktrees).toEqual([]);

	fixture.script(fauxAssistantMessage("Brief read."));
	await fixture.request({ op: "share", author: OWNER, shared: false });
	await until(() => fixture.channel.isIdle());
	const builds = watch.of("builds").at(-1)?.builds;
	expect(builds).toMatchObject([{ id: unavailable.id, state: { kind: "started" }, agents: [{ role: "implementer" }] }]);
	const { chat } = builds![0]!.agents[0]!;
	const transcript = await fixture.watch({ op: "watch", chat });
	expect(transcript.of("reply").at(-1)?.text).toBe("Brief read.");
	expect(transcript.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
	expect(run.worktrees).toHaveLength(1);
});

// Unsharing could turn a teammate's approval into work on the owner's machine without the owner's approval.
test("unsharing leaves a teammate's build unavailable until the owner approves identical text", async () => {
	const run = await setup();
	const { fixture, watch, draft, approve } = run;
	const plan = await draft(planText);
	await fixture.request({ op: "share", author: OWNER, shared: true });
	await approve(plan, "teammate");
	const unavailable = await buildAt(watch, 0, "unavailable");
	expect(unavailable).toMatchObject({ approved: { by: "teammate" }, state: { reason: "shared" }, agents: [] });

	await fixture.request({ op: "share", author: OWNER, shared: false });
	await until(() => fixture.channel.isIdle());
	expect(watch.of("builds").at(-1)?.builds).toEqual([unavailable]);
	expect((await fixture.channel.info()).chats.map(chat => chat.id)).toEqual([ROOT_CONVERSATION_ID]);
	expect(run.worktrees).toEqual([]);

	const copy = await draft(planText);
	expect(copy.id).not.toBe(plan.id);
	fixture.script(fauxAssistantMessage("Brief read."));
	expect(await approve(copy)).toMatchObject({ state: "approved", approved: { by: OWNER } });
	const started = await buildAt(watch, 0, "started");
	expect(started).toMatchObject({ id: unavailable.id, agents: [{ role: "implementer" }] });
	const transcript = await fixture.watch({ op: "watch", chat: started.agents[0]!.chat });
	await transcript.until("reply", event => event.text === "Brief read.");
	expect(transcript.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
	expect(run.worktrees).toHaveLength(1);
});

test("the owner can start a teammate's approved plan once without a new draft or changing its approval", async () => {
	const { fixture, watch, draft, approve, worktrees } = await setup({
		isolates: door().isolates, people: () => ({ [OWNER]: "Casey Lee", teammate: "Ben" }),
	});
	const plan = await draft(planText);
	await fixture.request({ op: "share", author: OWNER, shared: true });
	const approved = await approve(plan, "teammate");
	const unavailable = await buildAt(watch, 0, "unavailable");
	await fixture.request({ op: "share", author: OWNER, shared: false });
	await expect(approve(plan, "teammate")).rejects.toThrow("Agent access is off");
	await expect(approve({ ...plan, hash: "0".repeat(64) })).rejects.toThrow("The plan has changed");
	await until(() => fixture.channel.isIdle());
	expect(watch.of("builds").at(-1)?.builds).toEqual([unavailable]);
	expect(worktrees).toEqual([]);

	fixture.script(fauxAssistantMessage("Brief read."));
	expect(await Promise.all([approve(plan), approve(plan)])).toEqual([approved, approved]);
	const started = await buildAt(watch, 0, "started");
	expect(started).toMatchObject({
		id: unavailable.id, plan: { id: plan.id, hash: plan.hash }, approved: { by: "teammate" }, agents: [{ role: "implementer" }],
	});
	const chat = started.agents[0]!.chat;
	await (await fixture.watch({ op: "watch", chat })).until("reply", event => event.text === "Brief read.");
	await fixture.restart();
	expect(await approve(plan)).toEqual(approved);
	await until(() => fixture.channel.isIdle());
	const reopened = await fixture.watch({ op: "watch", plans: true, builds: true });
	expect(reopened.of("plans").at(-1)?.plans).toEqual([approved]);
	expect(reopened.of("builds").at(-1)?.builds).toMatchObject([
		{ id: started.id, approved: approved.approved, agents: [{ chat }] },
	]);
	const transcript = await fixture.watch({ op: "watch", chat });
	expect(transcript.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
	expect(worktrees).toHaveLength(1);
});

test.each(["draft", "approved"])("a teammate cannot start work if Agent access is turned off during approval (%s)", async state => {
	const { fixture, watch, draft, approve, worktrees } = await setup();
	const plan = await draft(planText);
	await fixture.request({ op: "share", author: OWNER, shared: true });
	if (state === "approved") await approve(plan, "teammate");
	const read = spyOn(fixture.options.planFiles!, "read").mockImplementationOnce(async (_file, _hash, bytes) => {
		await fixture.request({ op: "share", author: OWNER, shared: false });
		return bytes;
	});
	try {
		await expect(approve(plan, "teammate")).rejects.toThrow("Agent access is off");
		await until(() => fixture.channel.isIdle());
		expect(watch.of("plans").at(-1)?.plans).toMatchObject([{ state }]);
		expect(worktrees).toHaveLength(0);
	} finally {
		read.mockRestore();
	}
});

// Unsharing could start an implementer on a plan the owner already replaced.
test("unsharing starts only the latest plan approved while shared", async () => {
	const run = await setup();
	const { fixture, watch, draft, approve } = run;
	await fixture.request({ op: "share", author: OWNER, shared: true });
	const first = await draft(planText);
	await approve(first);
	const revision = await draft(revisedText);
	await approve(revision);
	await buildAt(watch, 1, "unavailable");

	fixture.script(fauxAssistantMessage("Brief read."), fauxAssistantMessage("Brief read."));
	await fixture.request({ op: "share", author: OWNER, shared: false });
	await expect(approve(first)).rejects.toThrow("A later plan has already replaced this plan.");
	await until(() => fixture.channel.isIdle());
	const builds = watch.of("builds").at(-1)?.builds;
	expect(builds).toMatchObject([
		{ plan: { id: first.id }, state: { kind: "unavailable", reason: "shared" }, agents: [] },
		{ plan: { id: revision.id }, state: { kind: "started" }, agents: [{ role: "implementer" }] },
	]);
	const transcript = await fixture.watch({ op: "watch", chat: builds![1]!.agents[0]!.chat });
	expect(transcript.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
	expect(run.worktrees).toHaveLength(1);
});

// Retrying an earlier failed plan could start a competing implementer while its successor is still working.
test("approving identical text after a failure delivers to the live implementer", async () => {
	let fail = true;
	const run = await setup({ async beforeWorktree() { if (fail) throw new Error("Worktree unavailable"); } });
	const { fixture, watch, draft, approve } = run;
	await approve(await draft(planText));
	const failed = await buildAt(watch, 0, "failed");
	fail = false;
	const revision = await draft(revisedText);
	const entered = Promise.withResolvers<void>();
	const hold = Promise.withResolvers<void>();
	try {
		fixture.script(async () => { entered.resolve(); await hold.promise; return fauxAssistantMessage("Ready."); });
		await approve(revision);
		const live = await buildAt(watch, 1, "started");
		const { chat } = live.agents[0]!;
		await entered.promise;
		const copy = await draft(planText);
		fixture.script(fauxAssistantMessage("Revision read."));
		await approve(copy);
		const transcript = await fixture.watch({ op: "watch", chat, builds: true });
		expect(transcript.of("builds").at(-1)?.builds).toMatchObject([
			{ id: failed.id, state: { kind: "delivered", to: live.id }, agents: [] },
			{ id: live.id, state: { kind: "started" }, agents: [{ chat }] },
		]);
		hold.resolve();
		expect(await transcript.until("message", event => event.text === planText)).toMatchObject({ author: OWNER });
		await until(() => fixture.channel.isIdle());
		expect(run.worktrees).toHaveLength(1);
	} finally {
		hold.resolve();
	}
});

// A revision can appear approved while it is lost between the approval commit and the first brief.
test("approval during worktree creation delivers the revision once the implementer starts", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const run = await setup({ async beforeWorktree() { entered.resolve(); await release.promise; } });
	try {
		const first = await run.draft(planText);
		await run.approve(first);
		await entered.promise;
		const build = await buildAt(run.watch, 0, "starting");
		expect(build.agents).toEqual([]);
		const revision = await run.draft(revisedText);
		await Promise.all([run.approve(revision), run.approve(revision)]);
		expect(await buildAt(run.watch, 1, "delivered")).toMatchObject({ state: { kind: "delivered", to: build.id }, agents: [] });
		run.fixture.script(fauxAssistantMessage("Brief read."), fauxAssistantMessage("Revision read."));
		release.resolve();
		const started = await buildAt(run.watch, 0, "started");
		const agent = await run.fixture.watch({ op: "watch", chat: started.agents[0]!.chat });
		await agent.until("message", event => event.text === revisedText);
		expect(agent.of("message").map(event => ({ author: event.author, mark: event.system }))).toEqual([
			{ author: "unknown", mark: { kind: "neuve:build:brief", build: build.id } },
			{ author: OWNER, mark: undefined },
		]);
		expect(run.worktrees).toHaveLength(1);
	} finally {
		release.resolve();
	}
});

// Treating a busy chat as ended would silently start another implementer on a competing branch.
test("approval steers a live implementer and a later plan starts a new one after it ends", async () => {
	const run = await setup();
	const first = await run.draft(planText);
	run.fixture.script(tool("bash", { command: "while [ ! -e continue-build ]; do sleep .02; done" }, "wait-for-revision"));
	await run.approve(first);
	const build = await buildAt(run.watch, 0, "started");
	const thread = run.watch.of("builds").at(-1)?.agentThread;
	expect(thread).toBeNumber();
	const conversation = await run.fixture.watch({ op: "watch", chat: thread });
	const agent = await run.fixture.watch({ op: "watch", chat: build.agents[0]!.chat });
	await agent.until("tool", event => event.call === "wait-for-revision");
	const revision = await run.draft(revisedText);
	await run.approve(revision);
	expect(await buildAt(run.watch, 1, "delivered")).toMatchObject({ state: { kind: "delivered", to: build.id } });
	await agent.until("queue", event => event.messages.some(message => message.text === revisedText));
	await conversation.until("message", event => event.text === revisedText);
	expect(conversation.of("message").map(({ author, to, invoked }) => ({ author, to, invoked }))).toEqual([
		{ author: "agent@1", to: `agent@${build.agents[0]!.chat}`, invoked: false },
		{ author: "agent@1", to: `agent@${build.agents[0]!.chat}`, invoked: false },
	]);
	expect(agent.of("result").some(event => event.call === "wait-for-revision")).toBe(false);
	run.fixture.script(fauxAssistantMessage("Revision read."));
	await writeFile(join(run.worktrees[0]!.path, "continue-build"), "");
	expect(await agent.until("result", event => event.call === "wait-for-revision")).toMatchObject({ error: false });
	expect(await agent.until("message", event => event.text === revisedText)).toMatchObject({ author: OWNER, invoked: true });
	await agent.until("run", event => event.state === "end");
	expect(run.worktrees).toHaveLength(1);
	const later = await run.draft("# Export monitoring\n\nTrack completed exports.");
	run.fixture.script(fauxAssistantMessage("New plan read."));
	await run.approve(later);
	const started = await buildAt(run.watch, 2, "started");
	expect(run.watch.of("builds").at(-1)?.agentThread).toBe(thread);
	expect(started.agents).toMatchObject([{ role: "implementer" }]);
	expect(started.agents[0]!.chat).not.toBe(build.agents[0]!.chat);
	expect(run.worktrees).toHaveLength(2);
});

test("reopening keeps a revision brief whose receipt committed before the revision was cleared", async () => {
	const starting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const failed = Promise.withResolvers<void>();
	let interrupted = false;
	const run = await setup({
		async beforeWorktree() {
			starting.resolve();
			await release.promise;
		},
		onStep(step) {
			if (step === "build.revision.submitted" && !interrupted) {
				interrupted = true;
				const write = spyOn(run.harness, "commit").mockImplementationOnce(async () => {
					write.mockRestore();
					throw new Error("Revision cleanup interrupted.");
				});
			}
			if (step === "build.revision.failed") failed.resolve();
		},
	});
	const { fixture, watch } = run;
	try {
		await run.approve(await run.draft(planText));
		await starting.promise;
		await run.approve(await run.draft(revisedText));
		const revision = await buildAt(watch, 1, "delivered");
		fixture.script(fauxAssistantMessage("Brief read."), fauxAssistantMessage("Revision read."));
		release.resolve();
		await failed.promise;
		await until(() => fixture.channel.isIdle());
		expect((await run.harness.snapshot(BuildsDoc, context))?.records[revision.id]?.revision).toBeDefined();
		await fixture.restart();
		await until(async () => !(await run.harness.snapshot(BuildsDoc, context))?.records[revision.id]?.revision);
		const chat = watch.of("builds").at(-1)!.agentThread!;
		const thread = await fixture.watch({ op: "watch", chat });
		expect(thread.of("message").filter(event => event.text === revisedText)).toHaveLength(1);
	} finally {
		release.resolve();
	}
});

// Direct channel routes also check request IDs when the parser is bypassed.
test("direct channel routes refuse reserved client request IDs", async () => {
	const run = await setup();
	const requests = [
		{ op: "say", author: OWNER, text: "Brief" },
		{ op: "ask", author: OWNER, text: "Brief" },
		{ op: "plan-comments-send", author: OWNER, plan: "plan" },
	] as const;
	for (const request of requests) {
		for (const prefix of ["neuve.build:", "subagent:"]) {
			await expect(run.fixture.channel.handle({ ...request, requestId: `${prefix}1` }, () => {}))
				.rejects.toThrow(`The ${prefix} request-ID namespace is reserved for the host.`);
		}
	}
});

async function startBuild(run: Awaited<ReturnType<typeof setup>>, reply: FauxResponseStep = fauxAssistantMessage("Ready.")) {
	const plan = await run.draft(planText);
	run.fixture.script(reply);
	await run.approve(plan);
	const build = await buildAt(run.watch, 0, "started");
	const chat = build.agents[0]!.chat;
	const agent = await run.fixture.watch({ op: "watch", chat, approvals: true });
	await agent.until("reply", event => event.text === "Ready.");
	await until(() => run.fixture.channel.isIdle());
	return { plan, build, chat, agent };
}

test("stopping an idle plan cancels its deferred push notice before hosted agents resume", async () => {
	let paused = true;
	const notes = pushNotes({
		async idle() {},
		untold: () => [{ cwd: "/clone", id: "late", text: "Push failed" }],
	}, () => true, () => {}, () => paused);
	const run = await setup({ feed: notes.feed });
	const { chat, build } = await startBuild(run);
	await notes.onIdle(chat as ConversationId);
	expect(run.fixture.channel.observing).toBe(true);
	await run.fixture.request({ op: "build-stop", author: OWNER, build: build.id });
	expect(run.fixture.channel.observing).toBe(false);
	const turns = run.fixture.faux.state.callCount;
	paused = false;
	await notes.resume();
	expect(run.fixture.faux.state.callCount).toBe(turns);
});

test("starting a reviewer after a push opens the draft before either agent's run ends", async () => {
	let project: string;
	let origin: string;
	let draft: { number: number; isDraft: boolean; headRefOid: string; state: "OPEN" } | undefined;
	const run = await setup({
		pulls: {
			repo: "owner/project",
			prune: (path, branch) => pruneMerged(scratchEnv(project, dirname(project)), path, branch, new Set()),
			async git(args) {
				return { status: 0, stdout: git(project, ...args), stderr: "" };
			},
			async gh(args) {
				const [, command, branch] = args;
				if (command === "view") {
					if (!draft) throw new Error(`no pull requests found for branch "${branch}"`);
					return JSON.stringify(draft);
				}
				expect(command).toBe("create");
				const head = args[args.indexOf("--head") + 1];
				draft = {
					number: 11, isDraft: args.includes("--draft"),
					headRefOid: git(origin, "rev-parse", `refs/heads/${head}`).trim(), state: "OPEN",
				};
				return "https://github.test/owner/project/pull/11\n";
			},
		},
	});
	const { fixture, worktrees, runs } = run;
	project = fixture.project;
	origin = join(fixture.root, "scratch origin");
	git(project, "clone", "--bare", "-q", project, origin);
	git(project, "remote", "add", "origin", origin);
	const { chat, agent } = await startBuild(run);
	const { path, branch } = worktrees[0]!;
	git(path, "commit", "--allow-empty", "-qm", "Implement export retries");
	const head = git(path, "rev-parse", "HEAD").trim();
	git(path, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);

	const finish = Promise.withResolvers<void>();
	const hold = async () => {
		await finish.promise;
		return fauxAssistantMessage("Finished.");
	};
	const priorRuns = runs.length;
	fixture.script(tool("agent_start", { role: "reviewer" }, "start-reviewer-after-push"), hold, hold);
	try {
		await wake(run, "Start the reviewer.", chat);
		expect(await agent.until("result", event => event.call === "start-reviewer-after-push"))
			.toMatchObject({ error: false, text: "The reviewer started." });
		expect(await until(() => draft, 5000, "a draft pull request at the reviewer hand-off"))
			.toEqual({ number: 11, isDraft: true, headRefOid: head, state: "OPEN" });
		expect(runs.slice(priorRuns)).toEqual([]);
	} finally {
		finish.resolve();
	}
});

async function setupPulls(options?: NonNullable<Parameters<typeof setup>[0]> & { supplied?: Set<string> }) {
	const repo = "owner/project";
	type Pull = {
		number: number; branch: string; base: string; title: string; body?: string;
		isDraft: boolean; headRefOid: string; state: "OPEN" | "CLOSED" | "MERGED";
	};
	const pulls = new Map<string, Pull>();
	const created: string[] = [];
	const mergeHeads: string[] = [];
	let viewError: Error | undefined;
	let views = 0;
	const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
	const run = await setup({
		...options,
		pulls: {
			repo,
			prune: (path, branch) => pruneMerged(scratchEnv(project, dirname(project)), path, branch, options?.supplied ?? new Set()),
			async git(args) {
				const result = Bun.spawnSync(["git", "-C", project, ...args], { stdout: "pipe", stderr: "pipe" });
				return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
			},
			async gh(args, body) {
				const [group, command, selector] = args;
				if (group === "repo" && command === "view") {
					expect(selector).toBe(repo);
					return JSON.stringify({ squashMergeAllowed: false, mergeCommitAllowed: true, rebaseMergeAllowed: true });
				}
				expect(flag(args, "--repo")).toBe(repo);
				const branch = command === "create" ? flag(args, "--head")! : selector!;
				if (group === "pr" && command === "view" && viewError) throw viewError;
				if (group === "pr" && command === "create") {
					created.push(branch);
					expect(args).toContain("--draft");
					expect(flag(args, "--body-file")).toBe("-");
					if (pulls.has(branch)) throw new Error("A pull request already exists.");
					const pull: Pull = {
						number: 11 + pulls.size, branch, base: flag(args, "--base")!, title: flag(args, "--title")!, body,
						isDraft: true, headRefOid: git(origin, "rev-parse", `refs/heads/${branch}`).trim(), state: "OPEN",
					};
					pulls.set(branch, pull);
					return `https://github.test/${repo}/pull/${pull.number}\n`;
				}
				const pull = pulls.get(branch) ?? [...pulls.values()].find(pull => String(pull.number) === selector);
				if (!pull) throw new Error(`no pull requests found for branch "${branch}"`);
				if (group === "pr" && command === "view") {
					views++;
					if (pull.state === "OPEN") pull.headRefOid = git(origin, "rev-parse", `refs/heads/${pull.branch}`).trim();
					return JSON.stringify(pull);
				}
				if (group === "pr" && command === "ready") {
					pull.isDraft = args.includes("--undo");
					return "";
				}
				if (group === "pr" && command === "merge") {
					expect(args).toContain("--merge");
					expect(args).toContain("--delete-branch");
					const head = flag(args, "--match-head-commit")!;
					mergeHeads.push(head);
					if (head !== pull.headRefOid) throw new Error("Head commit has changed since the last review.");
					pull.state = "MERGED";
					git(origin, "update-ref", "-d", `refs/heads/${pull.branch}`, head);
					return "";
				}
				throw new Error(`Unexpected GitHub CLI command: ${args.join(" ")}`);
			},
		},
	});
	const { project, root } = run.fixture;
	const origin = join(root, "scratch origin");
	return {
		run, origin, pulls, created, mergeHeads,
		get views() { return views; },
		set viewError(error: Error | undefined) { viewError = error; },
	};
}

test("a plan's pull request follows its pushed and reviewed head through merge", async () => {
	const log: string[] = [];
	let plans: Parameters<NonNullable<Fixture["options"]["onPlans"]>>[0];
	const github = await setupPulls({
		onPlans: value => { plans = value; },
		onStep: event => log.push(event),
	});
	const { run, origin, pulls, created, mergeHeads } = github;
	const { fixture, watch, worktrees, runs } = run;
	const { project } = fixture;
	git(fixture.root, "clone", "--bare", "-q", project, origin);
	git(origin, "branch", "-m", "main", "trunk");
	git(project, "remote", "add", "origin", origin);

	const { plan, build, chat } = await startBuild(run);
	const firstLane = worktrees[0]!;
	const { branch } = firstLane;
	expect(build.branch).toBe(branch);
	expect(pulls.size).toBe(0);

	function push(message: string) {
		git(firstLane.path, "commit", "--allow-empty", "-qm", message);
		git(firstLane.path, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
		return git(firstLane.path, "rev-parse", "HEAD").trim();
	}
	const firstHead = push("Implement export retries");
	await endImplementerRun();
	const pull = await until(() => pulls.get(branch));
	expect(pull).toEqual({
		number: 11, branch, base: "trunk", title: plan.title, body: planText,
		isDraft: true, headRefOid: firstHead, state: "OPEN",
	});

	async function startReviewer(part?: string) {
		fixture.script(tool("agent_start", { role: "reviewer", ...(part ? { part } : {}) }, part ?? "start-for-pull"),
			fauxAssistantMessage("Review started."), fauxAssistantMessage("Review finished."));
		await fixture.request({ op: "wait", submission: await wake(run, "Start the reviewer.", chat) });
		const withReviewer = await watch.until("builds", event =>
			event.builds[0]?.agents.some(agent => agent.role === "reviewer" && agent.part === part) === true);
		await until(() => fixture.channel.isIdle());
		return withReviewer.builds[0]!.agents.find(agent => agent.role === "reviewer" && agent.part === part)!;
	}
	const reviewer = await startReviewer();
	await startReviewer("exports");

	let update = 0;
	async function saveReview(chat: number, review: string, head: string, phase: "finished" | "queued" = "finished") {
		const card: Extract<ReviewCard, { kind: "review" }> = {
			kind: "review", review, source: "lane", label: "Review the plan", recovered: false, notify: false,
			range: { branch, base: firstHead, head, commits: 1 }, phase, stage: null, stages: [],
			finished: phase === "finished" ? { units: 2, byReviewLane: { humanRequired: 2, humanSuggested: 0, static: 0, agentic: 0 }, needJudgment: 2, complete: true, gaps: 0, undecoded: 0 } : null,
			links: phase === "finished" ? { batch: "/batch", desk: "/desk" } : null,
			stopped: null, newCommits: null, updatedAt: ++update,
		};
		await run.harness.commit(async tx => {
			(await tx.doc(ReviewCardsDoc, chat as ConversationId)).cards[review] = card;
		}, context);
	}
	async function publish(chat: number, review: string, head: string) {
		await saveReview(chat, review, head);
		const event = await watch.until("builds", event => event.builds[0]?.review?.review === review);
		expect(EventSchema.parse(event)).toEqual(event);
		return event.builds[0]!.review;
	}
	async function endImplementerRun() {
		const prior = runs.length;
		fixture.script(fauxAssistantMessage("Work finished."));
		await fixture.request({ op: "wait", submission: await wake(run, "Check export retries.", chat) });
		await until(() => runs.slice(prior).some(event => event.chat === chat && event.outcome === "done"));
	}
	await saveReview(chat, "zzz-implementer-review", firstHead);
	await endImplementerRun();
	expect(pull.isDraft).toBe(true);
	expect(plans?.humanRequired).toBeUndefined();
	expect(await publish(reviewer.chat, "reviewer-review-1", firstHead)).toEqual({
		chat: reviewer.chat, review: "reviewer-review-1", phase: "finished", head: firstHead, humanRequired: 2, desk: "/desk",
	});
	await until(() => !pull.isDraft);
	expect(plans).toMatchObject({ branches: [branch], humanRequired: 2 });
	await until(() => fixture.channel.isIdle());
	const readyViews = github.views;
	await saveReview(reviewer.chat, "reviewer-review-2", firstHead, "queued");
	await saveReview(reviewer.chat, "reviewer-review-1", firstHead);
	await until(() => fixture.channel.isIdle());
	expect(github.views).toBe(readyViews);

	const head = push("Cover one more retry");
	const request = { op: "build-merge", author: OWNER, build: build.id, number: 11, head } satisfies Request;
	await expect(fixture.request(request)).rejects.toThrow("The plan's reviewer has not finished a review of this pull request head.");
	expect(pull.state).toBe("OPEN");
	expect(mergeHeads).toEqual([]);
	await expect(fixture.request({ ...request, head: firstHead })).rejects.toThrow("Head commit has changed since the last review.");
	await endImplementerRun();
	await until(() => pull.isDraft);
	expect(pull.headRefOid).toBe(head);
	await publish(reviewer.chat, "reviewer-review-2", head);
	await until(() => !pull.isDraft);
	await saveReview(reviewer.chat, "reviewer-review-1", firstHead);
	await until(() => fixture.channel.isIdle());

	await expect(fixture.request({ ...request, author: "teammate" })).rejects.toThrow("only its owner");
	await expect(fixture.request({ ...request, author: "agent@other" })).rejects.toThrow("Only a person");
	expect(pull.state).toBe("OPEN");
	expect(await Bun.file(join(firstLane.path, "README.md")).exists()).toBe(true);
	await fixture.request({ op: "build-stop", author: OWNER, build: build.id });
	await buildAt(watch, 0, "stopped");
	expect(plans).toMatchObject({ branches: [branch], humanRequired: 2 });

	const [, dirtyLane, movedLane] = worktrees;
	git(dirtyLane!.path, "reset", "--hard", head);
	await writeFile(join(dirtyLane!.path, "local.txt"), "uncommitted review notes");
	await Promise.all([fixture.request(request), fixture.request(request)]);
	const merged = await watch.until("builds", event => event.builds[0]?.merged?.number === 11);
	expect(EventSchema.parse(merged)).toEqual(merged);
	expect(merged.builds[0]).toMatchObject({
		merged: { number: 11 }, review: { review: "reviewer-review-2", head },
		agents: [{ state: "done" }, { state: "done" }, { state: "done" }],
	});
	expect(pull.state).toBe("MERGED");
	expect(mergeHeads).toEqual([firstHead, head]);
	expect(plans).toBeUndefined();
	expect(await Bun.file(join(firstLane.path, "README.md")).exists()).toBe(false);
	expect(git(project, "branch", "--list", branch)).toBe("");
	expect(await readFile(join(dirtyLane!.path, "local.txt"), "utf8")).toBe("uncommitted review notes");
	expect(await Bun.file(join(movedLane!.path, "README.md")).exists()).toBe(true);
	expect(git(project, "rev-parse", `refs/heads/${movedLane!.branch}`).trim()).toBe(firstHead);
	const recorded = (await run.harness.snapshot(LanesDoc, context))!.lanes;
	expect(Object.values(recorded).map(lane => lane.path)).toEqual(expect.arrayContaining([dirtyLane!.path, movedLane!.path]));
	expect(Object.values(recorded).map(lane => lane.path)).not.toContain(firstLane.path);
	expect(log.filter(event => event.startsWith("pull.") && event !== "pull.merge.failed")).toEqual([
		"pull.branch.missing", "pull.draft.opened", "pull.ready", "pull.review.stale", "pull.ready", "pull.merged",
	]);

	const other = await run.draft(revisedText);
	expect(other.id).not.toBe(plan.id);
	fixture.script(() => {
		const lane = worktrees[3]!;
		git(lane.path, "push", "-q", "origin", `HEAD:refs/heads/${lane.branch}`);
		pulls.set(lane.branch, {
			number: 27, branch: lane.branch, base: "trunk", title: "A person's draft", body: "Existing text",
			isDraft: true, headRefOid: git(lane.path, "rev-parse", "HEAD").trim(), state: "OPEN",
		});
		return fauxAssistantMessage("Second plan ready.");
	});
	await run.approve(other);
	const second = await buildAt(watch, 1, "started");
	expect(second.branch).toBe(worktrees[3]!.branch);
	expect(second.branch).not.toBe(branch);
	expect(second.review).toBeUndefined();
	await until(() => fixture.channel.isIdle());
	expect(pulls.get(second.branch!)).toMatchObject({ number: 27, title: "A person's draft", body: "Existing text", isDraft: true });
	expect(created).toEqual([branch]);
});

async function invoke(fixture: Fixture, text: string, chat?: number) {
	const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text, chat });
	return submission;
}

/** The base the channel recorded for the lane at `path`, where its Diff and reviews start. */
async function recordedBase(run: Awaited<ReturnType<typeof setup>>, path: string) {
	return Object.values((await run.harness.snapshot(LanesDoc, context))!.lanes).find(lane => lane.path === path)?.base;
}

async function wake(run: Awaited<ReturnType<typeof setup>>, text: string, chat: number) {
	const conversation = (await run.harness.conversation(chat as ConversationId, context))!;
	return (await conversation.submit({ type: "input", content: `${OWNER}: ${text}` }, context)).id;
}

async function askScope(run: Awaited<ReturnType<typeof setup>>, chat: number, call: string, scope?: string[], ...followUp: FauxResponseStep[]) {
	const watch = await run.fixture.watch({ op: "watch", chat });
	run.fixture.script(tool("neuve_query", { question: call, ...(scope ? { scope } : {}) }, call), fauxAssistantMessage("Read finished."), ...followUp);
	await run.fixture.request({ op: "wait", submission: await wake(run, "Read scope.", chat) });
	return watch.until("result", event => event.call === call);
}

// A channel default or inherited selection would expose the host tool in chats with no approved-plan assignment.
test("the sandbox bridge serves scope reads only to plan agents, including after a restart", async () => {
	const run = await setup();
	const seen: boolean[][] = [];
	const probe: FauxResponseStep = ({ messages }) => {
		seen.push([false, true].map(ownTools =>
			policy(messages, async () => ({ content: [] }), undefined, { ownTools }).tools.some(tool => tool.name === "neuve_query")));
		return fauxAssistantMessage("Ready.");
	};
	run.fixture.script(probe);
	await run.fixture.request({ op: "wait", submission: await invoke(run.fixture, "Check which tools I can use.") });
	const { chat } = await startBuild(run, probe);
	await run.fixture.restart();
	run.fixture.script(probe);
	await run.fixture.request({ op: "wait", submission: await wake(run, "Check tools after reopening.", chat) });
	const source = (await run.harness.conversation(chat as ConversationId, context))!;
	const entry = (await source.context(context)).entries.at(-1)!;
	const fork = await source.fork(entry.id, { ownership: { kind: "ownerless" } }, context);
	run.fixture.script(probe);
	await (await fork.submit({ type: "input", content: "Check tools in this fork." }, context)).wait(context);
	expect(seen).toEqual([[false, false], [true, true], [true, true], [false, false]]);
});

// Plain Ace can start a plan's agent even when the worker has no Neuve query hook.
test("the brief and the sandbox bridge omit scope reads when the host cannot run them", async () => {
	const run = await setup({ withoutQuery: true });
	const { agent } = await startBuild(run, ({ messages }) => {
		expect(policy(messages, async () => ({ content: [] }), undefined, { ownTools: true }).tools.map(tool => tool.name)).toContain("agent_start");
		expect(policy(messages, async () => ({ content: [] }), undefined, { ownTools: true }).tools.map(tool => tool.name)).not.toContain("neuve_query");
		return fauxAssistantMessage("Ready.");
	});
	const { text } = await agent.until("message");
	expect(text).toContain(planText);
	expect(text).not.toMatch(/neuve_query|neuve query/);
	expect(text).not.toContain(run.plans);
});

// A host checkout has no way to tell which guest asked for the plan.
test.each(["worktrees", "isolates"] as const)("scope reads with %s reach the host on the right branch with the base, plan first and calling agent", async mode => {
	const isolated = mode === "isolates";
	const requests: Parameters<Parameters<typeof planScopeRead>[2]>[0][] = [];
	const run = await setup({ ...(isolated && { isolates: door().isolates }), query: async request => {
		requests.push(request);
		return { query: request.question };
	} });
	const { chat, plan } = await startBuild(run);
	for (const [role, args] of [
		["reviewer", { role: "reviewer" }],
		["implementer", { role: "implementer", part: "parser", brief: "Implement the parser." }],
	] as const) {
		run.fixture.script(tool("agent_start", args, `start-${role}`), fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."));
		if (role === "implementer") run.fixture.script(fauxAssistantMessage("Planning heard the notice."));
		await run.fixture.request({ op: "wait", submission: await wake(run, "Start another agent.", chat) });
		await until(() => run.fixture.channel.isIdle());
	}
	const { builds } = await run.watch.until("builds", event => event.builds[0]?.agents.length === 3);
	const [primary, reviewer, second] = builds[0]!.agents;
	const { chats } = await run.fixture.channel.info();
	const lane = (id: number) => {
		const path = chats.find(chat => chat.id === id)!.cwd;
		return run.worktrees.find(tree => tree.path === path)!;
	};
	for (const [index, { chat: caller }] of [primary!, reviewer!, second!].entries()) {
		const question = `Read ${index}.`;
		const expectedQuestion = index === 2 ? 'For path scope "parser": Read 2.' : question;
		const followUp = caller === second!.chat ? [fauxAssistantMessage("Planning heard the notice.")] : [];
		const result = await askScope(run, caller, question, ["README.md"], ...followUp);
		expect(result).toMatchObject({ error: false, text: JSON.stringify({ query: expectedQuestion }) });
		const worktree = lane(caller);
		const repository = isolated ? run.fixture.project : worktree.path;
		const reviewing = caller === reviewer!.chat;
		const planPath = requests[index]!.scope[0]!;
		expect(dirname(planPath)).toBe(run.plans);
		expect(await readFile(planPath, "utf8")).toBe(planText);
		expect(requests[index]).toEqual({
			repository, revision: git(repository, "rev-parse", `${worktree.base}^{commit}`).trim(), question: expectedQuestion,
			...(isolated || reviewing ? { branch: reviewing ? lane(primary!.chat).branch : worktree.branch } : {}),
			scope: [planPath, join(repository, "README.md")],
			plan: { path: planPath, sha256: plan.hash },
			requester: { _tag: "Agent", harness: "neuve-pi", sessionId: "one", subagentId: String(caller) },
		});
	}
});

async function approveRevisionDuringWork(run: Awaited<ReturnType<typeof setup>>, chat: number) {
	const live = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	try {
		run.fixture.script(async () => {
			live.resolve();
			await release.promise;
			return fauxAssistantMessage("Ready for fixes.");
		});
		const submission = await wake(run, "Review requested changes.", chat);
		await live.promise;
		const revision = await run.draft(revisedText);
		await run.approve(revision);
		const first = await buildAt(run.watch, 0, "started");
		expect((await buildAt(run.watch, 1, "delivered")).state).toMatchObject({ to: first.id });
		release.resolve();
		await run.fixture.request({ op: "wait", submission });
		await until(() => run.fixture.channel.isIdle());
		return revision;
	} finally {
		release.resolve();
	}
}

// An agent can read again in the same round or during fixes after a plan revision.
test("later and fix-round reads name the approved plan again", async () => {
	const named: string[] = [];
	let originalPath: string;
	const run = await setup({ query: async ({ question, scope }) => {
		named.push(await readFile(scope[0]!, "utf8"));
		originalPath ??= scope[0]!;
		return { query: question, scope: [{ title: originalPath, ref: { path: originalPath } }] };
	} });
	const { chat, plan } = await startBuild(run);
	expect((await askScope(run, chat, "First read")).error).toBe(false);
	await writeFile(originalPath!, "Changed outside the channel.");
	expect((await askScope(run, chat, "Later read")).error).toBe(false);
	await approveRevisionDuringWork(run, chat);
	const result = await askScope(run, chat, "Fix-round read");
	expect(result.error).toBe(false);
	const label = `${plan.title} (${plan.hash})`;
	expect(JSON.parse(result.text).scope).toEqual([{ title: label, ref: { path: label } }]);
	expect(result.text).not.toContain(run.plans);
	expect(named).toEqual([planText, planText, revisedText]);
});

// Closing after the memo commit but before the tool result forces pi to re-enter the original call.
test("a replayed scope call returns the saved answer and reads once", async () => {
	const asked: string[] = [];
	const saved = Promise.withResolvers<void>();
	let replay = false;
	const run = await setup({
		query: async ({ question }) => {
			asked.push(question);
			return { query: question };
		},
		wrapTool(tool) {
			if (tool.name !== "neuve_query") return tool;
			return { ...tool, async execute(args, api, context) {
				const result = await tool.execute(args, api, context);
				if (!replay) {
					replay = true;
					const interrupted = new Promise<void>(resolve => context.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
					saved.resolve();
					await interrupted;
					context.abortSignal?.throwIfAborted();
				}
				return result;
			} };
		},
	});
	const { chat } = await startBuild(run);
	run.fixture.script(tool("neuve_query", { question: "Find exports." }, "resume-scope"), fauxAssistantMessage("Read finished."));
	await wake(run, "Read scope.", chat);
	await saved.promise;
	await run.fixture.restart();
	const watch = await run.fixture.watch({ op: "watch", chat });
	expect(await watch.until("result", event => event.call === "resume-scope")).toMatchObject({ error: false, text: '{"query":"Find exports."}' });
	expect(asked).toEqual(["Find exports."]);
});

// A link swapped in at the plan read can point to bytes that match the approved hash.
test("scope restores the approved plan when a link is swapped in at open", async () => {
	const run = await setup();
	const { chat } = await startBuild(run);
	await askScope(run, chat, "Materialize the plan");
	const [file] = await fs.readdir(run.plans);
	const path = join(run.plans, file!);
	const outside = join(run.fixture.root, "outside.md");
	await writeFile(outside, planText);
	let swapped = false;
	const swap = async () => {
		swapped = true;
		await fs.unlink(path);
		await symlink(outside, path);
	};
	const lstat = fs.lstat;
	const open = fs.open;
	const beforeRead = spyOn(fs, "lstat").mockImplementation(async (...args) => {
		const entry = await lstat(...args);
		if (args[0] === path && !swapped) await swap();
		return entry;
	});
	const atOpen = spyOn(fs, "open").mockImplementation(async (...args) => {
		if (args[0] === path && !swapped) await swap();
		return open(...args);
	});
	try {
		expect(await askScope(run, chat, "Read the approved plan")).toMatchObject({ error: false });
	} finally {
		atOpen.mockRestore();
		beforeRead.mockRestore();
	}
	expect(swapped).toBe(true);
	expect((await lstat(path)).isFile()).toBe(true);
	expect(await readFile(path, "utf8")).toBe(planText);
});

// The query receives only bounded real paths and its public answer can cite the plan without exposing its folder.
test("scope paths reject escapes and scope answers redact plan paths from citations, gaps and errors", async () => {
	const calls: string[] = [];
	const run = await setup({ query: async ({ question, scope: [path] }) => {
		calls.push(question);
		if (question === "Broken read") throw new Error(`Could not read ${path}`);
		return { query: question, scope: [{ title: path, ref: { path } }], scope_gaps: [`${path}: The held copy could not be read.`], retrieval: { status: "error", error: `Could not read ${path}` } };
	} });
	const { chat, plan } = await startBuild(run);
	const outside = join(run.fixture.root, "outside.md");
	await writeFile(outside, "Private");
	await symlink(outside, join(run.worktrees[0]!.path, "escape.md"));
	await symlink(run.fixture.root, join(run.worktrees[0]!.path, "escape-dir"), "dir");
	const valid = await askScope(run, chat, "Read notes");
	const label = `${plan.title} (${plan.hash})`;
	expect(JSON.parse(valid.text)).toMatchObject({
		scope: [{ title: label, ref: { path: label } }],
		scope_gaps: [`${label}: The held copy could not be read.`],
		retrieval: { status: "error", error: `Could not read ${label}` },
	});
	expect(valid.text).not.toContain(run.plans);
	const broken = await askScope(run, chat, "Broken read");
	expect(broken).toMatchObject({ error: true, text: `The host could not read scope for question "Broken read" (Could not read ${label}). Ask the channel owner to check the worker before retrying.` });
	expect(broken.text).not.toContain(run.plans);
	const denied = await askScope(run, chat, "Read invalid paths", [outside, "escape.md", "bad\0path", "escape-dir/missing.md"]);
	expect(denied).toMatchObject({
		error: true,
		text: `scope[0] received ${JSON.stringify(outside)} outside the allowed roots and scope[1] received "escape.md" through a link and scope[2] received "bad\\u0000path" but paths cannot contain NUL bytes and scope[3] received "escape-dir/missing.md" through a link, so name files inside the repository, its worktrees or this channel's plans folder and name each linked file by a path with no link in it.`,
	});
	expect(calls).toEqual(["Read notes", "Broken read"]);
});

test.each(["file", "folder"] as const)("scope refuses an in-root linked %s", async (kind) => {
	const run = await setup();
	const { chat } = await startBuild(run);
	const { path } = run.worktrees[0]!;
	await Bun.write(join(path, "target", "notes.md"), "Scope fixture.");
	const name = kind === "file" ? "alias.md" : "alias/notes.md";
	await symlink(
		join(path, kind === "file" ? "target/notes.md" : "target"),
		join(path, kind === "file" ? name : "alias"),
	);
	const result = await askScope(run, chat, "Read linked scope", [name]);
	expect(result).toMatchObject({ error: true, text: expect.stringContaining(`scope[0] received ${JSON.stringify(name)} through a link`) });
});

// A reviewer can appear to start while reading another chat's context or getting a revision as its first input.
test("a reviewer starts fresh on the asking implementer's branch head", async () => {
		const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let startingReviewer = false;
	const run = await setup({
		onStep(step) {
			if (!startingReviewer || step !== "build.chat") return;
			startingReviewer = false;
			const conversation = run.harness.conversation.bind(run.harness);
			const lookup = spyOn(run.harness, "conversation").mockImplementationOnce(async (chat, context) => {
				lookup.mockRestore();
				held.resolve();
				await release.promise;
				return conversation(chat, context);
			});
		},
	});
	const { fixture } = run;
	const summary = "The channel summary contains an unrelated design.";
	const privateText = "An implementer's account must not reach the reviewer.";
	let implementerPrompt = "";
	let reviewerPrompt = "";
	let reviewerRoles: string[] = [];
	const answer: FauxResponseStep = request => {
		const messages = request.messages.filter(message => message.role !== "system");
		if (messages.length === 1) {
			reviewerRoles = messages.map(message => message.role);
			reviewerPrompt = getCurrentSystemPrompt(request.messages);
			return fauxAssistantMessage("Review started fresh.");
		}
		return fauxAssistantMessage("Reviewer requested.");
	};
	try {
		fixture.script(tool("channel", { summary }, "write-summary"), fauxAssistantMessage("Summary saved."));
		await fixture.request({ op: "wait", submission: await invoke(fixture, "Save the summary.") });
		const { build, chat, agent } = await startBuild(run, request => {
			implementerPrompt = getCurrentSystemPrompt(request.messages);
			return fauxAssistantMessage("Ready.");
		});
		await fixture.request({ op: "select", author: OWNER, chat, effort: "low" });
		const implementer = run.worktrees[0]!;
		git(implementer.path, "commit", "--allow-empty", "-m", "Review this work");
		const head = git(implementer.path, "rev-parse", "HEAD").trim();
		fixture.script(tool("agent_start", { role: "reviewer" }, "start-reviewer"));
		startingReviewer = true;
		const submission = await wake(run, privateText, chat);
		await held.promise;
		const revision = await run.draft(revisedText);
		await run.approve(revision);
		await agent.until("queue", event => event.messages.some(message => message.text === revisedText));
		fixture.script(answer, answer);
		release.resolve();
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		expect(await agent.until("result", event => event.call === "start-reviewer")).toMatchObject({ error: false, text: "The reviewer started." });
		const event = await run.watch.until("builds", event => event.builds[0]?.agents.some(agent => agent.role === "reviewer") ?? false);
		const reviewer = event.builds[0]!.agents.find(agent => agent.role === "reviewer")!;
		const watch = await fixture.watch({ op: "watch", chat: reviewer.chat });
		await watch.until("reply", event => event.text === "Review started fresh.");
		const message = await watch.until("message");
		expect(watch.of("message")).toEqual([message]);
		expect(message).toMatchObject({ system: { kind: "neuve:build:brief", build: build.id } });
		for (const text of [revision.title, revision.hash, revisedText, `Review the implementer's work on branch ${implementer.branch}.`, "neuve_query", "agent_message"]) {
			expect(message.text).toContain(text);
		}
		expect(message.text).toContain(postReviewPushGuidance);
		expect(message.text).toContain("If asked to review a new head, review it and request a fresh Neuve review once you approve it.");
		expect(message.text).not.toContain(run.plans);
		expect(message.text).not.toContain(privateText);
		expect(reviewerRoles).toEqual(["user"]);
		expect(implementerPrompt).toContain(summary);
		expect(reviewerPrompt).not.toContain(summary);
		expect(reviewerPrompt).not.toContain(privateText);
		const info = (await fixture.channel.info()).chats.find(chat => chat.id === reviewer.chat);
		const worktree = run.worktrees[1]!;
		expect(info).toMatchObject({ build: { id: build.id, role: "reviewer" }, model: MODEL, effort: "low", cwd: worktree.path });
		expect(info).not.toHaveProperty("parent");
		expect(git(worktree.path, "rev-parse", "HEAD").trim()).toBe(head);
		expect(git(worktree.path, "branch", "--show-current").trim()).not.toBe(implementer.branch);
	} finally {
		release.resolve();
	}
});

// A later implementer needs the plan's current commits, its own lane, and its path-scope brief.
test("a second implementer starts from the plan's branch with the approved settings and its own brief", async () => {
	const run = await setup();
	const { fixture } = run;
	const { plan, build, chat, agent } = await startBuild(run);
	const planLane = run.worktrees[0]!;
	const cut = await commitFile(planLane.path, "export.txt", "export from the first implementer\n");
	await fixture.request({ op: "select", author: OWNER, chat, effort: "low" });
	const brief = "Build the export parser and exercise its failure path.";
	fixture.script(tool("agent_start", { role: "implementer", part: "parser", brief }, "start-part"),
		fauxAssistantMessage("Ready for the part."), fauxAssistantMessage("Ready for the part."),
		fauxAssistantMessage("Planning heard the notice."));
	await fixture.request({ op: "wait", submission: await wake(run, "Start the parser work.", chat) });
	expect(await agent.until("result", event => event.call === "start-part")).toMatchObject({
		error: false, text: "The implementer for parser started.",
	});
	const event = await run.watch.until("builds", event => event.builds[0]?.agents.length === 2);
	const started = event.builds[0]!.agents[1]!;
	expect(started).toMatchObject({ by: chat, role: "implementer", part: "parser" });
	const worktree = run.worktrees[1]!;
	expect(worktree.path).not.toBe(run.worktrees[0]!.path);
	expect(git(worktree.path, "branch", "--show-current").trim()).toBe(worktree.branch);
	expect(worktree.branch).not.toBe(run.worktrees[0]!.branch);
	expect(await recordedBase(run, worktree.path)).toBe(cut);
	expect(git(worktree.path, "rev-parse", "HEAD").trim()).toBe(cut);
	expect(await readFile(join(worktree.path, "export.txt"), "utf8")).toBe("export from the first implementer\n");
	const watch = await fixture.watch({ op: "watch", chat: started.chat });
	const message = await watch.until("message");
	expect(message).toMatchObject({ system: { kind: "neuve:build:brief", build: build.id } });
	for (const text of [plan.title, plan.hash, planText, worktree.branch, "neuve_query", "Load the Neuve skill."]) expect(message.text).toContain(text);
	expect(message.text).toContain(`Use agent_land to land it on ${planLane.branch}.`);
	expect(message.text).toContain(`If agent_land asks you to merge, merge ${planLane.branch} into your lane and call it again.`);
	expect(message.text).not.toContain(run.plans);
	expect(message.text.split("\n\n").at(-1)).toBe(brief);
	const info = (await fixture.channel.info()).chats.find(chat => chat.id === started.chat);
	expect(info).toMatchObject({ effort: "high", model: MODEL, cwd: worktree.path, build: { id: build.id, role: "implementer", part: "parser" } });
	expect(info).not.toHaveProperty("parent");
	await until(() => fixture.channel.isIdle());

	const requestReview = async (from: number, part: string, branch: string) => {
		fixture.script(tool("agent_start", { role: "reviewer", part }, `review-${part}`),
			fauxAssistantMessage("Ready to review."), fauxAssistantMessage("Ready to review."));
		if (from === started.chat) fixture.script(fauxAssistantMessage("Planning heard the notice."));
		await fixture.request({ op: "wait", submission: await wake(run, "Ask for a reviewer.", from) });
		const event = await run.watch.until("builds", event => event.builds[0]?.agents.some(agent => agent.role === "reviewer" && agent.part === part) ?? false);
		const reviewer = event.builds[0]!.agents.find(agent => agent.role === "reviewer" && agent.part === part)!;
		const watch = await fixture.watch({ op: "watch", chat: reviewer.chat });
		expect((await watch.until("message")).text).toContain(`Review the implementer's work on branch ${branch}.`);
		await until(() => fixture.channel.isIdle());
		return reviewer.chat;
	};
	const reviewer = await requestReview(started.chat, "parser", worktree.branch);
	await requestReview(reviewer, "whole plan", run.worktrees[0]!.branch);
});

async function commitFile(path: string, file: string, content: string) {
	await writeFile(join(path, file), content);
	git(path, "add", "--", file);
	git(path, "commit", "-qm", `Change ${file}`);
	return git(path, "rev-parse", "HEAD").trim();
}

// The first implementer's work is already on the plan's branch when its turn ends.
test("the first implementer ends its turn done on the plan's branch", async () => {
	const run = await setup();
	let head: string | undefined;
	const { chat } = await startBuild(run, async () => {
		head = await commitFile(run.worktrees[0]!.path, "README.md", "Updated by the first implementer\n");
		return fauxAssistantMessage("Ready.");
	});
	const ended = await run.watch.until("builds", event => event.builds[0]?.agents[0]?.state === "done");
	const [build] = ended.builds;
	const lane = run.worktrees[0]!;
	expect(build).toMatchObject({ branch: lane.branch, agents: [{ chat, role: "implementer", state: "done" }] });
	expect(git(lane.path, "rev-parse", `refs/heads/${lane.branch}`).trim()).toBe(head);
	expect(ended.messages).toEqual([]);
	expect((await watchAgentThread(run)).of("message")).toEqual([
		expect.objectContaining({ author: "agent@1", to: `agent@${chat}` }),
	]);
});

async function startPathScope(run: Awaited<ReturnType<typeof setup>>) {
	const { fixture, watch, worktrees } = run;
	const { chat, agent } = await startBuild(run);
	fixture.script(tool("agent_start", { role: "implementer", part: "README.md", brief: "Update the README." }, "start-part"),
		fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."));
	await fixture.request({ op: "wait", submission: await wake(run, "Start the README update.", chat) });
	expect(await agent.until("result", event => event.call === "start-part")).toMatchObject({ error: false });
	const { builds: [build] } = await watch.until("builds", event => event.builds[0]?.agents.length === 2);
	const scoped = build!.agents[1]!.chat;
	const scopedWatch = await fixture.watch({ op: "watch", chat: scoped });
	await scopedWatch.until("reply", reply => reply.text === "Ready.");
	await until(() => fixture.channel.isIdle());
	const origin = join(fixture.root, "scratch origin");
	git(fixture.root, "clone", "--bare", "-q", fixture.project, origin);
	git(fixture.project, "remote", "add", "origin", origin);
	return {
		build: build!.id, chat, agent, scoped, origin, plan: worktrees[0]!, lane: worktrees[1]!,
		async land(call: string, { reply = fauxAssistantMessage("Landing checked."), notice = false }: {
			reply?: FauxResponseStep; notice?: boolean;
		} = {}, ...followUp: FauxResponseStep[]) {
			fixture.script(tool("agent_land", {}, call), reply, ...followUp);
			if (notice) fixture.script(fauxAssistantMessage("Planning heard the notice."));
			await fixture.request({ op: "wait", submission: await wake(run, "Land the README update.", scoped) });
			await until(() => fixture.channel.isIdle());
			return scopedWatch.until("result", event => event.call === call);
		},
	};
}

async function askForPathScope(run: Awaited<ReturnType<typeof setup>>, chat: number, part: string, needs?: string[], ...followUp: FauxResponseStep[]) {
	const { fixture } = run;
	const watch = await fixture.watch({ op: "watch", chat });
	const call = crypto.randomUUID();
	fixture.script(tool("agent_start", { role: "implementer", part, brief: `Update ${part}.`, ...(needs ? { needs } : {}) }, call),
		fauxAssistantMessage("Asked for the path scope."), ...followUp);
	await fixture.request({ op: "wait", submission: await wake(run, `Start ${part}.`, chat) });
	return watch.until("result", event => event.call === call);
}

test("agent_start refuses a path scope that needs itself", async () => {
	const run = await setup();
	const { chat } = await startBuild(run);
	expect(await askForPathScope(run, chat, "README.md", ["README.md"])).toMatchObject({
		error: true, text: expect.stringContaining('"README.md" cannot need itself'),
	});
});

test("agent_start refuses an unknown need and names the plan's path scopes", async () => {
	const run = await setup();
	const { chat } = await startPathScope(run);
	expect(await askForPathScope(run, chat, "tests", ["parser"])).toMatchObject({
		error: true, text: expect.stringContaining('There is no start for "parser" in this plan. The plan has starts for "README.md".'),
	});
});

test("the builds watch shows a path scope held, then started with its needs at the landed head", async () => {
	const steps: { step: string; fields?: Record<string, unknown> }[] = [];
	const run = await setup({
		onStep(step, fields) {
			if (fields?.part === "tests" || step === "build.agent.landed") steps.push({ step, fields });
		},
	});
	const { fixture, watch } = run;
	const { build, chat, scoped, plan, lane, land } = await startPathScope(run);
	const held = { error: false, text: `The start for "tests" is held until "README.md" lands on the plan's branch.` };
	expect(await askForPathScope(run, chat, "tests", ["README.md"], fauxAssistantMessage("Planning heard what is held."))).toMatchObject(held);
	await until(() => fixture.channel.isIdle());
	expect(await askForPathScope(run, chat, "tests", [])).toMatchObject(held);
	expect(run.worktrees).toHaveLength(2);
	expect((await fixture.channel.info()).chats.map(chat => chat.id)).toEqual([1, chat, scoped]);
	const heldEvent = await watch.until("builds", event => event.builds[0]?.held !== undefined);
	const [heldBuild] = heldEvent.builds;
	expect(heldBuild?.held).toEqual([{ part: "tests", needs: ["README.md"] }]);
	expect(heldBuild?.agents.map(agent => agent.chat)).toEqual([chat, scoped]);
	expect(heldBuild?.agents[1]).not.toHaveProperty("needs");

	const head = await commitFile(lane.path, "README.md", "Instructions for the tests\n");
	expect(await land("land-readme", {}, fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."))).toMatchObject({
		error: false, text: `Landed ${head} on ${plan.branch}.`,
	});
	const released = await watch.until("builds", event => event.builds[0]?.agents[2]?.part === "tests");
	const [releasedBuild] = released.builds;
	const releasedAgent = releasedBuild!.agents[2]!;
	expect(releasedBuild).not.toHaveProperty("held");
	expect(releasedAgent).toMatchObject({ role: "implementer", part: "tests", needs: ["README.md"] });
	const dependent = await fixture.watch({ op: "watch", chat: releasedAgent.chat });
	expect((await dependent.until("message")).text).toContain("Update tests.");
	expect(run.worktrees).toHaveLength(3);
	const worktree = run.worktrees[2]!;
	expect(await recordedBase(run, worktree.path)).toBe(head);
	expect(git(worktree.path, "rev-parse", "HEAD").trim()).toBe(head);
	expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(head);
	expect(steps.filter(({ step }) => step.startsWith("build.agent."))).toMatchObject([
		{ step: "build.agent.recorded", fields: { build, role: "implementer", part: "tests" } },
		{ step: "build.agent.held", fields: { build, role: "implementer", part: "tests", needs: ["README.md"] } },
		{ step: "build.agent.landed", fields: { build, part: "README.md", head, branch: plan.branch } },
		{ step: "build.agent.released", fields: { build, role: "implementer", part: "tests", needs: ["README.md"] } },
		{ step: "build.agent.started", fields: { build, role: "implementer", part: "tests" } },
	]);
});

test("a need at the plan's tip keeps its dependent held until it records a landing", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, scoped, plan, lane } = await startPathScope(run);
	expect(git(lane.path, "rev-parse", "HEAD")).toBe(git(plan.path, "rev-parse", "HEAD"));
	expect(await askForPathScope(run, chat, "tests", ["README.md"], fauxAssistantMessage("Planning heard what is held."))).toMatchObject({
		error: false, text: expect.stringContaining('is held until "README.md" lands'),
	});
	await until(() => fixture.channel.isIdle());
	fixture.script(fauxAssistantMessage("Stopped for now."), fauxAssistantMessage("Planning heard the notice."));
	expect(await fixture.request({ op: "wait", submission: await wake(run, "Check the README.", scoped) })).toBe("done");
	const text = `The turn for path scope "README.md" ended on branch "${lane.branch}". Its work has not landed on the plan's branch. The host is holding starts for "tests" until "README.md" lands.`;
	await watch.until("message", message => message.text === text);
	expect(run.worktrees).toHaveLength(2);
	expect(watch.of("builds").at(-1)?.builds[0]?.agents.map(agent => agent.chat)).toEqual([chat, scoped]);
});

test("a failed need holds its dependent while independent work starts and releases it after landing", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, scoped, plan, lane } = await startPathScope(run);
	expect(await askForPathScope(run, chat, "tests", ["README.md"], fauxAssistantMessage("Planning heard what is held."))).toMatchObject({
		error: false, text: expect.stringContaining('is held until "README.md" lands'),
	});
	await until(() => fixture.channel.isIdle());
	fixture.script(failedResponse(), fauxAssistantMessage("Planning heard the failure."), fauxAssistantMessage("Implementation heard the failure."));
	expect(await fixture.request({ op: "wait", submission: await wake(run, "Update the README.", scoped) })).toBe("unanswered");
	await watch.until("message", message => message.author === `agent@${scoped}`
		&& message.text.includes('The host is holding starts for "tests" until "README.md" lands.'));
	await until(() => fixture.channel.isIdle());

	expect(await askForPathScope(run, chat, "exports", undefined, fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."))).toMatchObject({
		error: false, text: "The implementer for exports started.",
	});
	await until(() => fixture.channel.isIdle());
	const agents = watch.of("builds").at(-1)!.builds[0]!.agents;
	expect(agents.slice(1)).toMatchObject([
		{ part: "README.md", state: "failed" }, { part: "exports" },
	]);
	expect(run.worktrees).toHaveLength(3);

	const exportsHead = await commitFile(run.worktrees[2]!.path, "exports.md", "Export instructions\n");
	const exportsChat = await fixture.watch({ op: "watch", chat: agents[2]!.chat });
	fixture.script(tool("agent_land", {}, "land-exports"), fauxAssistantMessage("Exports landed."));
	await fixture.request({ op: "wait", submission: await wake(run, "Land the exports update.", agents[2]!.chat) });
	expect(await exportsChat.until("result", event => event.call === "land-exports")).toMatchObject({
		error: false, text: `Landed ${exportsHead} on ${plan.branch}.`,
	});
	await until(() => fixture.channel.isIdle());
	expect(run.worktrees).toHaveLength(3);
	expect(watch.of("builds").at(-1)?.builds[0]?.agents.map(agent => agent.part)).toEqual([undefined, "README.md", "exports"]);

	git(lane.path, "rebase", plan.branch);
	const head = await commitFile(lane.path, "README.md", "Finish the README\n");
	const scopedChat = await fixture.watch({ op: "watch", chat: scoped });
	const message = "Land your README commit.";
	const respond: FauxResponseStep = ({ messages }) => messages.at(-1)?.role === "user"
		? tool("agent_land", {}, "land-after-failure") : fauxAssistantMessage("Sent.");
	fixture.script(tool("agent_message", { to: "implementer", part: "README.md", text: message }, "restart-readme"),
		respond, respond, fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."));
	await fixture.request({ op: "wait", submission: await wake(run, "Ask the README agent to finish.", chat) });
	await scopedChat.until("message", event => event.text === message);
	expect(await scopedChat.until("result", event => event.call === "land-after-failure")).toMatchObject({
		error: false, text: `Landed ${head} on ${plan.branch}.`,
	});
	await watch.until("builds", event => event.builds[0]?.agents[3]?.part === "tests");
	expect(run.worktrees).toHaveLength(4);
	expect(await recordedBase(run, run.worktrees[3]!.path)).toBe(head);
	await until(() => fixture.channel.isIdle());
});

test("the planning chat hears once when an agent asks for a start held on an already failed need", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, scoped } = await startPathScope(run);
	fixture.script(failedResponse(), fauxAssistantMessage("Planning heard the failure."), fauxAssistantMessage("Implementation heard the failure."));
	expect(await fixture.request({ op: "wait", submission: await wake(run, "Update the README.", scoped) })).toBe("unanswered");
	await watch.until("builds", event => event.builds[0]?.agents[1]?.state === "failed");
	await until(() => fixture.channel.isIdle());

	expect(await askForPathScope(run, chat, "tests", ["README.md"], fauxAssistantMessage("Planning heard what is held."))).toMatchObject({
		error: false, text: `The start for "tests" is held until "README.md" lands on the plan's branch.`,
	});
	await until(() => fixture.channel.isIdle());
	expect(run.worktrees).toHaveLength(2);
	expect(watch.of("message").filter(message => message.author === `agent@${chat}`).map(message => message.text)).toEqual([
		'The host is holding the start for "tests" until "README.md" lands.',
	]);
});

// A lane starts at the plan's tip, so Git ancestry alone cannot show that work landed.
test("an empty path-scope turn stops and tells the planning chat once", async () => {
	const run = await setup();
	const { build, scoped, plan, lane } = await startPathScope(run);
	const ended = await run.watch.until("builds", event => {
		const state = event.builds[0]?.agents[1]?.state;
		return state === "stopped" || state === "done";
	});
	expect(ended.builds[0]?.agents[1]).toMatchObject({ chat: scoped, state: "stopped" });
	expect(git(lane.path, "rev-parse", "HEAD")).toBe(git(plan.path, "rev-parse", "HEAD"));
	const text = `The turn for path scope "README.md" ended on branch "${lane.branch}". Its work has not landed on the plan's branch.`;
	const thread = await watchAgentThread(run);
	await thread.until("message", event => event.text === text);
	await run.watch.until("message", message => message.text === text);
	expect(run.watch.of("builds").at(-1)?.messages).toEqual([]);
	expect(thread.of("message").slice(2)).toEqual([sentMessage(scoped, ROOT_CONVERSATION_ID, text)]);
	expect((await run.harness.snapshot(BuildsDoc, context))?.messages.map(row => row.message.build)).toEqual([build]);
	expect(run.watch.of("message").filter(message => message.author === `agent@${scoped}`).map(message => message.text)).toEqual([text]);
});

// Replaying an unlanded turn's ending must leave one notice, addressed only to the planning chat.
test("an unlanded path scope tells the planning chat once per turn", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { build, agent: implementer, scoped, plan, lane } = await startPathScope(run);
	const tip = git(plan.path, "rev-parse", "HEAD").trim();
	const head = await commitFile(lane.path, "README.md", "Updated by the path-scope implementer\n");
	const replayed = Promise.withResolvers<void>();
	const endRun = Builds.prototype.endRun;
	const replay = spyOn(Builds.prototype, "endRun").mockImplementation(async function (this: Builds, ...args: Parameters<Builds["endRun"]>) {
		await endRun.call(this, ...args);
		if (args[0] !== scoped) return;
		await endRun.call(this, ...args);
		replayed.resolve();
	});
	try {
		fixture.script(fauxAssistantMessage("README committed."), fauxAssistantMessage("Planning heard the notice."));
		expect(await fixture.request({ op: "wait", submission: await wake(run, "Finish the README update.", scoped) })).toBe("done");
		const text = `The turn for path scope "README.md" ended on branch "${lane.branch}". Its work has not landed on the plan's branch.`;
		await watch.until("reply", reply => reply.text === "Planning heard the notice.");
		await replayed.promise;
		await until(() => fixture.channel.isIdle());
		const thread = await watchAgentThread(run);
		expect(watch.of("builds").at(-1)?.builds[0]?.agents[1]?.state).toBe("stopped");
		expect(watch.of("builds").at(-1)?.messages).toEqual([]);
		const notice = sentMessage(scoped, ROOT_CONVERSATION_ID, text);
		expect(thread.of("message").slice(2)).toEqual([notice, notice]);
		expect((await run.harness.snapshot(BuildsDoc, context))?.messages.map(row => row.message.build)).toEqual([build, build]);
		expect(watch.of("message").filter(message => message.author === `agent@${scoped}`).map(message => message.text)).toEqual([text, text]);
		expect(implementer.of("message").filter(message => message.author === `agent@${scoped}`)).toEqual([]);
		expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(tip);
		expect(head).not.toBe(tip);
	} finally {
		replay.mockRestore();
	}
});

// The plan's pull request only sees the landing once origin has the head.
test("agent_land fast-forwards the plan worktree, pushes the branch, and records the landing once", async () => {
	const landings: Record<string, unknown>[] = [];
	const run = await setup({ onStep(step, fields) { if (step === "build.agent.landed" && fields) landings.push(fields); } });
	const { build, plan, lane, origin, land } = await startPathScope(run);
	const head = await commitFile(lane.path, "README.md", "Updated export instructions\n");
	await writeFile(join(plan.path, "draft.txt"), "Keep the first implementer's draft\n");
	git(plan.path, "add", "draft.txt");
	git(plan.path, "config", `branch.${plan.branch}.mergeoptions`, "--squash");
	const landed = { error: false, text: `Landed ${head} on ${plan.branch}.` };
	let whileRunning: Build["agents"][number] | undefined;
	let nativeTools: string[] = [];
	expect(await land("land", { reply: async ({ messages }) => {
		const snapshot = await run.harness.snapshot(BuildsDoc, context);
		whileRunning = snapshot?.records[build]?.build.agents[1];
		nativeTools = policy(messages, async () => ({ content: [] }), undefined, { ownTools: true }).tools.map(tool => tool.name);
		return fauxAssistantMessage("Landing checked.");
	} })).toMatchObject(landed);
	expect(nativeTools).toContain("agent_land");
	expect(whileRunning).toMatchObject({ state: "running", landed: { head } });
	expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(head);
	expect(git(origin, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(head);
	expect(await readFile(join(plan.path, "README.md"), "utf8")).toBe("Updated export instructions\n");
	expect(await readFile(join(plan.path, "draft.txt"), "utf8")).toBe("Keep the first implementer's draft\n");
	expect(git(plan.path, "status", "--porcelain")).toBe("A  draft.txt\n");
	const event = await run.watch.until("builds", event => event.builds[0]?.agents[1]?.landed?.head === head
		&& event.builds[0].agents[1].state === "done");
	const agent = event.builds[0]!.agents[1]!;
	expect(agent.landed).toEqual({ head, at: expect.any(Number) });
	expect(EventSchema.parse(event)).toEqual(event);
	const reflog = git(plan.path, "reflog", "show", "--format=%H %gs", plan.branch);
	expect(await land("land-again")).toMatchObject(landed);
	expect(git(plan.path, "reflog", "show", "--format=%H %gs", plan.branch)).toBe(reflog);
	expect(run.watch.of("builds").at(-1)?.builds[0]?.agents[1]?.landed).toEqual(agent.landed);
	expect(landings).toMatchObject([{ build, part: "README.md", head, branch: plan.branch }]);
});

// The first push of the plan's branch can come from a path-scope landing.
test("the path scope's turn opens a draft pull request at the landed head", async () => {
	const { run, pulls } = await setupPulls();
	const { plan, lane, origin, scoped, land } = await startPathScope(run);
	git(origin, "update-ref", "-d", `refs/heads/${plan.branch}`);
	const head = await commitFile(lane.path, "README.md", "Updated export instructions\n");
	const priorRuns = run.runs.length;
	let openedDuringTurn: boolean | undefined;
	const result = await land("land-for-pull", { reply: () => {
		openedDuringTurn = pulls.has(plan.branch);
		return fauxAssistantMessage("Landing checked.");
	} });
	expect(result).toMatchObject({ error: false, text: `Landed ${head} on ${plan.branch}.` });
	expect(openedDuringTurn).toBe(false);
	await until(() => run.runs.slice(priorRuns).some(event => event.chat === scoped && event.outcome === "done"));
	expect(pulls.get(plan.branch)).toMatchObject({ branch: plan.branch, isDraft: true, headRefOid: head, state: "OPEN" });
});

// A real agent turn and Git remote show whether the host recovers after a failed push.
test("an agent's next turn pushes the landed branch and opens its draft after origin recovers", async () => {
	const { run, pulls } = await setupPulls();
	const { fixture, watch } = run;
	const { chat, plan, lane, origin, land } = await startPathScope(run);
	const ref = `refs/heads/${plan.branch}`;
	const remoteHead = () => git(origin, "for-each-ref", "--format=%(objectname)", ref).trim();
	git(origin, "update-ref", "-d", ref);
	git(fixture.project, "remote", "set-url", "origin", join(fixture.root, "missing origin"));
	const head = await commitFile(lane.path, "README.md", "Updated export instructions\n");
	expect((await land("land-before-origin-recovers", { notice: true })).error).toBe(false);
	const delivered = await watch.until("message", message => message.text.includes("could not push"));
	expect(delivered.text).toContain("missing origin");
	expect(delivered.text).toContain("agent_message");
	expect(delivered.text).toMatch(/do not push .*from a shell/i);
	expect(remoteHead()).toBe("");
	expect(pulls.has(plan.branch)).toBe(false);

	git(fixture.project, "remote", "set-url", "origin", origin);
	const priorRuns = run.runs.length;
	fixture.script(fauxAssistantMessage("Checked the plan branch."));
	await fixture.request({ op: "wait", submission: await wake(run, "Check the plan branch.", chat) });
	await until(() => run.runs.slice(priorRuns).some(event => event.chat === chat && event.outcome === "done"));
	expect(remoteHead()).toBe(head);
	expect(pulls.get(plan.branch)).toMatchObject({ isDraft: true, headRefOid: head, state: "OPEN" });
	expect(watch.of("message").filter(message => message.text.includes("could not push"))).toEqual([delivered]);
});

// Closing or merging on GitHub leaves the host unaware that a person deleted the branch.
test.each(["CLOSED", "MERGED"] as const)("an agent turn leaves the deleted branch of a %s pull request alone", async state => {
	const { run, pulls, created } = await setupPulls();
	const { fixture, runs } = run;
	const { chat, plan, lane, origin, land } = await startPathScope(run);
	const ref = `refs/heads/${plan.branch}`;
	const head = await commitFile(lane.path, "README.md", "Updated export instructions\n");
	expect((await land("land-for-pull")).error).toBe(false);
	const pull = await until(() => pulls.get(plan.branch));
	pull.state = state;
	git(origin, "update-ref", "-d", ref, head);

	const priorRuns = runs.length;
	fixture.script(fauxAssistantMessage("Checked the plan branch."));
	await fixture.request({ op: "wait", submission: await wake(run, "Check the plan branch.", chat) });
	await until(() => runs.slice(priorRuns).some(event => event.chat === chat && event.outcome === "done"));
	expect(git(origin, "for-each-ref", "--format=%(objectname)", ref)).toBe("");
	expect(created).toEqual([plan.branch]);
});

async function landedDraft(github: Awaited<ReturnType<typeof setupPulls>>) {
	const scope = await startPathScope(github.run);
	const { plan, lane, land } = scope;
	const head = await commitFile(lane.path, "README.md", "Updated export instructions\n");
	expect((await land("land-first")).error).toBe(false);
	const pull = await until(() => github.pulls.get(plan.branch));
	return { ...scope, ref: `refs/heads/${plan.branch}`, head, pull };
}

async function checkPlanBranch(run: Awaited<ReturnType<typeof setup>>, chat: number, ...followUp: FauxResponseStep[]) {
	run.fixture.script(fauxAssistantMessage("Checked the plan branch."), ...followUp);
	await run.fixture.request({ op: "wait", submission: await wake(run, "Check the plan branch.", chat) });
	await until(() => run.fixture.channel.isIdle());
}

test.each(["CLOSED", "MERGED"] as const)("a %s pull request ahead of the plan needs a new branch only after new work lands", async state => {
	let pushes = 0;
	let fetches = 0;
	const github = await setupPulls({
		beforeGit(_dir, args) {
			if (args[0] === "push") pushes++;
			if (args[0] === "fetch") fetches++;
		},
	});
	const { chat, plan, lane, origin, land, ref, pull, head } = await landedDraft(github);
	const branch = `${plan.branch}-2`;
	const extra = git(origin, "commit-tree", `${head}^{tree}`, "-p", head, "-m", "Update branch").trim();
	git(origin, "update-ref", ref, extra, head);
	pull.headRefOid = extra;
	pull.state = state;
	const before = pushes;
	await checkPlanBranch(github.run, chat);
	expect(git(plan.path, "branch", "--show-current").trim()).toBe(plan.branch);
	expect(git(plan.path, "rev-parse", ref).trim()).toBe(head);
	expect(git(origin, "rev-parse", ref).trim()).toBe(extra);
	for (const repo of [plan.path, origin]) expect(git(repo, "branch", "--list", branch)).toBe("");
	expect(github.created).toEqual([plan.branch]);
	expect(pushes).toBe(before);
	expect(fetches).toBe(1);

	const next = await commitFile(lane.path, "README.md", "Added a retry example\n");
	expect((await land("land-new-work", {}, fauxAssistantMessage("Noted."))).text).toBe(`Landed ${next} on ${branch}.`);
	expect(git(origin, "rev-parse", `refs/heads/${branch}`).trim()).toBe(next);
	expect(github.pulls.get(branch)).toMatchObject({ isDraft: true, state: "OPEN", headRefOid: next });
	expect(fetches).toBe(1);
});

test.each(["CLOSED", "MERGED"] as const)("a landing after a %s pull request publishes on a new branch", async state => {
	let plans: Parameters<NonNullable<Fixture["options"]["onPlans"]>>[0];
	const github = await setupPulls({ onPlans: value => { plans = value; } });
	const { run, pulls } = github;
	const { plan, lane, origin, land, agent, ref, pull, head: previous } = await landedDraft(github);
	const branch = `${plan.branch}-2`;
	pull.state = state;
	git(origin, "update-ref", "-d", ref, previous);

	const head = await commitFile(lane.path, "README.md", "Added a retry example\n");
	expect(await land("land-after-close", {}, fauxAssistantMessage("Branch noted."))).toMatchObject({
		error: false, text: `Landed ${head} on ${branch}.`,
	});
	expect(git(plan.path, "branch", "--show-current").trim()).toBe(branch);
	expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(head);
	expect(git(plan.path, "rev-parse", "--abbrev-ref", "@{upstream}").trim()).toBe(`origin/${branch}`);
	expect(git(plan.path, "for-each-ref", "--format=%(objectname)", ref)).toBe("");
	expect(git(origin, "for-each-ref", "--format=%(objectname)", ref)).toBe("");
	expect(git(origin, "rev-parse", `refs/heads/${branch}`).trim()).toBe(head);
	expect(pulls.get(branch)).toMatchObject({ branch, isDraft: true, headRefOid: head, state: "OPEN" });
	expect(plans?.branches).toEqual([branch]);
	const event = await run.watch.until("builds", event => event.builds[0]?.branch === branch);
	expect(EventSchema.parse(event)).toEqual(event);
	const notices = agent.of("message").filter(message => message.text.includes(branch));
	expect(notices).toHaveLength(1);
	expect(notices[0]!.text).toContain(`pull request ${pull.number} was ${state.toLowerCase()}`);
	expect(notices[0]!.text).toContain(head);
	expect(run.watch.of("message").some(message => message.text.includes(branch))).toBe(false);
});

test.each(["skip-worktree", "assume-unchanged"])("merging keeps a plan worktree with a local edit hidden by %s", async flag => {
	const github = await setupPulls();
	const { run } = github;
	const { build, chat, plan, pull, head } = await landedDraft(github);
	const reviewer = await startReviewer(run, chat);
	await finishLaneReview(run, reviewer, plan.branch, git(run.fixture.project, "rev-parse", `${head}^`).trim(), head);
	await until(() => !pull.isDraft);
	git(plan.path, "update-index", `--${flag}`, "README.md");
	await Bun.write(join(plan.path, "README.md"), "local edit\n");
	expect(git(plan.path, "status", "--porcelain")).toBe("");
	await run.fixture.request({ op: "build-merge", author: OWNER, build, number: pull.number, head });
	expect(await Bun.file(join(plan.path, "README.md")).text()).toBe("local edit\n");
	expect(git(run.fixture.project, "rev-parse", plan.branch).trim()).toBe(head);
});

test.each(["sparse", "nested", "supplied", "missing", "pruned", "draft", "moved", "transferred", "staged"])("merging checks a plan worktree before removing it (%s)", async scenario => {
	const supplied = new Set<string>();
	const github = await setupPulls({ supplied });
	const { run } = github;
	const { build, chat, plan, pull, head } = await landedDraft(github);
	const reviewer = await startReviewer(run, chat);
	await finishLaneReview(run, reviewer, plan.branch, git(run.fixture.project, "rev-parse", `${head}^`).trim(), head);
	await until(() => !pull.isDraft);
	if (scenario === "sparse") git(plan.path, "sparse-checkout", "set", "--no-cone", "/other");
	if (scenario === "supplied") supplied.add(plan.path);
	if (scenario === "transferred") {
		run.fixture.script(tool("lane", { action: "switch", name: plan.branch.slice("one/".length) }, "take-plan"), fauxAssistantMessage("Ready."));
		const { submission } = await run.fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Take this lane.", model: MODEL });
		expect(await run.fixture.request({ op: "wait", submission })).toBe("done");
	}
	const child = join(plan.path, "cache");
	if (scenario === "nested") {
		await fs.appendFile(join(run.fixture.project, ".git", "info", "exclude"), "\ncache/\n");
		git(plan.path, "init", "-q", child);
		git(child, "commit", "-qm", "only here", "--allow-empty");
	}
	expect(git(plan.path, "status", "--porcelain")).toBe("");
	if (scenario === "staged") {
		await writeFile(join(plan.path, "README.md"), "staged");
		git(plan.path, "add", "README.md");
		await writeFile(join(plan.path, "README.md"), "later");
		await fs.rename(plan.path, plan.path + "-moved");
	}
	if (scenario === "missing") await fs.rm(plan.path, { recursive: true });
	if (scenario === "pruned" || scenario === "draft" || scenario === "moved") git(run.fixture.project, "worktree", "unlock", plan.path);
	if (scenario === "pruned" || scenario === "draft") git(run.fixture.project, "worktree", "remove", plan.path);
	if (scenario === "draft") git(run.fixture.project, "update-ref", `refs/neuve/host-snapshots/${plan.branch}`, head);
	if (scenario === "moved") git(run.fixture.project, "worktree", "move", plan.path, plan.path + "-moved");
	await run.fixture.request({ op: "build-merge", author: OWNER, build, number: pull.number, head });
	const present = ["nested", "supplied", "transferred"].includes(scenario);
	expect((await fs.stat(plan.path).catch(() => undefined))?.isDirectory() ?? false).toBe(present);
	const checkouts = git(run.fixture.project, "worktree", "list", "--porcelain");
	expect(checkouts.includes(`worktree ${plan.path}\n`)).toBe(present || scenario === "staged" || scenario === "missing");
	if (scenario === "staged") {
		await fs.rename(plan.path + "-moved", plan.path);
		expect(git(plan.path, "show", ":README.md")).toBe("staged");
		expect(await readFile(join(plan.path, "README.md"), "utf8")).toBe("later");
	}
	if (scenario === "moved") expect(checkouts).toContain(`worktree ${plan.path}-moved\n`);
	expect(git(run.fixture.project, "branch", "--list", plan.branch).includes(plan.branch)).toBe(scenario !== "sparse");
	const assignments = (await run.harness.snapshot(LanesDoc, context))!.lanes;
	expect(Object.values(assignments).some(lane => lane.path === plan.path)).toBe(scenario !== "sparse");
	if (scenario === "nested") expect(git(child, "log", "-1", "--format=%s").trim()).toBe("only here");
});

test.each(["return", "switch"])("a plan can %s to its retry branch and saved work after cleanup", async action => {
	const github = await setupPulls();
	const { fixture } = github.run;
	const { project } = fixture;
	const { chat, plan, lane, land, pull } = await landedDraft(github);
	pull.state = "CLOSED";
	const branch = `${plan.branch}-2`;
	const head = await commitFile(lane.path, "README.md", "Landed after retry\n");
	expect((await land("retry", {}, fauxAssistantMessage("Noted."))).text).toBe(`Landed ${head} on ${branch}.`);
	const name = plan.branch.slice("one/".length);
	const ref = `refs/neuve/snapshots/${branch}`;
	await writeFile(join(plan.path, "README.md"), "Uncommitted retry work\n");
	git(plan.path, "add", "README.md");
	const snapshot = git(plan.path, "commit-tree", git(plan.path, "write-tree").trim(), "-p", head, "-m", await checkoutSubject(plan.path)).trim();
	git(project, "update-ref", ref, snapshot);
	git(project, "worktree", "unlock", plan.path);
	git(project, "worktree", "remove", "--force", "--", plan.path);
	if (action === "switch") git(project, "branch", plan.branch, "HEAD");
	await fixture.restart();
	if (action === "switch") fixture.script(tool("lane", { action: "switch", name }, "switch-retry"));
	fixture.script(fauxAssistantMessage("Ready."));
	const submission = action === "return"
		? (await fixture.channel.submitInput((await github.run.harness.conversation(chat as ConversationId, context))!, { type: "input", content: "Resume the retry." }, context)).id
		: (await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Switch to the retry.", model: MODEL })).submission;
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	expect(git(plan.path, "branch", "--show-current").trim()).toBe(branch);
	expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(head);
	expect(await readFile(join(plan.path, "README.md"), "utf8")).toBe("Uncommitted retry work\n");
	expect(git(project, "for-each-ref", ref)).toBe("");
	const mapped = await assignedLanes(join(fixture.root, "state", "channel.sqlite"), "one", await workLanes(project, fixture.lanes));
	expect(mapped.find(item => item.path === plan.path)).toMatchObject({
		branch, expected: branch, holder: { chat: action === "return" ? chat : ROOT_CONVERSATION_ID },
	});
	// An interrupted removal may leave the checkout and its draft. A restart must find the new branch's draft first.
	git(project, "update-ref", ref, snapshot);
	await fixture.restart();
	const owner = action === "return" ? chat as ConversationId : ROOT_CONVERSATION_ID;
	const handle = (await github.run.harness.conversation(owner, context))!;
	await expect(fixture.channel.submitInput(handle, { type: "input", content: "Try again." }, context)).rejects.toThrow(ref);
	expect(git(project, "rev-parse", ref).trim()).toBe(snapshot);
});

test.each([false, true])("merging a moved plan checks the renamed branch and remembers any kept checkout (edited: %s)", async edited => {
	const github = await setupPulls();
	const { run, pulls } = github;
	const { build, chat, plan, lane, land, pull, head: base } = await landedDraft(github);
	const reviewer = await startReviewer(run, chat);
	pull.state = "CLOSED";
	const branch = `${plan.branch}-2`;
	const head = await commitFile(lane.path, "README.md", "Added a retry example\n");
	const moved = await land("move", {}, fauxAssistantMessage("Noted."), fauxAssistantMessage("Noted."));
	expect(moved.text).toBe(`Landed ${head} on ${branch}.`);
	const draft = pulls.get(branch)!;
	await finishLaneReview(run, reviewer, branch, base, head);
	await until(() => !draft.isDraft);
	if (edited) await writeFile(join(plan.path, "README.md"), "edited after landing");
	await run.fixture.request({ op: "build-merge", author: OWNER, build, number: draft.number, head });
	if (edited) {
		const { project, lanes, root } = run.fixture;
		const mapped = async () => (await assignedLanes(join(root, "state", "channel.sqlite"), "one", await workLanes(project, lanes)))
			.find(item => item.path === plan.path);
		expect(await mapped()).toMatchObject({ branch, expected: branch, holder: { path: plan.path, chat } });
		git(plan.path, "branch", "-m", branch + "-3");
		expect(await mapped()).toMatchObject({ branch: branch + "-3", expected: branch });
		return;
	}
	expect(git(run.fixture.project, "branch", "--list", branch)).toBe("");
	expect(await Bun.file(join(plan.path, "README.md")).exists()).toBe(false);
	// A later lane can reuse the same name and chat. The finished plan must not redirect it to the retry branch.
	const { project, lanes, root } = run.fixture;
	const name = plan.branch.slice("one/".length);
	git(project, "worktree", "add", "-b", plan.branch, plan.path, "HEAD");
	await run.harness.commit(async tx => {
		(await tx.doc(LanesDoc)).lanes[name] = { chat: chat as ConversationId, path: plan.path };
	}, context);
	const mapped = await assignedLanes(join(root, "state", "channel.sqlite"), "one", await workLanes(project, lanes));
	expect(mapped.find(item => item.path === plan.path)?.expected).toBe(plan.branch);
});

test("a later turn reads an up-to-date draft once and skips the push", async () => {
	let pushes = 0;
	const github = await setupPulls({ beforeGit(_dir, args) { if (args[0] === "push") pushes++; } });
	const { chat } = await landedDraft(github);
	const { run, views } = github;
	const before = pushes;
	await checkPlanBranch(run, chat);
	expect(github.views - views).toBe(1);
	expect(pushes).toBe(before);
});

test("a failed GitHub read after a good push leaves the landing alone and sends no push notice", async () => {
	const steps: string[] = [];
	const github = await setupPulls({ onStep: step => steps.push(step) });
	const { chat, plan, origin, ref, head } = await landedDraft(github);
	const { run } = github;
	steps.length = 0;
	github.viewError = new Error("HTTP 502 Bad Gateway");
	await checkPlanBranch(run, chat);
	expect(steps).toContain("pull.sync.failed");
	expect(steps).not.toContain("build.plan.pushed");
	expect(git(plan.path, "rev-parse", ref).trim()).toBe(head);
	expect(git(origin, "rev-parse", ref).trim()).toBe(head);
	expect(run.watch.of("message").filter(message => message.text.includes("could not push"))).toEqual([]);
});

test("a new plan branch skips branches on origin and on the host and keeps the original base name", async () => {
	const github = await setupPulls();
	const { plan, lane, origin, land, ref, pull, head } = await landedDraft(github);
	pull.state = "CLOSED";
	const taken = `${plan.branch}-2`;
	const unrelated = git(origin, "commit-tree", `${ref}^{tree}`, "-m", "Unrelated work").trim();
	git(origin, "update-ref", `refs/heads/${taken}`, unrelated);
	git(origin, "update-ref", "-d", ref, head);
	const branch = `${plan.branch}-3`;
	const next = await commitFile(lane.path, "README.md", "Added a retry example\n");
	expect((await land("skip-remote", {}, fauxAssistantMessage("Branch noted."))).text).toBe(`Landed ${next} on ${branch}.`);
	expect(git(origin, "rev-parse", `refs/heads/${taken}`).trim()).toBe(unrelated);
	expect(github.pulls.get(branch)).toMatchObject({ isDraft: true, state: "OPEN", headRefOid: next });

	github.pulls.get(branch)!.state = "MERGED";
	git(origin, "update-ref", "-d", `refs/heads/${branch}`, next);
	git(plan.path, "branch", `${plan.branch}-4`, head);
	const last = await commitFile(lane.path, "README.md", "Retry once more\n");
	expect((await land("skip-local", {}, fauxAssistantMessage("Branch noted."))).text).toBe(`Landed ${last} on ${plan.branch}-5.`);
	expect(git(plan.path, "rev-parse", `${ref}-4`).trim()).toBe(head);
	expect(github.pulls.get(`${plan.branch}-5`)).toMatchObject({ isDraft: true, state: "OPEN", headRefOid: last });
});

test("a sync during a branch move shares the landing's push at the same head", async () => {
	const pushing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let overlap = false;
	let pushes = 0;
	const github = await setupPulls({
		async beforeGit(_dir, args) {
			if (!overlap || args[0] !== "push") return;
			if (++pushes > 1) release.resolve();
			pushing.resolve();
			await release.promise;
		},
		onSharedWait() { if (overlap) release.resolve(); },
	});
	const { chat, plan, lane, origin, land, ref, pull, head } = await landedDraft(github);
	pull.state = "CLOSED";
	git(origin, "update-ref", "-d", ref, head);
	const next = await commitFile(lane.path, "README.md", "Added a retry example\n");
	overlap = true;
	const landing = land("overlap", {}, fauxAssistantMessage("Branch noted."), fauxAssistantMessage("Checked."));
	try {
		await pushing.promise;
		await wake(github.run, "Check the plan branch.", chat);
		await landing;
		expect(pushes).toBe(1);
		expect(github.pulls.get(`${plan.branch}-2`)).toMatchObject({ headRefOid: next, state: "OPEN" });
	} finally {
		release.resolve();
	}
});

test("agent_land keeps a landing when the pull request read fails and publishes it on the next turn", async () => {
	const github = await setupPulls();
	const { run, pulls } = github;
	const { chat, scoped, plan, lane, origin, land, ref, pull, head: previous } = await landedDraft(github);
	const lander = await run.fixture.watch({ op: "watch", chat: scoped });
	const branch = `${plan.branch}-2`;
	pull.state = "CLOSED";
	git(origin, "update-ref", "-d", ref, previous);

	const head = await commitFile(lane.path, "README.md", "Added a retry example\n");
	const detail = "GitHub could not read the pull request.";
	github.viewError = new Error(detail);
	const result = await land("land-before-read-recovers");
	expect(result.error).toBe(false);
	expect(result.text).toStartWith(`Landed ${head} on ${plan.branch}. GitHub could not be read`);
	expect(result.text).toContain("after the next turn");
	expect(result.text).toContain(detail);
	expect(git(plan.path, "rev-parse", ref).trim()).toBe(head);
	expect(git(origin, "for-each-ref", "--format=%(objectname)", ref, `refs/heads/${branch}`)).toBe("");

	github.viewError = undefined;
	await checkPlanBranch(run, chat, fauxAssistantMessage("Branch noted."), fauxAssistantMessage("Branch noted."));
	expect(lander.of("message").filter(message => message.text.includes(branch))).toHaveLength(1);
	expect(git(origin, "for-each-ref", "--format=%(objectname)", ref)).toBe("");
	expect(git(origin, "rev-parse", `refs/heads/${branch}`).trim()).toBe(head);
	expect(pulls.get(branch)).toMatchObject({ isDraft: true, headRefOid: head, state: "OPEN" });
	expect(run.watch.of("message").filter(message => message.text.includes("could not push"))).toEqual([]);
});

test.each(["with", "without"] as const)("a failed plan write undoes the Git move %s isolates so sync can retry", async mode => {
	const doors = mode === "with" ? door() : undefined;
	const github = await setupPulls({ isolates: doors?.isolates });
	const { run, pulls } = github;
	const { project } = run.fixture;
	const { build, chat, plan, lane, scoped, origin, land } = await startPathScope(run);
	const commit = (text: string) => doors
		? doors.commit(project, scoped, lane.branch, "README.md", text)
		: commitFile(lane.path, "README.md", text);
	const previous = await commit("First landing\n");
	expect((await land("first")).error).toBe(false);
	pulls.get(plan.branch)!.state = "CLOSED";
	const ref = `refs/heads/${plan.branch}`;
	git(origin, "update-ref", "-d", ref, previous);
	const head = await commit("Second landing\n");
	const write = run.harness.commit.bind(run.harness);
	const fail = spyOn(run.harness, "commit").mockImplementation((change, scope) => write(async tx => {
		const result = await change(tx);
		if ((await tx.doc(BuildsDoc)).records[build]!.build.branch !== plan.branch) {
			fail.mockRestore();
			github.viewError = new Error("GitHub offline until the next turn.");
			throw new Error("Could not save the plan.");
		}
		return result;
	}, scope));
	expect((await land("second")).error).toBe(true);
	expect(git(project, "rev-parse", ref).trim()).toBe(head);
	expect(git(project, "for-each-ref", "--format=%(objectname)", `${ref}-2`)).toBe("");
	if (!doors) expect(git(plan.path, "branch", "--show-current").trim()).toBe(plan.branch);

	github.viewError = undefined;
	await checkPlanBranch(run, chat, fauxAssistantMessage("Noted."), fauxAssistantMessage("Noted."));
	expect(pulls.get(`${plan.branch}-2`)).toMatchObject({ isDraft: true, headRefOid: head });
});

test("a failed replacement push retries the first branch with no pull request", async () => {
	let plans: Parameters<NonNullable<Fixture["options"]["onPlans"]>>[0];
	const github = await setupPulls({ onPlans: value => { plans = value; } });
	const { run, pulls, created } = github;
	const { fixture } = run;
	const { chat, plan, lane, origin, land, ref, pull, head: previous } = await landedDraft(github);
	pull.state = "CLOSED";
	git(origin, "update-ref", "-d", ref, previous);
	const taken = `${plan.branch}-2`;
	pulls.set(taken, { ...pull, branch: taken, number: pull.number + 1, state: "MERGED" });

	git(fixture.project, "remote", "set-url", "--push", "origin", join(fixture.root, "missing origin"));
	const head = await commitFile(lane.path, "README.md", "Added a retry example\n");
	const branch = `${plan.branch}-3`;
	const result = await land("land-before-origin-recovers", { notice: true }, fauxAssistantMessage("Branch noted."));
	expect(result.text).toStartWith(`Landed ${head} on ${branch}. The push failed.\n`);
	expect(plans?.branches).toEqual([branch]);
	expect(created).toEqual([plan.branch]);

	git(fixture.project, "remote", "set-url", "--push", "origin", origin);
	await checkPlanBranch(run, chat);
	expect(git(origin, "for-each-ref", "--format=%(objectname)", ref, `refs/heads/${taken}`)).toBe("");
	expect(git(origin, "rev-parse", `refs/heads/${branch}`).trim()).toBe(head);
	expect(pulls.get(branch)).toMatchObject({ isDraft: true, headRefOid: head, state: "OPEN" });
	expect(created).toEqual([plan.branch, branch]);
});

// A retry can hit the same remote refusal after the host records the landing.
test("agent_land keeps a landing when origin refuses the push and tells the planning chat once", async () => {
	const run = await setup();
	const { watch } = run;
	const { build, scoped, plan, lane, origin, land } = await startPathScope(run);
	const ref = `refs/heads/${plan.branch}`;
	const remoteHead = git(origin, "commit-tree", `${ref}^{tree}`, "-p", ref, "-m", "Origin advanced").trim();
	git(origin, "update-ref", ref, remoteHead);
	const head = await commitFile(lane.path, "README.md", "Updated export instructions\n");
	const result = await land("push-refused", { notice: true });
	expect(result.error).toBe(false);
	expect(result.text).toStartWith(`Landed ${head} on ${plan.branch}. The push failed.\n`);
	expect(result.text).toContain("(fetch first)");
	expect(result.text).not.toContain("git pull");
	expect(result.text).toEndWith("The planning chat was told.");
	const notice = `Git could not push branch ${plan.branch} after landing ${head}.\n`;
	const delivered = await watch.until("message", message => message.text.startsWith(notice));
	expect(delivered.text).toContain("(fetch first)");
	expect(delivered.text).not.toContain("git pull");
	expect(await land("push-refused-again")).toMatchObject({ error: false, text: result.text });
	const log = watch.of("builds").at(-1)!;
	expect(log.builds[0]?.agents[1]).toMatchObject({ landed: { head }, state: "done" });
	const thread = await watchAgentThread(run);
	await thread.until("message", message => message.text.startsWith(notice));
	expect(thread.of("message").filter(message => message.text.startsWith(notice))).toEqual([
		sentMessage(scoped, log.chat, delivered.text),
	]);
	const stored = (await run.harness.snapshot(BuildsDoc, context))?.messages ?? [];
	expect(stored.filter(row => row.message.text.startsWith(notice)).map(row => row.message.build)).toEqual([build]);
	expect(watch.of("message").filter(message => message.text.startsWith(notice))).toEqual([delivered]);
	expect(git(plan.path, "rev-parse", ref).trim()).toBe(head);
	expect(git(origin, "rev-parse", ref).trim()).toBe(remoteHead);
});

// The lane can gain unlanded commits after a successful landing in the same turn.
test("a path scope stops and tells the planning chat once when it commits again after landing", async () => {
	const run = await setup();
	const { watch } = run;
	const { scoped, plan, lane, land } = await startPathScope(run);
	const notice = `The turn for path scope "README.md" ended on branch "${lane.branch}". Its work has not landed on the plan's branch.`;
	await watch.until("message", message => message.text === notice);
	const messagesBeforeLanding = watch.of("message").length;
	const head = await commitFile(lane.path, "README.md", "Updated export instructions\n");
	const result = await land("land-before-more-work", {
		notice: true,
		reply: async () => {
			await commitFile(lane.path, "README.md", "Added a retry example\n");
			return fauxAssistantMessage("Committed another README update.");
		},
	});
	expect(result).toMatchObject({ error: false, text: `Landed ${head} on ${plan.branch}.` });
	const ended = await watch.until("builds", ({ builds }) => {
		const agent = builds[0]?.agents[1];
		return agent?.landed?.head === head && (agent.state === "done" || agent.state === "stopped");
	});
	expect(ended.builds[0]?.agents[1]?.state).toBe("stopped");
	await watch.until("reply", reply => reply.text === "Planning heard the notice.");
	expect(watch.of("message").slice(messagesBeforeLanding).filter(message => message.author === `agent@${scoped}`)
		.map(message => message.text)).toEqual([notice]);
});

/**
 * Stands in for an isolate and its door: a chat works in its own clone of a branch, and its commits
 * arrive in the project only at that chat's ref.
 */
function door() {
	const landed: string[] = [];
	const ref = (chat: number) => chatRefs("plan", chat, "lane").head;
	const doors = {
		landed,
		/** When set, the next pass-on fails once. */
		failNext: false,
		/** The chats whose isolates were torn down, in order. */
		torn: [] as number[],
		/** When set, every teardown keeps its isolate for this reason. */
		keep: undefined as string | undefined,
		isolates: {
			ref: (chat: ConversationId) => ref(chat),
			work: (chat: ConversationId) => `${ref(chat)}-work`,
			async landed(planRef: string) {
				if (doors.failNext) { doors.failNext = false; throw new Error("The mirror could not take the branch."); }
				landed.push(planRef);
			},
			async teardown(chat: ConversationId) {
				doors.torn.push(chat);
				return doors.keep === undefined ? {} : { kept: doors.keep };
			},
		},
		/** Commits `content` to `file` in the chat's clone of `branch` and sends it through the door. */
		async commit(project: string, chat: number, branch: string, file: string, content: string) {
			const clone = join(dirname(project), `isolate-${chat}`);
			if (!(await fs.stat(clone).catch(() => undefined))) git(dirname(project), "clone", "-q", "-b", branch, project, clone);
			const head = await commitFile(clone, file, content);
			git(clone, "push", "-q", "-f", project, `HEAD:${ref(chat)}`);
			return head;
		},
	};
	return doors;
}

/** Moves `branch` in `project` to a new commit on top of it, as another landing would. */
async function advance(project: string, branch: string, file: string) {
	const clone = join(dirname(project), `advance-${crypto.randomUUID()}`);
	git(dirname(project), "clone", "-q", "-b", branch, project, clone);
	const head = await commitFile(clone, file, "Advanced elsewhere\n");
	git(clone, "push", "-q", project, `HEAD:refs/heads/${branch}`);
	return head;
}

test.each(["prune", "purge"] as const)("a landed agent still satisfies new and held starts after sandbox %s", async action => {
	const doors = door();
	const run = await setup({ isolates: doors.isolates });
	const { fixture, watch } = run;
	const { project, root } = fixture;
	const { chat, scoped, plan, lane, land } = await startPathScope(run);
	const ready = () => fauxAssistantMessage("Ready.");
	expect(await askForPathScope(run, chat, "exports", undefined, ready(), ready())).toMatchObject({ error: false });
	await until(() => fixture.channel.isIdle());
	const other = watch.of("builds").at(-1)!.builds[0]!.agents[2]!.chat;
	expect((await askForPathScope(run, chat, "tests", ["README.md", "exports"], ready())).text).toContain("held");
	await until(() => fixture.channel.isIdle());
	const head = await doors.commit(project, scoped, lane.branch, "README.md", "Ready for tests\n");
	expect(await land("land-readme")).toMatchObject({ error: false, text: `Landed ${head} on ${plan.branch}.` });

	// The door fixture has already sent the commit. Only the stopped VM remains.
	const id = isolateName("plan", scoped);
	const container = join(root, "container");
	const configuration = { id, labels: { "neuve.channel": "plan", "neuve.chat": String(scoped) } };
	await writeFile(container, `#!/bin/sh
case "$1" in
	inspect) echo '${JSON.stringify([{ configuration, status: { state: "stopped" } }])}' ;;
	start|stop|delete) exit 0 ;;
	*) exit 1 ;;
esac`, { mode: 0o700 });
	await fs.mkdir(join(root, "clones"));
	await writeFile(join(root, "clones", id), "");
	expect(await teardown({ root, project, channel: "plan", chat: scoped, container, log: () => {}, cleanup: { action, unchanged: async () => true } })).toEqual({});
	expect((await askForPathScope(run, chat, "docs", ["README.md"], ready(), ready())).text).toContain("started");
	await until(() => fixture.channel.isIdle());
	const next = await doors.commit(project, other, plan.branch, "exports.md", "Ready for tests\n");
	fixture.script(tool("agent_land", {}, "land-exports"), ready(), ready(), ready());
	await fixture.request({ op: "wait", submission: await wake(run, "Land the exports.", other) });
	await until(() => fixture.channel.isIdle());
	const build = watch.of("builds").at(-1)!.builds[0]!;
	expect(build.held).toBeUndefined();
	expect(build.agents.at(-1)?.part).toBe("tests");
	expect(await recordedBase(run, run.worktrees.at(-1)!.path)).toBe(next);
	expect((await fixture.request<Changes>({ op: "changes", chat: scoped })).files.map(change => change.file)).toContain("README.md");
});

test("with isolates, a plan's lanes are only branches: nothing is checked out on the host", async () => {
	const doors = door();
	const run = await setup({ isolates: doors.isolates });
	const { plan, lane, scoped } = await startPathScope(run);
	expect(run.fixture.channel.isolatePlanRef(scoped, lane.path)).toBe(`refs/heads/${plan.branch}`);
	expect(run.fixture.channel.isolatePlanRef(scoped, plan.path)).toBeUndefined();
	for (const each of [plan, lane]) {
		expect(await fs.stat(each.path).catch(() => undefined)).toBeUndefined();
		expect(git(run.fixture.project, "rev-parse", "--verify", `refs/heads/${each.branch}`).trim())
			.toBe(git(run.fixture.project, "rev-parse", "--verify", `${each.base!}^{commit}`).trim());
	}
	expect(git(run.fixture.project, "worktree", "list", "--porcelain")).not.toContain(plan.branch);
	// The lane's work is read from the chat's ref in the project, not from a folder.
	expect(await run.fixture.request<Changes>({ op: "changes", chat: scoped })).toMatchObject({ files: [] });
	await doors.commit(run.fixture.project, scoped, lane.branch, "landed.txt", "From the isolate\n");
	const read = await run.fixture.request<Changes>({ op: "changes", chat: scoped });
	expect(read.files.map(({ file, state }) => [file, state])).toEqual([["landed.txt", "committed"]]);
	expect(await run.fixture.request<string>({ op: "patch", chat: scoped, file: "landed.txt", state: "committed" })).toContain("+From the isolate");
});

test("a sandboxed agent still receives messages when its branch is open in the project", async () => {
	const run = await setup({ isolates: door().isolates });
	const { fixture } = run;
	const { chat, agent, scoped, lane } = await startPathScope(run);
	git(fixture.project, "switch", lane.branch);
	const recipient = await fixture.watch({ op: "watch", chat: scoped });
	const text = "Keep working on the README.";
	fixture.script(tool("agent_message", { to: "implementer", part: "README.md", text }, "send"),
		fauxAssistantMessage("Sent."), fauxAssistantMessage("Received."));
	await fixture.request({ op: "wait", submission: await wake(run, "Ask for an update.", chat) });
	expect(await agent.until("result", event => event.call === "send")).toMatchObject({ error: false });
	await recipient.until("message", event => event.text === text);
	expect(await fs.stat(lane.path).catch(() => undefined)).toBeUndefined();
});

test("with isolates, agent_land moves the plan's branch to the agent's ref by compare-and-swap and pushes it", async () => {
	const doors = door();
	const run = await setup({ isolates: doors.isolates });
	const { project } = run.fixture;
	const { scoped, plan, lane, origin, land } = await startPathScope(run);
	expect(await land("before-arrival", { notice: true })).toMatchObject({
		error: true, text: "None of your commits has reached the host yet. Commit your work and ask again.",
	});
	const head = await doors.commit(project, scoped, lane.branch, "README.md", "Committed inside the isolate\n");
	expect(await land("land")).toMatchObject({ error: false, text: `Landed ${head} on ${plan.branch}.` });
	expect(git(project, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(head);
	expect(git(origin, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(head);
	expect(await fs.stat(plan.path).catch(() => undefined)).toBeUndefined();
	expect(doors.landed).toEqual([`refs/heads/${plan.branch}`]);
	await run.watch.until("builds", event => event.builds[0]?.agents[1]?.landed?.head === head);
});

test.each(["before", "after"] as const)("with isolates, a second landing records %s the plan moves", async order => {
	const doors = door();
	const choosing = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const pushed = Promise.withResolvers<void>();
	let second: string | undefined;
	let movedHead: unknown;
	const { run, pulls } = await setupPulls({
		isolates: doors.isolates,
		async beforeGit(_dir, args) {
			if (order === "after" && args[0] === "update-ref" && args[2] === second) {
				proceed.resolve();
				await pushed.promise;
			}
		},
		onStep(step, fields) {
			if (step === "build.plan.branch") movedHead = fields?.head;
			if (second && step === "build.plan.pushed") pushed.resolve();
		},
	});
	const { fixture } = run;
	const { project } = fixture;
	const { chat, scoped, agent, plan, lane, land } = await startPathScope(run);
	const base = await doors.commit(project, scoped, lane.branch, "README.md", "Initial work\n");
	expect((await land("initial")).text).toBe(`Landed ${base} on ${plan.branch}.`);
	expect(git(project, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(base);
	pulls.get(plan.branch)!.state = "CLOSED";
	const branch = `${plan.branch}-2`;
	const ref = `refs/heads/${branch}`;
	const commands = fixture.options.build!.pulls!;
	const gh = commands.gh;
	commands.gh = async (args, body) => {
		if (args[1] === "view" && args[2] === branch && !second) {
			choosing.resolve();
			await proceed.promise;
		} else if (args[1] === "view" && args[2] === plan.branch && second) {
			proceed.resolve();
			await pushed.promise;
		}
		return gh(args, body);
	};
	const first = await doors.commit(project, scoped, lane.branch, "README.md", "First change\n");
	const part = await fixture.watch({ op: "watch", chat: scoped });
	fixture.script(tool("agent_land", {}, "first"), tool("agent_land", {}, "second"),
		fauxAssistantMessage("Done."), fauxAssistantMessage("Done."));
	try {
		await wake(run, "Land the first change.", scoped);
		await choosing.promise;
		second = await doors.commit(project, chat, plan.branch, "README.md", "Second change\n");
		await wake(run, "Land the second change.", chat);
		const a = await part.until("result", event => event.call === "first");
		let b = await agent.until("result", event => event.call === "second");
		await until(() => fixture.channel.isIdle());
		expect(a.text).toBe(`Landed ${first} on ${branch}.`);
		expect(git(project, "merge-base", "--is-ancestor", first, ref)).toBe("");
		if (order === "after") {
			expect(b).toMatchObject({ error: true, text: `The plan's branch moved to ${branch} while this landing ran. Ask again.` });
			expect(run.watch.of("builds").at(-1)!.builds[0]!.agents[0]!.landed).toBeUndefined();
			expect(git(project, "rev-parse", ref).trim()).toBe(first);
			fixture.script(tool("agent_land", {}, "retry"), fauxAssistantMessage("Done."));
			await fixture.request({ op: "wait", submission: await wake(run, "Land again.", chat) });
			b = await agent.until("result", event => event.call === "retry");
		}
		expect(b.text).toBe(`Landed ${second} on ${branch}.`);
		expect(git(project, "merge-base", "--is-ancestor", second, ref)).toBe("");
		expect(movedHead).toBe(order === "before" ? second : first);
		expect(agent.of("message").some(message => message.text.includes(`${branch} at ${movedHead}`))).toBe(true);
	} finally {
		proceed.resolve();
		pushed.resolve();
	}
});

test.each(["sandbox", "host", "worktree", "none"] as const)("with isolates, a moved plan keeps the original branch for a worktree or draft (%s)", async saved => {
	const doors = door();
	let reviewed: string | undefined;
	const { run, pulls } = await setupPulls({
		isolates: doors.isolates,
		query: async ({ branch }) => { reviewed = branch; return { query: "Read the plan." }; },
	});
	const { fixture } = run;
	const { build, chat, scoped, agent, plan, lane, origin, land } = await startPathScope(run);
	const previous = await doors.commit(fixture.project, scoped, lane.branch, "README.md", "First landing\n");
	expect((await land("first")).error).toBe(false);
	const reviewer = await startReviewer(run, chat);
	const review = await fixture.watch({ op: "watch", chat: reviewer });
	const pull = pulls.get(plan.branch)!;
	pull.state = "MERGED";
	const ref = `refs/heads/${plan.branch}`;
	git(origin, "update-ref", "-d", ref, previous);

	const branch = `${plan.branch}-2`;
	const head = await doors.commit(fixture.project, scoped, lane.branch, "README.md", "Second landing\n");
	const landed = await land("second", {}, fauxAssistantMessage("Noted."), fauxAssistantMessage("Noted."));
	expect(landed.text).toBe(`Landed ${head} on ${branch}.`);
	expect(doors.landed.at(-1)).toBe(`refs/heads/${branch}`);
	expect(git(fixture.project, "rev-parse", ref).trim()).toBe(head);
	expect(git(fixture.project, "rev-parse", `refs/heads/${branch}`).trim()).toBe(head);
	expect(git(origin, "for-each-ref", "--format=%(objectname)", ref)).toBe("");
	expect(git(origin, "rev-parse", `refs/heads/${branch}`).trim()).toBe(head);
	await run.watch.until("builds", event => event.builds[0]?.branch === branch);
	expect(pulls.get(branch)).toMatchObject({ isDraft: true, state: "OPEN", headRefOid: head });
	for (const watch of [agent, review]) {
		const notices = watch.of("message").filter(message => message.text.includes(branch));
		expect(notices).toHaveLength(1);
		expect(notices[0]!.text).toContain(`pull request ${pull.number} was merged`);
		expect(notices[0]!.text).toContain(head);
	}
	expect((await askScope(run, reviewer, "review-new-branch")).error).toBe(false);
	expect(reviewed).toBe(branch);
	const draft = pulls.get(branch)!;
	await finishLaneReview(run, reviewer, branch, previous, head);
	await until(() => !draft.isDraft);
	const snapshot = `refs/neuve/${saved === "host" ? "host-snapshots" : "snapshots"}/${plan.branch}`;
	if (saved === "worktree") git(fixture.project, "worktree", "add", "-q", plan.path, plan.branch);
	else if (saved !== "none") git(fixture.project, "update-ref", snapshot, head);
	await fixture.request({ op: "build-merge", author: OWNER, build, number: draft.number, head });
	expect(draft.state).toBe("MERGED");
	expect(git(fixture.project, "for-each-ref", "--format=%(objectname)", ref).trim())
		.toBe(saved !== "none" ? head : "");
	if (saved === "worktree") expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(head);
	else if (saved !== "none") expect(git(fixture.project, "rev-parse", snapshot).trim()).toBe(head);
});

test("with isolates, a landing whose branch was not passed on to the isolates passes it on when asked again", async () => {
	const doors = door();
	const run = await setup({ isolates: doors.isolates });
	const { project } = run.fixture;
	const { scoped, plan, lane, land } = await startPathScope(run);
	const head = await doors.commit(project, scoped, lane.branch, "README.md", "Committed inside the isolate\n");
	doors.failNext = true;
	expect(await land("land")).toMatchObject({ error: true });
	expect(git(project, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(head);
	expect(doors.landed).toEqual([]);
	expect(await land("land-again")).toMatchObject({ error: false, text: `Landed ${head} on ${plan.branch}.` });
	expect(doors.landed).toEqual([`refs/heads/${plan.branch}`]);
});

test("with isolates, landing runs nothing the agent's commit names: a filter driver the host has configured never runs", async () => {
	const doors = door();
	const run = await setup({ isolates: doors.isolates });
	const { project } = run.fixture;
	const marker = join(dirname(project), "filter-ran");
	git(project, "config", "filter.agent.smudge", `touch ${quote(marker)}; cat`);
	git(project, "config", "filter.agent.clean", "cat");
	const { scoped, plan, lane, land } = await startPathScope(run);
	await doors.commit(project, scoped, lane.branch, ".gitattributes", "* filter=agent\n");
	const head = await doors.commit(project, scoped, lane.branch, "README.md", "Chooses the host's filter\n");
	expect(await land("filtered")).toMatchObject({ error: false, text: `Landed ${head} on ${plan.branch}.` });
	expect(git(project, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(head);
	expect(await fs.stat(marker).catch(() => undefined)).toBeUndefined();
});

test("with isolates, agent_land leaves the plan's branch alone when it moves between the check and the swap", async () => {
	const doors = door();
	let moved: string | undefined;
	let project!: string;
	let planBranch!: string;
	const run = await setup({
		isolates: doors.isolates,
		beforeGit(_dir, args) {
			if (args[0] === "update-ref" && args[1] === `refs/heads/${planBranch}` && !moved) {
				moved = "pending";
				const clone = join(dirname(project), "racing-landing");
				git(dirname(project), "clone", "-q", "-b", planBranch, project, clone);
				git(clone, "commit", "-q", "--allow-empty", "-m", "Landed by another agent");
				moved = git(clone, "rev-parse", "HEAD").trim();
				git(clone, "push", "-q", project, `HEAD:refs/heads/${planBranch}`);
			}
		},
	});
	project = run.fixture.project;
	const { scoped, plan, lane, origin, land } = await startPathScope(run);
	planBranch = plan.branch;
	const remoteHead = git(origin, "rev-parse", `refs/heads/${plan.branch}`).trim();
	await doors.commit(project, scoped, lane.branch, "README.md", "Committed inside the isolate\n");
	const result = await land("raced", { notice: true });
	expect(result.error).toBe(true);
	expect(result.text).toEndWith("Ask again.");
	expect(git(project, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(moved!);
	expect(git(origin, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(remoteHead);
	expect(doors.landed).toEqual([]);
});

test("with isolates, agent_land refuses an agent's ref that does not descend from the plan's branch", async () => {
	const doors = door();
	const run = await setup({ isolates: doors.isolates });
	const { project } = run.fixture;
	const { scoped, plan, lane, origin, land } = await startPathScope(run);
	const ref = `refs/heads/${plan.branch}`;
	const remoteHead = git(origin, "rev-parse", ref).trim();
	await doors.commit(project, scoped, lane.branch, "README.md", "Child change\n");
	const tip = await advance(project, plan.branch, "plan.txt");
	expect(await land("divergent", { notice: true })).toMatchObject({ error: true, text: `Merge ${plan.branch} into your lane and ask again.` });
	expect(git(project, "rev-parse", ref).trim()).toBe(tip);
	expect(git(origin, "rev-parse", ref).trim()).toBe(remoteHead);
	expect(doors.landed).toEqual([]);
});

test("an older hosted branch cannot be retried through a different plan's implementer", async () => {
	const doors = door();
	const run = await setup({ isolates: doors.isolates, people: () => ({ [OWNER]: "Casey Lee" }) });
	const { fixture } = run;
	const { chat, plan } = await startBuild(run);
	const { branch } = run.worktrees[0]!;
	const next = await run.draft(revisedText);
	fixture.script(fauxAssistantMessage("Ready."));
	await run.approve(next);
	const other = await buildAt(run.watch, 1, "started");
	await until(() => fixture.channel.isIdle());
	expect(other.branch).not.toBe(branch);
	const head = await doors.commit(fixture.project, chat, branch, "README.md", "First plan\n");
	fixture.script(tool("agent_land", {}, "first"), fauxAssistantMessage("Noted."), fauxAssistantMessage("Noted."));
	await fixture.request({ op: "wait", submission: await wake(run, "Land.", chat) });
	const notice = await run.watch.until("message", event => event.text.includes("could not push"));
	expect(notice.text).toContain(`branch ${branch} after landing ${head}`);
	expect(notice.text).toContain(JSON.stringify(plan.title));
	expect(notice.text).not.toContain(JSON.stringify(next.title));
	expect(notice.text).toContain("different branch");
	expect(notice.text).not.toContain("agent_message");
	expect(git(fixture.project, "rev-parse", branch).trim()).toBe(head);
});

test.each(["original plan", "approved revision"])("a hosted plan retries a failed landing push and gives its reviewer the landed branch and proof range (%s)", async mode => {
	const doors = door();
	const run = await setup({
		isolates: doors.isolates, people: () => ({ [OWNER]: "Casey Lee" }),
		query: async ({ revision }) => ({ source: { revision } }),
	});
	const { fixture } = run;
	const { project } = fixture;
	const base = git(project, "rev-parse", "HEAD").trim();
	let prompt = "";
	const { chat, agent, plan } = await startBuild(run, request => {
		prompt = getCurrentSystemPrompt(request.messages);
		return fauxAssistantMessage("Ready.");
	});
	expect(prompt).not.toContain("git push");
	const brief = (await agent.until("message")).text;
	expect(brief).toContain("neuve proof record");
	expect(brief).toContain("agent_land");
	expect(brief).toContain("agent_start");
	expect(brief).not.toMatch(/pull request|Load the Neuve skill|git push/i);
	const approved = mode === "approved revision" ? await approveRevisionDuringWork(run, chat) : plan;
	const { branch } = run.worktrees[0]!;
	const privateMarker = "private-controller-origin";
	const origin = join(fixture.root, privateMarker);
	git(project, "remote", "add", "origin", origin);
	const head = await doors.commit(project, chat, branch, "README.md", "Hosted work\n");
	fixture.script(tool("agent_land", {}, "first"), fauxAssistantMessage("Noted."), fauxAssistantMessage("Noted."));
	await fixture.request({ op: "wait", submission: await wake(run, "Land.", chat) });
	await until(() => fixture.channel.isIdle());
	const failure = await agent.until("result", event => event.call === "first");
	expect(failure.text).toStartWith(`Landed ${head} on ${branch}. The push failed.`);
	expect(failure.text).not.toContain(privateMarker);
	expect(failure.text).toContain("agent_land");
	const notice = await run.watch.until("message", event => event.text.includes("could not push"));
	expect(notice.text).toContain(`branch ${branch} after landing ${head}`);
	expect(notice.text).not.toContain(privateMarker);
	expect(notice.text).toContain(`this chat's approved plan ${JSON.stringify(approved.title)}`);
	expect(notice.text).toContain("latest approved plan");
	expect(notice.text).toContain("agent_message");
	expect(notice.text).toContain("agent_land");
	expect(notice.text).not.toMatch(/pull request|after each turn/i);

	git(fixture.root, "init", "--bare", "-q", origin);
	const retry: FauxResponseStep = ({ messages }) => messages.at(-1)?.role === "user"
		? tool("agent_land", {}, "retry") : fauxAssistantMessage("Asked.");
	fixture.script(tool("agent_message", { to: "implementer", text: "Retry the landing." }, "ask-retry"),
		retry, retry, fauxAssistantMessage("Landed."));
	await fixture.request({ op: "wait", submission: await wake(run, "The remote is available.", ROOT_CONVERSATION_ID) });
	await until(() => fixture.channel.isIdle());
	expect((await agent.until("result", event => event.call === "retry")).text).toBe(`Landed ${head} on ${branch}.`);
	expect(git(origin, "rev-parse", `refs/heads/${branch}`).trim()).toBe(head);
	fixture.script(tool("agent_start", { role: "reviewer" }, "review"), fauxAssistantMessage("Started."), fauxAssistantMessage("Reviewing."));
	await fixture.request({ op: "wait", submission: await wake(run, "Start the reviewer.", chat) });
	const { builds: [build] } = await run.watch.until("builds", event => event.builds[0]?.agents.length === 2);
	const reviewer = build!.agents[1]!.chat;
	const review = (await (await fixture.watch({ op: "watch", chat: reviewer })).until("message")).text;
	expect(review).toContain(branch);
	expect(review).toContain("source.revision");
	expect(review).toContain("neuve proof list");
	expect(review).toContain("independently");
	expect(review).toContain("operator");
	expect(fixture.channel.isolatePlanRef(reviewer, run.worktrees[1]!.path)).toBe(`refs/heads/${branch}`);
	expect(fixture.channel.isolatePlanRef(reviewer)).toBe(`refs/heads/${branch}`);
	expect(fixture.channel.isolatePlanRef(ROOT_CONVERSATION_ID)).toBeUndefined();
	expect(review).not.toMatch(/pull request|Load the Neuve skill|git push|request a fresh Neuve review/i);
	expect(git(project, "rev-parse", `refs/heads/${run.worktrees[1]!.branch}`).trim()).toBe(head);
	expect(JSON.parse((await askScope(run, reviewer, "review-base")).text).source.revision).toBe(base);
});

test("with isolates, the first implementer is told to land, lands its own work on the plan's branch, and reads scope from the host's repository", async () => {
	const doors = door();
	const run = await setup({ isolates: doors.isolates });
	const { project } = run.fixture;
	const { chat, agent } = await startBuild(run);
	const brief = (await (await run.fixture.watch({ op: "watch", chat })).until("message")).text;
	expect(brief).toContain("Use agent_land to land it on");
	expect(brief).not.toContain("git push");
	const plan = run.worktrees[0]!;
	expect(await askScope(run, chat, "scope-from-host")).toMatchObject({ error: false });
	const head = await doors.commit(project, chat, plan.branch, "README.md", "First implementer's work\n");
	run.fixture.script(tool("agent_land", {}, "first-land"), fauxAssistantMessage("Landed."));
	await run.fixture.request({ op: "wait", submission: await wake(run, "Land your work.", chat) });
	// The fixture's project has no origin, so the host's push fails after the landing.
	const result = await agent.until("result", event => event.call === "first-land");
	expect(result.error).toBe(false);
	expect(result.text).toStartWith(`Landed ${head} on ${plan.branch}.`);
	expect(git(project, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(head);
});

test("with isolates, the plan's reviewer is not told to push, since its commits reach the host by themselves", async () => {
	const doors = door();
	const run = await setup({ isolates: doors.isolates });
	const { project } = run.fixture;
	const { chat, agent } = await startBuild(run);
	await doors.commit(project, chat, run.worktrees[0]!.branch, "README.md", "First implementer's work\n");
	// With an origin the host's push succeeds, so no notice wakes the planning chat.
	const origin = join(run.fixture.root, "scratch origin");
	git(run.fixture.root, "clone", "--bare", "-q", project, origin);
	git(project, "remote", "add", "origin", origin);
	run.fixture.script(tool("agent_land", {}, "land"), tool("agent_start", { role: "reviewer" }, "review"),
		fauxAssistantMessage("Started the reviewer."), fauxAssistantMessage("Reviewing."));
	await run.fixture.request({ op: "wait", submission: await wake(run, "Land your work and start the reviewer.", chat) });
	expect(await agent.until("result", event => event.call === "review")).toMatchObject({ error: false });
	const { builds: [build] } = await run.watch.until("builds", event => event.builds[0]?.agents.length === 2);
	const brief = (await (await run.fixture.watch({ op: "watch", chat: build!.agents[1]!.chat })).until("message")).text;
	expect(brief).toContain("Your commits reach the host after each shell command, so there is nothing to push.");
	expect(brief).not.toContain("git push");
});

test("with isolates, stopping a plan tears down each agent's isolate, and the planning chat is told why one was kept", async () => {
	const doors = door();
	doors.keep = "Its clone of /lane holds work on no branch.";
	const run = await setup({ isolates: doors.isolates });
	const { build, scoped } = await startPathScope(run);
	const planner = run.watch.of("builds").at(-1)!.builds[0]!.agents[0]!.chat;
	const calls = run.fixture.faux.state.callCount;
	let paused = true;
	run.fixture.options.build!.paused = () => paused;
	expect(run.fixture.channel.isolatePlanRef(scoped)).toBe(`refs/heads/${run.worktrees[0]!.branch}`);
	run.fixture.script(fauxAssistantMessage("Heard."), fauxAssistantMessage("Heard."));
	await run.fixture.request({ op: "build-stop", author: OWNER, build });
	const notice = `The isolate of agent ${scoped} was kept, not torn down. ${doors.keep}`;
	expect(doors.torn.toSorted()).toEqual([planner, scoped].toSorted());
	expect(run.fixture.channel.isolatePlanRef(scoped)).toBeUndefined();
	await until(() => run.fixture.channel.isIdle());
	expect(run.fixture.faux.state.callCount).toBe(calls);
	paused = false;
	await run.fixture.channel.resumeBuilds();
	await until(() => run.fixture.channel.isIdle());
	expect(run.fixture.faux.state.callCount).toBeGreaterThan(calls);
	const messages = (await watchAgentThread(run)).of("message");
	expect(messages.filter(message => message.text === notice)).toEqual([sentMessage(scoped, ROOT_CONVERSATION_ID, notice)]);
	expect(messages.filter(message => message.text.endsWith(doors.keep!)).map(message => message.author).toSorted())
		.toEqual([`agent@${planner}`, `agent@${scoped}`].toSorted());
	const stored = (await run.harness.snapshot(BuildsDoc, context))?.messages ?? [];
	expect(stored.filter(row => row.message.text === notice).map(row => row.message.build)).toEqual([build]);
});

async function finishLaneReview(run: Awaited<ReturnType<typeof setup>>, reviewer: number, branch: string, base: string, head: string) {
	const card: Extract<ReviewCard, { kind: "review" }> = {
		kind: "review", review: "reviewer-review", source: "lane", label: "Review the plan", recovered: false, notify: false,
		range: { branch, base, head, commits: 1 }, phase: "finished", stage: null, stages: [],
		finished: { units: 1, byReviewLane: { humanRequired: 0, humanSuggested: 0, static: 1, agentic: 0 }, needJudgment: 0, complete: true, gaps: 0, undecoded: 0 },
		links: { batch: "/batch", desk: "/desk" }, stopped: null, newCommits: null, updatedAt: 1,
	};
	await run.harness.commit(async tx => { (await tx.doc(ReviewCardsDoc, reviewer as ConversationId)).cards[card.review] = card; }, context);
}

test("with isolates, merging a plan tears down its agents' isolates and keeps a lane branch holding commits the merge does not", async () => {
	const doors = door();
	const { run, origin, pulls } = await setupPulls({ isolates: doors.isolates });
	const { fixture, watch, worktrees } = run;
	const { project } = fixture;
	git(fixture.root, "clone", "--bare", "-q", project, origin);
	git(project, "remote", "add", "origin", origin);
	const { build, chat, agent } = await startBuild(run);
	const branch = build.branch!;
	const base = git(project, "rev-parse", `refs/heads/${branch}`).trim();
	const head = await doors.commit(project, chat, branch, "README.md", "Implemented in the isolate\n");
	fixture.script(tool("agent_land", {}, "land"), tool("agent_start", { role: "reviewer" }, "review"),
		fauxAssistantMessage("Started the reviewer."), fauxAssistantMessage("Reviewing."));
	await fixture.request({ op: "wait", submission: await wake(run, "Land your work and start the reviewer.", chat) });
	expect(await agent.until("result", event => event.call === "review")).toMatchObject({ error: false });
	const { builds: [started] } = await watch.until("builds", event => event.builds[0]?.agents.length === 2);
	const reviewer = started!.agents[1]!.chat;
	await until(() => fixture.channel.isIdle());
	const pull = await until(() => pulls.get(branch));
	await finishLaneReview(run, reviewer, branch, base, head);
	await until(() => !pull.isDraft);
	// The reviewer's lane holds a commit the merge does not, as a landing whose push failed would leave.
	const lane = worktrees.find(each => each.branch !== branch && each.branch.startsWith("one/build-"))!;
	const stray = git(project, "commit-tree", `${head}^{tree}`, "-p", head, "-m", "Not merged").trim();
	git(project, "update-ref", `refs/heads/${lane.branch}`, stray);

	await fixture.request({ op: "build-merge", author: OWNER, build: build.id, number: pull.number, head });
	await until(() => git(project, "branch", "--list", branch) === "");
	expect(doors.torn.toSorted()).toEqual([chat, reviewer].toSorted());
	expect(git(project, "rev-parse", `refs/heads/${lane.branch}`).trim()).toBe(stray);
});

test("agent_land refuses to land on or push a branch this channel did not make", async () => {
	for (const branches of ["main", "other"]) {
		const doors = door();
		// The plan's branch is named under "one"; a host whose channel names branches under "main" or
		// "other" holds a plan on the project's main branch or another channel's.
		const run = await setup({ isolates: doors.isolates, branches });
		const { project } = run.fixture;
		const { scoped, plan, lane, origin, land } = await startPathScope(run);
		expect(run.fixture.channel.isolatePlanRef(scoped, lane.path)).toBeUndefined();
		const ref = `refs/heads/${plan.branch}`;
		const before = git(project, "rev-parse", ref).trim();
		const remoteHead = git(origin, "rev-parse", ref).trim();
		await doors.commit(project, scoped, lane.branch, "README.md", "Committed inside the isolate\n");
		expect(await land("foreign", { notice: true })).toMatchObject({
			error: true, text: `${plan.branch} is not a branch this channel made, so the host does not land on it.`,
		});
		expect(git(project, "rev-parse", ref).trim()).toBe(before);
		expect(git(origin, "rev-parse", ref).trim()).toBe(remoteHead);
		expect(doors.landed).toEqual([]);
	}
});

test("agent_land refuses a divergent lane until its implementer merges the plan branch", async () => {
	const run = await setup();
	const { scoped, plan, lane, origin, land } = await startPathScope(run);
	const thread = await watchAgentThread(run);
	const previous = thread.of("message");
	const notice = `The turn for path scope "README.md" ended on branch "${lane.branch}". Its work has not landed on the plan's branch.`;
	expect(previous).toHaveLength(3);
	expect(previous.at(-1)).toEqual(sentMessage(scoped, ROOT_CONVERSATION_ID, notice));
	const ref = `refs/heads/${plan.branch}`;
	const remoteHead = git(origin, "rev-parse", ref).trim();
	const head = await commitFile(lane.path, "README.md", "Child change\n");
	const tip = await commitFile(plan.path, "plan.txt", "Parent advanced\n");
	expect(await land("divergent", { notice: true })).toMatchObject({ error: true, text: `Merge ${plan.branch} into your lane and ask again.` });
	expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(tip);
	expect(git(origin, "rev-parse", ref).trim()).toBe(remoteHead);
	expect(await readFile(join(plan.path, "README.md"), "utf8")).toBe("hello\n");
	await until(() => run.fixture.channel.isIdle());
	expect((await watchAgentThread(run)).of("message")).toEqual([...previous, sentMessage(scoped, ROOT_CONVERSATION_ID, notice)]);
	const stopped = run.watch.of("builds").at(-1)!;
	expect(stopped.messages).toEqual([]);
	expect(stopped.builds[0]?.agents[1]?.state).toBe("stopped");
	expect(stopped.builds[0]?.agents[1]?.landed).toBeUndefined();
	git(lane.path, "merge", "--no-edit", plan.branch);
	const merged = git(lane.path, "rev-parse", "HEAD").trim();
	expect(git(lane.path, "rev-list", "--parents", "-n", "1", "HEAD").trim()).toBe(`${merged} ${head} ${tip}`);
	expect(await land("merged")).toMatchObject({ error: false, text: `Landed ${merged} on ${plan.branch}.` });
	await run.watch.until("builds", event => event.builds[0]?.agents[1]?.landed?.head === merged
		&& event.builds[0].agents[1].state === "done");
	expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(merged);
	expect(await readFile(join(plan.path, "README.md"), "utf8")).toBe("Child change\n");
	expect(await readFile(join(plan.path, "plan.txt"), "utf8")).toBe("Parent advanced\n");
	expect(git(lane.path, "symbolic-ref", "HEAD").trim()).toBe(`refs/heads/${lane.branch}`);
});

test("agent_land leaves overlapping edits in the plan worktree alone", async () => {
	const { plan, lane, land } = await startPathScope(await setup());
	const tip = git(plan.path, "rev-parse", "HEAD").trim();
	await commitFile(lane.path, "README.md", "Committed by the child\n");
	await writeFile(join(plan.path, "README.md"), "The first implementer's local edit\n");
	git(plan.path, "config", "merge.autostash", "true");
	const { error, text } = await land("dirty", { notice: true });
	expect(error).toBe(true);
	expect(text).toContain("Your local changes");
	expect(text).toContain("Ask again later.");
	expect(text).not.toContain(`Merge ${plan.branch} into your lane`);
	expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(tip);
	expect(git(plan.path, "status", "--porcelain")).toBe(" M README.md\n");
	expect(await readFile(join(plan.path, "README.md"), "utf8")).toBe("The first implementer's local edit\n");
});

// The recorded plan worktree may have switched branches since the build started.
test("agent_land refuses to move another branch checked out in the plan worktree", async () => {
	const { plan, lane, land } = await startPathScope(await setup());
	await commitFile(lane.path, "README.md", "Child change\n");
	const tip = git(plan.path, "rev-parse", "HEAD").trim();
	git(plan.path, "switch", "-c", "another-branch");
	expect(await land("wrong-branch", { notice: true })).toMatchObject({ error: true, text: `The plan's worktree does not have ${plan.branch} checked out.` });
	expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(tip);
	expect(git(plan.path, "rev-parse", plan.branch).trim()).toBe(tip);
});

// Git hooks and merge drivers can run repository code on the host.
test("agent_land skips the post-merge hook, pre-push hook, and merge driver", async () => {
	const run = await setup();
	const { project, root } = run.fixture;
	await commitFile(project, ".gitattributes", "README.md merge=marker\n");
	const { plan, lane, origin, land } = await startPathScope(run);
	const marker = join(root, "merge callback ran");
	const hook = join(project, ".git", "hooks", "post-merge");
	await writeFile(hook, `#!/bin/sh\nprintf hook >> ${quote(marker)}\n`, { mode: 0o755 });
	await writeFile(join(dirname(hook), "pre-push"), `#!/bin/sh\nprintf pre-push >> ${quote(marker)}\n`, { mode: 0o755 });
	git(project, "config", "core.hooksPath", dirname(hook));
	git(project, "config", "merge.marker.driver", `printf driver >> ${quote(marker)}`);
	const head = await commitFile(lane.path, "README.md", "Fast-forwarded README\n");
	expect(await land("without-hook")).toMatchObject({ error: false, text: `Landed ${head} on ${plan.branch}.` });
	expect(git(origin, "rev-parse", `refs/heads/${plan.branch}`).trim()).toBe(head);
	await commitFile(lane.path, "README.md", "Lane changed the README\n");
	const tip = await commitFile(plan.path, "README.md", "Plan changed the README\n");
	expect(await land("without-driver", { notice: true })).toMatchObject({ error: true, text: `Merge ${plan.branch} into your lane and ask again.` });
	expect(git(plan.path, "rev-parse", "HEAD").trim()).toBe(tip);
	await expect(fs.access(marker)).rejects.toMatchObject({ code: "ENOENT" });
});

// A sealed schema alone cannot enforce which fields are valid for a role or who may ask.
test("agent start refuses invalid arguments, duplicate roles, and callers outside the build", async () => {
	const run = await setup();
	const { fixture } = run;
	const { chat, agent } = await startBuild(run);
	const refuse = async (watch: Watch, chat: number, call: string, args: Parameters<typeof fauxToolCall>[1], reason: string) => {
		fixture.script(tool("agent_start", args, call), fauxAssistantMessage("No agent started."));
		await fixture.request({ op: "wait", submission: await (watch === agent ? wake(run, "Ask for an agent.", chat) : invoke(fixture, "Ask for an agent.", chat)) });
		const result = await watch.until("result", event => event.call === call);
		expect(result.error).toBe(true);
		expect(result.text).toContain(reason);
	};
	await refuse(agent, chat, "reviewer-brief", { role: "reviewer", brief: "My account." }, "The host writes the reviewer's brief.");
	await refuse(agent, chat, "reviewer-needs", { role: "reviewer", needs: ["README.md"] }, "Only implementers can name needs.");
	await refuse(agent, chat, "missing-part", { role: "implementer", brief: "Write tests." }, "Give the implementer a path scope.");
	await refuse(agent, chat, "missing-brief", { role: "implementer", part: "parser" }, "Give the implementer a brief.");
	await refuse(agent, chat, "unknown-model", { role: "reviewer", model: "other" }, "must not have additional properties");
	fixture.script(tool("agent_start", { role: "reviewer" }, "first-reviewer"),
		fauxAssistantMessage("Ready to review."), fauxAssistantMessage("Ready to review."));
	await fixture.request({ op: "wait", submission: await wake(run, "Ask for a reviewer.", chat) });
	await until(() => fixture.channel.isIdle());
	await refuse(agent, chat, "duplicate-role", { role: "reviewer" }, "This plan already has an agent with that role and path scope.");
	const other = await fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	await refuse(await fixture.watch({ op: "watch", chat: other.chat }), other.chat, "not-agent", { role: "reviewer" },
		"Only the chat that drafted a plan, or one of its agents, can ask the host to start another agent.");
	await run.harness.commit(tx => setChatMode(tx, ROOT_CONVERSATION_ID, "plan"), context);
	await refuse(run.watch, 1, "planning-start", { role: "reviewer" }, "Tool call blocked: Plan mode is read-only. The agent_start tool is unavailable in plan mode.");
	// The ordinary writing chat also gets placement, without becoming a plan agent.
	expect(run.worktrees).toHaveLength(3);
	expect(run.worktrees[2]?.branch).toBe(`one/chat-${other.chat}`);
	expect((await fixture.channel.info()).chats.filter(chat => chat.build)).toHaveLength(2);
});

async function askPlanningStart(run: Awaited<ReturnType<typeof setup>>, call: string, args: AgentStartArgs, ...replies: FauxResponseStep[]) {
	const { fixture, watch } = run;
	fixture.script(tool("agent_start", args, call), fauxAssistantMessage("Start request finished."), ...replies);
	await fixture.request({ op: "wait", submission: await invoke(fixture, `Start the ${args.role}.`) });
	return watch.until("result", event => event.call === call);
}

// The planning chat can split an approved build without creating a second agent for either path scope.
test("agent start lets the planning chat split an approved plan", async () => {
	const run = await setup();
	const { build } = await startBuild(run);
	const readme = { role: "implementer", part: "README.md", brief: "Describe how exports are retried." } satisfies AgentStartArgs;
	const source = { role: "implementer", part: "src/exports", brief: "Keep retries in the export queue." } satisfies AgentStartArgs;
	for (const args of [readme, source]) {
		expect(await askPlanningStart(run, args.part, args, fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."))).toMatchObject({
			error: false, text: `The implementer for ${args.part} started.`,
		});
		await until(() => run.fixture.channel.isIdle());
	}
	expect(await askPlanningStart(run, "repeat-path", readme)).toMatchObject({
		error: true, text: "This plan already has an agent with that role and path scope.",
	});
	const agents = run.watch.of("builds").at(-1)?.builds[0]?.agents.slice(1);
	expect(agents).toMatchObject([
		{ role: "implementer", part: readme.part, by: build.chat },
		{ role: "implementer", part: source.part, by: build.chat },
	]);
	expect(run.worktrees).toHaveLength(3);
	const { chats } = await run.fixture.channel.info();
	for (const [index, agent] of agents!.entries()) {
		expect(chats.find(chat => chat.id === agent.chat)).toMatchObject({
			cwd: run.worktrees[index + 1]!.path, build: { id: build.id, role: "implementer", part: agent.part },
		});
	}
});

// Leaving Plan mode cannot stand in for a person's approval.
test("agent start refuses the planning chat of an unapproved plan", async () => {
	const { fixture, watch, draft } = await setup();
	await draft(planText);
	fixture.script(tool("agent_start", { role: "reviewer" }, "unapproved-start"), fauxAssistantMessage("Start refused."));
	const { submission } = await fixture.request<{ submission: number }>({
		op: "ask", author: OWNER, mode: "ace", text: "Start the reviewer.",
	});
	await fixture.request({ op: "wait", submission });
	expect(await watch.until("result", result => result.call === "unapproved-start")).toMatchObject({
		error: true, text: "A person must approve the plan before the host starts any agent for it.",
	});
	expect(watch.of("builds").at(-1)?.builds).toEqual([]);
});

// A hosted worker can build plans. An approval alone grants neither a missing host nor an exception to Agent access.
test.each([
	["shared", "Agent access was on when this plan was approved."],
	["hosted", "This host cannot start plan agents."],
] as const)("agent start explains an unavailable build (%s) and leaves the plan alone", async (reason, refusal) => {
	const run = await setup(reason === "shared"
		? { isolates: door().isolates, people: () => ({ [OWNER]: "Casey Lee" }) }
		: { hosted: true });
	const plan = await run.draft(planText);
	if (reason === "shared") await run.fixture.request({ op: "share", author: OWNER, shared: true });
	await run.approve(plan);
	const build = await buildAt(run.watch, 0, "unavailable");
	expect(build.state).toEqual({ kind: "unavailable", reason });
	const before = (await run.harness.snapshot(BuildsDoc, context))!.records[build.id]!.starts;
	expect(await askPlanningStart(run, "unavailable-start", { role: "implementer", part: "README.md", brief: "Document retries." })).toMatchObject({
		error: true, text: refusal,
	});
	expect((await run.harness.snapshot(BuildsDoc, context))!.records[build.id]!.starts).toEqual(before);
});

// A revision's reviewer needs the first implementer's lane and chat from the build that received the revision.
test("agent start follows a delivered plan revision and waits for its first implementer", async () => {
	const creating = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const run = await setup({ async beforeWorktree() { creating.resolve(); await release.promise; } });
	const { fixture, watch } = run;
	const reviewer = { role: "reviewer" } satisfies AgentStartArgs;
	try {
		await run.approve(await run.draft(planText));
		await creating.promise;
		const build = await buildAt(watch, 0, "starting");
		await run.approve(await run.draft(revisedText));
		expect((await buildAt(watch, 1, "delivered")).state).toEqual({ kind: "delivered", to: build.id });
		const before = (await run.harness.snapshot(BuildsDoc, context))!.records[build.id]!.starts;
		expect(await askPlanningStart(run, "starting-plan", reviewer)).toMatchObject({
			error: true, text: "Ask again once the first implementer has started.",
		});
		expect((await run.harness.snapshot(BuildsDoc, context))!.records[build.id]!.starts).toEqual(before);
		fixture.script(fauxAssistantMessage("Brief read."), fauxAssistantMessage("Revision read."));
		release.resolve();
		await buildAt(watch, 0, "started");
		await until(() => fixture.channel.isIdle());
		expect(run.worktrees).toHaveLength(1);
		const [implementerLane] = run.worktrees;
		const head = await commitFile(implementerLane!.path, "README.md", "How exports retry.\n");
		expect(await askPlanningStart(run, "revision-reviewer", reviewer, fauxAssistantMessage("Brief read."))).toMatchObject({
			error: false, text: "The reviewer started.",
		});
		await until(() => fixture.channel.isIdle());
		expect(run.worktrees).toHaveLength(2);
		expect(git(run.worktrees[1]!.path, "rev-parse", "HEAD").trim()).toBe(head);
		expect(watch.of("builds").at(-1)?.builds).toMatchObject([
			{ id: build.id, agents: [{ role: "implementer" }, { role: "reviewer", by: build.chat }] },
			{ agents: [], state: { kind: "delivered", to: build.id } },
		]);
	} finally {
		release.resolve();
	}
});

// A worktree failure could reserve the reviewer's role and part permanently.
test("retrying a failed reviewer start creates one reviewer for that part", async () => {
	let fail = false;
	const run = await setup({ async beforeWorktree() { if (fail) throw new Error("Worktree unavailable"); } });
	const { fixture, watch } = run;
	const { chat, agent } = await startBuild(run);
	const args = { role: "reviewer", part: "exports" };
	fail = true;
	fixture.script(tool("agent_start", args, "fail-reviewer"), fauxAssistantMessage("The worktree failed."));
	await fixture.request({ op: "wait", submission: await wake(run, "Start the reviewer.", chat) });
	expect(await agent.until("result", event => event.call === "fail-reviewer")).toMatchObject({
		error: true, text: "The reviewer's worktree could not be created.",
	});

	fail = false;
	fixture.script(tool("agent_start", args, "retry-reviewer"), fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."));
	await fixture.request({ op: "wait", submission: await wake(run, "Retry the reviewer.", chat) });
	expect(await agent.until("result", event => event.call === "retry-reviewer")).toMatchObject({
		error: false, text: "The reviewer for exports started.",
	});
	await until(() => fixture.channel.isIdle());
	const agents = watch.of("builds").at(-1)?.builds[0]?.agents;
	expect(agents).toMatchObject([{ chat, role: "implementer" }, { role: "reviewer", part: "exports" }]);
	const transcript = await fixture.watch({ op: "watch", chat: agents![1]!.chat });
	expect(transcript.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
	expect(run.worktrees).toHaveLength(2);
});

// Channel recovery and pi's replay of this call can both see the same unfinished start.
test("reopening during an agent start replays the same call and sends one brief", async () => {
	const tasks: number[] = [];
	let interrupt = false;
	const closed = Promise.withResolvers<void>();
	const run = await setup({
		onStep(step) {
			if (interrupt && step === "build.worktree") {
				interrupt = false;
				void run.fixture.channel.close().then(closed.resolve, closed.reject);
			}
		},
		wrapTool(tool) {
			if (tool.name !== "agent_start") return tool;
			return {
				...tool,
				async execute(args, api, context) {
					tasks.push(api.taskId);
					return tool.execute(args, api, context);
				},
			};
		},
	});
	const { chat } = await startBuild(run);
	interrupt = true;
	run.fixture.script(tool("agent_start", { role: "reviewer" }, "restart-reviewer"),
		fauxAssistantMessage("Recovered."), fauxAssistantMessage("Recovered."));
	await wake(run, "Ask for a reviewer.", chat);
	await closed.promise;
	await run.fixture.restart();
	const agent = await run.fixture.watch({ op: "watch", chat });
	expect(await agent.until("result", event => event.call === "restart-reviewer")).toMatchObject({ error: false, text: "The reviewer started." });
	expect(tasks).toEqual([tasks[0]!, tasks[0]!]);
	expect(run.worktrees).toHaveLength(2);
	const chats = (await run.fixture.channel.info()).chats;
	expect(chats).toHaveLength(3);
	const review = await run.fixture.watch({ op: "watch", chat: chats.find(chat => chat.build?.role === "reviewer")!.id });
	await review.until("reply", event => event.text === "Recovered.");
	expect(review.of("message")).toHaveLength(1);
});

// A state update that submits input could wake a chat on its own.
test("a build agent's question, answer, and captions update the work log without new input", async () => {
	const captions = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 100_000 });
	const captionModels = createModels();
	captionModels.setProvider(captions.provider);
	const run = await setup({ nonTurnModels: () => captionModels });
	const { fixture, watch } = run;
	const finish = Promise.withResolvers<void>();
	try {
		const { chat, agent } = await startBuild(run);
		await watch.until("builds", event => event.builds[0]?.agents[0]?.state === "done");
		const offset = watch.events.length;
		captions.appendResponses([
			fauxAssistantMessage("Checking the export approach"),
			fauxAssistantMessage("Checked the export approach"),
			fauxAssistantMessage("Asked which export approach to take."),
		]);
		fixture.script(
			question("ask-approach"),
			async () => {
				await finish.promise;
				return fauxAssistantMessage("I will change one export path.");
			},
		);
		const submission = await wake(run, "Ask which export approach to take.", chat);
		const awaiting = await agent.until("caption", event => event.text === "Checking the export approach");
		const state = (expected: Build["agents"][number]["state"], after: number, caption?: string) => until(() => watch.events
			.slice(after)
			.find(event => event.kind === "builds" && event.builds[0]?.agents.some(agent =>
				agent.chat === chat && agent.state === expected && (caption === undefined || agent.caption === caption))));
		const running = await state("running", offset);
		const waiting = await state("waiting", watch.events.indexOf(running), awaiting.text);
		await fixture.request({ op: "answer", author: OWNER, chat, call: "ask-approach", answers: [{ choices: [0] }] });
		const answered = await state("running", watch.events.indexOf(waiting));
		finish.resolve();
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		const latest = await agent.until("caption", event => event.text === "Checked the export approach");
		await state("done", watch.events.indexOf(answered), latest.text);
		expect(agent.of("message").map(message => message.system?.kind ?? message.text)).toEqual([
			"neuve:build:brief", "Ask which export approach to take.",
		]);
		expect(watch.of("message").map(message => message.text)).toEqual(["Write the plan."]);
	} finally {
		finish.resolve();
	}
});

test("Start and Point refuse a canvas in a read-only agent chat", async () => {
	const run = await setup();
	const { fixture } = run;
	const { chat } = await startBuild(run);
	const watch = await fixture.watch({ op: "watch", panels: true });
	try {
		fixture.script(tool("live_canvas", { title: "Queue", source: "export default () => () => null" }, "build-canvas"),
			fauxAssistantMessage("Ready."));
		expect(await fixture.request({ op: "wait", submission: await wake(run, "Open a canvas.", chat) })).toBe("done");
		const { panel } = await watch.until("panel", event => event.panel.chat === chat);
		for (const canvas of [{ id: panel.id }, { id: panel.id, part: "floor" }]) {
			await expect(fixture.request({ op: "ask", author: OWNER, chat: ROOT_CONVERSATION_ID, text: "Check it.", canvas }))
				.rejects.toThrow("An agent's chat is read-only.");
		}
	} finally {
		await watch.stop();
	}
});

// An overly broad read-only guard could reject reactions or block an agent awaiting a decision.
test("build chat routes refuse writes and allow reactions, approval answers, and skips", async () => {
	const run = await setup();
	const { fixture } = run;
	const { chat, plan, agent } = await startBuild(run);
	const brief = agent.of("message")[0]!;
	const requests = [
		{ op: "say", text: "A message." },
		{ op: "ask", text: "A message." },
		{ op: "plan-comment", plan: plan.id, hash: plan.hash, lines: [{ line: 1, text: plan.title }], quote: plan.title, text: "A note." },
		{ op: "plan-comment-reply", comment: "comment", text: "A reply." },
		{ op: "plan-comment-edit", comment: "comment", text: "An edit." },
		{ op: "plan-comment-remove", comment: "comment" },
		{ op: "plan-comments-send", plan: plan.id },
		{ op: "edit", entry: brief.entry, text: "An edit." },
		{ op: "delete", entry: brief.entry },
	] satisfies Partial<Request>[];
	for (const request of requests) {
		for (const author of [OWNER, "agent@another-channel"]) {
			await expect(fixture.request({ ...request, chat, author })).rejects.toThrow("An agent's chat is read-only.");
		}
	}
	await fixture.request({ op: "react", author: OWNER, chat, entry: brief.entry, emoji: "👍" });
	expect(await agent.until("reactions", event => !!event.reactions[brief.entry])).toBeDefined();
	await run.harness.commit(async tx => {
		(await tx.doc(ApprovalRequestsDoc, chat as ConversationId)).requests.push({
			requestId: "review-command", callId: "command", work: "command", input: { command: "pwd" },
			asked: { kind: "unrecognised" }, openedAt: Date.now(), state: { kind: "open" },
		});
	}, context);
	await fixture.request({ op: "approval-answer", chat, author: OWNER, requestId: "review-command", decision: "allow" });
	await agent.until("approval-requests", event => event.requests.some(request =>
		request.requestId === "review-command" && request.state.kind === "answered"));
	fixture.script(question("pick-exports"), fauxAssistantMessage("Continuing."));
	const submission = await wake(run, "Check the exports.", chat);
	await run.watch.until("builds", event => event.builds[0]?.agents[0]?.state === "waiting");
	await fixture.request({ op: "skip", chat, author: OWNER, call: "pick-exports" });
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	expect(agent.of("message").map(event => event.system?.kind ?? event.text)).toEqual([
		"neuve:build:brief", "Check the exports.",
	]);
});

// A failed or stopped run could leave the card showing an agent as still working.
test("the work log distinguishes a failed run from a person's stop", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, agent } = await startBuild(run);
	fixture.script(fauxAssistantMessage("", { stopReason: "error", errorMessage: "The export failed." }));
	const failed = await wake(run, "Try the export.", chat);
	expect(await fixture.request({ op: "wait", submission: failed })).toBe("unanswered");
	await watch.until("builds", event => event.builds[0]?.agents[0]?.state === "failed");

	fixture.script(tool("bash", { command: "until test -f done; do sleep .02; done" }, "stop-export"));
	const stopped = await wake(run, "Keep checking the export.", chat);
	await agent.until("tool", event => event.call === "stop-export");
	await fixture.request({ op: "stop", author: OWNER, chat });
	expect(await fixture.request({ op: "wait", submission: stopped })).toBe("unanswered");
	await watch.until("builds", event => event.builds[0]?.agents[0]?.state === "stopped");
	expect((await agent.until("stopped")).author).toBe(OWNER);
	fixture.script(fauxAssistantMessage("Export checked."));
	const followUp = await wake(run, "Check the export again.", chat);
	expect(await fixture.request({ op: "wait", submission: followUp })).toBe("done");
	await agent.until("reply", event => event.text === "Export checked.");
});

// Stopping the visible agents could leave a child shell running or leave the build eligible for revisions.
test("stop-all ends the build and its child work, and a later approval starts a new agent", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { build, chat, agent, reviewer } = await startPair(run);
	fixture.script(tool("subagent", { task: "Check the queue." }, "check-queue"),
		tool("bash", { command: "until test -f release-child; do sleep .02; done" }, "child-shell"));
	const implementation = await wake(run, "Check the queue.", chat);
	const child = await until(async () => (await fixture.channel.info()).chats.find(item => item.parent === chat && item.busy));
	const childWatch = await fixture.watch({ op: "watch", chat: child.id });
	await childWatch.until("tool", event => event.call === "child-shell");
	fixture.script(tool("bash", { command: "until test -f release-review; do sleep .02; done" }, "review-shell"));
	const review = await wake(run, "Review the queue.", reviewer);
	const reviewerWatch = await fixture.watch({ op: "watch", chat: reviewer });
	await reviewerWatch.until("tool", event => event.call === "review-shell");
	const stop = { op: "build-stop", build: build.id, author: OWNER } as const;
	await expect(fixture.request({ ...stop, author: "agent@other" })).rejects.toThrow("Only a person can stop the plan's agents.");
	await expect(fixture.request({ ...stop, author: "teammate" })).rejects.toThrow("only its owner");
	await expect(fixture.request({ ...stop, build: `1:${"0".repeat(64)}` })).rejects.toThrow("This plan has no agents to stop.");
	await fixture.request(stop);
	for (const submission of [implementation, review]) expect(await fixture.request({ op: "wait", submission })).toBe("unanswered");
	expect((await fixture.channel.info()).chats.find(item => item.id === child.id)?.busy).toBe(false);
	const stopped = await buildAt(watch, 0, "stopped");
	expect(stopped.state).toEqual({ kind: "stopped", by: OWNER, at: expect.any(Number) });
	expect(stopped.agents.map(agent => agent.state)).toEqual(["stopped", "stopped"]);
	for (const transcript of [agent, reviewerWatch]) await transcript.until("stopped");
	const attached = await fixture.watch({ op: "watch", builds: true });
	const cursor = attached.of("builds").length;
	await fixture.request(stop);
	expect(attached.of("builds")).toHaveLength(cursor);
	expect(agent.of("stopped")).toHaveLength(1);
	expect(reviewerWatch.of("stopped")).toHaveLength(1);
	const revision = await run.draft(revisedText);
	fixture.script(fauxAssistantMessage("New build ready."));
	await run.approve(revision);
	expect((await buildAt(watch, 1, "started")).agents[0]?.chat).not.toBe(chat);
});

// Sharing can interrupt the current tool, and unsharing can start a new run when no input is pending.
test("sharing pauses new tools and unsharing without pending input does not wake the build", async () => {
	const refusals: unknown[] = [];
	const run = await setup({ onStep: (event, fields) => {
		if (event === "plan.tool.refused") refusals.push(fields?.tool);
	} });
	const { fixture, watch } = run;
	const { chat, agent } = await startBuild(run);
	const path = run.worktrees[0]!.path;
	fixture.script(tool("bash", { command: "touch entered; until test -f release; do sleep .02; done" }, "live-shell"));
	const work = await wake(run, "Check the queue.", chat);
	await until(async () => readFile(join(path, "entered")).then(() => true, () => false));
	await fixture.request({ op: "share", author: OWNER, shared: true });
	expect((await buildAt(watch, 0, "paused")).state).toEqual({ kind: "paused", reason: "shared" });
	expect(agent.of("result").some(event => event.call === "live-shell")).toBe(false);
	const blocked = "<harness>\n[error] Tool call blocked: The plan's agents are paused while other people may ask them.\n</harness>";
	fixture.script(tool("write", { path: "after.txt", content: "Next step." }, "paused-write"), ({ messages }) => {
		const result = messages.find(message => message.role === "toolResult" && message.toolCallId === "paused-write");
		expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: blocked }] });
		return fauxAssistantMessage("Paused.");
	});
	await writeFile(join(path, "release"), "");
	expect(await agent.until("result", event => event.call === "live-shell")).toMatchObject({ error: false });
	expect(await agent.until("result", event => event.call === "paused-write")).toMatchObject({
		error: true, unrun: true, text: blocked,
	});
	expect(await fixture.request({ op: "wait", submission: work })).toBe("done");
	expect(refusals).toEqual(["write"]);
	const count = fixture.faux.state.callCount;
	const cursor = watch.events.length;
	await fixture.request({ op: "share", author: OWNER, shared: false });
	await until(() => watch.events.slice(cursor).find(event => event.kind === "builds" && event.builds[0]?.state.kind === "started"));
	await until(() => fixture.channel.isIdle());
	expect(fixture.faux.state.callCount).toBe(count);
	fixture.script(tool("write", { path: "after.txt", content: "Next step." }, "resumed-write"), fauxAssistantMessage("Resumed."));
	await fixture.request({ op: "wait", submission: await wake(run, "Continue.", chat) });
	expect(await readFile(join(path, "after.txt"), "utf8")).toBe("Next step.");
});

// A worktree can finish while the build is paused and accidentally wake a new agent.
test("clearing a pause finishes an already authorized start", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const run = await setup({ async beforeWorktree() { entered.resolve(); await release.promise; } });
	try {
		await run.approve(await run.draft(planText));
		await entered.promise;
		await run.fixture.request({ op: "share", author: OWNER, shared: true });
		await buildAt(run.watch, 0, "paused");
		release.resolve();
		await until(() => run.fixture.channel.isIdle());
		expect((await run.fixture.channel.info()).chats).toHaveLength(1);
		run.fixture.script(fauxAssistantMessage("Ready."));
		await run.fixture.request({ op: "share", author: OWNER, shared: false });
		expect((await buildAt(run.watch, 0, "started")).agents).toHaveLength(1);
		expect(run.worktrees).toHaveLength(1);
	} finally {
		release.resolve();
	}
});

// Unsharing can join the paused start just before it returns without sending the brief.
test("unsharing while a paused start is settling sends its brief once", async () => {
	const worktree = Promise.withResolvers<void>();
	const releaseWorktree = Promise.withResolvers<void>();
	const paused = Promise.withResolvers<void>();
	const settle = Promise.withResolvers<void>();
	const joined = Promise.withResolvers<void>();
	const run = await setup({
		async beforeWorktree() { worktree.resolve(); await releaseWorktree.promise; },
		async beforeSharedResult() { paused.resolve(); await settle.promise; },
		onSharedWait: joined.resolve,
	});
	const { fixture, watch } = run;
	try {
		await run.approve(await run.draft(planText));
		await worktree.promise;
		await fixture.request({ op: "share", author: OWNER, shared: true });
		releaseWorktree.resolve();
		await paused.promise;
		fixture.script(fauxAssistantMessage("Ready."));
		await fixture.request({ op: "share", author: OWNER, shared: false });
		await joined.promise;
		settle.resolve();
		await until(() => fixture.channel.isIdle());
		expect((await fixture.channel.info()).chats).toHaveLength(2);
		const { agents: [agent] } = await buildAt(watch, 0, "started");
		const transcript = await fixture.watch({ op: "watch", chat: agent!.chat });
		await transcript.until("reply", event => event.text === "Ready.");
		expect(transcript.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
	} finally {
		releaseWorktree.resolve();
		settle.resolve();
	}
});

async function startReviewer(run: Awaited<ReturnType<typeof setup>>, implementer: number) {
	const { fixture } = run;
	fixture.script(tool("agent_start", { role: "reviewer", part: "exports" }, "start-exports-review"),
		fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."));
	await fixture.request({ op: "wait", submission: await wake(run, "Start the exports reviewer.", implementer) });
	await until(() => fixture.channel.isIdle());
	const reviewer = (builds: readonly Build[]) => builds.find(build => build.agents.some(agent => agent.chat === implementer))
		?.agents.find(agent => agent.role === "reviewer");
	const event = await run.watch.until("builds", event => !!reviewer(event.builds));
	return reviewer(event.builds)!.chat;
}

test("only reviewers list the implementers of their own build", async () => {
	const run = await setup();
	const { fixture } = run;
	const { chat, scoped } = await startPathScope(run);
	const reviewer = await startReviewer(run, chat);
	const other = await fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	const watch = await fixture.watch({ op: "watch", chat: other.chat, plans: true });
	fixture.script(tool("plan_write", { text: "# Another plan" }, "other-plan"));
	const draft = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, chat: other.chat, mode: "plan", text: "Draft." });
	await fixture.request({ op: "wait", submission: draft.submission });
	const { plans } = await watch.until("plans", event => event.plans.length === 1);
	fixture.script(fauxAssistantMessage("Ready."));
	const plan = plans[0]!;
	await fixture.request({ op: "plan-approve", author: OWNER, chat: other.chat, plan: plan.id, hash: plan.hash });
	const second = await buildAt(run.watch, 1, "started");
	await until(() => fixture.channel.isIdle());
	const implementer = second.agents[0]!.chat;
	const otherReviewer = await startReviewer(run, implementer);
	expect(fixture.channel.reviewed(reviewer)).toEqual([chat, scoped]);
	expect(fixture.channel.reviewed(chat)).toEqual([]);
	expect(fixture.channel.reviewed(scoped)).toEqual([]);
	expect(fixture.channel.reviewed(other.chat)).toEqual([]);
	expect(fixture.channel.reviewed(otherReviewer)).toEqual([implementer]);
});

async function startPair(run: Awaited<ReturnType<typeof setup>>) {
	const first = await startBuild(run);
	return { ...first, reviewer: await startReviewer(run, first.chat) };
}

const failedResponse = () => fauxAssistantMessage("", {
	stopReason: "error", errorMessage: "Private provider body",
});

// A failed turn must keep its failure visible even when the lane has no new commits.
test("a failed path-scope turn with no commits records its failure", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { scoped, plan, lane } = await startPathScope(run);
	fixture.script(failedResponse(), fauxAssistantMessage("Planning heard the failure."), fauxAssistantMessage("Implementation heard the failure."));
	const submission = await wake(run, "Update the README.", scoped);
	expect(await fixture.request({ op: "wait", submission })).toBe("unanswered");
	const log = await watch.until("builds", event => event.messages.some(message =>
		message.kind === "agent-failure" && message.from === scoped));
	expect(log.builds[0]?.agents[1]).toMatchObject({
		chat: scoped, state: "failed",
		failure: { role: "implementer", part: "README.md", reason: "model_error", attempts: 1 },
	});
	expect(git(lane.path, "rev-parse", "HEAD")).toBe(git(plan.path, "rev-parse", "HEAD"));
	await until(() => fixture.channel.isIdle());
});

// Reason: exhausting a plan agent's retries must be visible and wake the other agents of that plan.
test("build failure records an exhausted turn and tells the reviewer and planning chat once", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { build, chat, reviewer } = await startPair(run);
	const reviewerWatch = await fixture.watch({ op: "watch", chat: reviewer });
	const at = Date.now();
	fixture.script({
		...failedResponse(),
		diagnostics: [{
			type: TURN_RETRY_FAILURE, timestamp: at,
			details: { turn: "failed-logical-turn", reason: "retry-budget-exhausted", attempt: 5 },
		}],
	}, fauxAssistantMessage("Planning heard the failure."), fauxAssistantMessage("Review heard the failure."));
	const submission = await wake(run, "Finish the export queue.", chat);
	expect(await fixture.request({ op: "wait", submission })).toBe("unanswered");
	const log = await watch.until("builds", event => event.messages.some(message =>
		message.kind === "agent-failure" && message.deliveries.every(delivery => delivery.status === "sent")));
	const failure = { role: "implementer", at, turn: "failed-logical-turn", reason: "retry-budget-exhausted", attempts: 6 };
	expect(log.builds[0]).toMatchObject({ state: { kind: "started" }, agents: [
		{ chat, state: "failed", failure }, { chat: reviewer },
	] });
	const lane = run.worktrees[0]!.branch.split("/").at(-1);
	const text = `Failed after 6 attempts. The implementer was working in lane "${lane}" on branch "${run.worktrees[0]!.branch}". Review the work there and decide what to do next.`;
	expect(log.messages).toEqual([{
		kind: "agent-failure", build: build.id, from: chat, to: build.chat, at, text, failure,
		deliveries: [{ to: build.chat, status: "sent" }, { to: reviewer, status: "sent" }],
	}]);
	expect(EventSchema.parse(JSON.parse(JSON.stringify(log)))).toEqual(log);
	await until(() => fixture.channel.isIdle());
	for (const recipient of [watch, reviewerWatch]) {
		expect(recipient.of("message").filter(message => message.text === text)).toEqual([
			expect.objectContaining({ invoked: true, author: `agent@${chat}` }),
		]);
	}
	expect(JSON.stringify(log)).not.toContain("Private provider body");
});

// Reason: a failed notice turn must tell the planner in plain language without waking other build agents.
test("build failure sends a reviewer's failed notice turn only to the planning chat", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { build, chat, agent, reviewer } = await startPair(run);
	const reviewing = await fixture.watch({ op: "watch", chat: reviewer });
	const calls = fixture.faux.state.callCount;
	const receiveNotice: FauxResponseStep = ({ messages }) =>
		messages.some(message => message.role === "user" && typeof message.content === "string"
			&& message.content.includes("Review the implementer's work on branch"))
			? failedResponse()
			: fauxAssistantMessage("Planning heard the failure.");
	fixture.script(failedResponse(), receiveNotice, receiveNotice, failedResponse(),
		fauxAssistantMessage("Another notice arrived."));
	const submission = await wake(run, "Finish the export queue.", chat);
	expect(await fixture.request({ op: "wait", submission })).toBe("unanswered");
	const failure = await watch.until("builds", event => event.messages.some(message =>
		message.kind === "agent-failure" && message.from === reviewer));
	expect(failure.builds[0]?.agents[1]).toMatchObject({
		chat: reviewer, state: "failed", failure: { role: "reviewer", part: "exports", reason: "model_error", attempts: 1 },
	});
	await until(() => fixture.channel.isIdle());
	const log = watch.of("builds").at(-1)!;
	expect(log.messages).toEqual([
		expect.objectContaining({ kind: "agent-failure", from: chat, deliveries: [
			{ to: build.chat, status: "sent" }, { to: reviewer, status: "sent" },
		] }),
		expect.objectContaining({ kind: "agent-failure", from: reviewer, deliveries: [
			{ to: build.chat, status: "sent" },
		] }),
	]);
	for (const recipient of [watch, reviewing]) {
		expect(recipient.of("message").filter(message => message.text === log.messages[0]!.text)).toEqual([
			expect.objectContaining({ invoked: true, author: `agent@${chat}` }),
		]);
	}
	const text = log.messages[1]!.text;
	expect(text).toContain("Failed without an answer.");
	expect(text).not.toContain("model_error");
	expect(watch.of("message").filter(message => message.author === `agent@${reviewer}`)).toEqual([
		expect.objectContaining({ invoked: true, text }),
	]);
	expect(agent.of("message").filter(message => message.author === `agent@${reviewer}`)).toEqual([]);
	expect(fixture.faux.state.callCount).toBe(calls + 4);
	await fixture.restart();
	await until(() => fixture.channel.isIdle());
	const reopened = await fixture.watch({ op: "watch", builds: true });
	expect(reopened.of("builds").at(-1)?.messages).toEqual(log.messages);
	expect(fixture.faux.state.callCount).toBe(calls + 4);
});

// Reason: restart must recover both an unrecorded run ending and a missing delivery receipt without invoking twice.
test("build failure retries a failed delivery across restart without invoking twice", async () => {
	let interrupted = false;
	const missedEnding = Promise.withResolvers<void>();
	const run = await setup({
		onStep(step) {
			if (step === "build.agent.end.failed") missedEnding.resolve();
			if (step !== "build.message.submitted" || interrupted) return;
			interrupted = true;
			const commit = spyOn(run.harness, "commit").mockImplementationOnce(async () => {
				commit.mockRestore();
				throw new Error("The work log write was interrupted.");
			});
		},
	});
	const { fixture } = run;
	const { build, chat, reviewer } = await startPair(run);
	const originalCommit = run.harness.commit.bind(run.harness);
	const skipEnding = spyOn(run.harness, "commit").mockImplementation((change, scope) => originalCommit(async tx => {
		const result = await change(tx);
		const agent = (await tx.doc(BuildsDoc)).records[build.id]?.build.agents[0];
		if (agent?.failure) {
			skipEnding.mockRestore();
			throw new Error("The worker closed after Pi settled the failed turn.");
		}
		return result;
	}, scope));
	fixture.script({
		...failedResponse(),
		diagnostics: [{
			type: TURN_RETRY_FAILURE, timestamp: Date.now(),
			details: { turn: "ended-before-projection", reason: "unsafe-continuation", attempt: 2 },
		}],
	}, fauxAssistantMessage("Planning heard the failure."), fauxAssistantMessage("Review heard the failure."));
	const submission = await wake(run, "Finish the export queue.", chat);
	expect(await fixture.request({ op: "wait", submission })).toBe("unanswered");
	await missedEnding.promise;
	await fixture.restart();
	await until(() => fixture.channel.isIdle());
	const watch = await fixture.watch({ op: "watch", builds: true });
	const pending = watch.of("builds").at(-1)!;
	expect(pending.messages).toHaveLength(1);
	expect(pending.messages[0]).toMatchObject({
		kind: "agent-failure", deliveries: [{ to: build.chat, status: "failed" }, { to: reviewer, status: "sent" }],
	});
	const calls = fixture.faux.state.callCount;
	await fixture.restart();
	const reopened = await fixture.watch({ op: "watch", builds: true });
	const log = await reopened.until("builds", event => event.messages.some(message =>
		message.kind === "agent-failure" && message.deliveries.every(delivery => delivery.status === "sent")));
	expect(log.messages).toEqual([{
		...pending.messages[0],
		deliveries: [{ to: build.chat, status: "sent" }, { to: reviewer, status: "sent" }],
	}]);
	expect(log.builds[0]?.agents[0]?.failure).toMatchObject({
		turn: "ended-before-projection", reason: "unsafe-continuation", attempts: 3,
	});
	const reviewerWatch = await fixture.watch({ op: "watch", chat: reviewer });
	for (const recipient of [reopened, reviewerWatch]) {
		expect(recipient.of("message").filter(message => message.text === log.messages[0]!.text)).toHaveLength(1);
	}
	expect(fixture.faux.state.callCount).toBe(calls);
});

// Reason: a person's Stop and runtime cancellation must not become failure handoffs.
test("build failure handoff ignores a person's Stop and runtime cancellation", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, agent, reviewer } = await startPair(run);
	const thread = await watchAgentThread(run);
	const previous = thread.of("message");
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	fixture.script(async () => {
		entered.resolve();
		await release.promise;
		return failedResponse();
	});
	try {
		const submission = await wake(run, "Finish the export queue.", chat);
		await entered.promise;
		const stop = fixture.request({ op: "stop", chat, author: OWNER });
		await until(() => run.harness.commit(tx => tx.scanTasks({ conversationId: chat as ConversationId, abortRequested: true }, 1), context)
			.then(page => page.items.length));
		release.resolve();
		await stop;
		expect(await fixture.request({ op: "wait", submission })).toBe("unanswered");
		await agent.until("stopped");
		const ended = await watch.until("builds", event => event.builds[0]?.agents[0]?.state === "stopped");
		expect(ended.builds[0]?.agents[0]?.failure).toBeUndefined();
		expect(ended.messages).toEqual([]);
		fixture.script({
			...failedResponse(),
			stopReason: "aborted",
			diagnostics: [{ type: TURN_CANCELLED, timestamp: Date.now() }],
		});
		const cancelled = await wake(run, "Continue the export queue.", chat);
		expect(await fixture.request({ op: "wait", submission: cancelled })).toBe("unanswered");
		await until(() => fixture.channel.isIdle());
		expect(watch.of("builds").at(-1)?.messages).toEqual([]);
		expect((await watchAgentThread(run)).of("message")).toEqual(previous);
		const reviewerWatch = await fixture.watch({ op: "watch", chat: reviewer });
		expect(reviewerWatch.of("message").map(message => message.system?.kind)).toEqual(["neuve:build:brief"]);
	} finally {
		release.resolve();
	}
});

// Reason: success after an unanswered turn clears the agent's current failure while keeping the work log.
test("build failure clears on the agent's later success and remains in the log", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, reviewer } = await startPair(run);
	const text = "The exports are ready.";
	fixture.script(messageTool(text, "ready-for-review"), fauxAssistantMessage("Sent."), fauxAssistantMessage("Received."));
	expect(await fixture.request({ op: "wait", submission: await wake(run, "Tell the reviewer.", chat) })).toBe("done");
	await until(() => fixture.channel.isIdle());
	fixture.script(failedResponse(), fauxAssistantMessage("Planning heard the failure."), fauxAssistantMessage("Implementation heard the failure."));
	const failed = await wake(run, "Review the export queue.", reviewer);
	expect(await fixture.request({ op: "wait", submission: failed })).toBe("unanswered");
	const notice = await watch.until("builds", event => event.messages.some(message =>
		message.kind === "agent-failure" && message.deliveries.every(delivery => delivery.status === "sent")));
	expect(notice.builds[0]?.agents[1]?.failure).toMatchObject({ role: "reviewer", part: "exports", attempts: 1 });
	await until(() => fixture.channel.isIdle());
	expect(notice.agentThread).toBeNumber();
	const thread = await fixture.watch({ op: "watch", chat: notice.agentThread });
	expect(thread.of("message")).toHaveLength(3);
	expect(thread.of("message").at(-1)).toEqual(sentMessage(chat, reviewer, text));
	expect(notice.messages).toEqual([expect.objectContaining({ kind: "agent-failure", from: reviewer })]);
	const cursor = watch.events.length;
	fixture.script(fauxAssistantMessage("The review is complete."));
	const successful = await wake(run, "Continue the review.", reviewer);
	expect(await fixture.request({ op: "wait", submission: successful })).toBe("done");
	const recovered = await until(() => watch.events.slice(cursor).find(event =>
		event.kind === "builds" && event.builds[0]?.agents[1]?.state === "done" && !event.builds[0]?.agents[1]?.failure));
	expect(recovered).toMatchObject({ messages: notice.messages });
});

// Only the agent chat's queue and transcript show whether duplicate targets turn into extra steers.
test.each([["main chat", false], ["agent thread", true]] as const)("a say mention from the %s steers each distinct plan agent once", async (_name, inAgentThread) => {
	const run = await setup();
	const { fixture } = run;
	const { chat, agent, reviewer } = await startPair(run);
	const thread = inAgentThread ? run.watch.of("builds").at(-1)!.agentThread! : ROOT_CONVERSATION_ID;
	const target = await fixture.watch({ op: "watch", chat: reviewer });
	const folder = run.worktrees[1]!.path;
	fixture.script(tool("bash", { command: "until test -f release-mention; do sleep .02; done" }, "mention-shell"));
	const working = await wake(run, "Check the exports.", reviewer);
	await target.until("tool", event => event.call === "mention-shell");
	const text = "Hold the final review for @teammate.";
	const request = {
		op: "say" as const, chat: thread, author: OWNER, text, agents: [reviewer, chat, reviewer], requestId: "mention:hold",
		files: [{ name: "thread-only.txt", text: "The attachment belongs in the thread." }],
	};
	const before = run.runs.filter(value => value.chat === chat).length;
	fixture.script(fauxAssistantMessage("I will hold."), fauxAssistantMessage("I will hold."));
	const receipt = await fixture.request(request);
	expect(await fixture.request(request)).toEqual(receipt);
	const queued = await target.until("queue", event => event.messages.some(message => message.text === text));
	expect(queued.messages).toEqual([{ submission: expect.any(Number), author: OWNER, text, invoked: true }]);
	await agent.until("reply", event => event.text === "I will hold.");
	expect(target.of("result").some(event => event.call === "mention-shell")).toBe(false);
	await writeFile(join(folder, "release-mention"), "");
	await target.until("reply", event => event.text === "I will hold.");
	for (const [recipient, transcript] of [[reviewer, target], [chat, agent]] as const) {
		const delivered = await run.harness.commit(
			tx => tx.submissionByRequest(recipient as ConversationId, `neuve.build:mention:${thread}:mention:hold:${recipient}`), context,
		);
		const messages = transcript.of("message").filter(message => message.text === text);
		expect(messages).toEqual([{
			kind: "message", chat: recipient, entry: delivered?.entry, author: OWNER, text, invoked: true, at: expect.any(Number),
			turn: recipient === reviewer ? target.of("message").find(message => message.text === "Check the exports.")!.entry : delivered?.entry,
		}]);
	}
	const original = await (await run.harness.submission(working, context))?.status(context);
	const steer = await (await run.harness.submission(queued.messages[0]!.submission as SubmissionId, context))?.status(context);
	expect(steer).toMatchObject({ status: "done", answer: original?.answer });
	await fixture.channel.close();
	expect(run.said.filter(value => value.chat === reviewer).map(value => value.author)).toEqual([OWNER]);
	expect(run.said.filter(value => value.chat === chat).some(value => value.mentions?.includes("teammate"))).toBe(false);
	expect(run.runs.filter(value => value.chat === chat)).toHaveLength(before);
});

test("the agent thread posts plain asks and only steers the planner when selected", async () => {
	const run = await setup({ people: () => ({ [OWNER]: "Ines", teammate: "Casey" }) });
	const { fixture, watch, said } = run;
	const { chat } = await startBuild(run);
	const thread = watch.of("builds").at(-1)!.agentThread!;
	expect(thread).toBeNumber();
	await until(() => fixture.channel.isIdle());
	const transcript = await fixture.watch({ op: "watch", chat: thread });
	expect(transcript.of("message")).toEqual([expect.objectContaining({ to: `agent@${chat}`, author: "agent@1", invoked: false })]);
	expect(said.some(event => event.chat === thread)).toBe(false);
	const plain = { op: "ask", chat: thread, author: "teammate", mode: "plan", text: "Plain @neuve text." } as const;
	const { entry } = await fixture.request<MessagePosted>(plain);
	expect(await transcript.until("message", event => event.entry === entry)).toMatchObject({ invoked: false });
	expect(transcript.of("run")).toEqual([]);
	expect((await fixture.channel.info()).chats.map(chat => chat.id)).toEqual([ROOT_CONVERSATION_ID, chat]);
	expect((await fixture.channel.export()).chats).toHaveLength(2);
	await fixture.request({ op: "edit", chat: thread, author: plain.author, entry: entry!, text: "Edited." });
	await fixture.request({ op: "react", chat: thread, author: OWNER, entry: entry!, emoji: "👍" });
	await transcript.until("reactions", event => event.reactions[entry!]?.length === 1);
	const page = await fixture.request<HistoryPage>({ op: "history", chat: thread, through: entry!, turns: 2, actions: true });
	expect(page.events).toEqual([
		expect.objectContaining({ kind: "message", to: `agent@${chat}` }),
		expect.objectContaining({ kind: "message", entry, text: "Edited.", edited: expect.any(Number) }),
	]);
	await fixture.request({ op: "delete", chat: thread, author: plain.author, entry: entry! });
	await transcript.until("deleted", event => event.entry === entry);

	const mention = { ...plain, agents: [ROOT_CONVERSATION_ID], text: "Check the plan.", requestId: "ask-planner" };
	await expect(fixture.request(mention)).rejects.toThrow("Agent access is off");
	await expect(fixture.request({ op: "say", author: OWNER, text: mention.text, agents: mention.agents }))
		.rejects.toThrow("Mention only agents of this channel's plans.");
	await fixture.request({ op: "share", author: OWNER, shared: true });
	const release = Promise.withResolvers<void>();
	fixture.script(async () => {
		await release.promise;
		return tool("bash", { command: "true" }, "first-planner-check");
	}, tool("bash", { command: "true" }, "second-planner-check"), fauxAssistantMessage("The planning chat checked."));
	await wake(run, "Review the plan.", ROOT_CONVERSATION_ID);
	const request = { ...mention, author: OWNER };
	try {
		await Promise.all([fixture.request(request), fixture.request(request)]);
		await watch.until("queue", event => event.messages.some(message => message.text === request.text));
		const second = { ...mention, text: "Check the plan's details.", requestId: "ask-planner-again" };
		await fixture.request(second);
		await watch.until("queue", event => event.messages.some(message => message.text === second.text));
	} finally {
		release.resolve();
	}
	await watch.until("reply", event => event.text === "The planning chat checked.");
	const answer = await transcript.until("message", event => event.text === "The planning chat checked.");
	expect(answer).toMatchObject({ author: "agent@1", to: OWNER });
	await until(() => fixture.channel.isIdle());
	expect(transcript.of("message").filter(event => event.text === answer.text)).toHaveLength(1);
	expect(watch.of("message").filter(event => event.text === mention.text)).toHaveLength(1);
	expect(transcript.of("message").filter(event => event.text === mention.text)).toEqual([
		expect.objectContaining({ author: OWNER, agents: [ROOT_CONVERSATION_ID], invoked: false }),
	]);
	expect(said.filter(event => event.chat === thread).map(event => event.author)).toEqual(["teammate", OWNER, "teammate", "agent@1"]);
	expect((await run.harness.snapshot(LanesDoc, context))?.lanes[`chat-${thread}`]).toBeUndefined();
});

test("a planner mentioned in the agent thread reports the run to its author", async () => {
	const run = await setup();
	const { fixture, watch, runs } = run;
	await startBuild(run);
	const thread = watch.of("builds").at(-1)!.agentThread!;
	const chat = ROOT_CONVERSATION_ID;
	const author = "teammate";
	await fixture.request({ op: "share", author: OWNER, shared: true });

	for (const request of [{ op: "ask" as const, chat }, { op: "say" as const, chat: thread, agents: [chat] }]) {
		const offset = runs.length;
		const events = watch.of("run").length;
		const reported = (outcome: RunEnd["outcome"]) =>
			until(() => runs.at(-1)?.outcome === outcome, undefined, `the ${request.op} request's ${outcome} report`);
		const call = `${request.op}-question`;
		const finish = Promise.withResolvers<void>();
		fixture.script(question(call), async () => {
			await finish.promise;
			return fauxAssistantMessage("Checked.");
		});
		try {
			await fixture.request({ ...request, author, text: "Check the plan." });
			await watch.until("tool", event => event.call === call);
			await reported("question");
			expect(watch.of("run").slice(events)).toEqual([{ kind: "run", chat, state: "start" }]);
			await fixture.request({ op: "answer", author, chat, call, answers: [{ choices: [0] }] });
			await reported("answered");
			expect((await fixture.channel.info()).chats.find(value => value.id === chat)?.busy).toBe(true);
		} finally {
			finish.resolve();
		}
		await reported("done");

		fixture.script(failedResponse());
		await fixture.request({ ...request, author, text: "Check the failure." });
		await reported("failed");

		fixture.script(question(`${request.op}-stop-question`));
		await fixture.request({ ...request, author, text: "Ask before changing the plan." });
		await reported("question");
		await fixture.request({ op: "stop", author, chat });
		await reported("stopped");
		expect(runs.slice(offset)).toEqual(["question", "answered", "done", "failed", "question", "stopped"]
			.map(outcome => ({ chat, at: expect.any(Number), outcome, author })));
	}
});

test("an export excludes the agent thread created while it is starting", async () => {
	const worktree = Promise.withResolvers<void>();
	const run = await setup({ beforeWorktree: () => worktree.promise });
	const { fixture, watch, draft, approve, harness } = run;
	const plan = await draft(planText);
	const listing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const commit = harness.commit.bind(harness);
	const pause = spyOn(harness, "commit").mockImplementationOnce(async (read, scope) => {
		pause.mockRestore();
		listing.resolve();
		await release.promise;
		return commit(read, scope);
	});

	const exported = fixture.channel.export();
	try {
		await listing.promise;
		fixture.script(fauxAssistantMessage("Ready."));
		await approve(plan);
		await watch.until("builds", event => event.agentThread !== undefined);
		release.resolve();
		const { chats } = await exported;
		expect(chats).toHaveLength(1);
		expect(chats[0]?.items).toContainEqual(expect.objectContaining({ text: "Write the plan." }));
	} finally {
		release.resolve();
		worktree.resolve();
	}
});

test("opening older builds imports their delivered messages once without replaying delivery", async () => {
	const run = await setup({ hosted: true });
	const { fixture } = run;
	const plan = await run.draft(planText);
	await run.harness.commit(async tx => {
		const document = await tx.doc(BuildsDoc);
		const approved = { by: OWNER, at: 1 };
		const states: Build["state"][] = [{ kind: "started" }, { kind: "started" }, { kind: "started" }, { kind: "stopped", by: OWNER, at: 2 }];
		for (const [index, state] of states.entries()) {
			const id = String(index);
			document.records[id] = { starts: {}, build: {
				id, chat: ROOT_CONVERSATION_ID, plan, approved, state, agents: [],
				...(index === 2 ? { merged: { number: 12, at: 2 } } : {}),
			} };
			document.messages.unshift({
				requestId: `legacy-${id}`, submission: (index + 10) as SubmissionId,
				message: { build: id, from: ROOT_CONVERSATION_ID, to: (index + 20) as ConversationId, at: index + 10, text: id },
			});
		}
	}, context);
	const opens: number[] = [];
	for (let count = 0; count < 2; count++) {
		await fixture.restart();
		const builds = (await fixture.watch({ op: "watch", builds: true })).of("builds")[0]!;
		expect(builds.agentThread).toBeNumber();
		opens.push(builds.agentThread!);
		const thread = await fixture.watch({ op: "watch", chat: builds.agentThread });
		expect(thread.of("message").map(({ to, text }) => [to, text])).toEqual([
			["agent@20", "0"], ["agent@21", "1"], ["agent@22", "2"], ["agent@23", "3"],
		]);
		expect(thread.of("run")).toEqual([]);
	}
	expect(opens[0]).toBe(opens[1]);
	expect(run.said.filter(event => event.chat === opens[0])).toEqual([]);
});

// Only messages posted to the thread should replace the channel's latest announcement.
test("a mentioned plan agent announces its reply but neither its subagent task nor a Neuve note", async () => {
	const run = await setup();
	const { fixture, watch, said } = run;
	const { chat, agent } = await startBuild(run);
	const conversation = (await run.harness.conversation(chat as ConversationId, context))!;
	const note = "[Neuve system note] Check @reviewer before answering.";
	said.length = 0;
	fixture.script(
		tool("subagent", { task: "Check the queue for @reviewer." }, "check-queue"),
		async () => {
			await fixture.channel.submitInput(conversation, { type: "input", whenBusy: "steer", content: note }, context);
			return fauxAssistantMessage("The queue is clear.");
		},
		request => {
			expect(request.messages.findLast(message => message.role === "user")?.content).toBe(note);
			return fauxAssistantMessage("I checked the queue.");
		},
	);
	await fixture.request({ op: "say", author: OWNER, agents: [chat], text: "Check the queue." });
	const message = await watch.until("message", event => event.text === "Check the queue.");
	expect(await agent.until("result", event => event.call === "check-queue")).toMatchObject({ text: "The queue is clear.", error: false });
	const reply = await watch.until("message", event => event.text === "I checked the queue.");
	expect(said).toEqual([
		{ chat: message.chat, at: message.at, author: OWNER },
		{ chat: reply.chat, at: reply.at, author: `agent@${chat}` },
	]);
});

// A stopped build can look active while its agent stays asleep or a later Stop reuses the old note.
test("a mention wakes a stopped plan and a second Stop writes its own note", async () => {
	const joined = Promise.withResolvers<void>();
	const run = await setup({ onSharedWait: joined.resolve });
	const { fixture, watch } = run;
	const { build, chat, agent } = await startBuild(run);
	const stop = { op: "build-stop", author: OWNER, build: build.id } as const;
	const command = "until test -f release-stop; do sleep .02; done";
	fixture.script(tool("bash", { command }, "before-stop"));
	await wake(run, "Keep checking.", chat);
	await agent.until("tool", event => event.call === "before-stop");
	const stopLookup = Promise.withResolvers<void>();
	const releaseStop = Promise.withResolvers<void>();
	const conversation = run.harness.conversation.bind(run.harness);
	const lookup = spyOn(run.harness, "conversation").mockImplementation(async (id, scope) => {
		if (id === chat) {
			stopLookup.resolve();
			await releaseStop.promise;
		}
		return conversation(id, scope);
	});
	const stopping = fixture.request(stop);
	try {
		await stopLookup.promise;
		fixture.script(tool("bash", { command }, "after-mention"));
		const sending = fixture.request({ op: "say", author: OWNER, text: "Check again.", agents: [chat] });
		await Promise.race([joined.promise, sending.then(() => { throw new Error("The mention posted before Stop finished."); })]);
		expect(watch.of("message").some(event => event.text === "Check again.")).toBe(false);
		releaseStop.resolve();
		await Promise.all([stopping, sending]);
	} finally {
		releaseStop.resolve();
		lookup.mockRestore();
		await stopping.catch(() => {});
	}
	await agent.until("stopped");
	const stopped = await buildAt(watch, 0, "stopped");
	await agent.until("tool", event => event.call === "after-mention");
	expect(watch.of("builds").at(-1)?.builds[0]?.state).toEqual({ kind: "started" });
	await fixture.request(stop);
	const second = await agent.until("stopped", event => event.at !== (stopped.state.kind === "stopped" && stopped.state.at));
	expect(agent.of("stopped")).toEqual([
		expect.objectContaining({ at: stopped.state.kind === "stopped" && stopped.state.at }),
		second,
	]);
});

// Sharing pauses only a running plan, so a mention must not wake a stopped plan in a shared channel.
test("a mention does not wake a stopped plan while the channel is shared", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { build, chat } = await startBuild(run);
	await fixture.request({ op: "build-stop", author: OWNER, build: build.id });
	await buildAt(watch, 0, "stopped");
	await fixture.request({ op: "share", author: OWNER, shared: true });
	await expect(fixture.request({ op: "say", author: OWNER, text: "Wake up.", agents: [chat] })).rejects.toThrow(
		"The plan's agents are stopped, and a mention can't restart them while other people may ask them.",
	);
	expect(watch.of("message").some(event => event.text === "Wake up.")).toBe(false);
	expect(watch.of("builds").at(-1)?.builds[0]?.state.kind).toBe("stopped");
});

// Passive writes, invoked inputs, and replay use different transcript paths.
test("say and ask publish their distinct mentions live and after reopening", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, reviewer } = await startPair(run);
	fixture.script(fauxAssistantMessage("Read."), fauxAssistantMessage("Read."));
	await fixture.request({ op: "say", author: OWNER, text: "Please check.", agents: [reviewer, chat, reviewer] });
	const said = await watch.until("message", event => event.text === "Please check.");
	expect(said).toMatchObject({ invoked: false, agents: [reviewer, chat] });
	await until(() => fixture.channel.isIdle());
	fixture.script(fauxAssistantMessage("Read."), fauxAssistantMessage("Read."));
	const asked = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text: "Please verify.", agents: [chat] });
	const message = await watch.until("message", event => event.text === "Please verify.");
	expect(message).toMatchObject({ invoked: true, agents: [chat] });
	expect(await fixture.request({ op: "wait", submission: asked.submission })).toBe("done");
	await until(() => fixture.channel.isIdle());
	await fixture.request({ op: "edit", author: OWNER, entry: said.entry, text: "Checked." });
	await fixture.request({ op: "delete", author: OWNER, entry: message.entry });
	await fixture.restart();
	const replay = await fixture.watch();
	expect(replay.of("message").find(event => event.entry === said.entry)).toMatchObject({ text: "Checked.", agents: [reviewer, chat] });
	expect(replay.of("message").find(event => event.entry === message.entry)).toMatchObject({ deleted: true, agents: [chat] });
});

// A queued ask has no transcript entry until the thread's current run reaches a boundary.
test("a queued ask publishes its agent list and delivers the mention only when it posts", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, agent } = await startBuild(run);
	const running = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	fixture.script(async () => {
		running.resolve();
		await finish.promise;
		return fauxAssistantMessage("Finished the first check.");
	});
	const text = "Please verify the retry too.";
	const requestId = "queued-mention";
	const delivery = () => run.harness.commit(tx => tx.submissionByRequest(
		chat as ConversationId, `neuve.build:mention:${ROOT_CONVERSATION_ID}:${requestId}:${chat}`,
	), context);
	try {
		await invoke(fixture, "Check the export.");
		await running.promise;
		const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, text, agents: [chat], requestId });
		await watch.until("queue", event => event.messages.some(message => message.submission === submission));
		expect(watch.of("message").some(event => event.text === text)).toBe(false);
		expect(await delivery()).toBeUndefined();

		fixture.script(fauxAssistantMessage("Verified."), fauxAssistantMessage("Verified."));
		finish.resolve();
		const posted = await watch.until("message", event => event.text === text);
		expect(posted).toMatchObject({ invoked: true, agents: [chat] });
		const received = await agent.until("message", event => event.text === text);
		expect(received).toMatchObject({ author: OWNER, invoked: true });
		expect(received.entry).toBeGreaterThan(posted.entry);
		expect((await delivery())?.entry).toBe(received.entry);
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
	} finally {
		finish.resolve();
	}
});

// A worker can close after a person commits a mention or approval but before the agent reads it.
for (const legacy of [false, true]) {
	test.each(["ask", "say", "revision"] as const)(`hosted plan agent resumes %s with its original speaker (legacy: ${legacy})`, async action => {
		const closing = Promise.withResolvers<Promise<void>>();
		const worktree = Promise.withResolvers<void>();
		const revision = action === "revision";
		const run = await setup({
			people: legacy ? undefined : () => ({ [OWNER]: "Ánh Nguyễn" }),
			async beforeWorktree() { if (revision) await worktree.promise; },
			onStep(step) {
				if (step === (revision ? "build.worktree" : "build.mention.recorded")) closing.resolve(run.fixture.channel.close());
			},
		});
		const { fixture } = run;
		const text = revision ? revisedText : "Pick up after reopening.";
		try {
			if (revision) {
				await run.approve(await run.draft(planText));
				const approved = await run.approve(await run.draft(revisedText));
				expect(approved.approved).toEqual({ by: OWNER, at: expect.any(Number) });
				await buildAt(run.watch, 1, "delivered");
			} else {
				const { chat } = await startBuild(run);
				await fixture.request({ op: action, author: OWNER, text, agents: [chat] });
			}
		} finally {
			worktree.resolve();
		}
		await closing.promise;
		fixture.options.people = () => ({ [OWNER]: "New name" });
		const seen: string[] = [];
		const answer: FauxResponseStep = request => {
			const prompts = request.messages.filter(message => message.role === "user").map(messageText);
			if (prompts.some(prompt => prompt.includes("Implement this plan."))) seen.push(...prompts);
			return fauxAssistantMessage("Read.");
		};
		fixture.script(answer, answer, answer);
		await fixture.restart();
		const builds = await fixture.watch({ op: "watch", builds: true });
		const build = await buildAt(builds, 0, "started");
		const agent = await fixture.watch({ op: "watch", chat: build.agents[0]!.chat });
		await agent.until("message", event => event.text === text);
		await until(() => fixture.channel.isIdle());
		const messages = agent.of("message").filter(event => event.text === text);
		expect(messages).toHaveLength(1);
		const { label, ...message } = messages[0]!;
		expect(message.author).toBe(OWNER);
		expect(label).toBe(legacy ? undefined : "Ánh Nguyễn");
		expect(JSON.stringify([build, message])).not.toMatch(/Ánh Nguyễn|New name/);
		expect(seen.filter(prompt => prompt.endsWith(": " + text))).toEqual([(legacy ? "A teammate" : "Ánh Nguyễn") + ": " + text]);
	});
}

test.each([{ legacy: false }, { legacy: true }])("hosted interrupted plan stop names its original sender (legacy: $legacy)", async ({ legacy }) => {
	const run = await setup({ people: legacy ? undefined : () => ({ [OWNER]: "Casey Lee" }) });
	const { fixture } = run;
	const { chat, agent, build } = await startBuild(run);
	fixture.script(question("stop-here"));
	await wake(run, "Pause for a question.", chat);
	await agent.until("tool", event => event.call === "stop-here");
	const lookup = spyOn(run.harness, "conversation").mockRejectedValueOnce(new Error("worker interrupted"));
	try {
		await expect(fixture.request({ op: "build-stop", author: OWNER, build: build.id })).rejects.toThrow("worker interrupted");
	} finally {
		lookup.mockRestore();
	}
	fixture.options.people = () => ({ [OWNER]: "New name" });
	await fixture.restart();
	await until(() => fixture.channel.isIdle());
	const prompts: string[] = [];
	fixture.script(request => {
		prompts.push(...request.messages.filter(message => message.role === "user").map(messageText));
		return fauxAssistantMessage("Ready again.");
	});
	await fixture.request({ op: "say", author: OWNER, agents: [chat], text: "Resume." });
	await until(() => fixture.channel.isIdle());
	const notice = prompts.find(text => text.includes("stopped your previous run"));
	expect(notice).toStartWith(legacy ? "[A teammate stopped your previous run" : "[Casey Lee stopped your previous run");
});

// The thread can post while the worker is closing, before the mention is linked or delivered.
test.each([false, true])("reopening delivers a posted mention once when agent thread is %s", async (inAgentThread) => {
	const closing = Promise.withResolvers<Promise<void>>();
	const run = await setup({ onStep(step) {
		if (step === "build.mention.recorded") closing.resolve(run.fixture.channel.close());
	} });
	const { fixture } = run;
	const { chat } = await startBuild(run);
	const thread = inAgentThread ? run.watch.of("builds").at(-1)!.agentThread! : ROOT_CONVERSATION_ID;
	const text = "Pick up after reopening.";
	await fixture.request({ op: "say", chat: thread, author: OWNER, text, agents: [chat] });
	await closing.promise;
	fixture.script(fauxAssistantMessage("Picked up."));
	await fixture.restart();
	const replay = await fixture.watch({ op: "watch", chat: thread });
	expect(replay.of("message").find(event => event.text === text)).toMatchObject({ agents: [chat] });
	const reply = await replay.until("message", event => event.text === "Picked up." && event.author === `agent@${chat}`);
	expect(reply.to).toBe(inAgentThread ? OWNER : undefined);
	const agent = await fixture.watch({ op: "watch", chat });
	expect(agent.of("message").filter(event => event.text === text)).toHaveLength(1);
});

// A run can settle durably even when its reply write fails.
test.each([false, true])("reopening keeps one reply after its receipt is lost when agent thread is %s", async (inAgentThread) => {
	const failed = Promise.withResolvers<void>();
	const run = await setup({ onStep(step) {
		if (step === "build.mention.reply.failed") failed.resolve();
	} });
	const { fixture, watch } = run;
	const { chat } = await startBuild(run);
	const threadId = (inAgentThread ? watch.of("builds").at(-1)!.agentThread! : ROOT_CONVERSATION_ID) as ConversationId;
	const conversation = run.harness.conversation.bind(run.harness);
	const thread = (await conversation(threadId, context))!;
	const threadWatch = await fixture.watch({ op: "watch", chat: threadId });
	const submit = thread.submit.bind(thread);
	const lookup = spyOn(run.harness, "conversation").mockImplementation((id, scope) =>
		id === threadId ? Promise.resolve(thread) : conversation(id, scope));
	const write = spyOn(thread, "submit").mockImplementation(async (draft, scope) => {
		const posted = await submit(draft, scope);
		if (draft.requestId?.startsWith("neuve.build:reply:")) throw new Error("Thread write failed.");
		return posted;
	});
	const text = "Check the retry.";
	try {
		fixture.script(fauxAssistantMessage("Retry verified."));
		await fixture.request({ op: "say", chat: threadId, author: OWNER, text, agents: [chat] });
		await failed.promise;
		await threadWatch.until("message", event => event.text === "Retry verified.");
		await fixture.channel.close();
	} finally {
		write.mockRestore();
		lookup.mockRestore();
	}
	for (let restart = 0; restart < 2; restart++) {
		await fixture.restart();
		const replay = await fixture.watch({ op: "watch", chat: threadId });
		const original = await replay.until("message", event => event.text === text);
		const reply = await replay.until("message", event => event.author === `agent@${chat}`);
		expect(reply.to).toBe(inAgentThread ? OWNER : undefined);
		await until(() => fixture.channel.isIdle());
		expect(replay.of("message").filter(event => event.author === `agent@${chat}`)).toEqual([
			expect.objectContaining({ text: "Retry verified.", invoked: false }),
		]);
		expect(original.agents).toEqual([chat]);
		expect((await run.harness.snapshot(BuildsDoc, context))?.mentions).toEqual([
			{ entry: original.entry, agents: [chat] },
		]);
	}
});

// Pi can settle a run with mentions from several threads and start its follow-up in the same commit.
test("a mentioned agent replies once to each thread while its queued follow-up runs", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, agent } = await startBuild(run);
	const { chat: other } = await fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	const otherThread = await fixture.watch({ op: "watch", chat: other });
	fixture.script(tool("bash", { command: "until test -f release-reply; do sleep .02; done" }, "reply-shell"));
	const working = await wake(run, "Check the export.", chat);
	await agent.until("tool", event => event.call === "reply-shell");
	const mentions = [
		{ requestId: "first", text: "Check the retry too." },
		{ requestId: "second", text: "Check errors too." },
		{ requestId: "from-other", text: "Check the response.", chat: other },
	];
	for (const mention of mentions) {
		await fixture.request({ op: "say", author: OWNER, agents: [chat], ...mention });
		await agent.until("queue", event => event.messages.some(message => message.text === mention.text));
	}
	const followUp = await wake(run, "Check the next export.", chat);
	const finishFollowUp = Promise.withResolvers<void>();
	fixture.script(tool("bash", { command: "true" }, "retry-check"),
		tool("bash", { command: "true" }, "error-check"), fauxAssistantMessage("All checks passed."), async () => {
			await finishFollowUp.promise;
			return fauxAssistantMessage("Next export checked.");
		});
	try {
		await writeFile(join(run.worktrees[0]!.path, "release-reply"), "");
		expect(await fixture.request({ op: "wait", submission: working })).toBe("done");
		for (const thread of [watch, otherThread]) {
			await thread.until("message", event => event.text === "All checks passed.");
		}
		expect((await (await run.harness.submission(followUp, context))?.status(context))?.status).toBe("placed");
	} finally {
		finishFollowUp.resolve();
	}
	expect(await fixture.request({ op: "wait", submission: followUp })).toBe("done");
	await fixture.restart();
	for (const thread of [ROOT_CONVERSATION_ID, other]) {
		const replay = await fixture.watch({ op: "watch", chat: thread });
		expect(replay.of("message").filter(event => event.author === `agent@${chat}`)).toEqual([
			expect.objectContaining({ text: "All checks passed.", invoked: false }),
		]);
	}
});

// Stop ends queued asks without an entry, even when their mention record is already durable.
test("a mention withdrawn into the draft does not reach the plan agent on reopen", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat, agent } = await startBuild(run);
	fixture.script(tool("bash", { command: "until test -f release-thread; do sleep .02; done" }, "thread-shell"));
	await fixture.request({ op: "ask", author: OWNER, mode: "ace", text: "Check the export." });
	await watch.until("tool", event => event.call === "thread-shell");
	const request = { op: "ask", author: OWNER, text: "Check the retry.", agents: [chat], requestId: "withdraw" } as const;
	const receipt = await fixture.request<{ submission: number }>(request);
	await watch.until("queue", event => event.messages.some(message => message.submission === receipt.submission));
	await fixture.request({ op: "stop", author: OWNER });
	await watch.until("queue", event => !!event.withdrawn?.some(message => message.submission === receipt.submission));
	expect(agent.of("message").some(event => event.text === request.text)).toBe(false);
	await fixture.restart();
	await until(() => fixture.channel.isIdle());
	expect((await run.harness.snapshot(BuildsDoc, context))?.mentions).toEqual([]);
	const replay = await fixture.watch({ op: "watch", chat });
	fixture.script(fauxAssistantMessage("Checked."));
	await fixture.request({ ...request, op: "say", requestId: "resend" });
	await replay.until("reply", event => event.text === "Checked.");
	expect(replay.of("message").filter(event => event.text === request.text)).toHaveLength(1);
	const ids = await run.harness.commit(async tx => Promise.all(["withdraw", "resend"].map(id => tx.submissionByRequest(
		chat as ConversationId, `neuve.build:mention:${ROOT_CONVERSATION_ID}:${id}:${chat}`,
	))), context);
	expect(ids).toEqual([undefined, expect.objectContaining({ status: "done" })]);
});

// A refused batch could wake an earlier valid target before reaching its invalid targets.
test("a mention names every bad target without posting or waking a valid stopped plan", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const first = await startBuild(run);
	await fixture.request({ op: "build-stop", author: OWNER, build: first.build.id });
	const plan = await run.draft(revisedText);
	fixture.script(fauxAssistantMessage("Second plan ready."));
	await run.approve(plan);
	const build = await buildAt(watch, 1, "started");
	const chat = build.agents[0]!.chat;
	await until(() => fixture.channel.isIdle());

	const briefLookup = Promise.withResolvers<ConversationId>();
	const releaseBrief = Promise.withResolvers<void>();
	const conversation = run.harness.conversation.bind(run.harness);
	const lookup = spyOn(run.harness, "conversation").mockImplementation(async (id, scope) => {
		const target = await conversation(id, scope);
		if (id <= chat || !target) return target;
		briefLookup.resolve(id);
		await releaseBrief.promise;
		return target;
	});
	try {
		fixture.script(tool("agent_start", { role: "reviewer", part: "src/x" }, "unbriefed-reviewer"), fauxAssistantMessage("Paused."));
		await wake(run, "Start the reviewer.", chat);
		const reviewer = await briefLookup.promise;
		await fixture.request({ op: "share", author: OWNER, shared: true });
		await buildAt(watch, 1, "paused");
		const text = "Do not post this.";
		await expect(fixture.request({ op: "say", author: OWNER, text, agents: [first.chat, 900, reviewer, chat, 901] }))
			.rejects.toThrow("Mention only agents of this channel's plans. The reviewer for \"src/x\": Wait for the host to send the agent’s brief. The reviewer for \"src/x\": The plan's agents are paused while other people may ask them. The implementer: The plan's agents are paused while other people may ask them.");
		expect(watch.of("message").some(event => event.text === text)).toBe(false);
		expect(watch.of("builds").at(-1)?.builds[0]?.state.kind).toBe("stopped");
		expect((await run.harness.snapshot(BuildsDoc, context))?.mentions).toBeUndefined();
	} finally {
		lookup.mockRestore();
		releaseBrief.resolve();
	}
});

// Model selection yields between the first check and the commit that admits an ask.
test("an ask mention rechecks a plan paused during model selection", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat } = await startBuild(run);
	await run.harness.commit(tx => setChatMode(tx, ROOT_CONVERSATION_ID, "plan"), context);
	const { models } = fixture.scripted;
	const selecting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const available = models.getAvailable.bind(models);
	const lookup = spyOn(models, "getAvailable").mockImplementation(async (provider, options) => {
		selecting.resolve();
		await release.promise;
		return available(provider, options);
	});
	const text = "Check this before switching modes.";
	try {
		const attempt = fixture.request({ op: "ask", author: OWNER, mode: "ace", text, agents: [chat] });
		await selecting.promise;
		await fixture.request({ op: "share", author: OWNER, shared: true });
		release.resolve();
		await expect(attempt).rejects.toThrow("The implementer: The plan's agents are paused while other people may ask them.");
		expect(watch.of("message").some(event => event.text === text)).toBe(false);
		expect((await fixture.channel.info()).chats.find(item => item.id === ROOT_CONVERSATION_ID)?.mode).toBe("plan");
	} finally {
		release.resolve();
		lookup.mockRestore();
	}
});

// Ordinary say is open to teammates and agent authors can ordinarily invoke.
test("say and ask refuse mention lists from agent authors and teammates without access", async () => {
	const run = await setup();
	const { chat } = await startBuild(run);
	for (const op of ["say", "ask"] as const) {
		const request = { op, text: "Check the retry.", agents: [chat] };
		await expect(run.fixture.request({ ...request, author: "agent@other" }))
			.rejects.toThrow("Only a person can mention a plan's agents.");
		await expect(run.fixture.request({ ...request, author: "teammate" }))
			.rejects.toThrow(`Agent access is off in this channel, so only its owner, ${OWNER}, can ask its agents.`);
	}
	expect(run.watch.of("message").some(event => event.text === "Check the retry.")).toBe(false);
});

// Pi accepts the same request id again, so both channel entry points must bind it to the agent list.
test("say and ask reject a retry that changes the list of mentioned agents", async () => {
	const run = await setup();
	const { fixture } = run;
	const { chat, reviewer } = await startPair(run);
	for (const op of ["say", "ask"] as const) {
		fixture.script(fauxAssistantMessage("Read."), ...(op === "ask" ? [fauxAssistantMessage("Read.")] : []));
		const request = { op, author: OWNER, text: "Check the retry.", agents: [chat], requestId: `${op}-mention` };
		const first = await fixture.request<{ submission: number }>(request);
		expect(await fixture.request(request)).toEqual(first);
		await expect(fixture.request({ ...request, agents: [reviewer] })).rejects.toThrow("was already used for a different message");
		await fixture.request({ op: "wait", submission: first.submission });
		await until(() => fixture.channel.isIdle());
	}
});

// Sharing changes who can receive a new mention while the original submission is still valid.
test("say and ask return the original submission when a retried mention's plan has paused", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { chat } = await startBuild(run);
	const posted = [];
	for (const op of ["say", "ask"] as const) {
		fixture.script(fauxAssistantMessage("Read."), ...(op === "ask" ? [fauxAssistantMessage("Read.")] : []));
		const request = { op, author: OWNER, text: `Check the ${op} retry.`, agents: [chat], requestId: `${op}-mention` };
		const first = await fixture.request<{ submission: number }>(request);
		await watch.until("message", event => event.text === request.text);
		expect(await fixture.request({ op: "wait", submission: first.submission })).toBe("done");
		await until(() => fixture.channel.isIdle());
		posted.push({ request, first });
	}
	await fixture.request({ op: "share", author: OWNER, shared: true });
	await buildAt(watch, 0, "paused");
	for (const { request, first } of posted) {
		expect(await fixture.request(request)).toEqual(first);
		expect(watch.of("message").filter(event => event.text === request.text)).toHaveLength(1);
	}
});

// Sharing could leave an approved revision waiting until the channel reopens.
test("unsharing delivers an owed revision once to each agent before reopening", async () => {
	const run = await setup();
	const { fixture, watch, draft, approve } = run;
	const { build, chat, reviewer, agent } = await startPair(run);
	const target = await fixture.watch({ op: "watch", chat: reviewer });
	const revision = await draft(revisedText);
	const finishRuns = Promise.withResolvers<void>();
	const lookingUp = Promise.withResolvers<void>();
	const releaseLookup = Promise.withResolvers<void>();
	const continueWork = async () => {
		await finishRuns.promise;
		return fauxAssistantMessage("Ready for the revision.");
	};
	try {
		fixture.script(continueWork, continueWork);
		await wake(run, "Continue implementing.", chat);
		await wake(run, "Continue reviewing.", reviewer);
		const conversation = run.harness.conversation.bind(run.harness);
		const lookup = spyOn(run.harness, "conversation").mockImplementation(async (id, scope) => {
			const found = await conversation(id, scope);
			if (id !== chat) return found;
			lookup.mockRestore();
			lookingUp.resolve();
			await releaseLookup.promise;
			return found;
		});
		try {
			await approve(revision);
			expect(await buildAt(watch, 1, "delivered")).toMatchObject({ state: { to: build.id } });
			await lookingUp.promise;
			await fixture.request({ op: "share", author: OWNER, shared: true });
			releaseLookup.resolve();
			finishRuns.resolve();
			await until(() => fixture.channel.isIdle());
			for (const transcript of [agent, target]) {
				expect(transcript.of("message").filter(event => event.text === revisedText)).toHaveLength(0);
			}

			fixture.script(fauxAssistantMessage("Revision read."), fauxAssistantMessage("Revision read."));
			await fixture.request({ op: "share", author: OWNER, shared: false });
			await until(() => fixture.channel.isIdle());
			for (const transcript of [agent, target]) {
				expect(transcript.of("message").filter(event => event.text === revisedText)).toHaveLength(1);
			}
			const calls = fixture.faux.state.callCount;
			await fixture.restart();
			await until(() => fixture.channel.isIdle());
			for (const id of [chat, reviewer]) {
				const reopened = await fixture.watch({ op: "watch", chat: id });
				expect(reopened.of("message").filter(event => event.text === revisedText)).toHaveLength(1);
			}
			expect(fixture.faux.state.callCount).toBe(calls);
		} finally {
			lookup.mockRestore();
		}
	} finally {
		releaseLookup.resolve();
		finishRuns.resolve();
	}
});

const messageTool = (text: string, call: string) => tool("agent_message", { to: "reviewer", part: "exports", text }, call);

// A retry could be refused while the start for that role and part is still waiting to resume.
test("retrying a paused reviewer start sends one brief when sharing clears", async () => {
	const creating = Promise.withResolvers<void>();
	const releaseWorktree = Promise.withResolvers<void>();
	const retryEntered = Promise.withResolvers<void>();
	const releaseRetry = Promise.withResolvers<void>();
	const run = await setup({
		async beforeWorktree() {
			if (run.worktrees.length !== 2) return;
			creating.resolve();
			await releaseWorktree.promise;
		},
		wrapTool(tool) {
			if (tool.name !== "agent_start") return tool;
			return { ...tool, async execute(args, api, scope) {
				if (api.callId === "retry-paused-reviewer") {
					retryEntered.resolve();
					await releaseRetry.promise;
				}
				return tool.execute(args, api, scope);
			} };
		},
	});
	const { fixture, watch } = run;
	const { chat, reviewer, agent } = await startPair(run);
	const other = await fixture.watch({ op: "watch", chat: reviewer });
	const args = { role: "reviewer", part: "retry path" };
	try {
		fixture.script(tool("agent_start", args, "start-paused-reviewer"));
		const first = await wake(run, "Start a retry reviewer.", chat);
		await creating.promise;
		fixture.script(tool("agent_start", args, "retry-paused-reviewer"));
		const second = await wake(run, "Start the same reviewer.", reviewer);
		await retryEntered.promise;
		await fixture.request({ op: "share", author: OWNER, shared: true });
		fixture.script(fauxAssistantMessage("Start recorded."), fauxAssistantMessage("Start recorded."));
		releaseWorktree.resolve();
		const pending = { error: false, text: "The agent start is recorded and will finish when work resumes." };
		expect(await agent.until("result", event => event.call === "start-paused-reviewer")).toMatchObject(pending);
		releaseRetry.resolve();
		expect(await other.until("result", event => event.call === "retry-paused-reviewer")).toMatchObject(pending);
		for (const submission of [first, second]) expect(await fixture.request({ op: "wait", submission })).toBe("done");
		expect((await buildAt(watch, 0, "paused")).agents).toHaveLength(2);

		fixture.script(fauxAssistantMessage("Retry brief read."));
		await fixture.request({ op: "share", author: OWNER, shared: false });
		const { builds: [build] } = await watch.until("builds", event => event.builds[0]?.agents.length === 3);
		const transcript = await fixture.watch({ op: "watch", chat: build!.agents[2]!.chat });
		await transcript.until("reply", event => event.text === "Retry brief read.");
		expect(transcript.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
		expect(run.worktrees).toHaveLength(3);
		expect(watch.of("builds").at(-1)?.builds[0]?.agents).toHaveLength(3);
	} finally {
		releaseWorktree.resolve();
		releaseRetry.resolve();
	}
});

function offerRetiredModel(fixture: Fixture) {
	const model = { provider: "retired", modelId: "old-model" };
	fixture.scripted.models.setProvider(fauxProvider({ provider: model.provider, models: [{ id: model.modelId }] }).provider);
	return model;
}

// Approval and the work log can look complete even when the recipient's stored model cannot run.
test("build briefs and agent messages use Automatic when the recipient's provider is gone", async () => {
	const run = await setup({
		onStep(step) {
			if (step === "build.chat" && run.worktrees.length === 1) run.fixture.scripted.models.deleteProvider(retired.provider);
		},
	});
	const { fixture } = run;
	const plan = await run.draft(planText);
	const retired = offerRetiredModel(fixture);
	await fixture.request({ op: "select", author: OWNER, model: retired });
	fixture.script(fauxAssistantMessage("I received the brief."));
	await run.approve(plan);
	await until(() => fixture.channel.isIdle());
	const build = run.watch.of("builds").at(-1)?.builds[0];
	expect(build?.state).toEqual({ kind: "started" });
	const { chat } = build!.agents[0]!;
	const sender = await fixture.watch({ op: "watch", chat });
	expect(sender.of("reply").at(-1)).toMatchObject({ model: "coder", text: "I received the brief." });

	const reviewer = await startReviewer(run, chat);
	offerRetiredModel(fixture);
	await fixture.request({ op: "select", author: OWNER, chat: reviewer, model: retired });
	fixture.script(() => {
		fixture.scripted.models.deleteProvider(retired.provider);
		return messageTool("Check the retry path.", "send-on-automatic");
	}, fauxAssistantMessage("I received the update."), fauxAssistantMessage("I received the update."));
	const submission = await wake(run, "Ask the reviewer to check the retry path.", chat);
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	expect(await sender.until("result", event => event.call === "send-on-automatic")).toMatchObject({
		error: false, text: "The message was sent.",
	});
	await until(() => fixture.channel.isIdle());
	const target = await fixture.watch({ op: "watch", chat: reviewer });
	expect(target.of("reply").at(-1)).toMatchObject({ model: "coder", text: "I received the update." });
	expect(target.of("message").at(-1)).toMatchObject({ author: `agent@${chat}`, text: "Check the retry path." });
});

// Sharing could change a paused agent's model, wake it early, or lose a recorded message after reopening.
test("sharing holds the brief and delivers the pending message once after reopening and unsharing", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { models } = fixture.scripted;
	const plan = await run.draft(planText);
	const retired = offerRetiredModel(fixture);
	await fixture.request({ op: "select", author: OWNER, model: retired });
	const briefLookup = Promise.withResolvers<ConversationId>();
	const releaseBrief = Promise.withResolvers<void>();
	const conversation = run.harness.conversation.bind(run.harness);
	const lookup = spyOn(run.harness, "conversation").mockImplementation(async (chat, scope) => {
		const target = await conversation(chat, scope);
		if (chat === ROOT_CONVERSATION_ID || !target) return target;
		lookup.mockRestore();
		briefLookup.resolve(chat);
		await releaseBrief.promise;
		return target;
	});
	const share = (shared: boolean) => fixture.request({ op: "share", author: OWNER, shared });
	try {
		await run.approve(plan);
		const chat = await briefLookup.promise;
		models.deleteProvider(retired.provider);
		await share(true);
		await buildAt(watch, 0, "paused");
		releaseBrief.resolve();
		await until(() => fixture.channel.isIdle());
		expect((await fixture.channel.info()).chats.find(item => item.id === chat)).toMatchObject({ model: retired, busy: false });
		const sender = await fixture.watch({ op: "watch", chat });
		expect(sender.of("message")).toEqual([]);

		fixture.script(fauxAssistantMessage("Ready."));
		await share(false);
		await sender.until("reply", event => event.text === "Ready.");
		await buildAt(watch, 0, "started");
		await until(() => fixture.channel.isIdle());
		const reviewer = await startReviewer(run, chat);
		const previous = (await watchAgentThread(run)).of("message");
		offerRetiredModel(fixture);
		await fixture.request({ op: "select", author: OWNER, chat: reviewer, model: retired });
		const selecting = Promise.withResolvers<void>();
		const releaseSelection = Promise.withResolvers<void>();
		const available = models.getAvailable.bind(models);
		const selection = spyOn(models, "getAvailable").mockImplementation(async (provider, options) => {
			if (provider === retired.provider) {
				selecting.resolve();
				await releaseSelection.promise;
			}
			return available(provider, options);
		});
		try {
			fixture.script(messageTool("Check the retry path.", "send-during-pause"), fauxAssistantMessage("Message attempt finished."));
			const submission = await wake(run, "Ask the reviewer to check the retry path.", chat);
			await selecting.promise;
			await share(true);
			await watch.until("builds", event => event.builds[0]?.state.kind === "paused"
				&& event.builds[0].agents.some(agent => agent.chat === reviewer));
			releaseSelection.resolve();
			expect(await fixture.request({ op: "wait", submission })).toBe("done");
			expect(await sender.until("result", event => event.call === "send-during-pause")).toMatchObject({
				error: false, text: "The message is recorded and will be delivered when work resumes.",
			});
			const target = await fixture.watch({ op: "watch", chat: reviewer, builds: true });
			expect(target.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
			expect(target.of("builds").at(-1)?.messages).toEqual([]);
			const text = "Check the retry path.";
			expect((await watchAgentThread(run)).of("message")).toEqual(previous);

			await fixture.restart();
			await until(() => fixture.channel.isIdle());
			const reopened = await fixture.watch({ op: "watch", chat: reviewer, builds: true });
			expect(reopened.of("message").map(event => event.system?.kind)).toEqual(["neuve:build:brief"]);
			models.deleteProvider(retired.provider);
			fixture.script(fauxAssistantMessage("I received the update."));
			await share(false);
			await reopened.until("reply", event => event.text === "I received the update.");
			await until(() => fixture.channel.isIdle());
			await fixture.restart();
			await until(() => fixture.channel.isIdle());
			const replay = await fixture.watch({ op: "watch", chat: reviewer, builds: true });
			expect(replay.of("message").map(event => event.system?.kind ?? event.text)).toEqual(["neuve:build:brief", "Check the retry path."]);
			expect(replay.of("builds").at(-1)?.messages).toEqual([]);
			expect((await watchAgentThread(run)).of("message")).toEqual([...previous, sentMessage(chat, reviewer, text)]);
		} finally {
			releaseSelection.resolve();
			selection.mockRestore();
		}
	} finally {
		releaseBrief.resolve();
		lookup.mockRestore();
	}
});

// A queued agent input can stop the shell or notify teammates even when the thread looks right.
test("messages by role and part steer after the shell, stay private, and appear in send order", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { build, chat, agent, reviewer } = await startPair(run);
	const thread = await watchAgentThread(run);
	const first = thread.of("message").length;
	const target = await fixture.watch({ op: "watch", chat: reviewer });
	const folder = run.worktrees[1]!.path;
	fixture.script(tool("bash", {
		command: "touch shell-entered; until test -f release-shell; do sleep .02; done; printf 'Shell finished.'",
	}, "review-shell"));
	const submission = await wake(run, "Check the exports.", reviewer);
	await until(async () => readFile(join(folder, "shell-entered")).then(() => true, () => false));
	const texts = ["Exports are ready for @teammate to check.\nKeep the retry path.", "The retry now keeps its place in the queue."];
	for (const [index, text] of texts.entries()) {
		const call = `send-${index}`;
		fixture.script(messageTool(text, call), fauxAssistantMessage("Sent."));
		await fixture.request({ op: "wait", submission: await wake(run, "Send the update.", chat) });
		expect(await agent.until("result", event => event.call === call)).toMatchObject({ error: false, text: "The message was sent." });
	}
	const queued = await target.until("queue", event => event.messages.length === texts.length);
	expect(queued.messages.map(({ author, text }) => ({ author, text }))).toEqual(
		texts.map(text => ({ author: `agent@${chat}`, text })));
	expect(target.of("result").some(event => event.call === "review-shell")).toBe(false);
	expect(target.of("message").map(event => event.system?.kind ?? event.text)).toEqual(["neuve:build:brief", "Check the exports."]);
	await thread.until("message", event => event.text === texts.at(-1));
	expect(thread.of("message").slice(first)).toEqual(texts.map(text => sentMessage(chat, reviewer, text)));
	expect(watch.of("builds").at(-1)?.messages).toEqual([]);
	expect((await run.harness.snapshot(BuildsDoc, context))?.messages.map(row => row.message.build)).toEqual([build.id, build.id]);
	fixture.script(fauxAssistantMessage("I read the updates."), fauxAssistantMessage("I read the next update."));
	await writeFile(join(folder, "release-shell"), "");
	expect(await target.until("result", event => event.call === "review-shell")).toMatchObject({ error: false, text: "Shell finished." });
	await target.until("message", event => event.text === texts.at(-1));
	expect(target.of("message").slice(-2).map(({ author, text }) => ({ author, text }))).toEqual(
		texts.map(text => ({ author: `agent@${chat}`, text })));
	expect(await fixture.request({ op: "wait", submission })).toBe("done");
	expect(run.said.filter(value => value.chat === reviewer).map(value => value.author)).toEqual([OWNER]);
});

// Drafting a revision keeps messages on the approved plan's build.
test("a chat in Plan mode reaches its approved plan's agents while drafting a revision", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { build, chat, reviewer } = await startPair(run);
	const thread = await watchAgentThread(run);
	const first = thread.of("message").length;
	const send = async (to: string, part: string | undefined, text: string, error = false, expected = "The message was sent.") => {
		fixture.script(tool("agent_message", { to, ...(part ? { part } : {}), text }, text),
			fauxAssistantMessage("Send finished."), ...(!error ? [fauxAssistantMessage("Received.")] : []));
		const { submission } = await fixture.request<{ submission: number }>({
			op: "ask", author: OWNER, mode: "plan", text: "Send the message.",
		});
		await fixture.request({ op: "wait", submission });
		expect(await watch.until("result", event => event.call === text)).toMatchObject({ error, text: expected });
		await until(() => fixture.channel.isIdle());
	};
	await send("implementer", undefined, "Planning implementer delivery.");
	await send("reviewer", "exports", "Planning reviewer delivery.");
	await send("reviewer", undefined, "Missing whole-plan reviewer.", true,
		'This plan has no started agent with that role and path scope. The plan has started an implementer and a reviewer for "exports".');
	const revision = await run.draft(revisedText);
	await send("reviewer", "exports", "Review the draft revision.");
	const finish = Promise.withResolvers<void>();
	const reviewing = await fixture.watch({ op: "watch", chat: reviewer });
	fixture.script(async () => { await finish.promise; return fauxAssistantMessage("Implementation is ready."); },
		fauxAssistantMessage("Revision received."), fauxAssistantMessage("Revision received."));
	await wake(run, "Continue implementing.", chat);
	try {
		await run.approve(revision);
		expect((await buildAt(watch, 1, "delivered")).state).toEqual({ kind: "delivered", to: build.id });
		await reviewing.until("reply", event => event.text === "Revision received.");
	} finally { finish.resolve(); }
	await until(() => fixture.channel.isIdle());
	// A later plan in another chat must not change the drafting chat's destination.
	const other = await fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	fixture.script(tool("plan_write", { text: "# Other chat plan" }, "other-plan"));
	const otherDraft = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, chat: other.chat, mode: "plan", text: "Draft." });
	await fixture.request({ op: "wait", submission: otherDraft.submission });
	const outside = await fixture.watch({ op: "watch", chat: other.chat });
	fixture.script(tool("agent_message", { to: "implementer", text: "Review the first draft." }, "first-draft-message"),
		fauxAssistantMessage("No message sent."));
	const { submission } = await fixture.request<{ submission: number }>({
		op: "ask", author: OWNER, chat: other.chat, mode: "plan", text: "Send the message.",
	});
	await fixture.request({ op: "wait", submission });
	expect(await outside.until("result", event => event.call === "first-draft-message")).toMatchObject({
		error: true, text: "This plan has no started agent with that role and path scope. The plan has no started agents yet.",
	});
	await send("reviewer", "exports", "Revised planning delivery.");
	const expected = [
		{ build: build.id, from: 1, to: chat, text: "Planning implementer delivery.", at: expect.any(Number) },
		{ build: build.id, from: 1, to: reviewer, text: "Planning reviewer delivery.", at: expect.any(Number) },
		{ build: build.id, from: 1, to: reviewer, text: "Review the draft revision.", at: expect.any(Number) },
		{ build: build.id, from: 1, to: reviewer, text: "Revised planning delivery.", at: expect.any(Number) },
	];
	expect(thread.of("message").slice(first).filter(message => message.text !== revisedText))
		.toEqual(expected.map(({ from, to, text }) => sentMessage(from, to, text)));
	expect(watch.of("builds").at(-1)?.messages).toEqual([]);
	expect((await run.harness.snapshot(BuildsDoc, context))?.messages.map(row => row.message)).toEqual(expected);
	for (const message of expected) {
		const target = await fixture.watch({ op: "watch", chat: message.to });
		expect(target.of("message").filter(event => event.text === message.text)).toMatchObject([
			{ author: "agent@1", text: message.text },
		]);
	}
	expect(run.worktrees).toHaveLength(2);
});

// A rejected call could still wake an agent if a role or part were resolved outside the build.
test("agent messages refuse unknown recipients, outsiders, self, empty text, and closed builds", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	const { build, chat, agent, reviewer } = await startPair(run);
	const previous = (await watchAgentThread(run)).of("message");
	const other = await fixture.request<{ chat: number }>({ op: "chat", author: OWNER });
	const outside = await fixture.watch({ op: "watch", chat: other.chat });
	const target = await fixture.watch({ op: "watch", chat: reviewer });
	const refuse = async (from: number, transcript: Watch, call: string, args: Record<string, string>, text: string, name = "agent_message") => {
		fixture.script(tool(name, args, call), fauxAssistantMessage("No message sent."));
		await fixture.request({ op: "wait", submission: await (transcript === agent ? wake(run, "Try sending the message.", from) : invoke(fixture, "Try sending the message.", from)) });
		expect(await transcript.until("result", event => event.call === call)).toMatchObject({ error: true, text });
	};
	const valid = { to: "reviewer", part: "exports", text: "Ready." };
	await refuse(chat, agent, "missing-agent", { ...valid, part: "another part" },
		'This plan has no started agent with that role and path scope. The plan has started an implementer and a reviewer for "exports".');
	await refuse(other.chat, outside, "outside-build", valid, "Only the chat that drafted a plan, or one of its agents, can message that plan's agents.");
	await refuse(chat, agent, "same-chat", { to: "implementer", text: "Ready." }, "Send the message to another agent of this plan.");
	await refuse(chat, agent, "empty-text", { ...valid, text: "  " }, "Write a message to send.");

	const closedStates = [
		[{ kind: "paused", reason: "shared" }, "The plan's agents are paused while other people may ask them."],
		[{ kind: "stopped", by: OWNER, at: Date.now() }, "The plan's agents have been stopped."],
	] satisfies [Build["state"], string][];
	for (const [state, refusal] of closedStates) {
		await run.harness.commit(async tx => { (await tx.doc(BuildsDoc)).records[build.id]!.build.state = state; }, context);
		await refuse(chat, agent, state.kind, valid, refusal);
		await refuse(chat, agent, `start-${state.kind}`, { role: "reviewer" }, refusal, "agent_start");
	}
	expect(target.of("message").map(event => event.system?.kind ?? event.text)).toEqual(["neuve:build:brief"]);
	expect(watch.of("builds").at(-1)?.messages).toEqual([]);
	expect((await watchAgentThread(run)).of("message")).toEqual(previous);
});

// Pi can admit a message before the delivery receipt and thread entry commit.
for (const [phase, planning] of [
	["before Pi admits the message", false], ["before Pi admits the message", true],
	["after Pi admits the message", false], ["after Pi admits the message", true],
] as const) {
	test(`reopening ${phase} sends one ${planning ? "planning-chat" : "agent"} message and records it once`, async () => {
		const calls: number[] = [];
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let reviewer: number;
		let heldWrite = false;
		const run = await setup({
			wrapTool(tool) {
				if (tool.name !== "agent_message") return tool;
				return { ...tool, execute(args, api, context) {
					calls.push(api.taskId);
					return tool.execute(args, api, context);
				} };
			},
			onStep(step) {
				if (phase === "after Pi admits the message" && step === "build.message.submitted" && !heldWrite) {
					heldWrite = true;
					const ack = spyOn(run.harness, "commit").mockImplementationOnce(async () => {
						ack.mockRestore();
						held.resolve();
						await release.promise;
						throw new Error("The work log write was interrupted.");
					});
					return;
				}
				if (phase !== "before Pi admits the message" || step !== "build.message.recorded") return;
				const conversation = run.harness.conversation.bind(run.harness);
				const lookup = spyOn(run.harness, "conversation").mockImplementation(async (chat, context) => {
					const target = await conversation(chat, context);
					if (chat !== reviewer || !target) return target;
					lookup.mockRestore();
					held.resolve();
					await release.promise;
					return target;
				});
			},
		});
		const { fixture } = run;
		try {
			const pair = await startPair(run);
			reviewer = pair.reviewer;
			const from = planning ? 1 : pair.chat;
			if (planning) {
				fixture.script(fauxAssistantMessage("Ready to coordinate."));
				const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, mode: "ace", text: "Coordinate." });
				await fixture.request({ op: "wait", submission });
			}
			const senderWatch = planning ? run.watch : pair.agent;
			const previous = (await watchAgentThread(run)).of("message");
			const text = "Review the export queue.";
			fixture.script(messageTool(text, "recover-message"),
				fauxAssistantMessage("Ready."), fauxAssistantMessage("Ready."));
			await wake(run, "Ask the reviewer to check the queue.", from);
			await held.promise;
			if (planning) {
				// A newer draft appearing after reservation must not retarget or refuse the replay.
				await run.harness.commit(async tx => {
					const plans = (await tx.doc(PlansDoc)).chats[1]!;
					const prior = plans.at(-1)!;
					plans.push({ ...prior, plan: { ...prior.plan, id: "newer-draft", hash: "newer-hash", state: "draft" } });
				}, context);
			}
			const pending = await fixture.watch({ op: "watch", builds: true });
			expect(pending.of("builds").at(-1)?.messages).toEqual([]);
			const threadId = pending.of("builds").at(-1)!.agentThread!;
			const thread = await fixture.watch({ op: "watch", chat: threadId });
			expect(thread.of("message")).toEqual(previous);
			const receipts = (await run.harness.snapshot(BuildsDoc, context))?.messages;
			expect(receipts?.map(({ message, submission }) => ({ message, submission }))).toEqual([
				{ message: { build: pair.build.id, from, to: reviewer, text, at: expect.any(Number) }, submission: undefined },
			]);
			const target = await fixture.watch({ op: "watch", chat: reviewer });
			expect(target.of("message").filter(message => message.text === text)).toHaveLength(
				phase === "after Pi admits the message" ? 1 : 0);
			if (phase === "before Pi admits the message") {
				const closing = fixture.channel.close();
				await Promise.resolve();
				release.resolve();
				await closing;
			} else {
				release.resolve();
				expect(await senderWatch.until("result", event => event.call === "recover-message")).toMatchObject({
					error: true, text: "The host could not finish sending this message.",
				});
				await until(() => fixture.channel.isIdle());
			}
			await fixture.restart();
			const sender = await fixture.watch({ op: "watch", chat: from, builds: true });
			if (phase === "before Pi admits the message") {
				expect(await sender.until("result", event => event.call === "recover-message")).toMatchObject({
					error: false, text: "The message was sent.",
				});
				expect(calls).toEqual([calls[0]!, calls[0]!]);
			}
			expect(sender.of("builds").at(-1)?.agentThread).toBe(threadId);
			const history = await fixture.watch({ op: "watch", chat: threadId });
			const displayed = await history.until("message", event => event.text === text);
			expect(sender.of("builds").at(-1)?.messages).toEqual([]);
			expect((await run.harness.snapshot(BuildsDoc, context))?.messages.map(row => row.message)).toEqual([
				{ build: pair.build.id, from, to: reviewer, text, at: displayed.at },
			]);
			expect(history.of("message")).toEqual([...previous, sentMessage(from, reviewer, text)]);
			expect(run.said.filter(event => event.chat === threadId)).toEqual([]);
			const reopened = await fixture.watch({ op: "watch", chat: reviewer });
			await reopened.until("message", event => event.text === text);
			expect(reopened.of("message").filter(message => message.text === text)).toHaveLength(1);
			await until(() => run.fixture.channel.isIdle());
		} finally {
			release.resolve();
		}
	});
}

// The first implementer works on the whole plan. The refusal tells the caller which roles and scopes to use.
test("a model change for an unknown agent lists the plan's started agents", async () => {
	const run = await setup();
	const { fixture, watch } = run;
	await startPair(run);
	fixture.script(tool("set_agent_model", { role: "implementer", part: "packages/channel", effort: "high" }, "missing-model-target"),
		fauxAssistantMessage("No model changed."));
	await fixture.request({ op: "wait", submission: await invoke(fixture, "Use high effort for the implementer.") });
	expect(await watch.until("result", event => event.call === "missing-model-target")).toMatchObject({
		error: true, text: 'This plan has no started agent with that role and path scope. The plan has started an implementer and a reviewer for "exports".',
	});
});

// A host brief must not authorize a tool call even if its plan text names the model.
test("a plan's unattended implementer cannot use its brief to change models", async () => {
	const run = await setup();
	const { fixture } = run;
	const alternate = offerRetiredModel(fixture);
	const plan = await run.draft("# Export retries\n\nUse old-model for implementation.");
	fixture.script(tool("set_agent_model", { role: "implementer", model: alternate }, "unattended-model"), fauxAssistantMessage("Ready."));
	await run.approve(plan);
	const build = await buildAt(run.watch, 0, "started");
	const chat = build.agents[0]!.chat;
	const agent = await fixture.watch({ op: "watch", chat });
	expect(await agent.until("result", event => event.call === "unattended-model")).toMatchObject({ error: true });
	expect((await fixture.channel.info()).chats.find(value => value.id === chat)).toMatchObject({ model: MODEL, effort: "high" });
	expect((await fixture.channel.info()).chats.find(value => value.id === chat)?.pending).toBeUndefined();
});

// The build card watches the planning chat while the implementer's Work log watches its own chat.
test("an owner mention can schedule a model change visible to both views during the run", async () => {
	const run = await setup();
	const { fixture } = run;
	const { chat, agent } = await startBuild(run);
	const alternate = offerRetiredModel(fixture);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	fixture.script(async () => {
		entered.resolve();
		await release.promise;
		return tool("set_agent_model", { role: "implementer", model: alternate }, "mentioned-model");
	}, async () => {
		await finish.promise;
		return fauxAssistantMessage("Done.");
	});
	try {
		const submission = await wake(run, "Work on exports.", chat);
		await entered.promise;
		await fixture.request({ op: "say", author: OWNER, text: "Use old-model.", agents: [chat] });
		await agent.until("queue", event => event.messages.some(message => message.text === "Use old-model."));
		release.resolve();
		expect(await agent.until("result", event => event.call === "mentioned-model")).toMatchObject({ error: false });
		const update = {
			model: MODEL, effort: "high", pending: { model: alternate, effort: "off" },
		};
		expect(await run.watch.until("agent", event => event.chat === chat && !!event.pending)).toMatchObject(update);
		expect(await agent.until("agent", event => !!event.pending)).toMatchObject(update);
		expect((await fixture.channel.info()).chats.find(value => value.id === chat)).toMatchObject({ ...update, busy: true });
		finish.resolve();
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		await fixture.request({ op: "select", author: OWNER, chat, model: alternate });
		for (const view of [run.watch, agent]) {
			const applied = await view.until("agent", event => event.chat === chat && event.model.provider === alternate.provider);
			expect(applied).toMatchObject({ model: alternate, effort: "off" });
			expect(applied.pending).toBeUndefined();
		}
	} finally { release.resolve(); finish.resolve(); }
});
