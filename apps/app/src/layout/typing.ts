const listeners = new Set<() => void>();
let pane: string | undefined;

const paneOf = (node: EventTarget | null) =>
	node instanceof Element ? node.closest<HTMLElement>("[data-layout-pane]")?.dataset.layoutPane : undefined;

// A focusout that names where focus goes is followed by that element's focusin, and one that leaves
// the element focused is the window losing focus: neither leaves the pane. Only focus falling to
// nothing in a window that keeps it does.
function change(event: Event) {
	const { type, target, relatedTarget } = event as FocusEvent;
	const next = type === "focusin" ? paneOf(target) : relatedTarget || target === document.activeElement ? pane : undefined;
	if (next === pane) return;
	pane = next;
	for (const listener of listeners) listener();
}

/** For `useSyncExternalStore` with `typingIn`. */
export function subscribe(listener: () => void) {
	if (!listeners.size) {
		pane = paneOf(document.activeElement);
		document.addEventListener("focusin", change);
		document.addEventListener("focusout", change);
	}
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
		if (listeners.size) return;
		document.removeEventListener("focusin", change);
		document.removeEventListener("focusout", change);
	};
}

/** The layout pane the keyboard is in, also while the window is in the background. */
export const typingIn = () => pane;
