import { createContext, type MouseEvent, use } from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import { IconFork } from "../../icons";
import { controlHeight } from "../../lib/control-height";
import type { BuildCardView } from "../../types";
import { Spinner } from "../../ui/spinner";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { AgentLine } from "../agents/agents";
import { checkSummary } from "../checks/checks";
import { needPerson, PULL_ICONS } from "../session-details/session-details";

import { buttonRows, ButtonRows, CARD, CARD_HEAD, cardFooterHeight, cardInner, cardWidth, RequestCard, RequestCardBody, RequestCardFooter, RequestCardHead, StatePill, textHeight, textWidth, WrappedText } from "./card";
import { LaneGlyph, REVIEW_LANE_COLORS, useReviewActions } from "./review";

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

const ROWS_PAD_Y = 6;

/** The height of one row: the pull request, the review or an agent. */
function rowHeight() {
	return controlHeight(36);
}

type Review = NonNullable<BuildCardView["review"]>;

const ROW_GAP = 8;
const NEWER_COMMITS = "Newer commits";
const OPEN_DESK = "Open review desk";

function reviewWords({ phase, humanRequired = 0 }: Review) {
	return phase === "finished" ? needPerson(humanRequired) : `Neuve review ${phase}`;
}

/** How many rows the review takes: what follows its words goes under them where it doesn't fit beside them, each part on its own where they don't fit beside each other. */
function reviewRows(review: Review, width: number) {
	const rest = [
		...(review.stale ? [textWidth(NEWER_COMMITS, 12, 500) + CARD.pillPadX * 2] : []),
		...(review.phase === "finished" && review.desk ? [textWidth(OPEN_DESK, 13)] : []),
	];
	const fits = (...parts: number[]) =>
		parts.reduce((sum, part) => sum + ROW_GAP + part, CARD.icon) <= cardInner(width);
	if (!rest.length || fits(textWidth(reviewWords(review), 13, 500), ...rest)) return 1;
	return fits(...rest) ? 2 : 1 + rest.length;
}

/** The plan's rows over its agents: its pull request, then its newest Neuve review. */
function planRows({ pull, review }: BuildCardView, width: number) {
	return (pull ? 1 : 0) + (review ? reviewRows(review, width) : 0);
}

/** The controls over the build's agents at a given width. */
function buildButtons({ stoppable, mergeable }: BuildCardView, width: number) {
	return buttonRows([
		...(stoppable ? [{ name: "stop" as const, label: "Stop all" }] : []),
		{ name: "open" as const, label: "Open work log" },
		...(mergeable ? [{ name: "merge" as const, label: "Merge" }] : []),
	], cardInner(width));
}

const wraps = (view: BuildCardView) => view.wrap || view.tone === "error";

/**
 * The card's height at a given width: its head when it has one, the plan's rows, a line per agent
 * and held start, and its footer once it has agents. A second line that wraps is measured with the
 * timeline's own text measurer; any other is one truncated line.
 */
export function buildCardHeight(view: BuildCardView, width: number) {
	let head = 0;
	if (view.title !== undefined) {
		const inner = cardInner(width) - CARD.icon - CARD.iconGap;
		const meta = view.meta === undefined
			? 0
			: wraps(view)
			? textHeight(view.meta, 12, CARD.metaLine, inner)
			: CARD.metaLine;
		head = CARD_HEAD - CARD.border * 2 - CARD.metaLine + meta;
	}
	const plan = planRows(view, width);
	const rows = (plan ? (head ? CARD.border : 0) + ROWS_PAD_Y * 2 + plan * rowHeight() : 0)
		+ (view.agents.length
			? (head || plan ? CARD.border : 0) + ROWS_PAD_Y * 2 + view.agents.length * rowHeight() + cardFooterHeight(buildButtons(view, width).height)
			: 0);
	return CARD.border * 2 + head + rows;
}

/** The plan's pull request on one line: its state and number, then its checks or conflicts. */
function PullRow({ pull }: { pull: NonNullable<BuildCardView["pull"]> }) {
	const [Icon, color] = PULL_ICONS[pull.state];
	const live = pull.state === "open" || pull.state === "draft";
	const checks = live ? checkSummary(pull.checks) : undefined;
	const [Check, tone, label] = checks ?? [];
	return (
		<a
			href={pull.url}
			target="_blank"
			rel="noopener noreferrer"
			title={pull.url}
			aria-label={`Pull request #${pull.number}, ${pull.state}`}
			className="-mx-1 flex min-w-0 items-center gap-2 rounded-md px-1 -outline-offset-2 hover:bg-muted"
			style={{ blockSize: rowHeight() }}
		>
			<Icon className={cn("size-4 shrink-0", color)} aria-hidden />
			<span className="shrink-0 tabular-nums">#{pull.number}</span>
			<span className="ml-auto flex shrink-0 items-center gap-1.5 text-muted-foreground">
				{live && pull.conflicts
					? <span className="text-destructive">Conflicts with its base</span>
					: Check && (
						<>
							<Check className={cn("size-3.5 shrink-0", tone)} aria-hidden />
							<span>{label}</span>
						</>
					)}
			</span>
		</a>
	);
}

/** The plan's newest Neuve review: how many units need a person, and its batch on the desk. */
function ReviewRow({ review, width }: { review: Review; width: number }) {
	const actions = useReviewActions();
	const finished = review.phase === "finished";
	const required = finished && !!review.humanRequired;
	const desk = review.desk;
	const rows = reviewRows(review, width);
	const rest = [
		review.stale && <StatePill key="newer" tone="muted">{NEWER_COMMITS}</StatePill>,
		finished && desk && (
			<a
				key="desk"
				href={desk}
				onClick={(event: MouseEvent) => {
					// Modified clicks keep the browser's own handling, such as a new window.
					if (!actions || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
					event.preventDefault();
					actions.open(desk);
				}}
				className="ml-auto flex shrink-0 items-center self-stretch rounded-sm text-muted-foreground underline-offset-2 -outline-offset-2 hover:text-foreground hover:underline"
			>
				{OPEN_DESK}
			</a>
		),
	].filter(Boolean);
	const row = { blockSize: rowHeight(), gap: ROW_GAP };
	return (
		<>
			<div className="flex min-w-0 items-center" style={row}>
				{finished
					? (
						<span className="grid size-4 shrink-0 place-items-center">
							<LaneGlyph shape={required ? "required" : "agentic"} />
						</span>
					)
					: <Spinner className="size-4 text-muted-foreground" />}
				<span className={cn("min-w-0 truncate", required && "font-medium text-person")}>{reviewWords(review)}</span>
				{rows === 1 && rest}
			</div>
			{(rows === 1 ? [] : rows === 2 ? [rest] : rest).map((line, index) => (
				<div key={index} className="flex min-w-0 items-center" style={{ ...row, paddingInlineStart: CARD.icon + ROW_GAP }}>{line}</div>
			))}
		</>
	);
}

/** The agents one approved plan started, what each is doing, and the controls over all of them. */
export function BuildCard({ view, width }: { view: BuildCardView; width: number }) {
	let actions = use(BuildActionsContext);
	let [stopping, setStopping] = useLocalAtom(() => false);
	let [merging, setMerging] = useLocalAtom(() => false);
	let allowed = !!actions?.mayStop;
	let plan = !!view.pull || !!view.review;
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
				variant="outline"
				onClick={() => actions?.open(view.agents.find((agent) => agent.state === "waiting")?.chat)}
			>
				Open work log
			</Button>
		),
		merge: (
			<Button
				key="merge"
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
				{merging ? "Merging" : "Merge"}
			</Button>
		),
	};
	return (
		<RequestCard
			aria-label="Build"
			className={REVIEW_LANE_COLORS}
			counted={{ width: cardWidth(width), height: buildCardHeight(view, width) }}
		>
			{view.title !== undefined && (
				<RequestCardHead
					icon={IconFork}
					title={<span className="min-w-0 truncate">{view.title}</span>}
					meta={view.meta === undefined ? undefined : <bdi>{wraps(view) ? <WrappedText>{view.meta}</WrappedText> : view.meta}</bdi>}
					metaProps={{
						className: cn(!wraps(view) && "truncate", view.tone === "error" && "text-destructive"),
						...(wraps(view) ? {} : { title: view.meta }),
					}}
				/>
			)}
			{plan && (
				<RequestCardBody
					bare
					className={view.title === undefined ? "border-t-0" : undefined}
					style={{ paddingInline: CARD.padX, paddingBlock: ROWS_PAD_Y }}
				>
					{view.pull && <PullRow pull={view.pull} />}
					{view.review && <ReviewRow review={view.review} width={width} />}
				</RequestCardBody>
			)}
			{view.agents.length > 0 && (
				<>
					<RequestCardBody
						bare
						className={view.title === undefined && !plan ? "border-t-0" : undefined}
						style={{ paddingInline: CARD.padX, paddingBlock: ROWS_PAD_Y }}
					>
						<ul>
							{view.agents.map((agent) => (
								<li
									key={agent.chat ?? agent.name}
									className="flex min-w-0 items-center gap-2"
									style={{ blockSize: rowHeight() }}
								>
									<AgentLine agent={agent} />
								</li>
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
		</RequestCard>
	);
}
