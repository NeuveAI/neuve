import { createContext, use } from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import type { PlanCardView } from "../../types";
import { IconTasks } from "../../icons";
import { Button } from "../../ui/button";

import { buttonRows, ButtonRows, CARD, cardFooterHeight, cardInner, RequestCardFooter, StatePill } from "./card";
import { type CardHead, cardHead, type Fold, FoldingCard } from "./folding-card";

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

/** Whether the plan waits on a person: to approve it, or to start it. */
export function planNeedsPerson(view: PlanCardView) {
	return planAction(view, false) !== undefined;
}

/** A settled plan's state, as its pill says it. */
function planPill(state: PlanCardView["state"]): CardHead<never>["pill"] {
	if (state === "draft") return;
	return state === "approved" ? { label: "Approved", tone: "success" } : { label: "Replaced", tone: "muted" };
}

/** A settled plan's state beside its title. */
export function PlanBadge({ state }: { state: PlanCardView["state"] }) {
	let pill = planPill(state);
	return pill && <StatePill tone={pill.tone}>{pill.label}</StatePill>;
}

type PlanButton = { name: "open" | "act"; label: string; quiet?: boolean };

/** The card's buttons, in the words they rest with, which are the longest. */
function planButtons(view: PlanCardView): PlanButton[] {
	let action = planAction(view, false);
	return [{ name: "open", label: "Open plan" }, ...(action ? [{ name: "act" as const, label: action }] : [])];
}

/** The card's head. Folded, it keeps the button for what the plan waits on, else the way into the plan. */
function planHead(view: PlanCardView, open: boolean): CardHead<PlanButton> {
	return {
		title: view.title || "Plan",
		pill: planPill(view.state),
		words: view.meta === undefined ? undefined : [{ text: view.meta }],
		pins: open ? [] : planButtons(view).slice(-1).map((button) => ({ ...button, quiet: button.name === "open" })),
	};
}

/** The card's height at a given width: its head, and its footer while it is open. */
export function planCardHeight(view: PlanCardView, width: number, open: boolean) {
	return CARD.border * 2 + cardHead(planHead(view, open), width).height
		+ (open ? cardFooterHeight(buttonRows(planButtons(view), cardInner(width)).height) : 0);
}

/** A plan the chat's agent wrote, with the way into it, and the person's approval while it is a draft or its start while it is `startable`. */
export function PlanCard({ view, width, fold }: { view: PlanCardView; width: number; fold: Fold }) {
	let actions = use(PlanActionsContext);
	let [approving, setApproving] = useLocalAtom(() => false);
	let allowed = !!actions?.mayApprove;
	let size = fold.open ? undefined : "sm" as const;
	let control = ({ name, label, quiet }: PlanButton) =>
		name === "open"
			? <Button key={name} size={size} variant={quiet ? "ghost" : "outline"} onClick={() => actions?.open(view.plan)}>{label}</Button>
			: (
			<Button
				key={name}
				size={size}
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
			);
	return (
		<FoldingCard
			label="Plan"
			fold={fold}
			width={width}
			height={planCardHeight(view, width, fold.open)}
			icon={[IconTasks, "text-muted-foreground"]}
			head={planHead(view, fold.open)}
			pin={control}
		>
			<RequestCardFooter>
				<ButtonRows>{buttonRows(planButtons(view), cardInner(width)).rows.map((row) => row.map(control))}</ButtonRows>
			</RequestCardFooter>
		</FoldingCard>
	);
}
