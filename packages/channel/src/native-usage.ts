import { CallTokenUsage } from "@neuve/records-schema";
import { isEndpoint } from "@neuve/runtime/routing";
import { z } from "zod";

export const fields = ["input", "output", "cacheRead", "cacheWrite"] as const;
export type Tokens = Record<(typeof fields)[number], number>;
export const amounts = (usage: CallTokenUsage): Tokens => ({
	input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite5m + usage.cacheWrite1h,
});

export const total = (u: Tokens) => u.input + u.output + u.cacheRead + u.cacheWrite;

/** Skip only explicit local refusals. An HTTP failure can cost money even when every counter is zero. */
export function unsent(provider: string, value: Tokens & {
	neuveUnsent?: boolean | undefined;
	cost?: { total: number; neuveReportedUsd?: number | undefined } | undefined;
}) {
	return isEndpoint(provider) && value.neuveUnsent === true && !total(value) &&
		!value.cost?.total && value.cost?.neuveReportedUsd === undefined;
}

export const incomplete = (provider: string, value: Tokens & { neuvePromptOnly?: boolean | undefined }) =>
	isEndpoint(provider)
		? (!value.input && !value.cacheRead && !value.cacheWrite) || (!value.output && !value.neuvePromptOnly)
		: !total(value);

/** Count all entries against pi's ledger, even replays. Only the remainder belongs to the ledger alone. */
export class UsageOverlap {
	#known = new Map<string, Tokens & { cost: number }>();

	include(key: string, counters: Tokens, cost: number) {
		const held = this.#known.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		for (const field of fields) held[field] += counters[field];
		// Match pi's addition order so a ledger made from the same calls cancels exactly.
		held.cost += cost;
		this.#known.set(key, held);
	}

	remaining(key: string, counters: Tokens, cost: number) {
		const held = this.#known.get(key);
		const { input, output, cacheRead, cacheWrite } = counters;
		const rest = { input, output, cacheRead, cacheWrite, costUsd: cost - (held?.cost ?? 0) };
		for (const field of fields) {
			rest[field] -= held?.[field] ?? 0;
			if (rest[field] < 0) return;
		}
		// With no remaining counters, a price difference cannot be attributed to an extra call.
		if (!total(rest) && rest.costUsd !== 0) return;
		return rest;
	}
}

const turn = z.object({ turnId: z.string().min(1) });
export const NativeDiagnostic = z.discriminatedUnion("type", [
	z.object({ type: z.literal("neuve.turn"), details: turn }),
	z.object({
		type: z.literal("neuve.usage"), timestamp: z.int().nonnegative().max(8_640_000_000_000_000),
		details: turn.extend({
			scope: z.enum(["request", "turn"]), model: z.string().nullish().catch(undefined),
			usage: CallTokenUsage, costUsd: z.number().nonnegative().nullable(), subscription: z.boolean().optional(),
		}),
	}),
]);
type NativeDiagnostic = z.infer<typeof NativeDiagnostic>;
type Turn<Row> = { messages: Row[]; requests: Row[]; cumulative: Map<string, Row> };

/** A session pointer alone can name many rounds. Only a resume point identifies one response. */
export function responseKey(
	provider: string, model: string, account: string | null | undefined, response: string | null | undefined,
	at: string, native: boolean,
) {
	if (!response || (native && !/^native:[^:]+:.+/.test(response))) return;
	return JSON.stringify([provider, model, account, response, native ? null : at]);
}

/** Fold receipts in entry order. A turn's latest totals per model supersede its individual calls and visible replies. */
export class NativeTurns<Row> {
	#turns = new Map<string, Turn<Row>>();
	constructor(private readonly project: (row: Row, usage: Extract<NativeDiagnostic, { type: "neuve.usage" }>) => Row) {}

	add(chat: number, row: Row, diagnostics: readonly NativeDiagnostic[]) {
		const forTurn = (id: string) => {
			const key = chat + "/" + id;
			let group = this.#turns.get(key);
			if (!group) this.#turns.set(key, group = { messages: [], requests: [], cumulative: new Map() });
			return group;
		};
		const marker = diagnostics.findLast(item => item.type === "neuve.turn");
		if (marker) forTurn(marker.details.turnId).messages.push(row);
		for (const item of diagnostics) {
			if (item.type !== "neuve.usage") continue;
			const group = forTurn(item.details.turnId);
			const event = this.project(row, item);
			if (item.details.scope === "turn") group.cumulative.set(item.details.model ?? "", event);
			else group.requests.push(event);
		}
	}

	*reports() {
		for (const { cumulative, requests, messages } of this.#turns.values()) {
			// The runtime contract forbids combining request and turn counts, even across models.
			if (cumulative.size) yield { rows: cumulative.values(), gap: requests.length ? "mixed" : undefined } as const;
			else if (requests.length) yield { rows: requests, gap: undefined } as const;
			else yield { rows: messages, gap: "messages" } as const;
		}
	}
}
