import type { RefObject } from "react";

/** A ref for what can go while the keyboard is in it, which `to` then takes instead of the page. `to` is given what held it; `ref` is set too. */
export function leaving<Element extends HTMLElement>(to: (parent: HTMLElement | null) => HTMLElement | null, ref?: RefObject<Element | null>) {
	return (element: Element | null) => {
		if (ref) ref.current = element;
		let parent = element?.parentElement ?? null;
		return () => {
			let held = element?.contains(document.activeElement);
			// Refs let go on every draw, and before the element leaves the page.
			queueMicrotask(() => held && !element?.isConnected && document.activeElement === document.body && to(parent)?.focus({ preventScroll: true }));
		};
	};
}
