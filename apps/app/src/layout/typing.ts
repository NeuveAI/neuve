const listeners = new Set<() => void>();
const EVENTS = ["focusin", "focusout", "pointerdown", "pointerup", "pointercancel"];
let pane: string | undefined;
let pressed = false;

const paneOf = (node: EventTarget | null) =>
	node instanceof Element ? node.closest<HTMLElement>("[data-layout-pane]")?.dataset.layoutPane : undefined;

// A press puts the person where it lands. A focusout that names where focus goes is followed by
// that element's focusin; one during a press belongs to it; one that leaves the element focused is
// the window going to the background. None of these leaves the pane; focus falling to nothing does.
function change(event: Event) {
	const { type, target, relatedTarget } = event as FocusEvent;
	if (type === "pointerup" || type === "pointercancel") return void (pressed = false);
	if (type === "pointerdown") pressed = true;
	const keeps = relatedTarget || pressed || target === document.activeElement;
	const next = type === "focusout" ? (keeps ? pane : undefined) : paneOf(target);
	if (next === pane) return;
	pane = next;
	for (const listener of listeners) listener();
}

/** For `useSyncExternalStore` with `typingIn`. */
export function subscribe(listener: () => void) {
	if (!listeners.size) {
		pane = paneOf(document.activeElement);
		for (const event of EVENTS) document.addEventListener(event, change, true);
	}
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
		if (listeners.size) return;
		for (const event of EVENTS) document.removeEventListener(event, change, true);
	};
}

/** The layout pane the keyboard or the person's last press is in, also while the window is away. */
export const typingIn = () => pane;
