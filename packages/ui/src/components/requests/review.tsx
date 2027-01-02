import { createContext, type MouseEvent, use } from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import { IconCircleCheck, IconCircleDashed, IconCircleDot, IconCircleStop, IconCircleX } from "../../icons";
import type { ReviewCardView } from "../../types";
import { buttonVariants } from "../../lib/button-variants";
import { cn } from "../../lib/utils";
import { Spinner } from "../../ui/spinner";
import { Button } from "../../ui/button";

import { buttonRows, ButtonRows, CARD, cardFooterHeight, cardInner, RequestCardBody, RequestCardFooter, textHeight, textWidth, WrappedText } from "./card";
import { type CardHead, cardHead, type CardIcon, type Fold, FoldingCard } from "./folding-card";

type Review = Extract<ReviewCardView, { kind: "review" }>;

/** What the card's links and buttons do; the app provides them around the timeline. */
export type ReviewActions = {
	/** Opens an app-relative review route in the Review tab. */
	open: (path: string) => void;
	/** Asks the agent, as the person, for a new review of the same source. */
	again: (review: string, label: string) => Promise<void>;
	/** Whether this person may ask the agent; asking is refused otherwise. */
	mayAsk: boolean;
};

const ReviewActionsContext = createContext<ReviewActions | null>(null);
export const ReviewActionsProvider = ReviewActionsContext.Provider;
export function useReviewActions() {
	return use(ReviewActionsContext);
}

// The timeline places every block before it mounts, so the card's height is worked out here from
// its content and width alone. Each line has a fixed box; the few lines that wrap are measured with
// the timeline's own text measurer and given exactly that height.

/** The widest the card is drawn. */
const MAX_WIDTH = 600;
const LINE = 16;
const TEXT_GAP = 8;
const JUDGMENT_LINE = 22;
const JUDGMENT_GAP = 12;
const STAGE_BAR = 3;
const STAGE_GAP = 6;
const LANE_BAR = 6;
const LANE_GAP = 8;
const LANE_ROW_GAP = 4;
const LANE_COLUMN_GAP = 12;
/** A lane's square and count, with the gaps between them and its name. */
const LANE_MARKS = 8 + 6 * 2;
const SPINNER = 14;
const SPINNER_GAP = 8;
const FOOT_GAP = 12;
/** What the footer's note keeps beside the buttons, which take rows of their own first. */
const NOTE_KEEP = 72;

const TITLE = "Neuve review";
const NO_APPROVAL = "Completing a review does not approve the change.";
const NOTHING_NEEDED = "Nothing needs your judgment";
const OPEN_DESK = "Open review desk";
const NO_SUBSTITUTE = "No chat review replaces a Neuve review.";
export const NOT_ALLOWED = "Only people who may ask this channel's agent can request a review";

type Action =
	& { label: string; primary?: boolean; quiet?: boolean }
	& ({ kind: "link"; path: string | null } | { kind: "again"; review: string; source: string });

/** A part of the open card, under a line of its own. */
type Section =
	| { kind: "stages"; stages: string[]; done: number; live?: number; halt?: number }
	| { kind: "judgment"; finished: Review["finished"] & {}; rows: number[] }
	| { kind: "text"; busy?: boolean; lines: { text: string; strong?: boolean; height: number }[] };

type Footer = {
	status?: string;
	busy?: boolean;
	/** The actions in order, split into rows that each fit beside the status. */
	rows: Action[][];
	/** The width its rows take, and the space between them and the status. */
	width: number;
	gap: number;
	height: number;
};

type Plan = {
	width: number;
	icon: CardIcon;
	head: CardHead<Action>;
	meta: string;
	mono?: boolean;
	/** The line under the title says why there is no review. */
	refused?: boolean;
	sections: Section[];
	footer?: Footer;
	/** What a screen reader hears when the card changes. */
	announce: string;
	height: number;
};

const plural = (count: number, one: string, many = `${one}s`) =>
	`${count} ${count === 1 ? one : many}`;

function short(head: string) {
	return head.slice(0, 7);
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The base as people name it: the name the review tools put in the label, else a short commit. */
function base(card: Review) {
	let named = `${card.range.branch} against `;
	let name = card.source !== "pull_request" && card.label.startsWith(named)
		? card.label.slice(named.length)
		: "";
	name ||= card.range.base;
	return OID.test(name) ? short(name) : name;
}

/** The branch, the range and its commit count, which truncate as one line. */
function range(card: Review) {
	let name = card.source === "pull_request" ? card.label : card.range.branch;
	return `${name} · ${base(card)}..${short(card.range.head)} · ${plural(card.range.commits, "commit")}`;
}

/** The height of each of the legend's two rows, whose names wrap in their column. */
function laneRows({ byReviewLane }: Review["finished"] & {}, inner: number) {
	let column = (inner - LANE_COLUMN_GAP) / 2 - LANE_MARKS;
	let heights = LANES.map(({ key, label }) => textHeight(label, 12, LINE, column - textWidth(String(byReviewLane[key]), 12, 500)));
	return [Math.max(heights[0]!, heights[1]!), Math.max(heights[2]!, heights[3]!)];
}

function sectionHeight(section: Section) {
	switch (section.kind) {
		case "stages":
			return STAGE_BAR + STAGE_GAP + LINE;
		case "judgment":
			return JUDGMENT_LINE + JUDGMENT_GAP
				+ LANE_BAR + LANE_GAP + section.rows[0]! + LANE_ROW_GAP + section.rows[1]!
				+ JUDGMENT_GAP + LINE;
		case "text":
			return section.lines.reduce((sum, line) => sum + line.height, (section.lines.length - 1) * TEXT_GAP);
	}
}

/** The note at the start and the buttons at the end, on one row. */
function footer(inner: number, actions: Action[], status?: string, busy?: boolean): Footer | undefined {
	if (!actions.length && !status) return;
	let widest = buttonRows(actions, 0).width;
	let { rows, width, height } = buttonRows(actions, status ? Math.max(widest, inner - FOOT_GAP - NOTE_KEEP) : inner);
	let word = status ? Math.max(...status.split(" ").map((each) => textWidth(each, 12))) + CARD.slack : 0;
	// The space gives way before the note's longest word breaks.
	let gap = Math.max(0, Math.min(FOOT_GAP, inner - width - word));
	let beside = (actions.length ? width + gap : 0) + (busy ? SPINNER + SPINNER_GAP : 0);
	let note = status ? textHeight(status, 12, LINE, inner - beside) : 0;
	return { status, busy, rows, width, gap, height: cardFooterHeight(Math.max(note, height)) };
}

function stages(card: Review, done: number, { live, halt }: { live?: number; halt?: number } = {}): Section[] {
	return card.stages.length ? [{ kind: "stages", stages: card.stages, done, live, halt }] : [];
}

/** Whether the review waits on a person, or they on it: anything but one that finished with nothing left to decide and no newer commits. */
export function reviewNeedsPerson(view: ReviewCardView) {
	return view.kind !== "review" || view.phase !== "finished" || !!view.finished?.needJudgment || !!view.newCommits;
}

/** The one button a folded card of a finished review keeps: what it waits on, else the way into it. */
function foldedPin(view: Review, actions: Action[]): Action[] {
	let again = actions.find((action) => action.kind === "again");
	let desk = actions.find((action) => action.label === OPEN_DESK);
	if (again) return [again];
	return desk ? [{ ...desk, quiet: !view.finished?.needJudgment }] : [];
}

const judgment = (count: number) => `${count} need your judgment`;

const MUTED = "text-muted-foreground";
/** A review's icon: what it is doing, or how it ended and whether its units wait on a person. */
export function reviewIcon(phase: Review["phase"] | "asked" | "refused", needsPerson = false): CardIcon {
	switch (phase) {
		case "refused":
			return [IconCircleX, "text-destructive"];
		case "stopped":
			return [IconCircleStop, "text-destructive"];
		case "asked":
		case "running":
			return [Spinner, MUTED];
		case "queued":
		case "connection_lost":
			return [IconCircleDashed, MUTED];
		case "finished":
			return needsPerson ? [IconCircleDot, "text-(--nv-req)"] : [IconCircleCheck, MUTED];
	}
}

/** The card's content and exact size at a given width, open or folded to its head. */
export function reviewCardPlan(view: ReviewCardView, available: number, open: boolean): Plan {
	let width = Math.min(available, MAX_WIDTH);
	let inner = cardInner(width);
	let line = (text: string, strong = false, beside = 0) => ({ text, strong, height: textHeight(text, 12, LINE, inner - beside, strong ? 600 : 400) });
	let plan: Omit<Plan, "width" | "icon" | "height" | "head"> & Pick<CardHead<Action>, "pill" | "words"> & { pins?: Action[] };

	if (view.kind === "asked") {
		plan = {
			words: [{ text: "Starting" }],
			meta: view.label,
			sections: [{ kind: "text", busy: true, lines: [line("Pinning the range and checking it can be reviewed", false, SPINNER + SPINNER_GAP)] }],
			announce: "Starting a Neuve review",
		};
	} else if (view.kind === "refused") {
		plan = {
			words: [{ text: view.title, tone: "destructive" }],
			meta: "Neuve review didn’t start",
			refused: true,
			sections: [{ kind: "text", lines: [line(view.detail), line(view.fix, true)] }],
			footer: footer(inner, [], NO_SUBSTITUTE),
			announce: `Neuve review didn’t start: ${view.title}. ${view.fix}`,
		};
	} else {
		let card = view;
		let { stage, finished } = card;
		let of = stage?.of || card.stages.length;
		let at = stage && `Stage ${stage.done + 1} of ${of}`;
		let recovered = card.recovered
			? "Recovered after a restart: the same request continues."
			: undefined;
		let review = { meta: range(card), mono: true };
		switch (card.phase) {
			case "queued":
				plan = {
					...review,
					words: [{ text: "Queued" }],
					sections: stages(card, 0),
					footer: footer(inner, [], recovered ?? "Waiting for Neuve to start it."),
					announce: "Neuve review queued",
				};
				break;
			case "running":
				plan = {
					...review,
					words: [{ text: stage ? `${at}: ${stage.name}` : "Running" }],
					sections: stages(card, stage?.done ?? 0, { live: stage?.done ?? 0 }),
					footer: footer(inner, [], recovered),
					announce: stage
						? `Neuve review, stage ${stage.done + 1} of ${of}: ${stage.name}`
						: "Neuve review running",
				};
				break;
			case "finished": {
				// With newer commits, the new review is the primary. Only the chat that requested a review
				// can ask its agent for the same one again.
				let again = !!card.newCommits && card.chat === undefined;
				let actions: Action[] = [
					...(card.links
						? [
							{ kind: "link" as const, label: "Open batch overview", path: card.links.batch, primary: !again },
							{ kind: "link" as const, label: OPEN_DESK, path: card.links.desk },
						]
						: []),
					...(again
						? [{ kind: "again" as const, label: "Request a new review", review: card.review, source: card.label, primary: true }]
						: []),
				];
				let said = !finished ? "Finished" : finished.needJudgment ? judgment(finished.needJudgment) : NOTHING_NEEDED;
				plan = {
					...review,
					pill: card.newCommits ? { label: "Newer commits", tone: "muted" } : undefined,
					words: open
						? undefined
						: [finished?.needJudgment ? { text: said, tone: "person" } : { text: finished ? `Finished · ${said[0]!.toLowerCase()}${said.slice(1)}` : said }],
					sections: [
						...stages(card, card.stages.length),
						...(finished ? [{ kind: "judgment" as const, finished, rows: laneRows(finished, inner) }] : []),
						...(card.newCommits
							? [{
								kind: "text" as const,
								lines: [line(`This review covers ${short(card.range.head)}; the branch is now at ${short(card.newCommits.head)}.`)],
							}]
							: []),
					],
					footer: footer(inner, actions, NO_APPROVAL),
					pins: foldedPin(card, actions),
					announce: `Neuve review finished. ${said}. ${NO_APPROVAL}`,
				};
				break;
			}
			case "stopped": {
				let label = stage ? `Stopped during ${stage.name.toLowerCase()}` : "Stopped";
				plan = {
					...review,
					words: [{ text: label }],
					sections: [
						...stages(card, stage?.done ?? 0, { halt: stage?.done }),
						...(card.stopped ? [{ kind: "text" as const, lines: [line(card.stopped.reason)] }] : []),
					],
					footer: footer(
						inner,
						card.links
							? [{ kind: "link", label: "Open the cycle", path: card.links.batch }]
							: [],
					),
					announce: `Neuve review. ${label}. ${card.stopped?.reason ?? ""}`.trim(),
				};
				break;
			}
			case "connection_lost":
				plan = {
					...review,
					words: [{ text: at ?? "Queued" }],
					sections: stages(card, stage?.done ?? 0),
					footer: footer(inner, [], "Reconnecting to Neuve; last known state shown", true),
					announce: "Connection to Neuve lost; reconnecting",
				};
				break;
		}
	}

	let { pill, words, pins = [], ...rest } = plan;
	let icon = view.kind === "review" ? reviewIcon(view.phase, !!view.finished?.needJudgment) : reviewIcon(view.kind);
	let head: CardHead<Action> = { title: TITLE, pill, words, pins: open ? [] : pins };
	let height = CARD.border * 2 + cardHead(head, width, open ? CARD.metaLine : 0).height;
	if (open) {
		height += plan.sections.reduce((sum, section) => sum + CARD.border + CARD.bodyPadY * 2 + sectionHeight(section), 0)
			+ (plan.footer?.height ?? 0);
	}
	return { ...rest, width, icon, head, height };
}

/** Neuve's review lane colours, for anything that draws a lane. */
export const REVIEW_LANE_COLORS =
	"[--review-req:var(--nv-req)] [--review-sug:var(--nv-sug)] [--review-agt:var(--nv-agt)] [--review-sta:var(--nv-sta)] [--review-live:light-dark(#b8860b,var(--nv-sug))]";

const LANES = [
	{ key: "humanRequired", label: "Human-required", color: "var(--review-req)" },
	{ key: "humanSuggested", label: "Human-suggested", color: "var(--review-sug)" },
	{ key: "agentic", label: "Agentic", color: "var(--review-agt)" },
	{ key: "static", label: "Static automation", color: "var(--review-sta)" },
] as const;

/** Whether units wait on a person, by shape as well as colour. */
export function LaneGlyph({ shape }: { shape: "required" | "agentic" }) {
	return (
		<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="shrink-0">
			{shape === "required"
				? <path d="M5 .8 9.2 5 5 9.2 .8 5z" fill="var(--review-req)" />
				: <circle cx="5" cy="5" r="3.9" fill="none" stroke="var(--review-agt)" strokeWidth="1.6" />}
		</svg>
	);
}

function Stages({ item }: { item: Extract<Section, { kind: "stages" }> }) {
	return (
		<ol
			aria-label="Review stages"
			className="grid gap-1"
			style={{
				// The stage it is at, or stopped at, keeps its whole name; the others give way.
				gridTemplateColumns: item.stages.map((_, index) =>
					index === item.live || index === item.halt ? "minmax(max-content, 1fr)" : "minmax(0, 1fr)"
				).join(" "),
			}}
		>
			{item.stages.map((name, index) => {
				let done = index < item.done;
				let live = index === item.live;
				let halt = index === item.halt;
				return (
					<li
						key={`${index}:${name}`}
						aria-current={live ? "step" : undefined}
						className="flex min-w-0 flex-col"
						style={{ gap: STAGE_GAP }}
					>
						<span
							className={cn(
								"rounded-xs",
								done
									? "bg-foreground"
									: live
									? "bg-(--review-live) motion-safe:animate-pulse"
									: halt
									? "bg-destructive"
									: "bg-border",
							)}
							style={{ blockSize: STAGE_BAR }}
						/>
						<span className={cn("truncate text-xs/4", !done && !live && !halt && "text-muted-foreground")}>
							{name}
							<span className="sr-only">
								{done ? ", done" : live ? ", in progress" : halt ? ", stopped here" : ""}
							</span>
						</span>
					</li>
				);
			})}
		</ol>
	);
}

function Judgment({ item: { finished, rows } }: { item: Extract<Section, { kind: "judgment" }> }) {
	let { needJudgment, complete, gaps, undecoded, units, byReviewLane } = finished;
	return (
		<>
			<p className={cn("flex items-center gap-2 text-sm/5.5 font-medium", needJudgment > 0 && "text-person")}>
				{needJudgment > 0 && <span aria-hidden className="size-2 shrink-0 rotate-45 bg-(--review-req)" />}
				{needJudgment ? judgment(needJudgment) : NOTHING_NEEDED}
			</p>
			<div aria-hidden="true" className="flex gap-0.5" style={{ blockSize: LANE_BAR, marginBlockStart: JUDGMENT_GAP }}>
				{LANES.map((lane) =>
					byReviewLane[lane.key] > 0 && (
						<span key={lane.key} className="rounded-full" style={{ flex: byReviewLane[lane.key], background: lane.color }} />
					)
				)}
			</div>
			<dl
				aria-label={`${plural(units, "review unit")} by review lane`}
				className="grid grid-cols-2 text-xs/4"
				style={{
					gridTemplateRows: rows.map((row) => `${row}px`).join(" "),
					rowGap: LANE_ROW_GAP,
					columnGap: LANE_COLUMN_GAP,
					marginBlockStart: LANE_GAP,
				}}
			>
				{LANES.map((lane) => (
					<div key={lane.key} className="flex min-w-0 items-center gap-1.5">
						<span aria-hidden className="size-2 shrink-0 rounded-xs" style={{ background: lane.color }} />
						<dt className="min-w-0 text-muted-foreground"><WrappedText>{lane.label}</WrappedText></dt>
						<dd className="shrink-0 font-medium tabular-nums">{byReviewLane[lane.key]}</dd>
					</div>
				))}
			</dl>
			<p className="truncate text-xs/4 text-muted-foreground" style={{ marginBlockStart: JUDGMENT_GAP }}>
				{[
					complete ? "Complete" : "Incomplete",
					gaps || !complete ? plural(gaps, "gap") : "no gaps",
					...(!complete && undecoded ? [`${undecoded} undecoded`] : []),
				].join(" · ")}
			</p>
		</>
	);
}

function Body({ item }: { item: Section }) {
	switch (item.kind) {
		case "stages":
			return <Stages item={item} />;
		case "judgment":
			return <Judgment item={item} />;
		case "text":
			return (
				<div className="flex text-xs/4" style={{ gap: SPINNER_GAP }}>
					{item.busy && <Spinner className="mt-px text-muted-foreground" />}
					<div className="flex min-w-0 flex-col" style={{ gap: TEXT_GAP }}>
						{item.lines.map(({ text, strong, height }) => (
							<p key={text} className={strong ? "font-semibold" : "text-muted-foreground"} style={{ blockSize: height }}>
								<WrappedText>{text}</WrappedText>
							</p>
						))}
					</div>
				</div>
			);
	}
}

/** One of a review's links or its request for a new review, as a button. */
export function ReviewAction({ action, actions, size }: { action: Action; actions: ReviewActions | null; size?: "sm" }) {
	let [asking, setAsking] = useLocalAtom(() => false);
	let variant = action.primary ? ("default" as const) : action.quiet ? ("ghost" as const) : ("outline" as const);
	if (action.kind === "link") {
		let path = action.path;
		// Only a Review tab entry route becomes a link; anything else stays plain text.
		if (path === null) {
			return (
				<span
					className={cn("inline-flex items-center px-2 text-xs text-muted-foreground touch:h-touch", size ? "h-6" : "h-7")}
					title="This review link isn't a review route"
				>
					{action.label}
				</span>
			);
		}
		return (
			<a
				href={path}
				onClick={(event: MouseEvent) => {
					// Modified clicks keep the browser's own handling, such as a new window.
					if (!actions || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
					event.preventDefault();
					actions.open(path);
				}}
				className={buttonVariants({ variant, size })}
			>
				{action.label}
			</a>
		);
	}
	let allowed = !!actions?.mayAsk;
	return (
		<Button
			size={size}
			variant={variant}
			unavailable={allowed ? null : NOT_ALLOWED}
			disabled={asking}
			focusableWhenDisabled
			onClick={() => {
				if (!actions) return;
				setAsking(true);
				// The app reports a failure; the button is ready again either way.
				void actions.again(action.review, action.source).finally(() => setAsking(false));
			}}
		>
			{asking ? "Asking…" : action.label}
		</Button>
	);
}

function FooterView({ footer }: { footer: Footer }) {
	let actions = useReviewActions();
	return (
		<RequestCardFooter className="items-center" style={{ blockSize: footer.height, gap: footer.gap }}>
			{footer.status && (
				<p className="flex min-w-0 flex-1 text-xs/4 text-muted-foreground" style={{ gap: SPINNER_GAP }}>
					{footer.busy && <Spinner className="mt-px" />}
					<span className="min-w-0"><WrappedText>{footer.status}</WrappedText></span>
				</p>
			)}
			{footer.rows.length > 0 && (
				<div className="ml-auto flex shrink-0" style={{ inlineSize: footer.width }}>
					<ButtonRows>
						{footer.rows.map((row) => row.map((action) => <ReviewAction key={action.label} action={action} actions={actions} />))}
					</ButtonRows>
				</div>
			)}
		</RequestCardFooter>
	);
}

/**
 * A Neuve review's request card or refusal card, in the shared request card shell. It draws at
 * exactly the height `reviewCardPlan` reports for the same width.
 */
export function ReviewCard({ view, width, fold }: { view: ReviewCardView; width: number; fold: Fold }) {
	let actions = useReviewActions();
	let plan = reviewCardPlan(view, width, fold.open);
	return (
		<FoldingCard
			label={view.kind === "refused" ? "Neuve review refusal" : "Neuve review"}
			className={REVIEW_LANE_COLORS}
			fold={fold}
			width={plan.width}
			height={plan.height}
			icon={plan.icon}
			head={plan.head}
			pin={(action) => <ReviewAction key={action.label} size="sm" action={action} actions={actions} />}
			announce={plan.announce}
			meta={fold.open
				? {
					height: CARD.metaLine,
					content: (
						<p
							className={cn("truncate text-xs/4", plan.refused ? "text-destructive" : "text-muted-foreground", plan.mono && "font-mono")}
							title={plan.mono ? plan.meta : undefined}
						>
							{plan.meta}
						</p>
					),
				}
				: undefined}
		>
			{plan.sections.map((section, index) => <RequestCardBody key={index}><Body item={section} /></RequestCardBody>)}
			{plan.footer && <FooterView footer={plan.footer} />}
		</FoldingCard>
	);
}
