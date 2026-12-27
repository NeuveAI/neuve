/**
 * Gives the test process the classes and functions of `window` it lacks, and the page's own events and abort signals in
 * place of the process's. An element is visible unless its styles hide it, because the page has no layout.
 */
export function pageGlobals(window: object) {
	for (const name of Object.getOwnPropertyNames(window)) {
		if (!(name in globalThis) && /^[A-Z]/.test(name)) {
			Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
		}
	}
	const { AbortController, AbortSignal, CustomEvent, Element, Event, getComputedStyle } = window as unknown as typeof globalThis;
	Object.assign(globalThis, { AbortController, AbortSignal, CustomEvent, Event });
	Element.prototype.checkVisibility = function () {
		if (getComputedStyle(this).visibility === "hidden") return false;
		for (let at: Element | null = this; at; at = at.parentElement) if (getComputedStyle(at).display === "none") return false;
		return true;
	};
	(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
}
