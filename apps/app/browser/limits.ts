import type { Counts } from "./counter";

/** The most an interaction may cost, and why it needs that much. */
export interface Limit extends Counts {
	why: string;
}

/**
 * Every limit the counts are held to. Each is what the interaction costs today plus about a
 * tenth: a small addition passes, and work repeated for each message, key or pointer move does
 * not. A change that makes an interaction cheaper lowers its limit here, and one that needs more
 * raises it here and says why.
 */
export const LIMITS = {
	open: {
		parts: 4_825, changed: 1_365, layouts: 18, nodes: 835,
		why: "The first time a page shows the channel: one screen of messages, the channel's header and its message box. The rest of a long history must add nothing: leaving for a two-message channel costs almost the same.",
	},
	away: {
		parts: 3_730, changed: 1_230, layouts: 14, nodes: 720,
		why: "The same frame with two messages in it, and the long channel's screen taken down.",
	},
	back: {
		parts: 3_980, changed: 1_350, layouts: 14, nodes: 835,
		why: "Less than opening it, however often a person returns: the history kept from last time must not be drawn again.",
	},
	type: {
		parts: 915, changed: 36, layouts: 3, nodes: 855,
		why: "One piece of a reply and one key, a layout and a few changed nodes each. A key needs only the message box to run; today it runs about 330 parts and a piece about 500, so this limit has the most to give back. The nodes include the second pane that the drag before it leaves open.",
	},
	menu: {
		parts: 121, changed: 120, layouts: 7, nodes: 770,
		why: "The five items, their icons and the layer that holds them, laid out again as it is placed by its button. The page beneath needs nothing.",
	},
	palette: {
		parts: 37, changed: 261, layouts: 2, nodes: 850,
		why: "The dialog and one row for each command and channel, laid out once.",
	},
	drag: {
		parts: 1_220, changed: 136, layouts: 11, nodes: 800,
		why: "Ten pointer moves, one layout each. A move needs only the two panes' sizes; today it runs about 110 parts.",
	},
	canvas: {
		parts: 140, changed: 104, layouts: 14, nodes: 885,
		why: "Ten pointer moves drawn in the canvas's own root, then one change for everyone. The rest of Ace needs nothing until the hand is lifted.",
	},
} satisfies Record<string, Limit>;

/**
 * The most script, style and font bytes Ace may load to show its first channel, unpacked. It has
 * room for ordinary changes and none for a second interface library beside the first.
 */
export const START_BYTES = 5_158_000;
