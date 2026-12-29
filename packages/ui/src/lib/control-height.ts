/** `--spacing-touch` in px. */
const TOUCH = 44;

let query: MediaQueryList | undefined;

/** Whether the main pointer is a finger, as a live query. There is none where nothing is drawn. */
export function touchScreen(): MediaQueryList | undefined {
	if (typeof matchMedia !== "function") return undefined;
	return query ??= matchMedia("(pointer: coarse)");
}

/** The height in px a shared button of `height` draws at, for what is laid out before it mounts. */
export function controlHeight(height: number): number {
	return touchScreen()?.matches ? Math.max(height, TOUCH) : height;
}
