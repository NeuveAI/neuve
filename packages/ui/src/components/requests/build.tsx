import { createContext, type MouseEvent, type ReactNode, use } from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import { IconCircleDashed, IconCircleStop, IconCircleX, IconFork, IconHand, IconHourglass, IconMerge } from "../../icons";
import { controlHeight } from "../../lib/control-height";
import type { BuildCardView } from "../../types";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { AGENT_STATE_ICONS, AgentRow, agentRowHeight } from "../agents/agents";
import { checkSummary } from "../checks/checks";
import { PULL_ICONS, PullIcon, pullName } from "../pull-state";
import { needPerson } from "../session-details/session-details";

import { buttonRows, ButtonRows, CARD, cardFooterHeight, cardInner, RequestCardBody, RequestCardFooter, StatePill, textHeight, textWidth, WrappedText } from "./card";
import { type CardHead, cardHead, type CardIcon, type Fold, FoldingCard } from "./folding-card";
import { ReviewAction, reviewIcon, useReviewActions } from "./review";

/** What the build card's controls do; the app provides them around the timeline. */
type BuildActions = {
	/** Shows the channel's work log, at agent chat `chat` when one is given. */
	open: (chat?: number) => void;
	/** Stops every agent of the build as the person; the app reports a failure. */
	stop: (build: string) => Promise<void>;
	/** Merges the plan's pull request through the host as the person; the app reports a refusal. */
	merge: (build: string) => Promise<void>;
	/** Whether this person may stop the channel's agents and merge its plans. */
	mayStop: boolean;
};

const BuildActionsContext = createContext<BuildActions | null>(null);
export const BuildActionsProvider = BuildActionsContext.Provider;

const NOT_ALLOWED_TO_STOP = "Only people who may ask this channel's agents can stop them";
const NOT_ALLOWED_TO_MERGE = "Only people who may ask this channel's agents can merge its plans";

const ROWS_PAD_X = 8;
const ROWS_PAD_Y = 6;
/** The pull request's and the review's rows: what is between their parts, and around them. */
const ROW_GAP = 10;
const ROW_PAD_X = 6;
const ROW_PAD_Y = 4;
const ROW_LINE = 20;
const AGENTS_GAP = 2;

type Review = NonNullable<BuildCardView["review"]>;
type Pull = NonNullable<BuildCardView["pull"]>;

const NEWER_COMMITS = "Newer commits";
const OPEN_DESK = "Open review desk";
const CONFLICTS = "Conflicts with its base";

function reviewWords({ phase, humanRequired = 0 }: Review) {
	return phase === "finished" ? needPerson(humanRequired) : `Neuve review ${phase}`;
}

const pullWords = ({ number, title }: Pull) => `#${number} ${title}`;

const live = ({ state }: Pull) => state === "open" || state === "draft";

type Part = { name: "pill" | "checks" | "desk"; width: number; height: number };

const pill = (label: string): Part => ({ name: "pill", width: textWidth(label, 12, 600) + CARD.pillPadX * 2, height: 16 });

function pullParts(pull: Pull): Part[] {
	const checks = live(pull) ? checkSummary(pull.checks) : undefined;
	return [
		...(pull.state === "draft" || pull.state === "closed" ? [pill(pull.state === "draft" ? "Draft" : "Closed")] : []),
		...(live(pull) && pull.conflicts
			? [{ name: "checks" as const, width: textWidth(CONFLICTS, 12), height: 16 }]
			: checks
			? [{ name: "checks" as const, width: CHECK + textWidth(checks[2], 12), height: 16 }]
			: []),
	];
}

function reviewParts(review: Review): Part[] {
	return [
		...(review.stale ? [pill(NEWER_COMMITS)] : []),
		...(review.phase === "finished" && review.desk
			? [{ name: "desk" as const, width: textWidth(OPEN_DESK, 12), height: controlHeight(24) }]
			: []),
	];
}

/** A check's icon and the gap after it. */
const CHECK = 14 + 6;

/**
 * How a row of words and the parts after them wraps in a card of `width`: what fits beside the words
 * on their last line stays there, and the rest goes on lines under them.
 */
function rowLayout(words: string, weight: number, parts: Part[], width: number) {
	const inner = width - CARD.border * 2 - ROWS_PAD_X * 2 - ROW_PAD_X * 2;
	const room = inner - CARD.icon - ROW_GAP;
	const lines: Part[][] = [[]];
	let used = Math.min(room, textWidth(words, 13, weight) + CARD.slack);
	let left = room - used;
	for (const part of parts) {
		if (lines.length === 1 && left >= ROW_GAP + part.width) left -= ROW_GAP + part.width;
		else if (lines.length > 1 && inner - used >= ROW_GAP + part.width) used += ROW_GAP + part.width;
		else {
			lines.push([]);
			used = part.width;
		}
		lines.at(-1)!.push(part);
	}
	const [beside = [], ...under] = lines;
	const tallest = (line: Part[]) => Math.max(...line.map((part) => part.height));
	const text = textHeight(words, 13, ROW_LINE, room, weight);
	const heights = [Math.max(text, ...beside.map((part) => part.height)), ...under.map(tallest)];
	return {
		beside,
		under,
		heights,
		height: Math.max(controlHeight(36), ROW_PAD_Y * 2 + heights.reduce((sum, height) => sum + height, 0)),
	};
}

const pullLayout = (pull: Pull, width: number) => rowLayout(pullWords(pull), 400, pullParts(pull), width);
const reviewLayout = (review: Review, width: number) =>
	rowLayout(reviewWords(review), review.phase === "finished" && review.humanRequired ? 500 : 400, reviewParts(review), width);

/** The height of the plan's rows over its agents: its pull request, then its newest Neuve review. */
function planHeight({ pull, review }: BuildCardView, width: number) {
	return (pull ? pullLayout(pull, width).height : 0) + (review ? reviewLayout(review, width).height : 0);
}

type BuildButton = { name: "stop" | "open" | "merge" | "desk"; label: string };

const OPEN_LOG: BuildButton = { name: "open", label: "Open work log" };
const MERGE: BuildButton = { name: "merge", label: "Merge" };

/** The controls over the build's agents at a given width. */
function buildButtons({ stoppable, mergeable }: BuildCardView, width: number) {
	const buttons: BuildButton[] = [
		...(stoppable ? [{ name: "stop" as const, label: "Stop all" }] : []),
		OPEN_LOG,
		...(mergeable ? [MERGE] : []),
	];
	return buttonRows(buttons, cardInner(width));
}

const waiting = ({ agents }: BuildCardView) => agents.find((agent) => agent.state === "waiting");
/** Whether units of the plan's review wait on a person while it can still merge. */
const judging = ({ review, settled }: BuildCardView) => settled !== "merged" && review?.phase === "finished" && !!review.humanRequired;

/** Whether the build waits on a person: for an answer, for its review, for a review of its newer commits, or to merge. */
export function buildNeedsPerson(view: BuildCardView) {
	return !!waiting(view) || judging(view) || view.mergeable || (view.settled !== "merged" && !!view.review?.stale);
}

const MUTED = "text-muted-foreground";

type Words = NonNullable<CardHead<never>["words"]>;

/** The agent whose state says how a build that is under way goes. */
function telling({ agents }: BuildCardView) {
	return (["running", "failed", "stopped", "queued", "held"] as const).flatMap((state) => agents.find((each) => each.state === state) ?? [])[0];
}

/** What a folded card says of a build that is under way or done, as its first row or agent that has something to say does. */
function progress(view: BuildCardView): Words {
	const { pull } = view;
	const agent = telling(view);
	if (agent) return [{ text: `${agent.name}: ${agent.caption ?? agent.state}` }];
	if (pull) return [{ text: [pullWords(pull), pull.conflicts ? CONFLICTS : checkSummary(pull.checks)?.[2]].filter(Boolean).join(" · ") }];
	return [{ text: "Finished" }];
}

/** The icon of what the build waits on, how it ended, or what it is doing. */
function buildIcon(view: BuildCardView): CardIcon {
	const { settled, state, tone, wrap, review, pull } = view;
	if (settled === "merged") return [IconMerge, "text-merged"];
	if (settled) return [IconCircleStop, MUTED];
	if (tone === "error") return [IconCircleX, "text-destructive"];
	if (tone === "person") return [IconHand, "text-(--nv-req)"];
	// Only a build that has not started has a reason that wraps.
	if (state !== undefined) return [wrap ? IconCircleDashed : IconHourglass, MUTED];
	if (review && judging(view)) return reviewIcon(review.phase, true);
	const agent = telling(view);
	if (agent) return AGENT_STATE_ICONS[agent.state];
	return pull ? PULL_ICONS[pull.state] : [IconFork, MUTED];
}

/** The card's head. Folded, it says what the build waits on and keeps the button for it. */
function buildHead(view: BuildCardView, open: boolean): CardHead<BuildButton> {
	const { settled, state, tone, meta, mergeable, review } = view;
	const pins = judging(view) && review?.desk ? [{ name: "desk" as const, label: OPEN_DESK }] : mergeable ? [MERGE] : waiting(view) ? [OPEN_LOG] : [];
	const newer = !open && settled !== "merged" && !!review?.stale;
	// The button to the review desk says that units wait, and the first of the build's words does where it has no others.
	const units: Words = !open && review && judging(view) && (!review.desk || (!settled && state === undefined)) ? [{ text: reviewWords(review), tone: "person" }] : [];
	const needs: Words = newer && settled ? [...units, { text: NEWER_COMMITS, tone: "strong" }] : units;
	return {
		title: "Build",
		pill: settled
			? settled === "merged" ? { label: "Merged", tone: "success" } : { label: "Stopped", tone: "muted" }
			: newer
			? { label: NEWER_COMMITS, tone: "muted" }
			: undefined,
		words: state !== undefined && !settled
			? [{ text: state, tone: tone === "error" ? "destructive" : tone ?? "strong" }, ...needs]
			: needs.length
			? needs
			: settled
			? meta === undefined ? undefined : [{ text: meta }]
			: open
			? undefined
			: progress(view),
		pins: open ? [] : pins,
	};
}

const wraps = (view: BuildCardView) => view.wrap || view.tone === "error";

/** The height of the line under an open card's head, which says why the build cannot go on. */
function metaHeight(view: BuildCardView, width: number, open: boolean) {
	if (!open || view.settled || view.meta === undefined) return 0;
	return wraps(view) ? textHeight(view.meta, 12, CARD.metaLine, cardInner(width) - CARD.icon - CARD.iconGap) : CARD.metaLine;
}

/**
 * The card's height at a given width: its head and, while it is open, the plan's rows, a line per agent
 * and held start, and its footer once it has agents. A second line that wraps is measured with the
 * timeline's own text measurer; any other is one truncated line.
 */
export function buildCardHeight(view: BuildCardView, width: number, open: boolean) {
	const head = CARD.border * 2 + cardHead(buildHead(view, open), width, metaHeight(view, width, open)).height;
	if (!open) return head;
	const plan = planHeight(view, width);
	const { agents } = view;
	return head
		+ (plan ? CARD.border + ROWS_PAD_Y * 2 + plan : 0)
		+ (agents.length
			? CARD.border + ROWS_PAD_Y * 2 + agents.reduce((sum, agent) => sum + agentRowHeight(agent, width), 0) + (agents.length - 1) * AGENTS_GAP + cardFooterHeight(buildButtons(view, width).height)
			: 0);
}

/** A row's icon and words, with what follows them where `rowLayout` put it. */
function Row({ icon, words, layout, part }: { icon: ReactNode; words: string; layout: ReturnType<typeof rowLayout>; part: (name: Part["name"]) => ReactNode }) {
	const draw = (parts: Part[]) => parts.map(({ name }) => <span key={name} className={cn("flex shrink-0", name !== "pill" && "ml-auto")}>{part(name)}</span>);
	return (
		<span className="flex min-w-0 flex-1 flex-col justify-center">
			{[layout.beside, ...layout.under].map((parts, index) => (
				<span key={index} className="flex min-w-0 items-center" style={{ blockSize: layout.heights[index], gap: ROW_GAP }}>
					{index === 0 && (
						<>
							{icon}
							<span className="min-w-0"><WrappedText>{words}</WrappedText></span>
						</>
					)}
					{draw(parts)}
				</span>
			))}
		</span>
	);
}

/** The plan's pull request: its state, number and title, then its checks or conflicts. */
function PullRow({ pull, width }: { pull: Pull; width: number }) {
	const layout = pullLayout(pull, width);
	const [Check, tone, label] = checkSummary(pull.checks) ?? [];
	return (
		<a
			href={pull.url}
			target="_blank"
			rel="noopener noreferrer"
			title={pull.url}
			aria-label={pullName(pull)}
			className="flex min-w-0 rounded-md -outline-offset-2 hover:bg-muted"
			style={{ blockSize: layout.height, paddingInline: ROW_PAD_X }}
		>
			<Row
				icon={<PullIcon state={pull.state} />}
				words={pullWords(pull)}
				layout={layout}
				part={(name) =>
					name === "pill"
						? <StatePill tone="muted">{pull.state === "draft" ? "Draft" : "Closed"}</StatePill>
						: (
							<span className={cn("flex items-center gap-1.5 text-xs/4", pull.conflicts ? "text-destructive" : "text-muted-foreground")}>
								{!pull.conflicts && Check && <Check className={cn("size-3.5 shrink-0", tone)} aria-hidden />}
								{pull.conflicts ? CONFLICTS : label}
							</span>
						)}
			/>
		</a>
	);
}

/** The plan's newest Neuve review: how many units need a person, and its batch on the desk. */
function ReviewRow({ review, width }: { review: Review; width: number }) {
	const actions = useReviewActions();
	const { desk } = review;
	const required = review.phase === "finished" && !!review.humanRequired;
	const [Icon, tone] = reviewIcon(review.phase, required);
	const layout = reviewLayout(review, width);
	return (
		<div className={cn("flex min-w-0", required && "font-medium text-person")} style={{ blockSize: layout.height, paddingInline: ROW_PAD_X }}>
			<Row
				icon={<Icon className={cn("size-4 shrink-0", tone)} aria-hidden />}
				words={reviewWords(review)}
				layout={layout}
				part={(name) =>
					name === "pill" ? <StatePill tone="muted">{NEWER_COMMITS}</StatePill> : desk && (
						<a
							href={desk}
							onClick={(event: MouseEvent) => {
								// Modified clicks keep the browser's own handling, such as a new window.
								if (!actions || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
								event.preventDefault();
								actions.open(desk);
							}}
							className="flex h-6 items-center rounded-sm text-xs font-normal text-foreground underline-offset-2 -outline-offset-2 hover:underline touch:h-touch"
						>
							{OPEN_DESK}
						</a>
					)}
			/>
		</div>
	);
}

/** The agents one approved plan started, what each is doing, and the controls over all of them. */
export function BuildCard({ view, width, fold }: { view: BuildCardView; width: number; fold: Fold }) {
	let actions = use(BuildActionsContext);
	let review = useReviewActions();
	let [stopping, setStopping] = useLocalAtom(() => false);
	let [merging, setMerging] = useLocalAtom(() => false);
	let allowed = !!actions?.mayStop;
	let meta = metaHeight(view, width, fold.open);
	let size = fold.open ? undefined : "sm" as const;
	let controls = {
		stop: (
			<Button
				key="stop"
				variant="ghost"
				unavailable={allowed ? null : NOT_ALLOWED_TO_STOP}
				disabled={stopping}
				focusableWhenDisabled
				onClick={() => {
					if (!actions) return;
					setStopping(true);
					void actions.stop(view.build).finally(() => setStopping(false));
				}}
			>
				Stop all
			</Button>
		),
		open: (
			<Button
				key="open"
				size={size}
				variant="outline"
				onClick={() => actions?.open(waiting(view)?.chat)}
			>
				{OPEN_LOG.label}
			</Button>
		),
		desk: <ReviewAction key="desk" size={size} action={{ kind: "link", label: OPEN_DESK, path: view.review?.desk ?? null, primary: true }} actions={review} />,
		merge: (
			<Button
				key="merge"
				size={size}
				unavailable={allowed ? null : NOT_ALLOWED_TO_MERGE}
				disabled={merging}
				focusableWhenDisabled
				onClick={() => {
					if (!actions) return;
					setMerging(true);
					// Merge stays pending until the build records the merge; a refusal offers it again.
					void actions.merge(view.build).catch(() => setMerging(false));
				}}
			>
				{merging ? "Merging" : MERGE.label}
			</Button>
		),
	};
	return (
		<FoldingCard
			label="Build"
			fold={fold}
			width={width}
			height={buildCardHeight(view, width, fold.open)}
			icon={buildIcon(view)}
			head={buildHead(view, fold.open)}
			pin={({ name }) => controls[name]}
			meta={meta
				? {
					height: meta,
					content: (
						<p
							className={cn("text-xs/4", !wraps(view) && "truncate", view.tone === "error" ? "text-destructive" : "text-muted-foreground")}
							title={wraps(view) ? undefined : view.meta}
						>
							<bdi>{wraps(view) ? <WrappedText>{view.meta!}</WrappedText> : view.meta}</bdi>
						</p>
					),
				}
				: undefined}
		>
			{(view.pull || view.review) && (
				<RequestCardBody bare style={{ paddingInline: ROWS_PAD_X, paddingBlock: ROWS_PAD_Y }}>
					{view.pull && <PullRow pull={view.pull} width={width} />}
					{view.review && <ReviewRow review={view.review} width={width} />}
				</RequestCardBody>
			)}
			{view.agents.length > 0 && (
				<>
					<RequestCardBody bare style={{ paddingInline: ROWS_PAD_X, paddingBlock: ROWS_PAD_Y }}>
						<ul className="flex flex-col" style={{ rowGap: AGENTS_GAP }}>
							{view.agents.map((agent) => (
								<AgentRow key={agent.chat ?? agent.name} agent={agent} width={width} onOpen={() => actions?.open(agent.chat)} />
							))}
						</ul>
					</RequestCardBody>
					<RequestCardFooter>
						<ButtonRows>
							{buildButtons(view, width).rows.map((row) => row.map(({ name }) => controls[name]))}
						</ButtonRows>
					</RequestCardFooter>
				</>
			)}
		</FoldingCard>
	);
}
