import type { RefObject } from "react";

import { dropCaret } from "./drop-caret";

/** A ref for what can go while the keyboard is in it: `on` then hands the keyboard on, which would fall to the page. `ref` is set too. */
export function leaving<Element extends HTMLElement>(on: () => void, ref?: RefObject<Element | null>) {
	return (element: Element | null) => {
		if (ref) ref.current = element;
		return () => {
			let held = element?.contains(document.activeElement);
			// Refs let go on every draw, and before the element leaves the page.
			queueMicrotask(() => {
				if (!held || element?.isConnected || document.activeElement !== document.body) return;
				dropCaret();
				on();
			});
		};
	};
}
