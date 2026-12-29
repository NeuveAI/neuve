import { createContext, use } from "react";

import { IconCanvas } from "../../icons";
import type { CanvasCardView } from "../../types";
import { controlHeight } from "../../lib/control-height";
import { Button } from "../../ui/button";

import { CARD, CARD_HEAD, RequestCard, RequestCardHead } from "./card";
import { planCardWidth } from "./plan";

const CanvasOpenContext = createContext<((canvas: string) => void) | null>(null);
/** Provides what a canvas's card does when it is opened. */
export const CanvasOpenProvider = CanvasOpenContext.Provider;

/** The card's height: its head, higher where the button beside its two lines is. */
export function canvasCardHeight() {
	const lines = CARD.titleLine + CARD.metaGap + CARD.metaLine;
	return CARD_HEAD - lines + Math.max(lines, controlHeight(24));
}

/** A live canvas the chat's agent made: its title, who made it and when, and the way into it. */
export function CanvasCard({ view, width }: { view: CanvasCardView; width: number }) {
	const open = use(CanvasOpenContext);
	return (
		<RequestCard
			aria-label={view.title}
			className="overflow-hidden"
			style={{ inlineSize: planCardWidth(width), blockSize: canvasCardHeight() }}
		>
			<RequestCardHead
				title={
					<>
						<IconCanvas aria-hidden className="size-4 shrink-0" />
						<span className="min-w-0 truncate">{view.title}</span>
					</>
				}
				meta={view.meta}
				metaProps={{ className: "truncate" }}
				aside={
					<Button size="sm" variant="outline" className="self-center" aria-label={`Open ${view.title}`} onClick={() => open?.(view.canvas)}>
						Open
					</Button>
				}
			/>
		</RequestCard>
	);
}
