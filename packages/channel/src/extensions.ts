import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationId, type Cursor, type EntryRecord, type Extension,
	type Harness, type Registry, type ToolRegistration, type UsageState } from "@earendil-works/pi-durable";
import { isEndpoint, recordedCost } from "@neuve/runtime/routing";
import { AuxiliaryUsageEntry } from "./captions";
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

/** Pi's ledger totals survive resets and compaction. Only quote a price when all of it is accounted for. */
export function chatUsage(
	state: Readonly<UsageState> | undefined,
	chat: ConversationId,
	entries: readonly EntryRecord[] = [],
	priced?: ChannelExtension["priced"],
): Usage {
	const total: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	if (!state) return total;
	let cost = 0;
	let covered = true;
	let outstanding: number | undefined;
	for (const bucket of [state.models, state.tools]) {
		for (const [key, value] of Object.entries(bucket)) {
			total.input += value.input;
			total.output += value.output;
			total.cacheRead += value.cacheRead;
			total.cacheWrite += value.cacheWrite;
			total.totalTokens += value.totalTokens;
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
