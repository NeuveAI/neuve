import { createContext, use } from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import type { PlanCardView } from "../../types";
import { Button } from "../../ui/button";

import { CARD, CARD_FOOTER, CARD_HEAD, RequestCard, RequestCardFooter, RequestCardHead, StatePill } from "./card";

/** What the plan card's controls do; the app provides them around the timeline. */
type PlanActions = {
	/** Shows the plan in the Plan tab. */
	open: (plan: string) => void;
	/** Approves this version of the plan as the person, or starts it when it is `startable`; the app reports a failure. */
	approve: (plan: string, hash: string) => Promise<void>;
	/** Whether this person may ask the channel's agents, which approving a plan needs. */
	mayApprove: boolean;
};

const PlanActionsContext = createContext<PlanActions | null>(null);
export const PlanActionsProvider = PlanActionsContext.Provider;

export const NOT_ALLOWED_TO_APPROVE = "Only people who may ask this channel's agents can approve a plan";

const MAX_WIDTH = 440;

/** What a plan's main button says: it approves a draft or starts a `startable` plan, and is absent when the plan offers neither. */
export function planAction(plan: Pick<PlanCardView, "state" | "startable">, pending: boolean) {
	if (plan.startable) return pending ? "Starting…" : "Start work";
	if (plan.state === "draft") return pending ? "Approving…" : "Approve and implement";
}

/** A settled plan's state beside its title. */
export function PlanBadge({ state }: { state: PlanCardView["state"] }) {
	if (state === "draft") return null;
	return <StatePill tone={state === "approved" ? "success" : "muted"}>{state === "approved" ? "Approved" : "Replaced"}</StatePill>;
}

/** The card's height: its head, less the line under the title when it has none, and its footer. */
export function planCardHeight(view: PlanCardView) {
	return CARD_HEAD - (view.meta === undefined ? CARD.metaGap + CARD.metaLine : 0) + CARD_FOOTER;
}

export function planCardWidth(available: number) {
	return Math.min(available, MAX_WIDTH);
}

/** A plan the chat's agent wrote, opened from its footer, with the person's approval while it is a draft or its start while it is `startable`. */
export function PlanCard({ view, width }: { view: PlanCardView; width: number }) {
	let actions = use(PlanActionsContext);
	let [approving, setApproving] = useLocalAtom(() => false);
	let allowed = !!actions?.mayApprove;
	let action = planAction(view, approving);
	return (
		<RequestCard
			aria-label="Plan"
			className="overflow-hidden"
			style={{ inlineSize: planCardWidth(width), blockSize: planCardHeight(view) }}
		>
			<RequestCardHead
				title={
					<>
						<span className="min-w-0 truncate">{view.title || "Plan"}</span>
						<PlanBadge state={view.state} />
					</>
				}
				meta={view.meta}
				metaProps={{ className: "truncate" }}
			/>
			<RequestCardFooter className="items-center justify-end gap-1.5">
				<Button size="sm" variant="outline" onClick={() => actions?.open(view.plan)}>
					Open plan
				</Button>
				{action && (
					<Button
						size="sm"
						className="aria-disabled:opacity-50"
						aria-disabled={!allowed || approving || undefined}
						title={allowed ? undefined : NOT_ALLOWED_TO_APPROVE}
						onClick={() => {
							if (!actions || !allowed || approving) return;
							setApproving(true);
							void actions.approve(view.plan, view.hash).finally(() => setApproving(false));
						}}
					>
						{action}
					</Button>
				)}
			</RequestCardFooter>
		</RequestCard>
	);
}
