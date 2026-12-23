import { PLAN_COMMENT_TOOL, PLAN_TOOL, unavailableBuildReason, type Build, type Plan } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import type { PlanCardView } from "@ace/ui";

import type { Tool } from "./transcript";

const TIME = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

/** The builds of the chat whose plans are shown, and whether this person may start one that sharing held back. */
export type PlanStarts = { builds: readonly Build[]; mayStart: boolean };

/**
 * Whether `user` may start an approved plan that sharing held back: only the channel's owner, and
 * only while Agent access is known to be off and the channel takes requests.
 */
export function mayStartPlans(channel: Pick<Listing, "owner" | "state">, user: string, shared: boolean | undefined) {
	return channel.owner === user && shared === false && channel.state !== "archived";
}

/**
 * A plan as its card and the Plan tab show it. Its build is the one of the same version, as the
 * host finds it; a draft has none of its own, even where an earlier plan had the same text.
 */
export function planView(plan: Plan, name: (author: string) => string, starts?: PlanStarts): PlanCardView {
	const state = plan.state === "draft" ? undefined : starts?.builds.find((build) => build.plan.hash === plan.hash)?.state;
	const blocked = state?.kind === "unavailable" ? state : undefined;
	return {
		plan: plan.id,
		hash: plan.hash,
		title: plan.title,
		state: plan.state,
		...(plan.approved ? { meta: `${name(plan.approved.by)} · ${TIME.format(plan.approved.at)}` } : {}),
		...(blocked ? { notStarted: unavailableBuildReason(blocked) } : {}),
		...(starts?.mayStart && plan.state === "approved" && blocked?.reason === "shared" ? { startable: true } : {}),
	};
}

/** Each plan's card, by the call that last wrote it. */
export function planCards(plans: Plan[], name: (author: string) => string, starts?: PlanStarts) {
	return new Map(plans.map((plan) => [plan.call, planView(plan, name, starts)]));
}

/**
 * The writing tool's row keeps a refusal's reason; a written plan shows in its card. A comment's
 * answer shows as the agent's words, so its row, while it runs or when refused, names no comment.
 */
export function planTool(tool: Tool): { name: string; summary?: string; result?: string } | undefined {
	if (tool.name === PLAN_COMMENT_TOOL) return { name: tool.name };
	if (tool.name !== PLAN_TOOL) return;
	return { name: "Write plan", result: tool.result?.error ? tool.result.text : "" };
}
