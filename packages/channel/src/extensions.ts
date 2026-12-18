import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationId, type Cursor, type EntryRecord, type Extension,
	type Harness, type Registry, type ToolRegistration, type UsageState } from "@earendil-works/pi-durable";
import { recordedCost, sumUsd } from "@neuve/runtime/routing";
import { AuxiliaryUsageEntry } from "./captions";
import { amounts, fields, incomplete, NativeDiagnostic, NativeTurns, responseKey, total, unsent, UsageOverlap, type Tokens } from "./native-usage";
import type { Effort, ModelRef, Usage } from "./protocol";
import type { Log } from "./log";
import { type IsPlanning, planTools } from "./plan-mode";

/** Runs `work` alone among the chat's admissions. */
export type Admission = {
	serialize<T>(chat: number | undefined, work: () => Promise<T>): Promise<T>;
};

/** Native pi extensions are installed before recovery. Binding precedes scheduler resume. */
export type ChannelExtension = {
	extensions: readonly Extension[];
	environment?(cwd: string): boolean;
	attach?(harness: Harness): void | Promise<void>;
	tool?(tool: ToolRegistration): ToolRegistration;
	onConversation?(id: ConversationId): void;
	priced?(model: ModelRef): boolean;
	thinkingLevel?: Effort;
	nonTurnModels?(kind: "caption" | "recap", chat: ConversationId): Models;
};

export function install(
	registry: Registry,
	extension: Omit<ChannelExtension, "attach"> | undefined,
	planning: IsPlanning,
	confinedReads: boolean,
	log: Log,
	buildPaused: (chat: ConversationId, context: Context) => Promise<string | undefined>,
) {
	for (const item of extension?.extensions || []) registry.install(item);
	const guard = (registration: ToolRegistration): ToolRegistration => {
		const tool = extension?.tool?.(registration) ?? registration;
		return {
			...tool,
			async execute(args, api, context) {
				const paused = await buildPaused(api.conversationId, context);
				if (paused) return { content: [{ type: "text", text: paused }], isError: true };
				// Pi re-enters execute directly when recovering an interrupted replay-safe tool.
				const allowed = planTools.has(registration.name)
					&& (registration.name !== "read" || confinedReads);
				if (!allowed && await planning(api.conversationId, context)) {
					const reason = registration.name === "read"
						? "Plan mode requires confined file access, which is unavailable here."
						: `Plan mode is read-only. The ${registration.name} tool is unavailable in plan mode.`;
					log("info", "plan.tool.refused", { chat: api.conversationId, tool: registration.name });
					return { content: [{ type: "text", text: reason }], isError: true };
				}
				return tool.execute(args, api, context);
			},
		};
	};
	const guarded = (item: Extension) =>
		registry.install(item.tools ? { ...item, tools: item.tools.map(guard) } : item);
	for (const installed of registry.snapshot().installed()) {
		if (installed.tools) guarded(installed);
	}
	return guarded;
}

export async function observe(harness: Harness, extension?: Omit<ChannelExtension, "attach">): Promise<() => void> {
	const stop = harness.subscribeCommits(({ changes }) => {
		for (const change of changes) if (change.type === "conversation") extension?.onConversation?.(change.value.id);
	});
	try {
		let cursor: Cursor | undefined;
		do {
			const page = await harness.commit((tx) => tx.scanConversations({}, 256, cursor), context);
			for (const record of page.items) extension?.onConversation?.(record.id);
			cursor = page.next;
		} while (cursor);
		return stop;
	} catch (error) {
		stop();
		throw error;
	}
}

/** Retain only the accounting facts needed when a reset or compaction hides earlier entries. */
export function usageReceipt(entry: EntryRecord, chat: ConversationId) {
	if (entry.conversationId !== chat) return;
	const aux = AuxiliaryUsageEntry.is(entry) ? entry.data : undefined;
	const reply = AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
	const message = reply?.role === "assistant" ? reply : undefined;
	const source = aux ?? message;
	const model = aux?.model ?? (message && { provider: message.provider, modelId: message.model });
	if (!source?.usage || !model || unsent(model.provider, source.usage)) return;
	const native = source.api === "neuve-runtime";
	const account = message && "neuveAccount" in message && typeof message.neuveAccount === "string" ? message.neuveAccount : undefined;
	const { input, output, cacheRead, cacheWrite, cost } = source.usage;
	const subscription = native || source.api === "openai-codex-responses" || aux?.subscription ||
		(message && "neuveSubscription" in message && message.neuveSubscription);
	return {
		key: aux ? "tools/caption" : "models/" + model.provider + "/" + model.modelId,
		model, native, counters: { input, output, cacheRead, cacheWrite }, missing: incomplete(model.provider, source.usage),
		response: message && responseKey(model.provider, model.modelId, account, message.responseId, new Date(message.timestamp).toISOString(), native),
		ledgerCost: cost.total, ...(subscription ? { costUsd: null, reported: false } : recordedCost(cost)),
		diagnostics: !native || !Array.isArray(source.diagnostics) ? [] : source.diagnostics.flatMap(item => {
			if (item?.type !== "neuve.turn" && item?.type !== "neuve.usage") return [];
			const parsed = NativeDiagnostic.safeParse(item);
			return parsed.success ? [parsed.data] : [];
		}),
	};
}
export type UsageReceipt = NonNullable<ReturnType<typeof usageReceipt>>;

/** Use individual receipts for both channels and Settings. A ledger remainder has no proof of full price coverage. */
export function chatUsage(
	state: Readonly<UsageState> | undefined,
	chat: ConversationId,
	entries: readonly EntryRecord[] = [],
	priced?: ChannelExtension["priced"],
	earlier: readonly UsageReceipt[] = [],
): Usage {
	const sum: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	const turns = new NativeTurns<Tokens>((_, event) => amounts(event.details.usage));
	const overlap = new UsageOverlap();
	const seen = new Set<string>();
	const prices: number[] = [];
	let covered = true;
	const add = (value: Tokens) => {
		for (const field of fields) sum[field] += value[field];
	};
	const include = ({ key, counters, response, diagnostics, model, native, costUsd, ledgerCost, reported, missing }: UsageReceipt) => {
		overlap.include(key, counters, ledgerCost);
		if (response && seen.has(response)) return;
		if (response) seen.add(response);
		if (diagnostics.length) turns.add(chat, counters, diagnostics);
		else {
			add(counters);
			if (native || missing) sum.partial = true;
		}
		if (costUsd === null || (!reported && missing) || (priced && !priced(model))) covered = false;
		else prices.push(costUsd);
	};
	for (const receipt of earlier) include(receipt);
	for (const entry of entries) {
		const receipt = usageReceipt(entry, chat);
		if (receipt) include(receipt);
	}
	for (const { rows, gap } of turns.reports()) for (const row of rows) {
		if (gap || !total(row)) sum.partial = true;
		add(row);
	}
	if (state) for (const bucket of ["models", "tools"] as const) {
		for (const [key, value] of Object.entries(state[bucket])) {
			const rest = overlap.remaining(bucket + "/" + key, value, value.cost.total);
			if (!rest || total(rest)) {
				covered = false;
				sum.partial = true;
			}
			if (rest) add(rest);
		}
	}
	sum.totalTokens = total(sum);
	if (covered && prices.length) sum.cost = sumUsd(prices);
	return sum;
}
