const motion =
	"motion-safe:data-open:animate-in motion-safe:data-open:fade-in-0 motion-safe:data-ending-style:animate-out motion-safe:data-ending-style:fade-out-0 motion-safe:data-ending-style:fill-mode-forwards";

/** Keeps a menu open when the person leaves the window, so they find it as it was. A press into a frame also takes focus from the window, and closes it. Answers whether it was kept. */
function keptOnLeave(details: { reason: string; cancel: () => void }) {
	const left = details.reason === "window-blur" && document.activeElement?.tagName !== "IFRAME";
	if (left) details.cancel();
	return left;
}

export { keptOnLeave, motion };
