import { layout, measureNaturalWidth, prepare, prepareWithSegments } from "@chenglou/pretext";
import { type ComponentPropsWithRef, type ComponentType, type CSSProperties, Fragment, type ReactNode } from "react";

import { controlHeight } from "../../lib/control-height";
import { cn } from "../../lib/utils";
import { SANS } from "../blocks/constants";

/**
 * The shell's measures in px. Cards the timeline places before they mount work out their height
 * from these, so the shell draws with the same numbers.
 */
export const CARD = {
	border: 1,
	padX: 14,
	icon: 16,
	iconGap: 10,
	headPadY: 10,
	titleLine: 22,
	metaLine: 18,
	pill: 20,
	pillGap: 8,
	pillPadX: 8,
	bodyPadY: 14,
	footPadY: 10,
	button: 28,
	buttonGap: 8,
	buttonPadX: 8,
	/** Room for rounding and an outline's shadow, so that what is counted to fit does. */
	slack: 4,
	detailsLine: 18,
	detailsGap: 4,
} as const;

/** A card's head with its border, the height of a card that has nothing under its head. */
export const CARD_HEAD = CARD.border * 2 + CARD.headPadY * 2 + CARD.titleLine + CARD.metaLine;

const MAX_WIDTH = 600;

/** The width a card in the timeline takes of what is `available`. */
export function cardWidth(available: number) {
	return Math.min(available, MAX_WIDTH);
}

/** The width a card in the timeline has inside its padding. */
export function cardInner(available: number) {
	return cardWidth(available) - CARD.border * 2 - CARD.padX * 2;
}

/** The height of a footer that holds `content` px, with its divider. */
export function cardFooterHeight(content: number) {
	return CARD.border + CARD.footPadY * 2 + content;
}

/** The height of the line that says "Details". */
export function detailsLine() {
	return controlHeight(CARD.detailsLine);
}

const font = (size: number, weight = 400) => `${weight} ${size}px ${SANS}`;

/** The width of `text` on one line. */
export function textWidth(text: string, size: number, weight?: number) {
	return measureNaturalWidth(prepareWithSegments(text, font(size, weight)));
}

/**
 * Buttons in order, in as many rows as keep each whole at `inner` px, with the widest row's width
 * and the height `ButtonRows` takes. One wider than that has a row of its own and truncates its label.
 */
export function buttonRows<T extends { label: string }>(buttons: T[], inner: number) {
	let rows: T[][] = [];
	let used = 0;
	let width = 0;
	for (let button of buttons) {
		let own = Math.max(controlHeight(0), textWidth(button.label, 12, 500) + CARD.buttonPadX * 2 + CARD.slack);
		let row = rows.at(-1);
		if (row && used + CARD.buttonGap + own <= inner) {
			row.push(button);
			used += CARD.buttonGap + own;
		} else {
			rows.push([button]);
			used = own;
		}
		width = Math.max(width, used);
	}
	return { rows, width, height: rows.length * controlHeight(CARD.button) + Math.max(0, rows.length - 1) * CARD.buttonGap };
}

/** The height `WrappedText` takes in lines of `line` px. */
export function textHeight(text: string, size: number, line: number, width: number, weight?: number) {
	// Measured a little narrower than drawn, so a rounding difference leaves space, never overlap.
	return layout(prepare(text, font(size, weight)), Math.max(1, width - 2), line).height;
}

/** Words that can wrap wherever `textHeight` counts a break, which is the same at every size. */
export function WrappedText({ children }: { children: string }) {
	return (
		<span className="[overflow-wrap:anywhere]">
			{prepareWithSegments(children, font(12)).segments.map((part, index) => <Fragment key={index}>{part}<wbr /></Fragment>)}
		</span>
	);
}

/** The theme's sizes in the px a card is counted in, as the timeline's messages have, whatever size the browser's text is. */
const COUNTED = {
	"--spacing": "4px",
	"--spacing-touch": "44px",
	"--text-xs": "12px",
	"--text-ui": "13px",
	"--text-ui--line-height": "20px",
	"--text-sm": "14px",
} as CSSProperties;

/**
 * The shell of a card that asks a person for something: a question, a review, a plan to approve.
 * Its head, then body parts and a footer, each divided from the one above. `counted` is the size a
 * card in the timeline was given before it is drawn.
 */
export function RequestCard(
	{ counted, className, style, ...props }: ComponentPropsWithRef<"section"> & { counted?: { width: number; height: number } },
) {
	return (
		<section
			data-slot="request-card"
			{...props}
			className={cn("rounded-xl border border-edge bg-card text-ui", counted && "overflow-hidden", className)}
			style={counted ? { ...COUNTED, inlineSize: counted.width, blockSize: counted.height, ...style } : style}
		/>
	);
}

/**
 * The card's icon, its title, the line under it, and anything kept at its end. `state` is a pill that
 * did not fit beside the title and has a line of its own.
 */
export function RequestCardHead(
	{ icon: Icon, title, state, meta, aside, metaProps }: {
		icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
		title: ReactNode;
		state?: ReactNode;
		meta?: ReactNode;
		aside?: ReactNode;
		metaProps?: ComponentPropsWithRef<"p">;
	},
) {
	return (
		<header
			className="flex items-center"
			style={{ paddingInline: CARD.padX, paddingBlock: CARD.headPadY, gap: CARD.iconGap }}
		>
			{Icon && <Icon className="size-4 shrink-0" aria-hidden />}
			<div className="min-w-0 flex-1">
				<p className="flex min-w-0 items-center gap-2 text-sm/5.5 font-medium">{title}</p>
				{state && <p className="flex min-w-0">{state}</p>}
				{meta !== undefined && (
					<p
						{...metaProps}
						className={cn("text-xs/4.5 text-muted-foreground", metaProps?.className)}
					>
						{meta}
					</p>
				)}
			</div>
			{aside}
		</header>
	);
}

const PILL = {
	success: "bg-(--nv-agt-tint) text-(--nv-agt-fg)",
	destructive: "bg-(--nv-del-bg) text-destructive",
	person: "bg-(--nv-req-tint) text-person",
	muted: "bg-muted text-muted-foreground",
} as const;

/** The state of what a card shows, beside its title. It stays whole while the title truncates, unless it is wider than the line. */
export function StatePill({ tone, children }: { tone: keyof typeof PILL; children: ReactNode }) {
	return <span data-slot="state-pill" className={cn("max-w-full shrink-0 truncate rounded-full px-2 text-xs/5 font-medium", PILL[tone])}>{children}</span>;
}

/** A part of the card under its head; `bare` leaves out the padding. */
export function RequestCardBody(
	{ bare, className, style, ...props }: ComponentPropsWithRef<"div"> & { bare?: boolean },
) {
	return (
		<div
			{...props}
			className={cn("border-t border-border", className)}
			style={bare ? style : { paddingInline: CARD.padX, paddingBlock: CARD.bodyPadY, ...style }}
		/>
	);
}

/**
 * A request's raw input under a line that says "Details". `open` is how it starts and the page keeps
 * the rest, unless `onToggle` is given: then a press only calls it, and `open` is how it stands.
 */
export function RequestDetails(
	{ open, onToggle, children }: { open: boolean; onToggle?: () => void; children: ReactNode },
) {
	return (
		// Without `onToggle` only a person's press changes it, so `open` then means that it opened by itself, until the first press.
		<details className="text-xs" open={open || undefined} data-default-open={(open && !onToggle) || undefined}>
			<summary
				className="cursor-pointer text-muted-foreground select-none"
				style={{ lineHeight: `${detailsLine()}px` }}
				onClick={(event) => {
					if (!onToggle) return event.currentTarget.parentElement!.removeAttribute("data-default-open");
					event.preventDefault();
					onToggle();
				}}
			>
				Details
			</summary>
			<div style={{ marginBlockStart: CARD.detailsGap }}>{children}</div>
		</details>
	);
}

/** The rows `buttonRows` counted, at the end of a card's footer. A button that changes rows keeps its element, and with it the focus. */
export function ButtonRows({ children }: { children: ReactNode[][] }) {
	return (
		<div
			className="ml-auto flex min-w-0 flex-wrap justify-end *:max-w-full *:min-w-0 *:truncate"
			// The empty line that ends a row has a gap on both sides.
			style={{ columnGap: CARD.buttonGap, rowGap: CARD.buttonGap / 2 }}
		>
			{children.flatMap((row, index) => index ? [<span key={index} className="basis-full" />, ...row] : row)}
		</div>
	);
}

/** The footer of a card a person answers: `words` beside its buttons while they fit there on one line, else on rows of their own above them. */
export function RequestAnswerFooter({ words, error, children }: { words?: string; error?: boolean; children: ReactNode }) {
	return (
		<RequestCardFooter className="flex-wrap items-center gap-x-3 gap-y-2">
			{words && (
				<p
					role={error ? "alert" : undefined}
					className={cn("min-w-0 text-xs [overflow-wrap:anywhere]", error ? "text-destructive" : "text-muted-foreground")}
				>
					{words}
				</p>
			)}
			<div className="ml-auto flex flex-wrap justify-end gap-2">{children}</div>
		</RequestCardFooter>
	);
}

export function RequestCardFooter({ className, style, ...props }: ComponentPropsWithRef<"footer">) {
	return (
		<footer
			{...props}
			className={cn("flex border-t border-border", className)}
			style={{ paddingInline: CARD.padX, paddingBlock: CARD.footPadY, ...style }}
		/>
	);
}
