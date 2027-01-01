import {
	type ComponentPropsWithRef,
	type ComponentType,
	type CSSProperties,
	type FocusEvent,
	Fragment,
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	type Ref,
	useCallback,
	useEffect,
	useEffectEvent,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import { atom, useAtom } from "jotai";
import { useLocalAtom } from "../../hooks/use-local-atom";
import type { AgentRole, Event, Note } from "../../types";
import { AGENT_STATE_ICONS, RoleAvatar } from "../agents/agents";

import { AceAvatar } from "../ace-avatar/ace-avatar";
import { type Mention, ToolProvider } from "../blocks";
import { SMALL_FONT, SMALL_LINE_HEIGHT } from "../blocks/constants";
import { ROW_GAP, ROW_PAD_X, rowHeight } from "../blocks/tool-layout";
import {
	MessageToolbar,
	type MessageToolbarAction,
	type MessageToolbarProps,
} from "../message-toolbar/message-toolbar";
import { NeuveMark } from "../neuve-mark/neuve-mark";
import { Reactions } from "../reactions/reactions";
import { WrappedText } from "../requests/card";
import {
	ScrollView,
	type ScrollViewHandle,
	type ScrollViewRange,
} from "../scroll-view/scroll-view";
import { TurnSummary } from "../turn-summary/turn-summary";
import type { Block } from "../../lib/block";
import { iconFor } from "../../lib/tool-icon";
import { agentColor, agentLabel } from "../../lib/agent";
import { reviewPath, useReviewOpen } from "../../lib/review-link";
import { recordTime } from "../../lib/time";
import { isStep } from "../../lib/tool-summary";
import { controlHeight, touchScreen } from "../../lib/control-height";
import { cn } from "../../lib/utils";
import {
	type AgentTurn,
	compile,
	type Group,
	type Log,
	type Missed,
	missed,
	type TimelineItem,
	type ToolNode,
	turnKey,
	type WorkingItem,
} from "../../lib/timeline";

import {
	AVATAR,
	AVATAR_GAP,
	AVATAR_NUDGE,
	BUBBLE_GAP,
	BUBBLE_PAD_X,
	BUBBLE_PAD_Y,
	BYLINE_GAP,
	BYLINE_HEIGHT,
	BYLINE_PAD,
	creditLines,
	CONTENT_GAP,
	DAY_HEIGHT,
	GAP,
	GROUP_INDENT,
	groupHead,
	HEADER_GAP,
	isGroup,
	itemHeight,
	LANE,
	LINE,
	LOG_BORDER,
	LOG_PAD_END,
	LOG_PAD_Y,
	LOG_TIME_LINE,
	logDay,
	logHeight,
	logInset,
	logTime,
	logTimeWidth,
	logWidth,
	logWordsWidth,
	measureRow,
	PAD,
	REACTION_GAP,
	STAMP,
	STEP_GAP,
	summaryId,
	TAIL,
	toolGroupKey,
	toolGroupOpen,
	TURN_GAP,
	useBlockMap,
	WORK_BODY_PAD,
	WORK_BORDER,
	WORK_HEAD_GAP,
	WORK_HEAD_PAD_X,
	WORK_HEAD_PAD_Y,
	WORK_RECAP_GAP,
	workHead,
	workHeadHeight,
	workHeadWidth,
	workWidth,
} from "./layout";
import { foldsAtom } from "./card-fold";
import { useChatKeys } from "./use-chat-keys";
import {
	IconChevronRightMicro,
	IconCircleX,
	IconCommit,
	IconInfo,
	IconPlay,
	IconX,
} from "../../icons";
import { Button } from "../../ui/button";
import { Spinner } from "../../ui/spinner";

import "./timeline.css";

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const dateFmt = new Intl.DateTimeFormat(undefined, {
	weekday: "short",
	month: "short",
	day: "numeric",
});
const dateYearFmt = new Intl.DateTimeFormat(undefined, {
	weekday: "short",
	month: "short",
	day: "numeric",
	year: "numeric",
});
/** A day in a log, beside the times. */
const logDayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const introDateFmt = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	year: "numeric",
});
let ids = new WeakMap<Block, string>();
let seq = 0;
/** How far the floating toolbar overlaps the top edge of the message bubble. */
const OVERLAP = 10;
/** The space a message's buttons have around them in their bar. */
const TOOLBAR_FRAME = 4;
/** Sticky top offset for long Ace turns — matches the avatar's `sticky top-3`. */
const STICKY_TOP = 12;
const VIEWPORT_PAD = 8;
/** Horizontal protrusion of the toolbar beyond the bubble's outer edge. */
const OFFSET = 14;
const WORKING_ROLLUP_MS = 180;
const CODE_OUTSET = BUBBLE_PAD_X - BUBBLE_PAD_Y;

type Style = CSSProperties & { "--code-outset"?: string };

/** Format a day-divider label using Intl.RelativeTimeFormat, falling back to an absolute date past a week. */
function dayLabel(ts: number): string {
	let day = new Date(ts * 1000);
	let now = new Date();
	let today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	let diff = Math.round((today - day.getTime()) / 86400000);
	if (diff < 7) {
		let rel = rtf.format(-diff, "day");
		return rel[0]!.toUpperCase() + rel.slice(1);
	}
	if (day.getFullYear() === now.getFullYear()) return dateFmt.format(day);
	return dateYearFmt.format(day);
}

type TimelineIntro = {
	name: string;
	createdAt: number;
	owner?: string;
};

type TimelineVisibility = {
	pinned: boolean;
	messages: string[];
};

type EventRow = Extract<TimelineItem, { kind: "event" }>["row"];
type EventIcon = typeof IconCommit;

function introLabel(intro: TimelineIntro): string {
	let name = intro.name.trim();
	let title = name ? name.startsWith("#") ? name : `#${name}` : "This";
	let date = introDateFmt.format(new Date(intro.createdAt * 1000));
	return `${title} channel was created on ${date}${intro.owner ? ` by ${intro.owner}` : ""}`;
}

// -- Rendering --

/** Render a list of blocks at a given width. */
function BlockList({ blocks, width }: { blocks: Block[]; width: number }) {
	return <>{blocks.map(b => <Fragment key={key(b)}>{b.render(width)}</Fragment>)}</>;
}

function key(block: Block) {
	if (block.key) return block.key;
	let id = ids.get(block);
	if (!id) {
		id = String(++seq);
		ids.set(block, id);
	}
	return id;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

function FloatingToolbar(
	{
		align,
		actions,
		canEdit,
		mine,
		onAction,
		onOpenChange,
		sticky,
		within,
		width,
		tall,
	}: {
		align: "left" | "right";
		actions?: MessageToolbarProps["actions"];
		canEdit: boolean;
		mine: boolean;
		onAction: (action: MessageToolbarAction) => void;
		onOpenChange?: (open: boolean) => void;
		sticky?: boolean;
		/** Whether it stays over its message, as nothing above that one leaves it room. */
		within?: boolean;
		width: number;
		/** The height of the message it is for. */
		tall: number;
	},
) {
	let frame = useRef<HTMLDivElement | null>(null);
	let bar = useRef<HTMLDivElement | null>(null);
	let [shift, setShift] = useLocalAtom(() => 0);

	// Positioning-only: this measures viewport/lane bounds to clamp the floating toolbar
	// horizontally. It does not contribute to row height — the toolbar is absolute/sticky
	// with `pointer-events-none`, fully outside the measured timeline layout.
	useLayoutEffect(() => {
		let root = frame.current;
		let toolbar = bar.current;
		if (!root || !toolbar) return;

		let viewport = root.closest<HTMLElement>("[data-slot='scroll-view']");
		let lane = root.closest<HTMLElement>("[data-message-lane]");

		let update = () => {
			let vp = viewport?.getBoundingClientRect();
			let lb = lane?.getBoundingClientRect();
			let rect = root.getBoundingClientRect();
			let size = toolbar.getBoundingClientRect().width;
			let left = align === "right" ? rect.right - size : rect.left;
			let min = Math.max((vp?.left ?? 0) + VIEWPORT_PAD, lb?.left ?? 0);
			let end = Math.min(
				(vp?.right ?? window.innerWidth) - VIEWPORT_PAD,
				lb?.right ?? window.innerWidth,
			);
			let max = Math.max(min, end - size);
			let next = Math.round(clamp(left, min, max) - left);
			setShift(prev => prev === next ? prev : next);
		};

		update();
		let observer = new ResizeObserver(update);
		observer.observe(root);
		observer.observe(toolbar);
		window.addEventListener("resize", update);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", update);
		};
	}, [align, sticky, width]);

	let right = align === "right";
	let height = TOOLBAR_FRAME + controlHeight(24);
	// A finger's bar is too tall to fit above its message, where the row would cut it off, and would hide a
	// short message it lay over. So it goes over the end of a reply, or in the space kept beside a message,
	// raised where the message is lower than it so that it ends with the row.
	let finger = within || !!touchScreen()?.matches;
	let rise = finger ? Math.min(0, tall + CONTENT_GAP - height) : 0;
	let transform = [
		shift ? `translateX(${shift}px)` : "",
		sticky && !finger ? `translateY(calc(-100% + ${OVERLAP}px))` : "",
	].filter(Boolean).join(" ") || undefined;

	return (
		<div
			ref={frame}
			data-message-toolbar
			className={cn(
				"z-20 flex pointer-events-none",
				sticky ? "sticky" : "absolute",
				right ? "right-0 justify-end" : "left-0 justify-start",
			)}
			style={{
				inlineSize: width,
				[right ? "insetInlineEnd" : "insetInlineStart"]: !finger ? -OFFSET : sticky ? 0 : -height - 2,
				...(sticky
					? {
						blockSize: height,
						marginBlockStart: rise,
						marginBlockEnd: -height - rise,
						top: finger ? STICKY_TOP : STICKY_TOP + height - OVERLAP,
					}
					: finger
					? { top: rise }
					: { bottom: `calc(100% - ${OVERLAP}px)` }),
			}}
		>
			<MessageToolbar
				ref={bar}
				align={align}
				actions={actions}
				canEdit={canEdit}
				mine={mine}
				onAction={onAction}
				onOpenChange={onOpenChange}
				style={transform ? { transform } : undefined}
			/>
		</div>
	);
}

function Chevron({ open }: { open: boolean }) {
	return (
		<IconChevronRightMicro
			className={cn(
				"size-3 shrink-0 transition-[rotate] duration-200 ease-out motion-reduce:transition-none",
				open && "rotate-90",
			)}
		/>
	);
}

function AgentWorkingItemView(
	{
		item,
		blocks,
		width,
		open,
		onToggle,
		live,
		index,
	}: {
		item: WorkingItem;
		blocks: Map<string, Block[]>;
		width: number;
		open: boolean;
		onToggle: (id: string) => void;
		live: boolean;
		index: number;
	},
) {
	let b = blocks.get(item.id) || [];
	let className = cn("flex min-w-0 flex-col", live && "timeline-stream-in");
	let animationDelay = live ? `${Math.min(index, 4) * 45}ms` : undefined;
	if (!isGroup(item)) {
		let text = item.type === "text";
		return (
			<div
				className={className}
				style={{ gap: text ? CONTENT_GAP : STEP_GAP, paddingInline: text ? ROW_PAD_X : 0, animationDelay }}
			>
				<BlockList blocks={b} width={text ? width - ROW_PAD_X * 2 : width} />
			</div>
		);
	}

	let first = item.tools[0];
	let icon = first?.agent?.kind === "subagent" || first?.name === "task"
		? "subagent"
		: first?.name || "tool";
	let Icon = iconFor(/^view(file)?$/i.test(icon) ? "read" : icon);
	let panel = `${item.id}-tools`;
	let { font, running, below } = groupHead(item, width);
	let failed = item.log?.failed;
	return (
		<div className={className} style={{ gap: STEP_GAP, animationDelay }}>
			<button
				type="button"
				onClick={() => onToggle(item.id)}
				aria-expanded={open}
				aria-controls={panel}
				className="flex min-w-0 flex-col rounded-md text-left text-foreground transition-colors duration-150 hover:bg-muted"
				style={{ blockSize: rowHeight() + below, paddingInline: ROW_PAD_X, font }}
			>
				<span className="flex w-full items-center" style={{ blockSize: rowHeight(), gap: ROW_GAP }}>
					<Icon className="size-3.5 shrink-0" />
					<span className="min-w-0 truncate">{item.caption || item.summary}</span>
					<span className="flex-1 whitespace-nowrap text-muted-foreground" style={{ font: SMALL_FONT }}>{!below && item.caption && item.summary}</span>
					{running && <Spinner />}
					{!!failed && <IconCircleX className="size-3.5 shrink-0 text-destructive" aria-hidden />}
					{failed === 1 && <span className="sr-only">1 step failed</span>}
					<Chevron open={open} />
				</span>
				{below > 0 && (
					<span className="text-muted-foreground" style={{ font: SMALL_FONT, lineHeight: `${SMALL_LINE_HEIGHT}px`, marginInlineStart: GROUP_INDENT }}>
						{item.summary}
					</span>
				)}
			</button>
			{open && (
				<div
					id={panel}
					role="region"
					aria-label={item.caption || item.summary}
					className="timeline-tools-expand-in flex min-w-0 flex-col"
					style={{ gap: STEP_GAP, paddingInlineStart: GROUP_INDENT }}
				>
					<BlockList blocks={b} width={width - GROUP_INDENT} />
				</div>
			)}
		</div>
	);
}

function AgentWorkingContextView(
	{
		turn,
		blocks,
		content,
		open,
		expanded,
		settling,
		groupId,
		openGroups,
		onToggle,
		onToggleGroup,
	}: {
		turn: AgentTurn;
		blocks: Map<string, Block[]>;
		content: number;
		open: boolean;
		expanded: boolean;
		settling: boolean;
		groupId: string;
		openGroups: Set<string>;
		onToggle: (id: string) => void;
		onToggleGroup: (id: string) => void;
	},
) {
	let done = !!turn.final;
	let panel = `${groupId}-working`;
	let { recap, summary } = workHead(turn);
	let words = workHeadWidth(content);

	return (
		<div
			className={cn(
				"flex min-w-0 flex-col rounded-xl border border-edge bg-card text-foreground",
				done && open && (settling ? "timeline-working-context-closing" : "timeline-working-context-open"),
			)}
		>
			{done && (
				<button
					type="button"
					onClick={() => onToggle(groupId)}
					aria-expanded={expanded}
					aria-controls={panel}
					className={cn(
						"flex min-w-0 items-center justify-between rounded-[inherit] text-left transition-colors duration-150 hover:bg-muted",
						open && "rounded-b-none",
					)}
					style={{
						blockSize: workHeadHeight(turn, content),
						gap: WORK_HEAD_GAP,
						paddingInline: WORK_HEAD_PAD_X,
						paddingBlock: WORK_HEAD_PAD_Y,
					}}
				>
					<span className="flex min-w-0 flex-col" style={{ gap: WORK_RECAP_GAP }}>
						{recap?.render(words)}
						<span className={cn(recap && "text-muted-foreground")}>{summary.render(words)}</span>
					</span>
					<Chevron open={expanded} />
				</button>
			)}
			{open && (
				<div
					id={panel}
					role={done ? "region" : undefined}
					aria-label={done ? turn.recap || turn.summary : undefined}
					className={cn(
						"flex min-w-0 flex-col",
						done && "border-t border-border",
						done && (settling ? "timeline-working-rollup-out" : "timeline-working-rollup-in"),
					)}
					style={{ gap: CONTENT_GAP, padding: WORK_BODY_PAD, borderBlockStartWidth: done ? WORK_BORDER : 0 }}
				>
					{turn.working.map((item, index) => (
						<AgentWorkingItemView
							key={item.id}
							item={item}
							blocks={blocks}
							width={workWidth(content)}
							open={toolGroupOpen(item.id, openGroups, !done)}
							onToggle={id => onToggleGroup(toolGroupKey(id, !done))}
							live={!done}
							index={index}
						/>
					))}
				</div>
			)}
		</div>
	);
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Names up to three people, then how many more. */
function names(people: string[]): string {
	if (people.length <= 3) return people.join(", ");
	return `${people.slice(0, 2).join(", ")} and ${people.length - 2} others`;
}

type CatchUpProps = {
	missed: Missed;
	summary?: string;
	onShow: (index: number) => void;
	onDismiss: () => void;
};

/** What happened since the viewer last read the chat, over the top of the timeline. */
function CatchUp({ missed, summary, onShow, onDismiss }: CatchUpProps) {
	let { messages, people, mentions, runs } = missed;
	let parts = [
		messages && `${count(messages, "message")} from ${names(people)}`,
		runs.length && count(runs.length, "agent run"),
	].filter(Boolean);
	return (
		<div
			className="pointer-events-none absolute inset-x-0 top-0 z-10 pt-2"
			style={{ paddingInline: PAD }}
		>
			<section
				aria-label="While you were away"
				className="utils:max-width pointer-events-auto flex max-h-[min(24rem,60vh)] flex-col gap-2 rounded-xl bg-popover p-3 text-ui shadow-popover"
			>
				<header className="flex min-w-0 items-center gap-2">
					<div className="min-w-0 flex-1">
						<h2 className="text-sm/5.5 font-semibold">While you were away</h2>
						{parts.length > 0 && (
							<p className="text-xs/4.5 text-muted-foreground">{parts.join(", ")}</p>
						)}
					</div>
					<Button variant="outline" onClick={() => onShow(missed.index)}>Go to first unread</Button>
					<Button variant="ghost" size="icon" aria-label="Dismiss" onClick={onDismiss}>
						<IconX />
					</Button>
				</header>
				{summary && <p className="line-clamp-2 text-xs text-muted-foreground">{summary}</p>}
				<ul className="-mx-1.5 flex min-h-0 flex-col overflow-y-auto">
					{mentions.map((mention, i) => (
						<li key={`m${i}`}>
							<button
								type="button"
								onClick={() => onShow(mention.index)}
								className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left hover:bg-muted touch:min-h-touch"
							>
								<span className="min-w-0 truncate">
									<span className="font-medium">{mention.who}</span> mentioned you
									{mention.text && `: ${mention.text}`}
								</span>
							</button>
						</li>
					))}
					{runs.map((run, i) => {
						let adds = run.files.reduce((sum, file) => sum + (file.adds || 0), 0);
						let dels = run.files.reduce((sum, file) => sum + (file.dels || 0), 0);
						return (
							<li key={`r${i}`}>
								<button
									type="button"
									onClick={() => onShow(run.index)}
									className="flex min-h-7 w-full min-w-0 items-start gap-2 rounded-md px-1.5 py-1 text-left hover:bg-muted touch:min-h-touch"
								>
									<span className="flex min-w-0 flex-col">
										<span className="line-clamp-2">{codeSpans(run.text)}</span>
										{(run.files.length > 0 || run.pulls.length > 0) && (
											<span className="truncate text-xs text-muted-foreground">
												{[
													run.files.length
													&& `${count(run.files.length, "file")} changed${
														adds || dels ? ` +${adds} −${dels}` : ""
													}`,
													...run.pulls.map((pull) => `#${pull.number} ${pull.title}`),
												].filter(Boolean).join(", ")}
											</span>
										)}
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			</section>
		</div>
	);
}

/** Recaps are plain text, but models still wrap commands and paths in backticks. */
function codeSpans(text: string) {
	return text.split(/`([^`]+)`/).map((part, i) =>
		i % 2 ? <code key={i} className="font-mono">{part}</code> : part
	);
}

/** The icon of what a log's row says of an agent's work. */
const NOTE_ICONS: Record<Note, [ComponentType<{ className?: string }>, string?]> = {
	started: [IconPlay],
	landed: AGENT_STATE_ICONS.landed,
	failed: AGENT_STATE_ICONS.failed,
	stopped: [AGENT_STATE_ICONS.stopped[0]],
	info: [IconInfo],
};

/** What is written in a log's row, under the steps' names, beside its icon. */
function LogWords({ icon: Icon, tone, id, children }: { icon: ComponentType<{ className?: string }>; tone?: string; id?: string; children: ReactNode }) {
	return (
		<div className="flex items-start" style={{ gap: ROW_GAP, paddingInline: ROW_PAD_X, paddingBlock: logInset(LINE) }}>
			<span className="grid shrink-0 place-items-center" style={{ blockSize: LINE }} aria-hidden>
				<Icon className={cn("size-3.5", tone)} />
			</span>
			<div id={id} data-message-lane className="flex min-w-0 flex-1 flex-col" style={{ gap: CONTENT_GAP }}>{children}</div>
		</div>
	);
}

/** One row of a log: when it happened, with the day where that is another than the row before's, and what did. */
function LogRow({ timeline, index, width, words, children }: {
	timeline: TimelineItem[];
	index: number;
	width: number;
	/** The id of its words, for the keyboard to stop on them as one. */
	words?: string;
	children: ReactNode;
}) {
	let id = useId();
	let at = logTime(timeline[index]!) * 1000;
	let day = logDay(timeline, index);
	return (
		<div
			{...(words ? { "data-row": true, role: "article", "aria-labelledby": `${id} ${words}` } : { role: "group", "aria-labelledby": id })}
			className={cn("flex h-full items-start border-border -outline-offset-2", !index && "border-transparent")}
			style={{ borderBlockStartWidth: LOG_BORDER, paddingBlock: LOG_PAD_Y, paddingInlineEnd: LOG_PAD_END }}
		>
			<time
				id={id}
				dateTime={new Date(at).toISOString()}
				title={recordTime(at)}
				className="shrink-0 font-mono text-[12px] whitespace-nowrap"
				style={{ inlineSize: logTimeWidth(width), lineHeight: `${LOG_TIME_LINE}px`, paddingBlockStart: logInset(LOG_TIME_LINE), paddingInlineStart: PAD }}
			>
				{day && <span className="block">{logDayFmt.format(day)} </span>}
				{recordTime(at, at)}
			</time>
			<div className="min-w-0 flex-1">{children}</div>
		</div>
	);
}

type Place = { index: number; work?: { turn: string; live: boolean; step: ToolNode; group?: string } };

/** Where a message, card or step is, and for a step what folds it away. */
function find(items: TimelineItem[], id: string): Place | undefined {
	for (let index = 0; index < items.length; index++) {
		let item = items[index]!;
		if (item.kind === "event" && item.row.uid === id) return { index };
		if (item.kind === "step" && item.step.type === "tools") {
			let step = item.step.tools.find(tool => isStep(tool, id));
			if (step) return { index, work: { turn: item.step.id, live: item.live, step, group: isGroup(item.step) ? item.step.id : undefined } };
		}
		if (item.kind !== "group") continue;
		let { group, turn } = item;
		for (let part of turn?.working ?? []) {
			let step = part.type === "tools" ? part.tools.find(tool => isStep(tool, id)) : undefined;
			if (!step) continue;
			let work = { turn: turnKey(group, turn), live: !turn!.final, step, group: isGroup(part) ? part.id : undefined };
			return { index, work };
		}
		if (group.rows.some(row => row.uid === id)) return { index };
	}
}

/** A row's identity as older rows arrive above it: a group keeps its newest message when older ones join it. */
function rowKey(item: TimelineItem): string | undefined {
	return item.kind === "event" ? item.row.uid : item.kind === "step" ? item.step.id : item.kind === "group" ? item.group.rows.at(-1)?.uid : undefined;
}

function finalWorkingIds(items: TimelineItem[]): string[] {
	let ids: string[] = [];
	for (let item of items) {
		if (item.kind !== "group") continue;
		if (item.turn?.final && item.turn.working.length) ids.push(turnKey(item.group, item.turn));
	}
	return ids;
}

function EventBlockList({ blocks, width }: { blocks: Block[]; width: number }) {
	return (
		<div className="flex min-w-0 flex-col" style={{ gap: CONTENT_GAP }}>
			<RenderedBlocks blocks={blocks} width={width} />
		</div>
	);
}

function RenderedBlocks({ blocks, width }: { blocks: Block[]; width: number }) {
	return <>{blocks.map(b => <Fragment key={key(b)}>{b.render(width)}</Fragment>)}</>;
}

function EventGlyph({ row }: { row: EventRow }) {
	let Icon = eventIcon(row);

	return (
		<div
			className="grid shrink-0 place-items-center rounded-full border border-edge"
			style={{ inlineSize: AVATAR, blockSize: AVATAR, marginBlockStart: AVATAR_NUDGE }}
		>
			<Icon className="size-3.5" aria-hidden />
		</div>
	);
}

function eventIcon(row: EventRow): EventIcon {
	let chunk = row.chunks[0];

	switch (chunk?.kind) {
		case "review-card":
		case "review-told":
		case "plan-card":
		case "build-card":
		case "canvas-card":
			return NeuveMark;
		default:
			return IconCommit;
	}
}

/** Render a message group with sticky avatar and block-based content. */
type GroupProps = {
	group: Group;
	actions?: TimelineProps["actions"];
	turn?: AgentTurn;
	/** Whether it is a row of a log, which says nothing of whose it is. */
	log?: boolean;
	blocks: Map<string, Block[]>;
	width: number;
	loading: boolean;
	avatars?: Record<string, string>;
	roles?: Record<string, AgentRole>;
	currentUser?: Event.Viewer;
	alignment: "left" | "right";
	target?: string;
	editing?: string;
	unsent?: ReadonlyMap<string, Unsent>;
	editable?: ReadonlySet<string>;
	mentioned?: ReadonlySet<string>;
	openGroups: Set<string>;
	openWorking: Set<string>;
	settlingWorking: Set<string>;
	onToggleWorking: (id: string) => void;
	onToggleGroup: (id: string) => void;
	onRowEnter?: (uid: string) => void;
	onRowLeave?: () => void;
	onReact?: (uid: string, emoji: string) => void;
	onLink?: (href: string) => void;
	openSender?: TimelineProps["openSender"];
	onFileOpen?: (file: string) => void;
	onDiffFileOpen?: (file: string) => void;
	onReviewChanges?: () => void;
	hover?: string | null;
	onToolbarAction?: (uid: string, action: MessageToolbarAction) => void;
	onOpenChange?: (open: boolean) => void;
};

function frame(
	{
		group,
		turn,
		log,
		width,
		currentUser,
		alignment,
		avatars,
		roles,
		hover,
		openWorking,
		settlingWorking,
		openSender,
	}: GroupProps,
) {
	let content = log ? logWordsWidth(width) : width - PAD * 2 - AVATAR - AVATAR_GAP;
	let opened = turnKey(group, turn);
	let workingExpanded = !!turn && (!turn.final || openWorking.has(opened));
	let workingOpen = workingExpanded || settlingWorking.has(opened);
	let workingSettling = settlingWorking.has(opened);
	let label = group.role === "user"
		? group.display || String(group.sender || "User")
		: group.display || (group.run ? "Neuve" : "neuve");
	let name = label;
	let credit = group.credit;
	let under = creditLines(group, content);
	let open = group.role === "user" && group.sender != null
		? openSender?.(String(group.sender))
		: undefined;
	let hasByline = group.rows.length > 0;
	let own = !!currentUser && group.role === "user"
		&& (currentUser.own
			? currentUser.own.includes(String(group.sender))
			: group.sender === currentUser.id || group.display === currentUser.login);
	let mine = alignment === "right" && own;
	let src = group.display && avatars?.[group.display]
		|| (group.sender != null ? avatars?.[String(group.sender)] : undefined);
	let role = group.sender != null ? roles?.[String(group.sender)] : undefined;

	let uid = turn?.final?.uid || group.rows.at(-1)?.uid;
	let active =
		hover && (turn ? turn.final?.uid === hover : group.rows.some(row => row.uid === hover))
			? hover
			: null;
	let meta = active
		? group.rows.find(row => row.uid === active) ?? turn?.final
		: group.rows.at(-1) ?? turn?.final;
	// Unhovered, the byline speaks for every message in the group, so any edit marks it.
	let edited = active
		? meta?.edited
		: [...group.rows, turn?.final].reduce<number | undefined>(
			(at, row) => row?.edited && row.edited > (at ?? 0) ? row.edited : at,
			undefined,
		);
	let stamp = meta?.ts ?? group.ts;
	let date = recordTime(stamp * 1000, group.ts * 1000);
	let title = recordTime(stamp * 1000);
	let edit = edited && (active ? `edited ${recordTime(edited * 1000)}` : "edited");
	let editTitle = edited ? recordTime(edited * 1000) : undefined;
	let selection = meta?.agent;
	let agent = agentLabel(selection);
	let tone = agentColor(selection);
	return {
		content,
		opened,
		workingExpanded,
		workingOpen,
		workingSettling,
		label,
		name,
		credit,
		under,
		open,
		hasByline,
		own,
		mine,
		src,
		role,
		uid,
		active,
		date,
		title,
		edit,
		editTitle,
		agent,
		tone,
	};
}

/** Delivery state of an own message that the server has not acknowledged. */
type Unsent = "pending" | "failed";

type GroupState = ReturnType<typeof frame>;
type GroupRender = { props: GroupProps; state: GroupState };
type RowToolbar = (id: string, fit: number, tall: number, sticky?: boolean) => ReactNode;

function GroupView(props: GroupProps) {
	let { turn, onRowEnter, onRowLeave, editable, onToolbarAction, onOpenChange } = props;
	let state = frame(props);
	let { uid, active, own, mine } = state;
	// React reports no enter when what lay over a message was removed, so a move onto anything a message holds counts as one.
	let enter = uid && onRowEnter
		? ((e: MouseEvent<HTMLElement>) => {
			let target = e.target;
			let node = target instanceof Element
				? target.closest<HTMLElement>("[data-message-id]")
				: null;
			// Only an enter falls back to the last message: moves also come from between messages, and React passes on those over a tooltip or popup drawn elsewhere.
			let id = node?.dataset.messageId || (e.type === "mouseenter" ? uid : undefined);
			if (id) onRowEnter(id);
		})
		: undefined;
	let toolbar: RowToolbar = (id, fit, tall, sticky) => {
		if (active !== id) return false;
		let actions = typeof props.actions === "function" ? props.actions(id) : props.actions;
		let canEdit = own && !!editable?.has(id);
		// A message with nothing left to act on, such as a deleted one, gets no toolbar.
		let shared = (["react", "copy"] as const).every((key) => actions?.[key] === false);
		if (shared && !canEdit && !(own && actions?.delete !== false)) return false;
		return (
			<FloatingToolbar
				align={mine ? "left" : "right"}
				actions={actions}
				mine={own}
				canEdit={canEdit}
				sticky={sticky}
				within={props.log}
				width={fit}
				tall={tall}
				onAction={(action) => onToolbarAction?.(id, action)}
				onOpenChange={onOpenChange}
			/>
		);
	};

	let hovers = { "data-hover-message-id": uid, onMouseEnter: enter, onMouseOver: enter, onMouseLeave: onRowLeave };
	if (props.log) {
		return (
			<div {...hovers}>
				<LogWords icon={IconCommit}>
					<GroupTurn props={props} state={state} toolbar={toolbar} />
				</LogWords>
			</div>
		);
	}

	return (
		<div
			{...hovers}
			className={cn("flex h-full", mine && "flex-row-reverse")}
			style={{ gap: AVATAR_GAP, paddingInline: PAD }}
		>
			<GroupAvatar props={props} state={state} />

			<div data-message-lane className="flex-1 min-w-0 flex flex-col" style={{ gap: CONTENT_GAP }}>
				<GroupByline state={state} />

				{turn
					? <GroupTurn props={props} state={state} toolbar={toolbar} />
					: <GroupRows props={props} state={state} toolbar={toolbar} />}
			</div>
		</div>
	);
}

function GroupAvatar({ props, state }: GroupRender) {
	let { group, loading } = props;
	let { src, label, role } = state;
	return (
		<div className="shrink-0">
			{role
				? (
					<RoleAvatar
						role={role}
						size={AVATAR}
						className="sticky top-3"
						style={{ marginBlockStart: AVATAR_NUDGE }}
					/>
				)
				: group.role === "assistant"
				? (
					<div
						data-ring={(loading && !!src) || undefined}
						className={cn(
							"rounded-full sticky top-3",
							// A ring turns round the picture while Neuve works, and is whole and still under reduced motion.
							loading && src && "after:absolute after:-inset-[3px] after:rounded-full after:border-[1.5px] after:border-transparent after:border-t-accent after:border-r-accent after:animate-spin motion-reduce:after:animate-none motion-reduce:after:border-accent",
						)}
						style={{ inlineSize: AVATAR, blockSize: AVATAR, marginBlockStart: AVATAR_NUDGE }}
					>
						{src
							? (
								<img
									src={src}
									alt=""
									className="size-full rounded-full"
								/>
							)
							: <AceAvatar className="rounded-full" loading={loading} />}
					</div>
				)
				: src
				? (
					<span
						className="block rounded-full sticky top-3 overflow-hidden bg-black/5 dark:bg-white/[0.03]"
						style={{ inlineSize: AVATAR, blockSize: AVATAR, marginBlockStart: AVATAR_NUDGE }}
					>
						<img
							src={src}
							alt={label}
							className="size-full rounded-full object-cover"
						/>
						<span
							className="pointer-events-none absolute inset-0 rounded-full shadow-[inset_0_0_0_1px_rgb(0_0_0/0.22)]"
							aria-hidden
						/>
					</span>
				)
				: (
					<div
						data-slot="timeline-avatar-initials"
						aria-hidden
						className="grid place-items-center rounded-full sticky top-3 bg-muted text-xs font-medium text-muted-foreground select-none"
						style={{ inlineSize: AVATAR, blockSize: AVATAR, marginBlockStart: AVATAR_NUDGE }}
					>
						{initials(label)}
					</div>
				)}
		</div>
	);
}

/** Up to two initials for a sender without a photo; the byline beside it names them in full. */
function initials(name: string) {
	let parts = name.replace(/@.*$/, "").trim().split(/[\s._-]+/).filter(Boolean);
	let head = parts[0]?.[0] ?? "";
	let tail = parts.length > 1 ? parts[parts.length - 1]![0] : "";
	return (head + tail).toUpperCase() || "?";
}

function GroupByline({ state }: { state: GroupState }) {
	let { hasByline, mine, name, credit, under, open, agent, tone, title, date, edit, editTitle } = state;
	return (
		<>
			{hasByline && (
				<div
					className={cn(
						"flex min-w-0 items-baseline overflow-hidden text-xs/5 text-muted-foreground",
						mine && "flex-row-reverse justify-start text-right",
					)}
					style={{
						blockSize: BYLINE_HEIGHT,
						columnGap: BYLINE_GAP,
						marginBlockEnd: (under ? 0 : HEADER_GAP) - CONTENT_GAP,
						paddingInlineStart: mine ? 0 : BYLINE_PAD,
						paddingInlineEnd: mine ? BYLINE_PAD : 0,
					}}
				>
					{open
						? (
							<button
								type="button"
								className="min-w-0 truncate text-ui font-semibold text-foreground hover:underline"
								title={name}
								onClick={open}
							>
								{name}
							</button>
						)
						: (
							<bdi className="min-w-0 truncate text-ui font-semibold text-foreground" title={name}>
								{name}
							</bdi>
						)}
					{credit && !under && <bdi className="shrink-0">{credit}</bdi>}
					{agent && (
						<span
							className="min-w-0 truncate font-medium"
							style={{ color: tone }}
							title={agent}
						>
							{agent}
						</span>
					)}
					<span className="shrink-0" title={title}>
						{date}
					</span>
					{edit && <span className="shrink-0" title={editTitle}>{edit}</span>}
				</div>
			)}
			{credit && under > 0 && (
				<bdi
					className={cn("text-[12px]/[20px] text-muted-foreground", mine && "text-right")}
					style={{ blockSize: BYLINE_HEIGHT * under, marginBlockEnd: HEADER_GAP - CONTENT_GAP, paddingInline: BYLINE_PAD }}
				>
					<WrappedText>{credit}</WrappedText>
				</bdi>
			)}
		</>
	);
}

function GroupTurn({ props, state, toolbar }: GroupRender & { toolbar: RowToolbar }) {
	let {
		turn,
		blocks,
		target,
		openGroups,
		onToggleWorking,
		onToggleGroup,
		currentUser,
		onReact,
		onOpenChange,
		onFileOpen,
		onDiffFileOpen,
		onLink,
		onReviewChanges,
	} = props;
	let { content, name, opened, workingOpen, workingExpanded, workingSettling } = state;
	let ids = useId();
	let [padX, padY] = props.log ? [0, 0] : [BUBBLE_PAD_X, BUBBLE_PAD_Y];
	if (!turn) return null;
	return (
		<div className="relative">
			<div className="flex flex-col" style={{ gap: TURN_GAP }}>
				{turn.working.length > 0 && (
					<AgentWorkingContextView
						turn={turn}
						blocks={blocks}
						content={content}
						open={workingOpen}
						expanded={workingExpanded}
						settling={workingSettling}
						groupId={opened}
						openGroups={openGroups}
						onToggle={onToggleWorking}
						onToggleGroup={onToggleGroup}
					/>
				)}

				{turn.final && (
					<div
						data-message-id={turn.final.uid}
						data-row
						role="article"
						aria-label={`${name}, ${recordTime(turn.final.ts * 1000, props.group.ts * 1000)}`}
						aria-describedby={ids}
						className="relative rounded-2xl"
					>
						{toolbar(
							turn.final.uid,
							content,
							measureRow(blocks.get(turn.final.uid) || [], content - padX * 2).height + padY * 2,
							true,
						)}
						<div className="flex flex-col" style={{ gap: REACTION_GAP }}>
							<div
								id={ids}
								className={cn(!props.log && "rounded-2xl bg-muted", target === turn.final.uid && "outline-2 outline-ring")}
								style={{
									"--code-outset": props.log ? undefined : `${CODE_OUTSET}px`,
									padding: `${padY}px ${padX}px`,
								} as Style}
							>
								<BlockList
									blocks={blocks.get(turn.final.uid) || []}
									width={content - padX * 2}
								/>
							</div>
							{turn.final.reactions && turn.final.reactions.length > 0 && (
								<Reactions
									reactions={turn.final.reactions}
									width={content}
									currentUser={currentUser}
									onReact={onReact && ((emoji) => onReact(turn.final!.uid, emoji))}
									onOpenChange={onOpenChange}
								/>
							)}
						</div>
					</div>
				)}

				{(turn.artifacts.length > 0 || turn.files.length > 0) && (
					<TurnSummary
						id={opened}
						artifacts={turn.artifacts}
						files={turn.files}
						artifactsExpanded={openGroups.has(summaryId(opened, "artifacts"))}
						filesExpanded={openGroups.has(summaryId(opened, "files"))}
						onToggleArtifacts={() => onToggleGroup(summaryId(opened, "artifacts"))}
						onToggleFiles={() => onToggleGroup(summaryId(opened, "files"))}
						onFileOpen={onFileOpen}
						onEditedFileOpen={onDiffFileOpen}
						onLink={onLink}
						onReviewChanges={onReviewChanges}
					/>
				)}
			</div>
		</div>
	);
}

function GroupRows({ props, state, toolbar }: GroupRender & { toolbar: RowToolbar }) {
	let {
		group,
		blocks,
		editing,
		unsent,
		mentioned,
		target,
		currentUser,
		onReact,
		onOpenChange,
	} = props;
	let { content, mine, name } = state;
	let ids = useId();

	let isUser = group.role === "user";
	let isBubble = isUser || group.role === "assistant";
	let inner = isBubble ? content - STAMP - BUBBLE_PAD_X * 2 : content;
	let minutes = group.rows.map(row => recordTime(row.ts * 1000, group.ts * 1000));
	let entries = group.rows.map((row, i) => {
		let b = blocks.get(row.uid) || [];
		let time = minutes[i]!;
		return {
			b,
			// The byline shows the last message's time, so earlier ones show theirs where it changes.
			stamp: isBubble && time !== minutes[i - 1] && time !== minutes.at(-1)
				? { time, title: recordTime(row.ts * 1000) }
				: undefined,
			agent: row.agent,
			// An unbreakable token wider than the lane must not widen the bubble past it.
			fit: isBubble ? Math.min(measureRow(b, inner).fit, inner) : inner,
			reactions: row.reactions,
			uid: row.uid,
		};
	});
	let broke = (j: number) => {
		let p = entries[j - 1];
		let e = entries[j];
		let n = entries[j + 1];
		return !!(p && n && e && e.fit < p.fit && e.fit < n.fit);
	};
	return (
		<div
			className={cn("flex flex-col", mine && "items-end")}
			style={{ gap: isUser ? BUBBLE_GAP : CONTENT_GAP }}
		>
			{entries.map(({ b, stamp, agent, fit, reactions, uid }, i) => {
				let prev = entries[i - 1];
				let next = entries[i + 1];
				let last = i === entries.length - 1;
				let self = broke(i);
				let above = broke(i - 1);
				let below = broke(i + 1);
				let hasReact = !!reactions?.length;
				let prevHasReact = !!prev?.reactions?.length;
				let edit = editing === uid;
				let state = unsent?.get(uid);
				let wide = isBubble ? fit + BUBBLE_PAD_X * 2 : fit;
				// Beside the message, in the space its time would have.
				let word = edit ? "Editing" : state === "failed" ? "Not sent" : state && "Sending";
				let label = agentLabel(agent);
				return (
					<div
						key={uid}
						data-message-id={uid}
						data-row
						role="article"
						aria-label={`${name}, ${minutes[i]}`}
						aria-describedby={`${ids}-${uid}`}
						className={cn("relative flex flex-col rounded-2xl", mine && "items-end")}
						style={{
							gap: REACTION_GAP,
							inlineSize: isBubble ? wide : undefined,
							maxInlineSize: isBubble ? "100%" : undefined,
						}}
					>
						{toolbar(uid, wide, measureRow(b, inner).height + (isBubble ? BUBBLE_PAD_Y * 2 : 0))}
						<div
							id={`${ids}-${uid}`}
							className={cn(
								"relative rounded-2xl",
								edit && "outline-2 outline-foreground",
								state === "failed" && "outline-1 outline-destructive",
								target === uid && "outline-2 outline-ring",
								prev && !prevHasReact && (mine ? "rounded-tr-none" : "rounded-tl-none"),
								prev && !self && !above && fit <= prev.fit && !prevHasReact
									&& (mine ? "rounded-tl-none" : "rounded-tr-none"),
								next && !hasReact && (mine ? "rounded-br-none" : "rounded-bl-none"),
								next && !self && !below && fit <= next.fit && !hasReact
									&& (mine ? "rounded-bl-none" : "rounded-br-none"),
								last && (mine ? "rounded-br-sm" : "rounded-bl-sm"),
							)}
							style={{
								"--code-outset": isBubble ? `${CODE_OUTSET}px` : undefined,
								background: isBubble ? mentioned?.has(uid) ? "var(--nv-own)" : "var(--muted)" : "transparent",
								padding: isBubble ? `${BUBBLE_PAD_Y}px ${BUBBLE_PAD_X}px` : 0,
								inlineSize: isBubble ? wide : undefined,
								maxInlineSize: isBubble ? "100%" : undefined,
							} as Style}
						>
							{label && <span className="sr-only">Sent to {label}</span>}
							<BlockList blocks={b} width={fit} />
							{(word || stamp) && (
								<span
									className={cn(
										"absolute bottom-1 whitespace-nowrap text-xs",
										mine ? "right-full mr-1.5" : "left-full ml-1.5",
										state === "failed" ? "text-destructive" : "text-muted-foreground",
									)}
									title={stamp?.title}
								>
									{word || stamp?.time}
								</span>
							)}
						</div>
						{reactions && reactions.length > 0 && (
							<Reactions
								reactions={reactions}
								width={content}
								align={mine ? "right" : "left"}
								currentUser={currentUser}
								onReact={onReact && ((emoji) => onReact(uid, emoji))}
								onOpenChange={onOpenChange}
							/>
						)}
					</div>
				);
			})}
		</div>
	);
}

// -- Component --

type TimelineProps =
	& Omit<ComponentPropsWithRef<"div">, "children" | "onCopy" | "onScrollEnd" | "ref">
	& {
		/** Chronological event stream to render. */
		events: Event[];
		/** Hide message actions when the caller only supports reading the timeline. */
		toolbar?: boolean;
		/** Available actions, optionally resolved for each message; omitted entries retain existing behavior. */
		actions?: MessageToolbarProps["actions"] | ((uid: string) => MessageToolbarProps["actions"]);
		/** Optional channel metadata shown on the first day divider. */
		intro?: TimelineIntro;
		/** Whether the agent is actively working — controls intent row visibility. */
		working?: boolean;
		/** The sender value of the agent that works, whose picture stands here before its first words. */
		agent?: string;
		/** Avatar URLs keyed by sender value (e.g. `"terkelg"`, `"ace:bot"`); an agent's replaces Ace's own. */
		avatars?: Record<string, string>;
		/** Roles keyed by sender value; an agent with one is drawn under its role's avatar. */
		roles?: Record<string, AgentRole>;
		/** Login-based mention profiles used when rendering message text. */
		mentions?: Mention[];
		/**
		 * The current user. `own` matches verified current/historical author IDs exclusively.
		 * Legacy callers can match `id` or `login`. Controls toolbar edit/delete visibility and the highlighted state on
		 * reaction chips. `id` is optional but recommended — without it, "is this my message"
		 * falls back to comparing against `login`.
		 */
		currentUser?: Event.Viewer;
		/** Where own user messages render in the timeline. Defaults to `"left"`. */
		alignment?: "left" | "right";
		/** Message UID currently loaded into the composer for editing. */
		editing?: string;
		/** Own messages that have not reached the server yet, or were rejected. */
		unsent?: ReadonlyMap<string, Unsent>;
		/** Message UIDs whose toolbar should expose Edit. */
		editable?: ReadonlySet<string>;
		/** Called when the user picks an emoji from the toolbar's emoji picker. */
		onReact?: (uid: string, emoji: string) => void;
		/**
		 * What to bring into view, outline and give the keyboard, once: a message's UID, a step's id, or
		 * the id of a permission request about a step. A step is opened with the work around it. One not
		 * loaded yet is shown once it is, unless this is cleared first.
		 */
		target?: string;
		/**
		 * The first message the viewer hasn't seen, which a New divider sits above. A card over the
		 * top of the timeline sums up what followed, so the timeline's parent must be positioned.
		 */
		unread?: string;
		/** The channel's summary, which leads that card. */
		summary?: string;
		/** Whether what came since `unread` is summed up over the timeline until dismissed. Defaults to `true`. */
		catchUp?: boolean;
		/** Draws a log instead: when each thing the agent did happened, and `all` it wrote or its `steps` alone. */
		log?: Log;
		/** Messages that mention the viewer, which are highlighted. */
		mentioned?: ReadonlySet<string>;
		/** Called when the user clicks a rendered message link, with its href as the message wrote it and that message. */
		onLink?: (href: string, uid?: string) => void;
		/** How to open a sender whose name links somewhere, such as the channel that sent it. */
		openSender?: (sender: string) => (() => void) | undefined;
		/** Called when the user clicks the reserved Plan reference. */
		onPlanOpen?: () => void;
		/** Called when the user clicks a generated artifact file. */
		onFileOpen?: (file: string) => void;
		/** Called when the user clicks an edited file in the turn summary. */
		onDiffFileOpen?: (file: string) => void;
		/** Called when the user clicks the edited-files review action. */
		onReviewChanges?: () => void;
		/** Called when the user clicks the toolbar's copy button. */
		onCopy?: (uid: string) => void;
		/** Called when the user clicks the toolbar's edit button (only fires for own messages). */
		onEdit?: (uid: string) => void;
		/** Called when the user clicks the toolbar's delete button (only fires for own messages). */
		onDelete?: (uid: string) => void;
		/** Called with the visible row range whenever it changes; row 0 is the oldest. */
		onRangeChange?: (range: ScrollViewRange) => void;
		/** Called when the viewport-visible message IDs or bottom-pinned state changes. */
		onVisibilityChange?: (visibility: TimelineVisibility) => void;
		/** Imperative scroll handle (forwarded from the underlying ScrollView). */
		ref?: Ref<ScrollViewHandle>;
	};

/** The message `node` is in, or the last one of the group it is in. */
function messageAt(node: Element | undefined) {
	let at = node?.closest<HTMLElement>("[data-message-id], [data-hover-message-id]");
	return at?.dataset.messageId || at?.dataset.hoverMessageId;
}

/**
 * Virtualized chat timeline. Takes a stream of events, compiles them into
 * message groups and system rows, then renders each with pixel-precise heights
 * via the Block protocol so the scroll container never has to read the DOM.
 */
function useTimeline(
	{
		events,
		toolbar = true,
		actions,
		intro,
		working = false,
		agent,
		avatars,
		roles,
		mentions,
		currentUser,
		alignment = "left",
		editing,
		unsent,
		mentioned,
		editable,
		onReact,
		target,
		unread,
		catchUp = true,
		log,
		summary,
		onLink,
		openSender,
		onPlanOpen,
		onFileOpen,
		onDiffFileOpen,
		onReviewChanges,
		onCopy,
		onEdit,
		onDelete,
		onRangeChange,
		onVisibilityChange,
		ref,
		onClickCapture,
		onPointerEnter,
		onPointerMove,
		onBlur,
		className,
		style,
		...props
	}: TimelineProps,
) {
	let openReview = useReviewOpen();
	let [expanded, setExpanded] = useLocalAtom(() => new Set<string>());
	let [expandedResults, setExpandedResults] = useLocalAtom(() => new Set<string>());
	let [folds, setFolds] = useAtom(foldsAtom);
	let [openGroups, setOpenGroups] = useLocalAtom(() => new Set<string>());
	let [openWorking, setOpenWorking] = useLocalAtom(() => new Set<string>());
	let [settlingWorking, setSettlingWorking] = useLocalAtom(() => new Set<string>());
	// Not useLocalAtom: its synchronous render on scroll start would return a pinned view to its end.
	let [hover, setHover] = useAtom(useMemo(() => atom<string | null>(null), []));
	let held = useRef(false);
	let [range, setRange] = useLocalAtom<ScrollViewRange | null>(() => null);
	let scroll = useRef<ScrollViewHandle | null>(null);
	let timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	let rollup = useRef(new Set<ReturnType<typeof setTimeout>>());
	let seenFinalWorking = useRef<Set<string> | null>(null);
	let point = useRef<{ x: number; y: number } | null>(null);
	let suppress = useRef(false);
	let pressed = useRef<Element | null>(null);
	let timeline = useMemo(
		() => compile(events, working, unread, agent, log),
		[events, working, unread, agent, log],
	);
	let [caughtUp, setCaughtUp] = useLocalAtom(() => !catchUp);
	let away = useMemo(
		() => caughtUp ? undefined : missed(timeline, mentioned),
		[caughtUp, timeline, mentioned],
	);
	let show = (index: number) => {
		scroll.current?.scrollTo(index);
		setCaughtUp(true);
	};
	let finalWorkingKey = useMemo(() => finalWorkingIds(timeline).join("\0"), [timeline]);
	let visibleWorking = useMemo(() => {
		let next = new Set(openWorking);
		for (let id of settlingWorking) next.add(id);
		return next;
	}, [openWorking, settlingWorking]);
	let toggle = (id: string) => {
		let closing = expanded.has(id);

		if (closing) {
			setExpanded(prev => {
				let next = new Set(prev);
				next.delete(id);
				return next;
			});
			setExpandedResults(prev => {
				if (!prev.has(id)) return prev;
				let next = new Set(prev);
				next.delete(id);
				return next;
			});
			return;
		}

		setExpanded(prev => {
			let next = new Set(prev);
			next.add(id);
			return next;
		});
	};
	let toggleResult = (id: string) => {
		setExpandedResults(prev => {
			let next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};
	let foldCard = (key: string, open: boolean) => {
		scroll.current?.stay();
		setFolds(prev => new Map(prev).set(key, open));
	};
	let toggleGroup = (id: string) => {
		setOpenGroups(prev => {
			let next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};
	let scheduleWorkingSettle = useCallback((ids: string[]) => {
		// Each rollup timer removes itself on completion; the unmount cleanup
		// below cancels every remaining handle in rollup.current.
		let timer = setTimeout(() => {
			rollup.current.delete(timer);
			setSettlingWorking(prev => {
				let next = new Set(prev);
				for (let id of ids) next.delete(id);
				return next;
			});
		}, WORKING_ROLLUP_MS);
		rollup.current.add(timer);
	}, []);
	let toggleWorking = (id: string) => {
		let closing = openWorking.has(id);

		if (closing) {
			setOpenWorking(prev => {
				let next = new Set(prev);
				next.delete(id);
				return next;
			});
			setSettlingWorking(prev => {
				let next = new Set(prev);
				next.add(id);
				return next;
			});
			scheduleWorkingSettle([id]);
			return;
		}

		setSettlingWorking(prev => {
			if (!prev.has(id)) return prev;
			let next = new Set(prev);
			next.delete(id);
			return next;
		});
		setOpenWorking(prev => {
			let next = new Set(prev);
			next.add(id);
			return next;
		});
	};

	let cancelHide = () => {
		if (timer.current) {
			clearTimeout(timer.current);
			timer.current = null;
		}
	};
	/** The message the keyboard is in, whose toolbar stays while the pointer is on no other. */
	let focused = () =>
		scroll.current?.viewport()?.querySelector(":focus-visible")?.closest<HTMLElement>("[data-message-id]")
			?.dataset.messageId ?? null;
	/** The message the pointer is on, or the last one of the group it is in. */
	let hovered = () => {
		let under = scroll.current?.viewport()?.querySelectorAll(":hover") ?? [];
		return messageAt([...under].at(-1)) ?? null;
	};
	/** Hides the toolbar shown, once its popups are closed, unless the keyboard or the pointer is on its message. */
	let scheduleHide = () => {
		cancelHide();
		timer.current = setTimeout(() => {
			if (!held.current) setHover(focused() ?? hovered());
		}, 150);
	};
	let keys = useChatKeys({
		view: () => scroll.current?.viewport(),
		keep: element => scroll.current?.keep(element),
		onMove(uid) {
			cancelHide();
			setHover(uid);
		},
	});
	let onRowEnter = (uid: string) => {
		if (suppress.current || held.current || keys.active.current) return;
		cancelHide();
		if (hover !== uid) setHover(uid);
	};
	let onRowLeave = () => {
		if (suppress.current) return;
		if (held.current) return;
		scheduleHide();
	};
	let restoreHover = () => {
		let pos = point.current;
		let vp = scroll.current?.viewport();
		if (!pos || !vp) return;

		let target = document.elementFromPoint(pos.x, pos.y);
		if (!(target instanceof Element) || !vp.contains(target)) return;

		let id = messageAt(target);
		if (id) onRowEnter(id);
	};
	let onScrollStart = () => {
		if (suppress.current) return;
		suppress.current = true;
		cancelHide();
		setHover(focused());
	};
	let onScrollEnd = () => {
		suppress.current = false;
		keys.recover();
		restoreHover();
	};
	let onEnter = (e: PointerEvent<HTMLDivElement>) => {
		point.current = { x: e.clientX, y: e.clientY };
		onPointerEnter?.(e);
	};
	let onMove = (e: PointerEvent<HTMLDivElement>) => {
		point.current = { x: e.clientX, y: e.clientY };
		if (keys.active.current) {
			keys.active.current = false;
			restoreHover();
		}
		onPointerMove?.(e);
	};
	let onOpenChange = (o: boolean) => {
		held.current = o;
		if (o) cancelHide();
		else scheduleHide();
	};
	let onClick = (e: MouseEvent<HTMLDivElement>) => {
		onClickCapture?.(e);
		if (e.defaultPrevented) return;
		if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

		let target = e.target;
		if (!(target instanceof Element)) return;
		pressed.current = target.closest("button, summary");
		let plan = target.closest<HTMLElement>("[data-plan-reference]");
		if (plan && e.currentTarget.contains(plan) && onPlanOpen) {
			e.preventDefault();
			onPlanOpen();
			return;
		}
		let link = target.closest<HTMLAnchorElement>("a[href]");
		if (!link || !e.currentTarget.contains(link)) return;
		// A review served from this origin opens in the channel's Review tab, not a browser tab.
		let review = openReview ? reviewPath(link.href) : undefined;
		if (openReview && review) {
			e.preventDefault();
			openReview(review);
			return;
		}
		if (!onLink) return;

		e.preventDefault();
		onLink(link.getAttribute("href") ?? link.href, messageAt(link));
	};
	let onToolbarAction = (uid: string, action: MessageToolbarAction) => {
		switch (action.type) {
			case "react":
				onReact?.(uid, action.emoji);
				break;
			case "copy":
				onCopy?.(uid);
				break;
			case "edit":
				onEdit?.(uid);
				break;
			case "delete":
				onDelete?.(uid);
				break;
		}
	};

	let setScroll = (handle: ScrollViewHandle | null) => {
		scroll.current = handle;
		if (typeof ref === "function") ref(handle);
		else if (ref) (ref as { current: ScrollViewHandle | null }).current = handle;
	};

	let labels: Mention[] | undefined = mentions ?? (avatars
		? Object.entries(avatars).map(([name, avatar]) => ({ name, avatar }))
		: undefined);
	let blocks = useBlockMap(timeline, labels, expanded, expandedResults, !!onPlanOpen, folds);
	// What opens under a pressed row must not carry that row out of view.
	useLayoutEffect(() => {
		if (pressed.current) scroll.current?.keep(pressed.current);
		pressed.current = null;
	}, [expanded, expandedResults, folds]);
	// A row that folds or goes takes the keyboard on it away. While the chat scrolls, its end puts it back.
	useLayoutEffect(() => {
		if (!suppress.current) keys.recover();
	});
	let requested = useRef<string | null>(null);
	let resolved = useRef<string | null>(null);

	// Timers live outside React; clear any delayed hover or rollup work on unmount.
	useEffect(() => {
		return () => {
			if (timer.current) {
				clearTimeout(timer.current);
				timer.current = null;
			}
			for (let id of rollup.current) clearTimeout(id);
			rollup.current.clear();
		};
	}, []);

	// When a final answer arrives, keep the working context mounted long enough to roll it up before the browser paints the settled frame.
	useLayoutEffect(() => {
		let ids = finalWorkingKey ? new Set(finalWorkingKey.split("\0")) : new Set<string>();
		let prev = seenFinalWorking.current;
		if (!prev) {
			seenFinalWorking.current = ids;
			return;
		}

		seenFinalWorking.current = ids;
		let fresh = [...ids].filter(id => !prev.has(id));
		if (!fresh.length) return;

		setSettlingWorking(prev => {
			let next = new Set(prev);
			for (let id of fresh) next.add(id);
			return next;
		});

		scheduleWorkingSettle(fresh);
	}, [finalWorkingKey, scheduleWorkingSettle]);

	// Resolve the target against the latest virtual-scroll frame, then center it and give it the keyboard, once.
	// Until the list reports what it shows it has no width, so it can go nowhere.
	let drawn = !!range;
	let place = useEffectEvent((id: string) => find(timeline, id));
	useEffect(() => {
		if (requested.current !== target) {
			requested.current = target || null;
			resolved.current = null;
		}
		if (!target) {
			resolved.current = null;
			return;
		}
		if (!drawn || resolved.current === target) return;
		let found = place(target);
		if (!found) return;

		resolved.current = target;
		let { work } = found;
		if (work) {
			let { turn, live, step, group } = work;
			if (!live) setOpenWorking(prev => new Set(prev).add(turn));
			if (group && !toolGroupOpen(group, openGroups, live)) toggleGroup(toolGroupKey(group, live));
			setExpanded(prev => new Set(prev).add(step.id));
		}
		requestAnimationFrame(() => {
			// The person may have moved on before the frame came.
			if (requested.current !== target) return;
			// Older messages that came since have moved it down the list.
			scroll.current?.scrollTo((place(target) ?? found).index);
			let row = scroll.current?.viewport()?.querySelector<HTMLElement>(
				work ? `[data-step="${CSS.escape(work.step.id)}"] > *` : `[data-message-id="${CSS.escape(target)}"]`,
			);
			row?.scrollIntoView({ block: "center" });
			if (row) keys.go(row);
		});
	}, [target, timeline, drawn]);

	let notify = useEffectEvent((value: TimelineVisibility) => onVisibilityChange?.(value));
	useLayoutEffect(() => {
		if (!onVisibilityChange || !range) return;
		let vp = scroll.current?.viewport();
		if (!vp) return;

		let rect = vp.getBoundingClientRect();
		let messages = new Set<string>();
		for (let node of vp.querySelectorAll<HTMLElement>("[data-message-id]")) {
			let id = node.dataset.messageId;
			if (!id) continue;

			let box = node.getBoundingClientRect();
			if (box.bottom > rect.top && box.top < rect.bottom) messages.add(id);
		}

		notify({ pinned: range.pinned, messages: [...messages] });
	}, [range, onVisibilityChange, timeline]);

	return {
		expandedResults,
		toggle,
		toggleResult,
		foldCard,
		setScroll,
		pressed,
		timeline,
		blocks,
		openGroups,
		visibleWorking,
		setRange: (value: ScrollViewRange) => {
			setRange(value);
			onRangeChange?.(value);
		},
		onScrollStart,
		onScrollEnd,
		onClick,
		onEnter,
		onMove,
		onBlur: (e: FocusEvent<HTMLDivElement>) => {
			onBlur?.(e);
			scheduleHide();
		},
		keys,
		className,
		style,
		props,
		intro,
		working,
		avatars,
		roles,
		currentUser,
		alignment,
		target,
		editing,
		unsent,
		mentioned,
		editable,
		openWorking,
		settlingWorking,
		toggleWorking,
		toggleGroup,
		onRowEnter,
		onRowLeave,
		onReact,
		onLink,
		openSender,
		onFileOpen,
		onDiffFileOpen,
		onReviewChanges,
		actions,
		hover: toolbar ? hover : null,
		onToolbarAction,
		onOpenChange,
		away,
		summary,
		show,
		dismiss: () => setCaughtUp(true),
	};
}

function Timeline(input: TimelineProps) {
	let {
		actions,
		expandedResults,
		toggle,
		toggleResult,
		foldCard,
		setScroll,
		pressed,
		timeline,
		blocks,
		openGroups,
		visibleWorking,
		setRange,
		onScrollStart,
		onScrollEnd,
		onClick,
		onEnter,
		onMove,
		onBlur,
		keys,
		className,
		style,
		props,
		intro,
		working,
		avatars,
		roles,
		currentUser,
		alignment,
		target,
		editing,
		unsent,
		mentioned,
		editable,
		openWorking,
		settlingWorking,
		toggleWorking,
		toggleGroup,
		onRowEnter,
		onRowLeave,
		onReact,
		onLink,
		openSender,
		onFileOpen,
		onDiffFileOpen,
		onReviewChanges,
		hover,
		onToolbarAction,
		onOpenChange,
		away,
		summary,
		show,
		dismiss,
	} = useTimeline(input);
	let ids = useId();
	return (
		<ToolProvider value={{ expandedResults, toggle, toggleResult, foldCard, target }}>
			{input.events.length > 0 && <span {...keys.start} />}
			<ScrollView
				ref={setScroll}
				count={timeline.length}
				height={(i, w) =>
					input.log
						? logHeight(timeline, i, blocks, w, openGroups)
						: itemHeight(timeline[i]!, blocks, Math.min(w, LANE), openGroups, visibleWorking)}
				gap={input.log ? 0 : GAP}
				end={input.log ? 0 : TAIL}
				itemKey={(i) => rowKey(timeline[i]!)}
				// A card that folds on its own gives its space back above what is read after it.
				keepsEnd={(i) => timeline[i]!.kind === "event" && !pressed.current}
				head={input.events[0]?.uid}
				onRangeChange={setRange}
				onScrollStart={onScrollStart}
				onScrollEnd={onScrollEnd}
				onClickCapture={onClick}
				onPointerEnter={onEnter}
				onPointerMove={onMove}
				onPointerDown={onMove}
				{...keys.view}
				onBlur={onBlur}
				// The ring reaches past its row's top, so that row alone isn't cut at its edges.
				className={cn("[&>div>:has([data-ring])]:[contain:size_layout_style]! [&>div>:has([data-ring])]:[content-visibility:visible]!", className)}
				style={style}
				{...props}
			>
				{(index, width) => {
					let item = timeline[index]!;
					let lane = input.log ? width : Math.min(width, LANE);
					let row = { timeline, index, width };
					if (item.kind === "step") {
						let { step, live } = item;
						if (step.type === "tools") {
							return (
								<LogRow {...row}>
									<AgentWorkingItemView
										item={step}
										blocks={blocks}
										width={logWidth(width)}
										open={toolGroupOpen(step.id, openGroups, live)}
										onToggle={id => toggleGroup(toolGroupKey(id, live))}
										live={live}
										index={0}
									/>
								</LogRow>
							);
						}
						let words = `${ids}-${step.id}`;
						let [Icon, tone] = step.note ? NOTE_ICONS[step.note] : [live ? Spinner : IconCommit];
						let [first, ...rest] = blocks.get(step.id) || [];
						return (
							<LogRow {...row} words={words}>
								<LogWords icon={Icon} tone={tone} id={words}>
									{first && <div className={cn(step.note === "failed" && tone)}>{first.render(logWordsWidth(width))}</div>}
									<BlockList blocks={rest} width={logWordsWidth(width)} />
								</LogWords>
							</LogRow>
						);
					}
					if (item.kind === "day") {
						let start = index === 0 ? intro : undefined;
						let first = !!start;
						let label = start ? introLabel(start) : dayLabel(item.ts);
						return (
							<div
								className={cn(
									"utils:max-width flex min-w-0 items-center overflow-hidden text-xs font-medium text-muted-foreground",
									first ? "justify-center" : "gap-3",
								)}
								style={{
									paddingInline: PAD,
									blockSize: DAY_HEIGHT,
								}}
							>
								{!first && <div className="h-px min-w-2 flex-1 bg-border" />}
								<span className="block min-w-0 max-w-[76%] truncate text-center" title={label}>
									{label}
								</span>
								{!first && <div className="h-px min-w-2 flex-1 bg-border" />}
							</div>
						);
					}
					if (item.kind === "new") {
						return (
							<div
								role="separator"
								aria-label="New messages"
								className="utils:max-width flex items-center gap-3 text-xs font-medium text-person"
								style={{ paddingInline: PAD, blockSize: DAY_HEIGHT }}
							>
								<div className="h-px min-w-2 flex-1 bg-current" />
								New messages
								<div className="h-px min-w-2 flex-1 bg-current" />
							</div>
						);
					}
					if (item.kind === "event" && input.log) {
						let words = `${ids}-${item.row.uid}`;
						return (
							<LogRow {...row} words={words}>
								<LogWords icon={eventIcon(item.row)} id={words}>
									<EventBlockList blocks={blocks.get(item.row.uid) || []} width={logWordsWidth(width)} />
								</LogWords>
							</LogRow>
						);
					}
					if (item.kind === "event") {
						let content = lane - PAD * 2 - AVATAR - AVATAR_GAP;
						return (
							<div
								data-row
								role="article"
								aria-labelledby={`${ids}-${item.row.uid}`}
								className="utils:max-width flex items-start rounded-lg"
								style={{
									paddingInline: PAD,
									blockSize: "100%",
									gap: AVATAR_GAP,
								}}
							>
								<EventGlyph row={item.row} />
								<div id={`${ids}-${item.row.uid}`} className="min-w-0 flex-1">
									<EventBlockList
										blocks={blocks.get(item.row.uid) || []}
										width={content}
									/>
								</div>
							</div>
						);
					}
					let view = (
						<GroupView
							group={item.group}
							actions={actions}
							turn={item.turn}
							log={!!input.log}
							blocks={blocks}
							width={lane}
							loading={!!working && index === timeline.length - 1
								&& item.group.role === "assistant"}
							avatars={avatars}
							roles={roles}
							currentUser={currentUser}
							alignment={alignment}
							target={target}
							editing={editing}
							unsent={unsent}
							editable={editable}
							mentioned={mentioned}
							openGroups={openGroups}
							openWorking={openWorking}
							settlingWorking={settlingWorking}
							onToggleWorking={toggleWorking}
							onToggleGroup={toggleGroup}
							onRowEnter={onRowEnter}
							onRowLeave={onRowLeave}
							onReact={onReact}
							onLink={onLink}
							openSender={openSender}
							onFileOpen={onFileOpen}
							onDiffFileOpen={onDiffFileOpen}
							onReviewChanges={onReviewChanges}
							hover={hover}
							onToolbarAction={onToolbarAction}
							onOpenChange={onOpenChange}
						/>
					);
					return input.log ? <LogRow {...row}>{view}</LogRow> : <div className="utils:max-width" style={{ blockSize: "100%" }}>{view}</div>;
				}}
			</ScrollView>
			{input.events.length > 0 && <span {...keys.end} />}
			{away && <CatchUp missed={away} summary={summary} onShow={show} onDismiss={dismiss} />}
		</ToolProvider>
	);
}

export {
	Timeline,
};
