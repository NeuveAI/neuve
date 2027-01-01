import { createContext, use } from "react";

import { IconCanvas } from "../../icons";
import type { CanvasCardView } from "../../types";
import { controlHeight } from "../../lib/control-height";
import { Button } from "../../ui/button";

import { ButtonRows, CARD, cardFooterHeight, RequestCardFooter } from "./card";
import { type CardHead, cardHead, type Fold, FoldingCard } from "./folding-card";

const CanvasOpenContext = createContext<((canvas: string) => void) | null>(null);
/** Provides what a canvas's card does when it is opened. */
export const CanvasOpenProvider = CanvasOpenContext.Provider;

const OPEN = "Open panel";

function canvasHead(view: CanvasCardView, open: boolean): CardHead<{ label: string }> {
	return { title: view.title, words: [{ text: view.meta }], pins: open ? [] : [{ label: OPEN }] };
}

/** The card's height at a given width: its head, and its footer while it is open. */
export function canvasCardHeight(view: CanvasCardView, width: number, open: boolean) {
	return CARD.border * 2 + cardHead(canvasHead(view, open), width).height
		+ (open ? cardFooterHeight(controlHeight(CARD.button)) : 0);
}

/** A live canvas the chat's agent made: its title, who made it, and the way into it. */
export function CanvasCard({ view, width, fold }: { view: CanvasCardView; width: number; fold: Fold }) {
	const show = use(CanvasOpenContext);
	const button = (
		<Button
			key="open"
			size={fold.open ? undefined : "sm"}
			variant={fold.open ? "outline" : "ghost"}
			aria-label={`${OPEN} ${view.title}`}
			onClick={() => show?.(view.canvas)}
		>
			{OPEN}
		</Button>
	);
	return (
		<FoldingCard
			label={view.title}
			fold={fold}
			width={width}
			height={canvasCardHeight(view, width, fold.open)}
			icon={[IconCanvas, "text-muted-foreground"]}
			head={canvasHead(view, fold.open)}
			pin={() => button}
		>
			<RequestCardFooter>
				<ButtonRows>{[[button]]}</ButtonRows>
			</RequestCardFooter>
		</FoldingCard>
	);
}
