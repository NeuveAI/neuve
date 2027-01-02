import type { ComponentProps, ComponentType, ReactNode } from "react";

import { IconChevronDown } from "../../icons";
import { controlHeight } from "../../lib/control-height";
import { cn } from "../../lib/utils";
import { useToolContext } from "../blocks/tool-context";

import { buttonRows, ButtonRows, CARD, cardInner, RequestCard, StatePill, textWidth } from "./card";

/** Which of the chat's cards this is, and whether it is open. */
export type Fold = { key: string; open: boolean };

/** A card's icon, and the class that gives its colour. */
export type CardIcon = [ComponentType<{ className?: string; "aria-hidden"?: boolean }>, string];

/** What a card says in its head, and the buttons it keeps there. */
export type CardHead<T extends { label: string }> = {
	title: string;
	pill?: { label: string; tone: ComponentProps<typeof StatePill>["tone"] };
	/** The title gives way to them down to what it keeps, and then they truncate. */
	words?: { text: string; tone?: "strong" | "person" | "destructive" }[];
	pins: T[];
};

/** The head's first line, which is all a folded card is where everything fits on it. */
const LINE = 44;
/** Between the head's parts, and what is between them and the buttons at its end. */
const GAP = 10;
const END_GAP = 8;
const CHEVRON = 32;
const PAD_END = 6;
/** What a title and the words after it keep of themselves on the first line. */
const KEEP = 96;
const WORDS_KEEP = 48;
const STATE_LINE = 20;
const UNDER_GAP = 6;
/** What is under the first line starts this much inside it, as the words there sit in the middle of its height. */
const PULL_UP = 6;

/**
 * Where a card's head puts its parts at a given width, and how tall it is. Its state and its pinned
 * buttons share the title's line while they fit there, in height too; what doesn't goes under it. `meta` is the
 * height of a line under them all.
 */
export function cardHead<T extends { label: string }>({ title, pill, words = [], pins }: CardHead<T>, width: number, meta = 0) {
	let room = width - CARD.border * 2 - CARD.padX - CARD.icon - GAP - END_GAP - CHEVRON - PAD_END;
	let titleKeeps = Math.min(KEEP, textWidth(title, 14, 500) + CARD.slack);
	let stateRoom = cardInner(width) - CARD.icon - CARD.iconGap;
	let wordsKeep = words.map(({ text, tone }) => Math.min(WORDS_KEEP, textWidth(text, 13, tone ? 500 : 400) + CARD.slack));
	let parts = [...(pill ? [textWidth(pill.label, 12, 600) + CARD.pillPadX * 2] : []), ...wordsKeep];
	let state = parts.reduce((sum, part) => sum + GAP + part, 0);
	let stateLines = 1;
	parts.reduce((used, part) => {
		if (!used || used + GAP + part <= stateRoom) return used + (used && GAP) + part;
		stateLines++;
		return part;
	}, 0);
	let stateHeight = stateLines * (STATE_LINE + UNDER_GAP) - UNDER_GAP;
	let buttons = buttonRows(pins, cardInner(width), CARD.pin);
	let row = pins.length ? END_GAP + buttons.width : 0;
	let fits = (beside: number) => titleKeeps + beside <= room;
	// A finger's button is as tall as the line, so it goes under it.
	let low = !pins.length || controlHeight(CARD.pin) < LINE;
	let [stateBeside, pinsBeside] = low && fits(state + row) ? [true, true] : low && fits(row) ? [false, true] : [fits(state), false];
	let under = [
		...(stateBeside ? [] : [stateHeight]),
		...(pinsBeside ? [] : [buttons.height]),
		...(meta ? [meta] : []),
	];
	return {
		titleKeeps,
		wordsKeep,
		stateBeside,
		stateHeight,
		pinsBeside,
		rows: buttons.rows,
		height: LINE + (under.length
			? under.reduce((sum, part) => sum + part, (under.length - 1) * UNDER_GAP) - PULL_UP + CARD.headPadY
			: 0),
	};
}

/**
 * A card in the chat that folds to its head. A press anywhere on the head but on a pinned button folds
 * or opens it; `children` are its parts while it is open. `height` is the whole card's, given before
 * it is drawn.
 */
export function FoldingCard<T extends { label: string }>(
	{ label, className, fold, width, height, icon: [Icon, tone], head, pin, meta, announce, children }: {
		label: string;
		className?: string;
		fold: Fold;
		width: number;
		height: number;
		icon: CardIcon;
		head: CardHead<T>;
		/** Draws a pinned button. */
		pin: (button: T) => ReactNode;
		/** The line under the head, and the height it takes. */
		meta?: { height: number; content: ReactNode };
		/** What a screen reader hears when the card changes, folded or open. */
		announce?: string;
		children?: ReactNode;
	},
) {
	let context = useToolContext();
	let at = cardHead(head, width, meta?.height);
	let indent = { paddingInlineStart: CARD.padX + CARD.icon + CARD.iconGap, paddingInlineEnd: CARD.padX };
	let { words = [], pill } = head;
	let state = (
		<>
			{pill && <StatePill tone={pill.tone}>{pill.label}</StatePill>}
			{words.map(({ text, tone }, index) => (
				<bdi
					key={text}
					className={cn(
						// On a line of their own the words take the width counted for them and what is left of it.
						at.stateBeside ? "flex-auto" : "flex-1",
						"truncate text-ui",
						tone ? "font-medium" : "text-muted-foreground",
						tone === "person" && "text-person",
						tone === "destructive" && "text-destructive",
					)}
					style={{ minInlineSize: at.wordsKeep[index] }}
				>
					{text}
				</bdi>
			))}
		</>
	);
	let pins = at.rows.length > 0 && (
		<div className={cn("relative z-1 flex", at.pinsBeside ? "shrink-0" : "min-w-0")}>
			<ButtonRows>{at.rows.map((row) => row.map(pin))}</ButtonRows>
		</div>
	);
	return (
		<RequestCard aria-label={label} className={className} counted={{ width, height }}>
			{announce !== undefined && <p role="status" className="sr-only">{announce}</p>}
			<header className="group/fold relative isolate">
				<div className="flex items-center" style={{ blockSize: LINE, gap: END_GAP, paddingInlineEnd: PAD_END }}>
					<button
						type="button"
						aria-expanded={fold.open}
						// Its press reaches the whole head, the chevron and what is under this line included.
						className="flex h-full min-w-0 flex-1 cursor-pointer items-center text-start outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
						style={{ gap: GAP, paddingInlineStart: CARD.padX }}
						onClick={() => context?.foldCard?.(fold.key, !fold.open)}
					>
						<Icon className={cn("size-4 shrink-0", tone)} aria-hidden />
						<span className="shrink-[9999] truncate text-sm/5.5 font-medium" style={{ minInlineSize: at.titleKeeps - CARD.slack }}>
							{head.title}
						</span>
						{at.stateBeside && state}
					</button>
					{at.pinsBeside && pins}
					<span
						aria-hidden
						className="pointer-events-none grid shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 group-hover/fold:bg-muted group-hover/fold:text-foreground"
						style={{ inlineSize: CHEVRON, blockSize: CHEVRON }}
					>
						<IconChevronDown
							className={cn("size-3.5 transition-transform duration-200 ease-[cubic-bezier(.2,0,0,1)] motion-reduce:transition-none", fold.open && "rotate-180")}
						/>
					</span>
				</div>
				{at.height > LINE && (
					<div className="flex flex-col" style={{ gap: UNDER_GAP, marginBlockStart: -PULL_UP, paddingBlockEnd: CARD.headPadY }}>
						{!at.stateBeside && <div className="flex min-w-0 flex-wrap items-center" style={{ ...indent, blockSize: at.stateHeight, columnGap: GAP, rowGap: UNDER_GAP }}>{state}</div>}
						{!at.pinsBeside && <div className="flex justify-end" style={{ paddingInline: CARD.padX }}>{pins}</div>}
						{meta && <div className="relative z-1" style={indent}>{meta.content}</div>}
					</div>
				)}
			</header>
			{fold.open && children}
		</RequestCard>
	);
}
