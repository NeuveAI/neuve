import type { ComponentPropsWithRef, ReactNode } from "react";

import { controlHeight } from "../../lib/control-height";
import { cn } from "../../lib/utils";

/**
 * The shell's measures in px. Cards the timeline places before they mount work out their height
 * from these, so the shell draws with the same numbers.
 */
export const CARD = {
	border: 1,
	padX: 12,
	headPadY: 10,
	titleLine: 20,
	metaGap: 2,
	metaLine: 16,
	bodyPadY: 12,
	footPadY: 10,
	detailsLine: 16,
	detailsGap: 4,
} as const;

/** A card's head with its border, the height of a card that has nothing under its head. */
export const CARD_HEAD = CARD.border * 2 + CARD.headPadY * 2 + CARD.titleLine + CARD.metaGap + CARD.metaLine;

/** The height of a footer holding one row of small buttons, with its divider. */
export function cardFooterHeight() {
	return CARD.border + CARD.footPadY * 2 + controlHeight(24);
}

/**
 * The shell of a card that asks a person for something: a question, a review, a plan to approve.
 * Its head, then body parts and a footer, each divided from the one above.
 */
export function RequestCard(
	{ tone, className, ...props }: ComponentPropsWithRef<"section"> & { tone?: "error" },
) {
	return (
		<section
			{...props}
			className={cn(
				"rounded-xl border bg-background text-sm text-foreground shadow-composer",
				tone === "error" ? "border-destructive/40" : "border-border",
				className,
			)}
		/>
	);
}

/** The card's title, the line under it, and anything kept at its end. */
export function RequestCardHead(
	{ title, meta, aside, metaProps }: {
		title: ReactNode;
		meta?: ReactNode;
		aside?: ReactNode;
		metaProps?: ComponentPropsWithRef<"p">;
	},
) {
	return (
		<header
			className="flex items-start justify-between gap-3"
			style={{ paddingInline: CARD.padX, paddingBlock: CARD.headPadY }}
		>
			<div className="min-w-0 flex-1">
				<p className="flex min-w-0 items-center gap-2 leading-5 font-medium">{title}</p>
				{meta !== undefined && (
					<p
						{...metaProps}
						className={cn("text-xs leading-4 text-muted-foreground", metaProps?.className)}
						style={{ marginBlockStart: CARD.metaGap, ...metaProps?.style }}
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
	success: "bg-success/14 text-success",
	destructive: "bg-destructive/12 text-destructive",
	muted: "bg-muted text-muted-foreground",
} as const;

/** How a request was settled, beside the card's title. */
export function StatePill({ tone, children }: { tone: keyof typeof PILL; children: ReactNode }) {
	return <span className={cn("shrink-0 rounded-full px-1.5 text-xs leading-4 font-normal", PILL[tone])}>{children}</span>;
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
		<details className="text-xs" open={open || undefined}>
			<summary
				className="cursor-pointer text-muted-foreground select-none"
				style={{ lineHeight: `${CARD.detailsLine}px` }}
				onClick={onToggle && ((event) => {
					event.preventDefault();
					onToggle();
				})}
			>
				Details
			</summary>
			<div style={{ marginBlockStart: CARD.detailsGap }}>{children}</div>
		</details>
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
