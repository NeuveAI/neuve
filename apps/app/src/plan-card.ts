import { PLAN_COMMENT_TOOL, PLAN_TOOL, unavailableBuildReason, type Build, type Plan } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import type { PlanCardView } from "@ace/ui";
import { recordTime } from "@ace/ui/time";

import { AGENT_ALIAS } from "./agent-mention";
import type { Tool } from "./transcript";

/** The builds of the chat whose plans are shown, who reads them, and whether Agent access is on, once known. */
export type PlanStarts = {
	builds: readonly Build[];
	channel: Pick<Listing, "owner" | "state">;
	user: string;
	shared: boolean | undefined;
};

/**
 * How the current plan, which sharing held back, can still be started: by this person now, or as
 * `hint` says. Only the channel's owner can start it, and only with Agent access off, which by
 * itself starts a plan the owner approved. Says nothing while access is unknown or the channel is archived.
 */
function heldStart(plan: Plan, { channel, user, shared }: PlanStarts): { startable?: boolean; hint?: string } {
	if (plan.state !== "approved" || shared === undefined || channel.state === "archived") return {};
	if (channel.owner !== user) return { hint: "The channel owner can start it with Agent access off." };
	if (!shared) return { startable: true };
	return { hint: plan.approved?.by === user ? "Turning Agent access off can start it." : "You can start it with Agent access off." };
}

/**
 * A plan as its card and the Plan tab show it. Its build is the one of the same version, as the
 * host finds it; a draft has none of its own, even where an earlier plan had the same text. `shown`
 * is a time whose day is already on screen.
 */
export function planView(plan: Plan, name: (author: string) => string, starts?: PlanStarts, shown?: number): PlanCardView {
	const state = plan.state === "draft" ? undefined : starts?.builds.find((build) => build.plan.hash === plan.hash)?.state;
	const blocked = state?.kind === "unavailable" ? state : undefined;
	const held = starts && blocked?.reason === "shared" ? heldStart(plan, starts) : undefined;
	return {
		plan: plan.id,
		hash: plan.hash,
		title: plan.title,
		state: plan.state,
		...(plan.state === "draft" ? { meta: `Written by ${AGENT_ALIAS.label}` } : {}),
		...(plan.approved ? { approver: name(plan.approved.by), meta: `${name(plan.approved.by)} · ${recordTime(plan.approved.at, shown)}` } : {}),
		...(blocked ? { notStarted: [unavailableBuildReason(blocked), held?.hint].filter(Boolean).join(" ") } : {}),
		...(held?.startable ? { startable: true } : {}),
	};
}

/** Each plan's card, by the call that last wrote it, under the day it was written. */
export function planCards(plans: Plan[], name: (author: string) => string, starts?: PlanStarts) {
	return new Map(plans.map((plan) => [plan.call, planView(plan, name, starts, plan.written)]));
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
