import { type FocusEvent, type KeyboardEvent, useRef } from "react";

import type { ScrollViewHandle } from "../scroll-view/scroll-view";

/** What a message or a card in the chat has on it, so the keyboard stops there as one row. */
const ROW = "[data-row]";
const CONTROL =
	"a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [data-scroller]";
/** Controls that use the arrow keys themselves. */
const OWN_ARROWS = "input, textarea, select, [contenteditable], [role=tab]";

const seen = (element: HTMLElement) =>
	element.checkVisibility({ visibilityProperty: true })
	&& (!element.matches("[data-scroller]") || element.scrollWidth > element.clientWidth);

/** Everything Up and Down stop at, top to bottom: each row, and each control outside a row. */
function stops(view: HTMLElement): HTMLElement[] {
	return [...view.querySelectorAll<HTMLElement>(`${ROW}, ${CONTROL}`)].filter(element =>
		(element.matches(ROW) || !element.closest(ROW)) && seen(element)
	);
}

type Options = {
	view: () => HTMLElement | null | undefined;
	/** Brings an element into view. */
	keep: ScrollViewHandle["keep"];
	/** The keyboard moved to the message `uid`, or to something that is in none. */
	onMove: (uid: string | null) => void;
};

/**
 * Makes a chat one Tab stop. Tab enters it where the keyboard last was, or at the newest message in
 * view. Up and Down go from row to row, scrolling first through one that reaches past the view; Left
 * and Right go through the controls in a row. Tab leaves the chat.
 *
 * `edge` belongs on an empty element on each side of the chat, which the browser's own Tab order
 * enters and leaves by.
 */
export function useChatKeys({ view, keep, onMove }: Options) {
	let place = useRef<HTMLElement | null>(null);
	let start = useRef<HTMLSpanElement | null>(null);
	let end = useRef<HTMLSpanElement | null>(null);
	let leaving = useRef(false);
	// Set by the keyboard and cleared by the pointer: which of the two the person is using.
	let active = useRef(false);

	let focus = (element: HTMLElement) => {
		if (!element.matches(CONTROL)) element.tabIndex = -1;
		element.focus({ preventScroll: true });
	};
	let go = (element: HTMLElement) => {
		active.current = true;
		focus(element);
		keep(element);
	};
	let nearest = () => {
		let root = view();
		if (!root) return;
		if (place.current && root.contains(place.current)) return place.current;
		let box = root.getBoundingClientRect();
		let shown = stops(root).filter(element => {
			let { top, bottom } = element.getBoundingClientRect();
			return bottom > box.top && top < box.bottom;
		});
		return shown.findLast(element => element.matches(ROW)) ?? shown.at(-1);
	};

	let onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		let root = view();
		let target = event.target;
		if (!(target instanceof HTMLElement) || !root?.contains(target)) return;
		// A toolbar takes the arrows at its ends too, where it moves nothing.
		let ended = document.activeElement === target && target.closest("[role=toolbar]");
		if (event.defaultPrevented && !ended) return;
		active.current = true;
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		if (event.key === "Tab") {
			leaving.current = true;
			(event.shiftKey ? start : end).current?.focus({ preventScroll: true });
			leaving.current = false;
			return;
		}
		if (event.shiftKey || target.matches(OWN_ARROWS)) return;
		let row = target.closest<HTMLElement>(ROW);
		let next: HTMLElement | undefined;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			let down = event.key === "ArrowDown";
			let from = row ?? target;
			let box = root.getBoundingClientRect();
			let { top, bottom } = from.getBoundingClientRect();
			if (down ? bottom > box.bottom + 1 : top < box.top - 1) return;
			// By place and not by index: a step without a button has the keyboard only when the chat lands on it.
			let past = (way: number) => (element: HTMLElement) => !!(from.compareDocumentPosition(element) & way);
			let list = stops(root);
			next = down ? list.find(past(Node.DOCUMENT_POSITION_FOLLOWING)) : list.findLast(past(Node.DOCUMENT_POSITION_PRECEDING));
		} else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
			let right = event.key === "ArrowRight";
			if (target.matches("[data-scroller]")) {
				let left = target.scrollWidth - target.clientWidth - target.scrollLeft;
				if (right ? left > 1 : target.scrollLeft > 0) return;
			}
			if (!row) return;
			let list = [row, ...[...row.querySelectorAll<HTMLElement>(CONTROL)].filter(seen)];
			let at = list.indexOf(target);
			next = at < 0 ? undefined : list[at + (right ? 1 : -1)];
		}
		if (!next) return;
		event.preventDefault();
		go(next);
	};

	let onFocus = (event: FocusEvent<HTMLElement>) => {
		let target = event.target;
		if (!(target instanceof HTMLElement) || !view()?.contains(target)) return;
		place.current = target;
		if (active.current) onMove(target.closest<HTMLElement>("[data-message-id]")?.dataset.messageId ?? null);
	};

	let enter = (event: FocusEvent<HTMLElement>) => {
		if (leaving.current) return;
		let element = nearest();
		if (!element) return;
		// A popup that closes under the pointer leaves the focus here too, and moves nothing.
		if (event.target.matches(":focus-visible")) go(element);
		else focus(element);
	};

	return {
		/** Whether the person last used the keyboard here, and not the pointer. */
		active,
		go,
		/** Scrolling takes away a message out of view, and the keyboard with it; this puts it back on one in view. */
		recover() {
			if (!active.current || !place.current || place.current.isConnected) return;
			if (document.activeElement !== document.body) return;
			let element = nearest();
			if (element) focus(element);
		},
		view: { onKeyDown, onFocus },
		start: { ref: start, tabIndex: 0, onFocus: enter },
		end: { ref: end, tabIndex: 0, onFocus: enter },
	};
}
