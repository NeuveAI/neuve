import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationId, type Cursor, type EntryRecord, type Extension,
	type Harness, type Registry, type ToolRegistration, type UsageState } from "@earendil-works/pi-durable";
import { isEndpoint, recordedCost } from "@neuve/runtime/routing";
import { AuxiliaryUsageEntry } from "./captions";
import { amounts, fields, NativeDiagnostic, nativeResponse, NativeTurns, type Tokens } from "./native-usage";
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

/** Keep only the counters and identifiers needed to reconcile calls outside the visible context. */
export function nativeReceipt(entry: EntryRecord, chat: ConversationId) {
	if (entry.conversationId !== chat) return;
	const aux = AuxiliaryUsageEntry.is(entry) ? entry.data : undefined;
	const reply = AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
	const message = reply?.role === "assistant" ? reply : undefined;
	const source = aux ?? message;
	if (source?.api !== "neuve-runtime" || !source.usage) return;
	const account = message && "neuveAccount" in message && typeof message.neuveAccount === "string" ? message.neuveAccount : undefined;
	const { input, output, cacheRead, cacheWrite } = source.usage;
	return {
		key: message ? message.provider + "/" + message.model : "caption",
		response: message && nativeResponse(message.provider, message.model, account, message.responseId),
		counters: { input, output, cacheRead, cacheWrite },
		diagnostics: Array.isArray(source.diagnostics) ? source.diagnostics.flatMap(item => {
			if (item?.type !== "neuve.turn" && item?.type !== "neuve.usage") return [];
			const parsed = NativeDiagnostic.safeParse(item);
			return parsed.success ? [parsed.data] : [];
		}) : [],
	};
}
export type NativeReceipt = NonNullable<ReturnType<typeof nativeReceipt>>;

/** Pi's ledger totals survive resets and compaction. Only quote a price when all of it is accounted for. */
export function chatUsage(
	state: Readonly<UsageState> | undefined,
	chat: ConversationId,
	entries: readonly EntryRecord[] = [],
	priced?: ChannelExtension["priced"],
	earlier: readonly NativeReceipt[] = [],
): Usage {
	const total: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	if (!state) return total;
	const turns = new NativeTurns<Tokens>((_, event) => amounts(event.details.usage));
	const replaced = new Map<string, Tokens>();
	const seen = new Set<string>();
	const add = (value: Tokens & { totalTokens?: number }, previous?: Tokens) => {
		let sum = 0;
		for (const field of fields) {
			const amount = Math.max(0, value[field] - (previous?.[field] ?? 0));
			total[field] += amount;
			sum += amount;
		}
		total.totalTokens += previous ? sum : value.totalTokens ?? sum;
	};
	const include = ({ key, counters, response, diagnostics }: NativeReceipt) => {
		const previous = replaced.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		for (const field of fields) previous[field] += counters[field];
		replaced.set(key, previous);
		if (response && seen.has(response)) return;
		if (response) seen.add(response);
		if (diagnostics.length) turns.add(chat, counters, diagnostics);
		else add(counters);
	};
	for (const receipt of earlier) include(receipt);
	for (const entry of entries) {
		const receipt = nativeReceipt(entry, chat);
		if (receipt) include(receipt);
	}
	for (const { rows } of turns.reports()) for (const row of rows) add(row);
	let cost = 0;
	let covered = !replaced.size;
	let outstanding: number | undefined;
	for (const bucket of [state.models, state.tools]) {
		for (const [key, value] of Object.entries(bucket)) {
			// Turn reports cover retries and work with no visible reply. Remove just their per-message overlap.
			add(value, replaced.get(key));
			cost += value.cost.total;
			if (bucket === state.tools && key === "caption") {
				outstanding = (outstanding ?? 0) + value.totalTokens;
				continue;
			}
			const slash = key.indexOf("/");
			const model = { provider: key.slice(0, slash), modelId: key.slice(slash + 1) };
			if (priced && (slash < 1 || !priced(model))) covered = false;
			if (isEndpoint(model.provider)) outstanding = (outstanding ?? 0) + value.totalTokens;
		}
	}
	// A rate change preserves the chat. The aggregate can't distinguish a free call from one without rates.
	if (covered && outstanding !== undefined) {
		for (const entry of entries) {
			if (entry.conversationId !== chat) continue;
			const aux = AuxiliaryUsageEntry.is(entry) ? entry.data : undefined;
			if (aux) {
				if (aux.subscription || aux.api === "neuve-runtime" || priced && !priced(aux.model)) return total;
				if (recordedCost(aux.usage.cost) === null) return total;
				outstanding -= aux.usage.totalTokens;
				continue;
			}
			const reply = entry.model?.[0];
			if (!AssistantEntry.is(entry) || reply?.role !== "assistant" || !isEndpoint(reply.provider)) continue;
			if (recordedCost(reply.usage.cost) === null) return total;
			outstanding -= reply.usage.totalTokens;
		}
	}
	if (covered && !outstanding && total.totalTokens) total.cost = cost;
	return total;
}
