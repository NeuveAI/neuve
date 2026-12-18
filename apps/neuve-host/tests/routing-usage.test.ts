import "./fixtures/memory-secrets";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, createSession, UsageDoc, UserEntry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Log, mintUlid, storeLocationIn } from "@neuve/records-core";
import type { RouteDecision } from "@neuve/runtime/routing";
import { git } from "../../../packages/channel/tests/helpers";
import { receipt } from "../../../packages/records-core/tests/review-fixtures";
import { agent, envelope, runOn } from "../../../packages/records-core/tests/support";
import * as catalog from "../src/catalog";
import { config } from "../src/config";
import { routingUsage } from "../src/routing-usage";

const original = { home: catalog.home, user: catalog.user, local: false };
const initial = config.home;
const roots: string[] = [];
afterEach(() => {
	config.home = initial;
	catalog.bind(original);
	for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function setup() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "ace-routing-")));
	roots.push(home);
	config.home = home;
	catalog.bind({ home, user: "owner", local: true });
	const project = join(home, "demo");
	mkdirSync(project);
	const channel = catalog.create(project, undefined, "main");
	return { home, project, channel, storage: catalog.paths(channel).storage };
}

const stamp = Date.parse("2026-10-19T13:00:00Z");
const selected = { provider: "endpoint:lab:abc", modelId: "org/test" };
const decision = {
	model: selected, reason: "Matched Planning.", rule: "Planning", excluded: [],
	task: { purpose: "plan", complexity: "bounded" }, source: "rule", policyVersion: "abc",
} satisfies RouteDecision;
const usage = (input: number, output: number, cost = 0) => ({
	input, output, cacheRead: 2, cacheWrite: 1, totalTokens: input + output + 3, reasoning: output,
	cost: { total: cost, input: cost, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const outputOnly = (output: number) => ({ ...usage(0, output), cacheRead: 0, cacheWrite: 0, totalTokens: output });
const reply = {
	role: "assistant" as const, model: selected.modelId, provider: selected.provider,
	api: "openai-completions" as const, usage: usage(3, 5, 0.1), content: [{ type: "text" as const, text: "private answer" }],
	stopReason: "stop" as const, responseId: "upstream-id", timestamp: stamp,
	responseModel: "real-model", neuveRoute: decision, neuveAccount: "lab",
};

test("a locally stopped chat is absent from usage while a server refusal and measured work still count", async () => {
	const { storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			for (const [responseId, value] of [
				["blocked", { ...outputOnly(0), neuveUnsent: true }],
				["refused", outputOnly(0)],
				["measured", { ...reply.usage, neuveUnsent: true }],
			] as const) {
				await tx.appendEntry(AssistantEntry, chat, { model: [{ ...reply, responseId, usage: value }] });
			}
		}, context);
		const { rows } = await routingUsage();
		expect(rows.map(r => [r.calls, r.partial, r.costUsd])).toEqual([[1, true, null], [1, undefined, 0.1]]);
	} finally { await session.close(context); }
});

test("a server that names the model by file path keeps its usage and decision without publishing the path", async () => {
	const { storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		const served = { ...selected, modelId: "/mnt/private/weights/Qwen" };
		const excluded = [{ model: { ...selected, modelId: "C:\\private\\weights" }, reason: "Too small." }];
		const why = { ...decision, model: served, excluded };
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await tx.appendEntry(AssistantEntry, chat, { model: [{
				...reply, model: served.modelId, responseModel: served.modelId, neuveRoute: why,
			}] });
			const ledger = await tx.doc(UsageDoc, chat);
			ledger.models[served.provider + "/" + served.modelId] = reply.usage;
		}, context);
		const result = await routingUsage();
		expect(result.gaps).toEqual([]);
		expect(result.rows).toHaveLength(1);
		const visible = { ...selected, modelId: "Model name hidden" };
		expect(result.rows[0]).toMatchObject({
			input: 3, output: 5, costUsd: 0.1, model: visible,
			decision: { model: visible, excluded: [{ model: visible, reason: "Too small." }] },
		});
		expect(JSON.stringify(result)).not.toContain("private");
	} finally { await session.close(context); }
});

test("a saved zero price remains distinguishable from missing prices after the endpoint changes", async () => {
	const { storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			for (const priced of [false, true]) {
				const used = usage(25, 4);
				if (priced) Object.assign(used.cost, {neuvePriced: true});
				await tx.appendEntry(AssistantEntry, chat, { model: [{...reply, responseId: String(priced), usage: used}] });
			}
		}, context);
		const { rows } = await routingUsage();
		expect(rows.map(r => [r.pricing,r.costUsd])).toEqual([["unknown",null],["estimated",0]]);
	} finally { await session.close(context); }
});

test("a prompt with no output is measured even when all its tokens are cache reads or writes", async () => {
	const { storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await tx.appendEntry(AssistantEntry, chat, { model: [{
				...reply, content: [], usage: { ...usage(0, 0, 0.000003), neuvePromptOnly: true },
			}] });
		}, context);
		const { rows, gaps } = await routingUsage();
		expect(gaps).toEqual([]);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ input: 0, cacheRead: 2, cacheWrite: 1, output: 0, calls: 1, costUsd: 0.000003 });
		expect(rows[0]).not.toHaveProperty("partial");
	} finally { await session.close(context); }
});

test("unmetered output keeps the prompt and a separate gateway amount without pricing an incomplete reply", async () => {
	const { storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			for (const source of ["estimate", "gateway"]) {
				const used = usage(12, 0, 0.025);
				if (source === "gateway") Object.assign(used.cost, { neuveReportedUsd: 0.1 });
				await tx.appendEntry(AssistantEntry, chat, { model: [{ ...reply, responseId: source, usage: used }] });
			}
		}, context);
		const { rows, gaps } = await routingUsage();
		expect(rows.map(r => [r.input, r.cacheRead, r.output, r.pricing, r.costUsd, r.partial])).toEqual([
			[12, 2, 0, "unknown", null, true], [12, 2, 0, "reported", 0.1, true],
		]);
		expect(gaps.map(gap => gap.message)).toEqual(["Some calls did not report complete token counts."]);
	} finally { await session.close(context); }
});

test("a ledger charge with no additional counters raises a gap and leaves the recorded call intact", async () => {
	const { storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await tx.appendEntry(AssistantEntry, chat, { model: [reply] });
			const ledger = await tx.doc(UsageDoc, chat);
			ledger.models[selected.provider + "/" + selected.modelId] = usage(3, 5, 0.12);
		}, context);
		const result = await routingUsage();
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]).toMatchObject({ input: 3, output: 5, cacheRead: 2, cacheWrite: 1, costUsd: 0.1 });
		expect(result.gaps.map(gap => gap.message)).toContain("Some chat totals disagree with recorded calls. The calls are shown.");
	} finally { await session.close(context); }
});

test("the gateway's reported amount supersedes estimates once, including zero and costs with missing counts", async () => {
	const { storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const metered = { ...usage(3, 5, 0.1), cost: { ...reply.usage.cost, neuveReportedUsd: 0.025 } };
			const call = { ...reply, usage: metered };
			await tx.appendEntry(AssistantEntry, chat, { model: [call] });
			await tx.appendEntry(AssistantEntry, chat, { model: [call] });
			await tx.appendEntry(AssistantEntry, chat, { model: [{
				...reply, responseId: "free", usage: { ...metered, cost: { ...metered.cost, neuveReportedUsd: 0 } },
			}] });
			await tx.appendEntry(AssistantEntry, chat, { model: [{
				...reply, responseId: "partial", usage: { ...metered, input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0 },
			}] });
			const ledger = await tx.doc(UsageDoc, chat);
			ledger.models[selected.provider + "/" + selected.modelId] = {
				...usage(9, 15, 0.4), totalTokens: 33, cacheRead: 6, cacheWrite: 3,
			};
		}, context);
		const result = await routingUsage();
		expect(result.rows.map(row => [row.pricing, row.costUsd, row.partial ?? false])).toEqual([
			["reported", 0.025, false], ["reported", 0, false], ["reported", 0.025, true],
		]);
		expect(result.gaps.map(gap => gap.message).join()).toContain("complete token counts");
		expect(await routingUsage()).toEqual(result);
	} finally { await session.close(context); }
});

test("live and closed channels project each response, recaption and recap once and keep only unattributed usage from pi's ledger", async () => {
	const { home, channel, storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await tx.appendEntry(UserEntry, chat, { model: [{ role: "user", content: "private prompt", timestamp: stamp }] });
			const retry = { ...reply, responseId: "retry", content: [], usage: { ...usage(2, 0), neuvePromptOnly: true }, stopReason: "error" as const, errorMessage: "private error" };
			for (const message of [reply, reply, retry, { ...reply, responseId: "missing-prompt", usage: outputOnly(2) }])
				await tx.appendEntry(AssistantEntry, chat, { model: [message] });
			for (const work of ["caption", "caption", "recap"]) {
				const data = { model: selected, work, at: stamp, usage: usage(0, 3) };
				await tx.appendEntry(chat, { kind: "neuve.auxiliary-usage", data });
			}
			const ledger = await tx.doc(UsageDoc, chat);
			ledger.models[selected.provider + "/" + selected.modelId] = {
				...usage(8, 12, 0.2), cacheRead: 6, cacheWrite: 3, totalTokens: 29,
			};
			ledger.tools.caption = { ...usage(0, 9), cacheRead: 6, cacheWrite: 3, totalTokens: 18 };
			ledger.models["local/compact"] = usage(12, 4);
		}, context);
		catalog.write({ ...channel, archived: true });
		const [result, another] = await Promise.all([routingUsage(), routingUsage()]);
		expect(another).toEqual(result);
		expect(result.rows).toHaveLength(7);
		expect(result.rows.find(row => row.pricing === "estimated")).toEqual({
			workspace: "demo", label: "main", work: "chat", at: new Date(stamp).toISOString(),
			model: selected, decision, actualModel: "real-model", account: "lab",
			calls: 1, input: 3, output: 5, cacheRead: 2, cacheWrite: 1, pricing: "estimated", costUsd: 0.1,
		});
		expect(result.rows.filter(row => row.work === "caption")).toHaveLength(2);
		expect(result.rows.find(row => row.work === "recap")).toMatchObject({ input: 0, cacheRead: 2, pricing: "unknown", costUsd: null });
		expect(result.rows.filter(row => row.partial).map(row => [row.input, row.output, row.calls])).toEqual([[0, 2, 1], [12, 4, null]]);
		expect(result.rows.find(row => row.input === 2)).toMatchObject({ output: 0, calls: 1, pricing: "unknown", costUsd: null });
		expect(result.rows.filter(row => row.work !== "chat").map(row => row.calls)).toEqual([1, 1, 1]);
		expect(result.gaps.map(gap => gap.message).join()).toContain("Undated");
		expect(JSON.stringify(result)).not.toContain("private");
		expect(JSON.stringify(result)).not.toContain(home);
	} finally { await session.close(context); }
	const closed = await routingUsage();
	expect(closed.rows).toHaveLength(7);
	expect(closed.gaps).toContainEqual({ workspace: "demo", message: "Some stores have no write-ahead log. Their latest changes could be missing." });
});

test("latest runtime total per turn and model replaces overlapping messages, request counters sum and reasoning stays inside output", async () => {
	const { storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const { neuveRoute, neuveAccount, ...plain } = reply;
			for (const [turnId, scope, model, input] of [
				["a", "turn", "sonnet", 2], ["a", "turn", "sonnet", 11], ["a", "turn", "haiku", 7],
				["b", "request", "sonnet", 3], ["b", "request", "sonnet", 4],
				["c", "turn", "sonnet", 8], ["c", "request", "sonnet", 8], ["c", "request", "haiku", 5],
			] as const) {
				const message: AssistantMessage = {
					...plain, api: "neuve-runtime", model: "sonnet", provider: "account:team",
					responseId: "native:session:", timestamp: stamp + input,
					usage: usage(100, 8), diagnostics: [
						{ type: "neuve.turn", timestamp: stamp, details: { turnId } },
						{ type: "neuve.usage", timestamp: stamp, details: { turnId, model, scope, costUsd: null,
							...(turnId === "c" ? {} : { subscription: turnId === "a" }),
							usage: { input, output: 12, cacheRead: 10, cacheWrite5m: 3, cacheWrite1h: 4, thinking: 5 } } },
					],
				};
				await tx.appendEntry(AssistantEntry, chat, { model: [message] });
			}
		}, context);
		const { rows, gaps } = await routingUsage();
		expect(rows.map(row => row.input)).toEqual([11, 7, 3, 4, 8]);
		expect(rows.map(row => row.model.modelId)).toEqual(["sonnet", "haiku", "sonnet", "sonnet", "sonnet"]);
		expect(rows.map(row => row.calls)).toEqual([null, null, 1, 1, null]);
		expect(rows.filter(row => row.partial).map(row => row.input)).toEqual([8]);
		expect(gaps.map(gap => gap.message)).toEqual([
			"Some turns reported both request and turn counts. Only turn totals are shown. Usage for other models may be missing.",
		]);
		expect(rows.every(row => row.output === 12 && row.cacheWrite === 7 && row.cacheRead === 10)).toBe(true);
		expect(rows.map(row => row.pricing)).toEqual(["subscription", "subscription", "unknown", "unknown", "unknown"]);
		expect(rows.every(row => row.costUsd === null && row.account === "team")).toBe(true);
		expect(rows[1]?.actualModel).toBe("haiku");
	} finally { await session.close(context); }
});

test("Records replaces stage counters with one receipt and includes failed and interrupted attempts once", async () => {
	const { project } = setup();
	git(project, "init", "-q");
	const location = storeLocationIn(join(project, ".git"));
	const runKey = "f".repeat(64);
	const data = receipt(runKey, 1);
	const cycle = {
		cycleId: mintUlid(), range: { baseRef: "main", baseOid: "a".repeat(40), headOid: "b".repeat(40) },
	};
	const route = { ...data.route, account: { name: "work", kind: "anthropic-api-key" } };
	const why = { ...decision, task: { purpose: "review" }, model: { provider: route.provider, modelId: route.model } };
	const request = envelope("review.requested@1", "request", agent, cycle, {
		runKey, generation: 0, pipeline: { version: 1, config: { route, decision: why, private: "not for export" } },
	});
	const run = { ...cycle, runId: request.id };
	const stage = { ...run, stage: "investigate" };
	const calls = {
		modelCalls: 4, failedModelCalls: 2, abortedModelCalls: 1,
		failedUsage: { ...data.totals.usage, input: 58, cacheWrite1h: 50, thinking: 7 }, failedCostUsd: 0.001,
		abortedUsage: { ...data.totals.usage, input: 41 }, abortedCostUsd: 0.002,
	};
	const attempts = "review:" + request.id + ":calls:v2:";
	await runOn(location, Log.append([
		request,
		envelope("model.calls-counted@2", attempts + "investigate.p1", agent, stage, { ...calls, agent: "investigate.p1" }),
		envelope("stage.completed@1", "stage", agent, stage, data.stages[0]),
		envelope("stage.completed@1", "stage-copy", agent, stage, data.stages[0]),
	]));
	const pending = await routingUsage();
	expect(pending.rows.map(row => row.input)).toEqual([1200, 58, 41]);
	expect(pending.rows.map(row => row.calls)).toEqual([4, 2, 1]);
	expect(pending.rows.every(row => row.partial)).toBe(true);
	const first = { ...data, route, totals: { ...data.totals, usage: { ...data.totals.usage, input: 1500 } } };
	await runOn(location, Log.append([
		envelope("model.calls-counted@2", attempts + "run", agent, run, calls),
		envelope("run.completed@1", "end", agent, run, first),
		envelope("run.completed@1", "replayed", agent, run, data),
	]));
	const ended = await routingUsage();
	expect(ended.rows.map(row => row.input)).toEqual([1500, 58, 41]);
	expect(ended.rows.map(row => row.calls)).toEqual([4, 2, 1]);
	expect(ended.rows.every(row => !row.partial && row.work === "review" && row.account === "work")).toBe(true);
	expect(ended.rows[0]).toMatchObject({ decision: why, at: data.timing.endedAt, model: why.model, pricing: "estimated" });
	expect(ended.rows[1]).toMatchObject({ cacheWrite: 350, output: 400, costUsd: 0.001 });
	expect(JSON.stringify(ended)).not.toContain("not for export");
	expect(JSON.stringify(ended)).not.toContain("ANTHROPIC_API_KEY");
});

test("mixed completed, failed and interrupted calls keep the measured share separate, including plans and free rates", async () => {
	const { project } = setup();
	git(project, "init", "-q");
	const data = receipt("e".repeat(64), 1);
	const run = {
		runId: mintUlid(), cycleId: mintUlid(), range: { baseRef: "main", baseOid: "a".repeat(40), headOid: "b".repeat(40) },
	};
	const usage = { input: 20, cacheRead: 2, cacheWrite5m: 3, cacheWrite1h: 4, output: 5, thinking: 1 };
	const attempts = {
		modelCalls: data.totals.modelCalls, failedModelCalls: 3, abortedModelCalls: 2,
		completedMeasured: { calls: 3, costUsd: 0.0004 },
		failedUsage: usage, failedCostUsd: null, failedMeasured: { calls: 1, costUsd: 0.00016 },
		abortedUsage: usage, abortedCostUsd: null, abortedMeasured: { calls: 1, costUsd: 0 },
	};
	const plan = { ...run, runId: mintUlid() };
	const { credentialVariable, ...route } = data.route;
	const result = await runOn(storeLocationIn(join(project, ".git")), Log.append([
		envelope("model.calls-counted@2", "review:" + run.runId + ":calls:v2:run", agent, run, attempts),
		envelope("run.completed@1", "review", agent, run, { ...data, totals: { ...data.totals, costUsd: null } }),
		envelope("model.calls-counted@2", "review:" + plan.runId + ":calls:v2:run", agent, plan, {
			...attempts, completedMeasured: { calls: 3, costUsd: null },
			failedMeasured: { calls: 1, costUsd: null }, abortedMeasured: { calls: 1, costUsd: null },
		}),
		envelope("run.completed@1", "plan", agent, plan, {
			...data, route: { ...route, provider: "openai", credentialSource: "neuve-sign-in" },
			totals: { ...data.totals, costUsd: null },
		}),
	]).pipe(Effect.andThen(Effect.promise(routingUsage))));
	const attemptsFor = (provider: string) => result.rows.filter(row => row.model.provider === provider);
	const metered = attemptsFor(data.route.provider);
	expect(metered.map(row => [row.calls, row.input, row.cacheWrite, row.costUsd, row.pricing, !!row.partial])).toEqual([
		[3, data.totals.usage.input, data.totals.usage.cacheWrite5m + data.totals.usage.cacheWrite1h, 0.0004, "estimated", false],
		[1, 0, 0, null, "unknown", true], [1, 20, 7, 0.00016, "estimated", false], [2, 0, 0, null, "unknown", true],
		[1, 20, 7, 0, "estimated", false], [1, 0, 0, null, "unknown", true],
	]);
	const subscription = attemptsFor("openai");
	expect(subscription.map(row => [row.calls, row.input, !!row.partial])).toEqual([
		[3, data.totals.usage.input, false], [1, 0, true],
		[1, 20, false], [2, 0, true], [1, 20, false], [1, 0, true],
	]);
	expect(subscription.every(row => row.pricing === "subscription" && row.costUsd === null)).toBe(true);
	expect(result.gaps.map(gap => gap.message)).toEqual(["Some review attempts have incomplete usage."]);
});

test("a failed review with unmetered output only prices the fully measured calls", async () => {
	const { project } = setup();
	git(project, "init", "-q");
	const data = receipt("e".repeat(64), 1);
	const run = {
		runId: mintUlid(), cycleId: mintUlid(), range: { baseRef: "main", baseOid: "a".repeat(40), headOid: "b".repeat(40) },
	};
	const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
	const attempts = {
		modelCalls: data.totals.modelCalls, failedModelCalls: 2, abortedModelCalls: 1,
		failedUsage: { ...empty, input: 110, output: 4, cacheRead: 30 }, failedCostUsd: null,
		failedMeasured: { calls: 1, costUsd: 0.00016, usage: { ...empty, input: 20, output: 4 } },
		abortedUsage: { ...empty, input: 90, cacheRead: 30 }, abortedCostUsd: null,
		abortedMeasured: { calls: 0, costUsd: null, usage: empty },
	};
	const result = await runOn(storeLocationIn(join(project, ".git")), Log.append([
		envelope("model.calls-counted@2", "review:" + run.runId + ":calls:v2:run", agent, run, attempts),
		envelope("run.completed@1", "review", agent, run, data),
	]).pipe(Effect.andThen(Effect.promise(routingUsage))));
	expect(result.rows.slice(1).map(row => [row.calls, row.input, row.cacheRead, row.output, row.costUsd, !!row.partial])).toEqual([
		[1, 20, 0, 4, 0.00016, false], [1, 90, 30, 0, null, true], [1, 90, 30, 0, null, true],
	]);
	expect(result.gaps.map(gap => gap.message)).toEqual(["Some review attempts have incomplete usage."]);
});

for (const coverage of ["none", "some", "all"] as const) test(`Claude review attempts share turn counts with ${coverage} confirmed plan coverage`, async () => {
	const { project } = setup();
	git(project, "init", "-q");
	const data = receipt("e".repeat(64), 1);
	const { credentialVariable, ...details } = data.route;
	const route = { ...details, price: {}, provider: "claude", account: { name: "work", kind: "claude-subscription" } };
	const cycle = {
		cycleId: mintUlid(), range: { baseRef: "main", baseOid: "a".repeat(40), headOid: "b".repeat(40) },
	};
	const request = envelope("review.requested@1", "request", agent, cycle, {
		runKey: data.runKey, generation: 0, pipeline: { version: 1, config: { route } },
	});
	const run = { ...cycle, runId: request.id };
	const stage = { ...run, stage: "investigate" };
	const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
	const subscription = coverage === "all" ? { calls: 7, usage: data.totals.usage }
		: coverage === "some" ? { calls: 3, usage: { ...empty, input: 300, cacheRead: 220, cacheWrite5m: 40, output: 100 } } : undefined;
	const attempts = {
		...(subscription && { subscription }),
		modelCalls: data.totals.modelCalls, failedModelCalls: 2, abortedModelCalls: 1,
		failedUsage: empty, failedCostUsd: null, abortedUsage: empty, abortedCostUsd: null,
	};
	const key = "review:" + run.runId + ":calls:v2:";
	const location = storeLocationIn(join(project, ".git"));
	const pending = await runOn(location, Log.append([
		request,
		envelope("model.calls-counted@2", key + "investigate.p1", agent, stage, { ...attempts, agent: "investigate.p1" }),
		envelope("stage.completed@1", "stage", agent, stage, { ...data.stages[0], costUsd: null }),
	]).pipe(Effect.andThen(Effect.promise(routingUsage))));
	const result = await runOn(location, Log.append([
		envelope("model.calls-counted@2", key + "run", agent, run, attempts),
		envelope("run.completed@1", "review", agent, run, { ...data, totals: { ...data.totals, costUsd: null }, route }),
	]).pipe(Effect.andThen(Effect.promise(routingUsage))));
	expect(pending.rows.every(row => row.partial)).toBe(true);
	expect(result.rows.some(row => row.partial)).toBe(false);
	expect(pending.rows).toMatchObject(result.rows.map(({ pricing, input, output, cacheRead, cacheWrite, calls }) =>
		({ pricing, input, output, cacheRead, cacheWrite, calls })));
	expect(result.gaps).toEqual([]);
	expect(result.rows).toHaveLength(coverage === "some" ? 2 : 1);
	if (subscription) expect(result.rows.find(row => row.pricing === "subscription")).toMatchObject({
		calls: subscription.calls, input: subscription.usage.input, output: subscription.usage.output,
		cacheRead: subscription.usage.cacheRead, cacheWrite: subscription.usage.cacheWrite5m, costUsd: null,
	});
	if (coverage !== "all") expect(result.rows.find(row => row.pricing === "unknown")).toMatchObject({
		calls: subscription ? 4 : 7, input: subscription ? 900 : 1200, output: subscription ? 300 : 400,
		cacheRead: subscription ? 680 : 900, cacheWrite: subscription ? 260 : 300, costUsd: null,
	});
});

test("usage keeps like-named workspaces separate in both totals and warnings", async () => {
	const { home, storage } = setup();
	const stores = [storage];
	for (const [index, name] of ["demo", "demo (2)", "demo · aux"].entries()) {
		const project = join(home, String(index), name);
		mkdirSync(project, { recursive: true });
		const channel = catalog.create(project, undefined, "other-" + index);
		stores.push(catalog.paths(channel).storage);
	}
	for (const [index, file] of stores.entries()) {
		const session = createSession(await openNodeSqliteStorage(file));
		try {
			await session.commit(async tx => {
				const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
				await tx.appendEntry(AssistantEntry, chat, { model: [{ ...reply, usage: outputOnly(index + 1) }] });
			}, context);
		} finally { await session.close(context); }
	}
	const { rows, gaps } = await routingUsage();
	expect(rows.map(row => row.output).sort()).toEqual([1, 2, 3, 4]);
	const titles = new Set(rows.map(row => row.workspace));
	expect(titles.size).toBe(4);
	expect(titles).toContain("demo · aux");
	const warnings = gaps.filter(gap => gap.message.includes("complete token counts"));
	expect(warnings).toHaveLength(4);
	expect(new Set(warnings.map(gap => gap.workspace))).toEqual(titles);
	expect(JSON.stringify(gaps)).not.toContain(home);
});

test("reports stay inside the owner workspace and tolerate missing, inaccessible and invalid stores", async () => {
	const { channel, project, storage } = setup();
	const other = catalog.create(project, undefined, "someone");
	catalog.write({ ...other, owner: "another" });
	writeFileSync(catalog.paths(other).storage, "no access");
	writeFileSync(storage, "private broken database");
	const report = await routingUsage();
	expect(report.rows).toEqual([]);
	expect(report.gaps).toEqual([{ workspace: "demo", message: "Some chat usage is unavailable." }]);
	rmSync(storage);
	expect((await routingUsage()).gaps).toEqual([]);
	git(project, "init", "-q");
	const range = { baseRef: "main", baseOid: "a".repeat(40), headOid: "b".repeat(40) };
	const events = (name: string, model: string) => {
		const cycleId = mintUlid();
		const data = receipt("a".repeat(64), 1);
		return [
			envelope("cycle.opened@1", "cycle:" + cycleId, agent, { cycleId, range }, {}),
			envelope("review.origin-recorded@1", "origin:" + cycleId, agent, { cycleId, range }, {
				identity: name === channel.id ? "a".repeat(64) : "b".repeat(64),
				origin: { kind: "channel", host: "local", channel: name, chat: 1, items: [] },
			}),
			envelope("run.completed@1", "review:" + cycleId, agent, { cycleId, range, runId: mintUlid() },
				{ ...data, route: { ...data.route, model } }),
		];
	};
	await runOn(storeLocationIn(join(project, ".git")), Log.append([
		...events(other.id, "foreign-model"),
		...events(channel.id, "own-model"),
	]));
	const visible = await routingUsage();
	expect(visible.rows.map(row => row.model.modelId)).toEqual(["own-model"]);
	expect(JSON.stringify(visible)).not.toContain("foreign");
});

test("missing counters are explicit, subscription charges stay unknown and corrupt metadata does not escape", async () => {
	const { storage } = setup();
	const session = createSession(await openNodeSqliteStorage(storage));
	try {
		await session.commit(async tx => {
			const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const hidden = {
				...reply, responseId: "unpriced", responseModel: "https://private.example/api?key=private",
				neuveRoute: { ...decision, headers: { authorization: "private token" } },
				usage: { ...usage(0, 0), cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
			};
			const plan = { ...reply, responseId: "bill", neuveSubscription: true };
			await tx.appendEntry(AssistantEntry, chat, { model: [hidden] });
			await tx.appendEntry(chat, { kind: "neuve.auxiliary-usage", data: "private malformed event" });
			await tx.appendEntry(AssistantEntry, chat, { model: [plan] });
			await tx.appendEntry(chat, { kind: "neuve.auxiliary-usage", data: {
				work: "recap", at: stamp, model: { provider: "work", modelId: "large" },
				api: "neuve-runtime", usage: usage(3, 5), account: "work", subscription: true,
				diagnostics: [{
					type: "neuve.usage", timestamp: stamp,
					details: { turnId: "private", scope: "turn", costUsd: null, subscription: false,
						usage: { input: 99, output: 7, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } },
				}],
			} });
		}, context);
		const result = await routingUsage();
		expect(result.rows).toHaveLength(3);
		expect(result.rows[0]).toMatchObject({ partial: true, pricing: "unknown", costUsd: null });
		expect(result.rows[1]).toMatchObject({ pricing: "subscription", costUsd: null });
		expect(result.rows[2]).toMatchObject({ work: "recap", input: 99, pricing: "unknown", costUsd: null });
		expect(result.gaps.map(gap => gap.message).join()).toContain("decisions");
		expect(result.gaps.map(gap => gap.message).join()).toContain("complete token counts");
		expect(JSON.stringify(result)).not.toContain("private");
	} finally { await session.close(context); }
});

test("only opened projects contribute standalone reviews, with the frozen deployment and actual model", async () => {
	const { project, home, channel } = setup();
	rmSync(catalog.paths(channel).base, { recursive: true });
	git(project, "init", "-q");
	const run = {
		runId: mintUlid(), cycleId: mintUlid(), range: { baseRef: "main", baseOid: "a".repeat(40), headOid: "b".repeat(40) },
	};
	const data = receipt("a".repeat(64), 1);
	const { credentialVariable, ...route } = data.route;
	await runOn(storeLocationIn(join(project, ".git")), Log.append([
		envelope("run.completed@1", "review", agent, run, {
			...data, totals: { ...data.totals, costUsd: null },
			route: {
				...route, model: selected.modelId, provider: "compatible", deployment: selected.provider,
				credentialSource: "none", actualModel: "real", price: {},
			},
		}),
	]));
	expect((await routingUsage()).rows).toEqual([]);
	writeFileSync(join(home, "projects.json"), JSON.stringify([project]));
	const { rows } = await routingUsage();
	expect(rows).toHaveLength(1);
	expect(rows[0]).toMatchObject({
		workspace: "demo", model: selected, actualModel: "real", pricing: "unknown", costUsd: null, input: 1200,
	});
	writeFileSync(join(home, "projects.json"), "[]");
	expect((await routingUsage()).rows).toEqual([]);
});
