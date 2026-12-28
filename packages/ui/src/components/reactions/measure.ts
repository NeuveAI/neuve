import type { Event } from "../../types";
import { touchScreen } from "../../lib/control-height";

/** The most emojis with a chip of their own; the rest share one more. */
export const LIMIT = 8;
/** Pill block-size — matches `h-5.5` in the rendered chip. */
const PILL_HEIGHT = 22;
const OVERLAP = 8;
/** For a finger, every chip is this wide and tall with a gap between, and the row wraps. They are drawn in px, so larger browser text leaves the height measured here. */
const TOUCH_WIDTH = 56;
const TOUCH_HEIGHT = 44;
const TOUCH_GAP = 2;
const TOUCH_ABOVE = 4;

/** Pixel height of the reactions under a message, in `width`. */
export function measureReactions(reactions: Event.Message.Reaction[], width: number): number {
	if (!reactions.length) return 0;
	if (!touchScreen()?.matches) return PILL_HEIGHT - OVERLAP;
	let chips = Math.min(new Set(reactions.map(({ emoji }) => emoji)).size, LIMIT + 1);
	let rows = Math.ceil(chips / Math.max(1, Math.floor((width + TOUCH_GAP) / (TOUCH_WIDTH + TOUCH_GAP))));
	return TOUCH_ABOVE + rows * (TOUCH_HEIGHT + TOUCH_GAP) - TOUCH_GAP;
}
