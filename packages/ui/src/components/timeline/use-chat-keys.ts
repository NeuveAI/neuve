import { type FocusEvent, type KeyboardEvent, useRef } from "react";

import { dropCaret } from "../../lib/drop-caret";
import { scroller } from "../../lib/scroll";
import type { ScrollViewHandle } from "../scroll-view/scroll-view";

/** What a message or a card in the chat has on it, so the keyboard stops there as one row. */
const ROW = "[data-row]";
const CONTROL = "a[href], button:not(:disabled), summary, [data-scroller]";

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
 * and Right go through the controls in a row. On the view itself they only scroll. Tab leaves the chat.
 *
 * `edge` belongs on an empty element on each side of the chat, which the browser's own Tab order
 * enters and leaves by.
 */
export function useChatKeys({ view, keep, onMove }: Options) {
	let place = useRef<HTMLElement | null>(null);
	// The row `place` is in, for when a control on it goes, as a message's buttons do under a dialog.
	let home = useRef<HTMLElement | null>(null);
	let start = useRef<HTMLSpanElement | null>(null);
	let end = useRef<HTMLSpanElement | null>(null);
	// Set by the keyboard and cleared by the pointer: which of the two the person is using.
	let active = useRef(false);

	let focus = (element: HTMLElement) => {
		if (element.tabIndex < 0) element.tabIndex = -1;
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
		for (let { current } of [place, home]) if (current && root.contains(current)) return current;
		let box = scroller(root).getBoundingClientRect();
		let shown = stops(root).filter(element => {
			let { top, bottom } = element.getBoundingClientRect();
			return bottom > box.top && top < box.bottom;
		});
		return shown.findLast(element => element.matches(ROW)) ?? shown.at(-1);
	};

	/** What scrolls the view as a section of a stack, if it is one. */
	let stack = () => {
		let root = view();
		let by = root && scroller(root);
		return by === root ? undefined : by;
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
			// A section lets go, or each one passed would call the keyboard back once its row has gone.
			if (stack()) active.current = false;
			(event.shiftKey ? start : end).current?.focus({ preventScroll: true });
			return;
		}
		if (event.shiftKey || target === root) return;
		let row = target.closest<HTMLElement>(ROW);
		let next: HTMLElement | undefined;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			let down = event.key === "ArrowDown";
			let from = row ?? target;
			let box = scroller(root).getBoundingClientRect();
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
		dropCaret();
		if (target === view()) return;
		place.current = target;
		home.current = target.closest<HTMLElement>(ROW);
		if (active.current) onMove(target.closest<HTMLElement>("[data-message-id]")?.dataset.messageId ?? null);
	};

	let enter = (event: FocusEvent<HTMLElement>) => {
		if (view()?.contains(event.relatedTarget)) return;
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
		/**
		 * Puts the keyboard back on a row in view when what it was on has gone, scrolled away or folded.
		 * A section of a stack without one hands it to what scrolls the stack, and takes it from its own
		 * edge, where Tab stops while no row is drawn, once there is one.
		 */
		recover() {
			if (place.current?.isConnected) return;
			let on = document.activeElement;
			let edge = !!on && (on === start.current || on === end.current);
			if (!edge && !(active.current && place.current && on === document.body)) return;
			let by = stack();
			if (edge && !by) return;
			let element = nearest();
			if (element) return edge ? go(element) : focus(element);
			// The rows that take the place of those that went are drawn by the next frame.
			if (by && !edge) requestAnimationFrame(() => {
				if (document.activeElement !== document.body) return;
				let row = nearest();
				if (!row) active.current = false;
				focus(row ?? by);
			});
		},
		view: { onKeyDown, onFocus },
		start: { ref: start, tabIndex: 0, onFocus: enter },
		end: { ref: end, tabIndex: 0, onFocus: enter },
	};
}
