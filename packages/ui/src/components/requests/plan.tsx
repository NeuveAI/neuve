import { createContext, use } from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import type { PlanCardView } from "../../types";
import { IconTasks } from "../../icons";
import { Button } from "../../ui/button";

import { buttonRows, ButtonRows, CARD, CARD_HEAD, cardFooterHeight, cardInner, cardWidth, RequestCard, RequestCardFooter, RequestCardHead, StatePill } from "./card";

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

/** The card's buttons at a given width, in the words they rest with, which are the longest. */
function planButtons(view: PlanCardView, width: number) {
	let action = planAction(view, false);
	return buttonRows([
		{ name: "open" as const, label: "Open plan" },
		...(action ? [{ name: "act" as const, label: action }] : []),
	], cardInner(width));
}

/** The card's height at a given width: its head, less the line under the title when it has none, and its footer. */
export function planCardHeight(view: PlanCardView, width: number) {
	return CARD_HEAD - (view.meta === undefined ? CARD.metaLine : 0) + cardFooterHeight(planButtons(view, width).height);
}

/** A plan the chat's agent wrote, opened from its footer, with the person's approval while it is a draft or its start while it is `startable`. */
export function PlanCard({ view, width }: { view: PlanCardView; width: number }) {
	let actions = use(PlanActionsContext);
	let [approving, setApproving] = useLocalAtom(() => false);
	let allowed = !!actions?.mayApprove;
	let controls = {
		open: <Button key="open" variant="outline" onClick={() => actions?.open(view.plan)}>Open plan</Button>,
		act: (
			<Button
				key="act"
				unavailable={allowed ? null : NOT_ALLOWED_TO_APPROVE}
				disabled={approving}
				focusableWhenDisabled
				onClick={() => {
					if (!actions) return;
					setApproving(true);
					void actions.approve(view.plan, view.hash).finally(() => setApproving(false));
				}}
			>
				{planAction(view, approving)}
			</Button>
		),
	};
	return (
		<RequestCard
			aria-label="Plan"
			counted={{ width: cardWidth(width), height: planCardHeight(view, width) }}
		>
			<RequestCardHead
				icon={IconTasks}
				title={
					<>
						<span className="min-w-0 truncate">{view.title || "Plan"}</span>
						<PlanBadge state={view.state} />
					</>
				}
				meta={view.meta}
				metaProps={{ className: "truncate" }}
			/>
			<RequestCardFooter>
				<ButtonRows>
					{planButtons(view, width).rows.map((row) => row.map(({ name }) => controls[name]))}
				</ButtonRows>
			</RequestCardFooter>
		</RequestCard>
	);
}
