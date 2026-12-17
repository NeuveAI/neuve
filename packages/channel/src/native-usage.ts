import { CallTokenUsage } from "@neuve/records-schema";
import { z } from "zod";

export const fields = ["input", "output", "cacheRead", "cacheWrite"] as const;
export type Tokens = Record<(typeof fields)[number], number>;
export const amounts = (usage: CallTokenUsage): Tokens => ({
	input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite5m + usage.cacheWrite1h,
});

const turn = z.object({ turnId: z.string().min(1) });
export const NativeDiagnostic = z.discriminatedUnion("type", [
	z.object({ type: z.literal("neuve.turn"), details: turn }),
	z.object({
		type: z.literal("neuve.usage"), timestamp: z.int().nonnegative().max(8_640_000_000_000_000),
		details: turn.extend({
			scope: z.enum(["request", "turn"]), model: z.string().nullish().catch(undefined),
			usage: CallTokenUsage, costUsd: z.number().nonnegative().nullable(),
		}),
	}),
]);
type NativeDiagnostic = z.infer<typeof NativeDiagnostic>;
type Turn<Row> = { messages: Row[]; requests: Row[]; cumulative: Map<string, Row> };

/** A session pointer alone can name many rounds. Only a resume point identifies one response. */
export function nativeResponse(provider: string, model: string, account: string | null | undefined, response?: string | null) {
	return response && /^native:[^:]+:.+/.test(response) ? JSON.stringify([provider, model, account, response, null]) : undefined;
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
			yield {
				rows: cumulative.size ? cumulative.values() : requests.length ? requests : messages,
				mixed: cumulative.size > 0 && requests.length > 0,
				partial: !cumulative.size && !requests.length,
			};
		}
	}
}
