import { z } from "zod";
import type { CallTokenUsage } from "@neuve/records-schema";
import { AccountName } from "@neuve/runtime/account";
import { RouteDecision, RouteRef, type RoutingUsageRow } from "@neuve/runtime/routing";

const printable = z.string().trim().min(1).max(256)
	.regex(/^(?![/~\\]|[a-z]:[/\\])(?!.*(?:[\p{Cc}\p{Cf}]|:\/\/|\b(?:Bearer\s+|sk-[\w-]{8,}))).+$/iu);
// The ledger key can contain a model path. Keep it intact until the call and ledger have been reconciled.
export const model = RouteRef.extend({ provider: printable });
const displayModel = ({ provider, modelId }: RouteRef) => ({ provider, modelId: display(modelId, "Model name hidden") });
const visible = model.transform(displayModel);
export const attribution = z.object({
	model,
	actualModel: printable.nullish().catch(undefined),
	account: AccountName.refine(value => printable.safeParse(value).success).nullish().catch(undefined),
});

const decision = RouteDecision.extend({
	model: visible.optional(),
	reason: printable,
	rule: printable.optional(),
	policyVersion: printable,
	task: RouteDecision.shape.task.extend({ effort: printable.optional() }),
	excluded: z.array(z.strictObject({ model: visible, reason: printable })).max(128),
});

export function display(value: string, fallback: string) {
	return printable.safeParse(value).data ?? fallback;
}

export const count = z.int().nonnegative();
export const tokens = z.object({ input: count, output: count, cacheRead: count, cacheWrite: count });
export type Tokens = z.infer<typeof tokens>;
export const total = (u: Tokens) => u.input + u.output + u.cacheRead + u.cacheWrite;
export const fields = ["input", "output", "cacheRead", "cacheWrite"] as const;
export const amounts = (usage: CallTokenUsage): Tokens => ({
	input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite5m + usage.cacheWrite1h,
});

type Usage = z.infer<typeof attribution> & Tokens & {
	work: RoutingUsageRow["work"];
	calls: number | null;
	at: string;
	label: string;
	decision?: unknown;
	costUsd?: number | null;
	subscription?: boolean;
	partial?: boolean;
};

/** A report is projected from the owner's stores on demand. No prompt, provider body or stored error crosses this boundary. */
export class Projection {
	readonly rows: RoutingUsageRow[] = [];
	readonly gaps = new Set<string>();
	constructor(readonly workspace: string) {}

	add(value: Usage) {
		const { work, label, at, model, account, actualModel, input, output, cacheRead, cacheWrite } = value;
		const route = value.decision == null ? undefined : decision.safeParse(value.decision).data;
		if (value.decision != null && !route) this.gaps.add("Some routing decisions could not be displayed.");
		const costUsd = value.subscription || !total(value) ? null : value.costUsd ?? null;
		this.rows.push({
			workspace: this.workspace, work, label, at, calls: value.calls, model: displayModel(model),
			...(account && { account }),
			...(actualModel && { actualModel }),
			input, output, cacheRead, cacheWrite, costUsd,
			pricing: value.subscription ? "subscription" : costUsd === null ? "unknown" : "estimated",
			...(value.partial && { partial: true }),
			...(route && { decision: route }),
		});
	}
}
