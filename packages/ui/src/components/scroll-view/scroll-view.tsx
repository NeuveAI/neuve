import {
	type ComponentPropsWithRef,
	type ReactNode,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import { createPortal, flushSync } from "react-dom";

import { useLocalAtom } from "../../hooks/use-local-atom";
import * as scroll from "../../lib/scroll";
import { cn } from "../../lib/utils";
import { useScrollStack } from "./scroll-stack";

const EMPTY: scroll.Frame = { items: [], total: 0 };
const QUIET = 200;

/** Imperative handle exposed via ref. */
type ScrollViewHandle = {
	/** Scroll to the item at the given index. */
	scrollTo: (index: number) => void;
	/** Brings an element inside the view back into sight; if that scrolls, the view stops following its end. */
	keep: (element: Element) => void;
	/** Stops following the end, so that what is about to grow or shrink moves nothing above it. */
	stay: () => void;
	/** Goes to the end and follows it, as a view that starts there does. */
	follow: () => void;
	/** The viewport element — useful for translating screen coordinates into canvas-relative ones. */
	viewport(): HTMLDivElement | null;
};

type ScrollViewRange = {
	start: number;
	end: number;
	pinned: boolean;
	/** Whether it is what the person reads or comes before that in its stack. Always so for a view that scrolls by itself. */
	read: boolean;
};

type ScrollViewHeight = (index: number, width: number) => number;
type ScrollViewRender = (index: number, width: number) => ReactNode;

type ScrollViewProps = Omit<ComponentPropsWithRef<"div">, "children" | "onScrollEnd" | "ref"> & {
	/** Total number of items. */
	count: number;
	/** Height getter — receives item index and viewport width. */
	height: ScrollViewHeight;
	/** Gap between items in pixels. */
	gap?: number;
	/** Additional scrollable space after the final item. */
	end?: number;
	/** Extra pixels to render above and below the viewport. */
	overscan?: number;
	/** Render callback — receives item index and viewport width. */
	children: ScrollViewRender;
	/** Each item's identity, so the item in view stays in place when items arrive above it. */
	itemKey?: (index: number) => string | undefined;
	/** Whether an item cut off at the top that gets shorter keeps its end in place, and with it all after it, instead of its start. */
	keepsEnd?: (index: number) => boolean;
	/**
	 * The identity of the oldest content. When it changes, older content arrived above everything
	 * shown, so the reader keeps their distance from the end, even inside an item that grew, and the
	 * range is reported again.
	 */
	head?: string;
	/** Called with the actually visible item range, bottom-pinned state and whether what is read is in it or after it. */
	onRangeChange?: (range: ScrollViewRange) => void;
	/** Called when native scrolling starts changing the viewport. */
	onScrollStart?: () => void;
	/** Called when native scrolling settles. */
	onScrollEnd?: () => void;
	ref?: React.Ref<ScrollViewHandle>;
};

/**
 * Virtualized scroll container — imperative DOM positioning with React portals for content. In a
 * `ScrollStack` it is as tall as its items, and the stack scrolls it and keeps the reader's place.
 */
function ScrollView(
	{
		count,
		height,
		gap = 0,
		end = 0,
		overscan = 300,
		children,
		itemKey,
		keepsEnd,
		head,
		onRangeChange,
		onScrollStart,
		onScrollEnd,
		className,
		ref,
		...props
	}: ScrollViewProps,
) {
	let stack = useScrollStack();
	let viewport = useRef<HTMLDivElement>(null);
	let canvas = useRef<HTMLDivElement>(null);
	let cache = useRef(new Map<number, HTMLDivElement>());
	let range = useRef({ start: 0, end: 0 });
	let raf = useRef(0);
	let pin = useRef(!stack);
	let manual = useRef((): boolean => false);
	let pending = useRef<number | null>(null);
	let measured = useRef(0);
	let resized = useRef(false);
	let scrolling = useRef(false);
	let project = useRef<(flush: boolean) => void>(() => {});
	let identify = useRef(itemKey);
	let headShown = useRef(head);
	// The first visible item with an identity, as of the last projection.
	let anchor = useRef<{ index: number; key: string } | null>(null);
	let report = useRef(onRangeChange);
	let started = useRef(onScrollStart);
	let settled = useRef(onScrollEnd);
	let reported = useRef<ScrollViewRange>({ start: -1, end: -1, pinned: false, read: false });
	let [visible, setVisible] = useLocalAtom(() => ({ start: 0, end: 0 }));
	let [width, setWidth] = useLocalAtom(() => 0);
	// Wait for a measured viewport width before building the frame, otherwise width=0 can
	// inflate the initial visible range and trigger a very expensive first render.
	let ready = width > 0;

	let heightAt = useMemo(() => (i: number) => height(i, width), [height, width]);
	let frame = useMemo(() => ready ? scroll.frame(count, heightAt, gap, end) : EMPTY, [
		count,
		end,
		gap,
		heightAt,
		ready,
	]);
	let prevFrame = useRef(frame);
	let frameRef = useRef(frame);

	function notify(range: ScrollViewRange) {
		let prev = reported.current;
		if (prev.start === range.start && prev.end === range.end && prev.pinned === range.pinned && prev.read === range.read) {
			return;
		}
		reported.current = range;
		report.current?.(range);
	}

	/** Goes along with what is read in the view, which `moved` down so far in it. */
	let move = (el: HTMLElement, moved: number) => {
		if (stack) stack.settle(el, moved);
		else el.scrollTop = Math.max(0, Math.min(Math.max(0, frame.total - el.clientHeight), el.scrollTop + moved));
	};

	let jump = (index: number, flush: boolean) => {
		let el = viewport.current;
		let item = frameRef.current.items[index];
		if (!el || !item) return false;

		pin.current = false;
		let { by, top, height } = scroll.shown(el);
		by.scrollTop += Math.max(0, item.top - Math.max(0, (height - item.height) / 2)) - top;
		project.current(flush);
		return true;
	};

	useImperativeHandle(ref, () => ({
		scrollTo(index: number) {
			if (jump(index, true)) return;
			if (!ready || !viewport.current) pending.current = index;
		},
		keep(element: Element) {
			let from = viewport.current?.scrollTop;
			element.scrollIntoView({ block: "nearest" });
			if (viewport.current?.scrollTop === from) return;
			pin.current = false;
			project.current(false);
		},
		stay() {
			pin.current = false;
			stack?.follow();
		},
		follow() {
			let el = viewport.current;
			if (!el) return;
			pin.current = true;
			el.scrollTop = el.scrollHeight;
			project.current(true);
		},
		viewport() {
			return viewport.current;
		},
	}));

	useLayoutEffect(() => {
		frameRef.current = frame;
		identify.current = itemKey;
		report.current = onRangeChange;
		started.current = onScrollStart;
		settled.current = onScrollEnd;
		project.current = (flush) => {
			let el = viewport.current;
			let cvs = canvas.current;
			if (!el || !cvs) return;
			if (!ready) return;

			let f = frameRef.current;
			if (resized.current && pin.current) {
				el.scrollTop = Math.max(0, f.total - el.clientHeight);
			}
			resized.current = false;

			let { top, height } = scroll.shown(el);
			let bottom = f.total - top - height < 1;
			if (bottom || manual.current()) {
				pin.current = bottom && !stack;
			} else if (pin.current) {
				el.scrollTop = Math.max(0, f.total - el.clientHeight);
				top = el.scrollTop;
				bottom = true;
			}

			let { start, end } = scroll.visible(f, top, height, overscan);
			let prev = range.current;
			let overlapStart = Math.max(start, prev.start);
			let overlapEnd = Math.min(end, prev.end);

			for (let i = prev.start; i < Math.min(prev.end, start); i++) {
				let node = cache.current.get(i);
				if (node) {
					node.remove();
					cache.current.delete(i);
				}
			}
			for (let i = Math.max(prev.start, end); i < prev.end; i++) {
				let node = cache.current.get(i);
				if (node) {
					node.remove();
					cache.current.delete(i);
				}
			}

			let place = (i: number): HTMLDivElement | null => {
				let item = f.items[i];
				if (!item) return null;
				let node = cache.current.get(i);
				if (!node) {
					node = document.createElement("div");
					cache.current.set(i, node);
				}
				node.style.cssText =
					`position:absolute;top:${item.top}px;height:${item.height}px;contain:size style;content-visibility:auto;inset-inline:0;`;
				return node;
			};

			if (overlapStart >= overlapEnd) {
				for (let i = start; i < end; i++) {
					let node = place(i);
					if (node && !node.parentNode) cvs.appendChild(node);
				}
			} else {
				let anchor = cache.current.get(overlapStart) || null;
				for (let i = overlapStart - 1; i >= start; i--) {
					let node = place(i);
					if (!node) continue;
					if (anchor) {
						if (node.parentNode !== cvs || node.nextSibling !== anchor) {
							cvs.insertBefore(node, anchor);
						}
					} else if (!node.parentNode) {
						cvs.appendChild(node);
					}
					anchor = node;
				}
				for (let i = overlapStart; i < overlapEnd; i++) place(i);
				for (let i = overlapEnd; i < end; i++) {
					let node = place(i);
					if (node && !node.parentNode) cvs.appendChild(node);
				}
			}

			if (prev.start !== start || prev.end !== end) {
				range.current = { start, end };
				let update = () => setVisible({ start, end });
				if (flush) flushSync(update);
				else update();
			}

			let exact = scroll.visible(f, top, height);
			anchor.current = null;
			for (let i = exact.start; i < exact.end && identify.current; i++) {
				let key = identify.current(i);
				if (key) {
					anchor.current = { index: i, key };
					break;
				}
			}
			notify({ ...exact, pinned: bottom, read: !stack || stack.reads(el) });
		};
	});

	useEffect(() => {
		let el = viewport.current;
		if (!el) return;
		let active = true;

		let schedule = () => {
			if (raf.current) return;
			raf.current = requestAnimationFrame(() => {
				raf.current = 0;
				project.current(true);
			});
		};
		// Browsers send no scrollend when they clamp scrollTop after content shrinks, so a
		// quiet period also ends a scroll; otherwise onScrollEnd never runs.
		let quiet: ReturnType<typeof setTimeout> | undefined;
		let onscroll = () => {
			if (!scrolling.current) {
				scrolling.current = true;
				started.current?.();
			}
			clearTimeout(quiet);
			quiet = setTimeout(done, QUIET);
			schedule();
		};
		let done = () => {
			clearTimeout(quiet);
			if (!scrolling.current) return;
			scrolling.current = false;
			settled.current?.();
		};
		let by = scroll.scroller(el);
		let person = scroll.intent(el);
		manual.current = person.manual;

		let observer = new ResizeObserver((entries) => {
			let entry = entries[0];
			if (!entry) return;
			let next = Math.round(entry.contentRect.width);
			resized.current = true;
			if (next === measured.current) {
				schedule();
				return;
			}
			measured.current = next;
			// Commit synchronously so the frame (which is width-derived) stays in
			// sync with the live container width. Deferring through React's async
			// scheduler lets the browser paint a frame where container CSS width
			// is already new but item node.style.height is still from the old
			// frame, which clips content due to `contain: size`.
			flushSync(() => setWidth(next));
			schedule();
		});
		observer.observe(el);
		// What changes around a view in a stack can bring other rows of it on screen.
		let around = new ResizeObserver(schedule);
		if (by !== el) for (let each of [by, by.firstElementChild!]) around.observe(each);
		by.addEventListener("scroll", onscroll, { passive: true });
		by.addEventListener("scrollend", done, { passive: true });
		schedule();

		document.fonts.ready.then(() => {
			if (active) schedule();
		});

		return () => {
			active = false;
			clearTimeout(quiet);
			observer.disconnect();
			around.disconnect();
			by.removeEventListener("scroll", onscroll);
			by.removeEventListener("scrollend", done);
			person.stop();
			cancelAnimationFrame(raf.current);
			raf.current = 0;
			scrolling.current = false;
			for (let [, node] of cache.current) node.remove();
			cache.current.clear();
			range.current = { start: 0, end: 0 };
		};
	}, []);

	useLayoutEffect(() => {
		let el = viewport.current;
		if (!el || !ready) return;

		let prev = prevFrame.current;
		prevFrame.current = frame;
		let above = headShown.current !== head;
		headShown.current = head;
		let read = anchor.current;
		let found = above && prev !== frame ? arrived(read, identify.current, frame.items.length) : undefined;
		let shift = found ?? 0;
		if (shift) {
			// Items that arrived above take the lower numbers, and every shown item keeps its container,
			// so what it holds on screen, such as a selection, stays.
			cache.current = new Map([...cache.current].map(([i, node]) => [i + shift, node]));
			range.current = { start: range.current.start + shift, end: range.current.end + shift };
			setVisible(range.current);
		}

		let target = pending.current;
		if (target !== null && jump(target, false)) {
			pending.current = null;
		} else if (pin.current) {
			el.scrollTop = Math.max(0, frame.total - el.clientHeight);
		} else if (prev !== frame && prev.items.length > 0 && above) {
			// The item in view keeps its distance from the reader by its bottom, which stays as older
			// content joins it or arrives above it, whatever arrives below in the same frame.
			let was = found !== undefined && read ? prev.items[read.index] : undefined;
			let now = found !== undefined && read ? frame.items[read.index + shift] : undefined;
			let moved = was && now ? now.top + now.height - was.top - was.height : frame.total - prev.total;
			move(el, moved);
			// Older content can join the item at the top and leave the range as it was; reporting it
			// again lets a reader still at the top ask for the page before.
			reported.current = { start: -1, end: -1, pinned: false, read: false };
		} else if (prev !== frame && prev.items.length > 0) {
			let { top, height } = scroll.shown(el);
			let { start } = scroll.visible(prev, top, height);
			let from = start;
			let to = start;
			let held = anchor.current;
			for (let i = 0; held && i < frame.items.length; i++) {
				if (identify.current?.(i) !== held.key) continue;
				from = held.index;
				to = i;
				break;
			}
			let prevItem = prev.items[from];
			let nextItem = frame.items[to];
			if (prevItem && nextItem) {
				let moved = nextItem.top - prevItem.top;
				if (top > prevItem.top && nextItem.height < prevItem.height && keepsEnd?.(to)) moved -= prevItem.height - nextItem.height;
				move(el, moved);
			}
		}

		project.current(false);
	}, [frame, ready, head]);

	// Until the layout effect renumbers the containers, items that arrived above shift the rest.
	let shift = headShown.current !== head && prevFrame.current !== frame
		? arrived(anchor.current, itemKey, frame.items.length) ?? 0
		: 0;
	return (
		<div
			ref={viewport}
			data-slot="scroll-view"
			className={cn("relative overflow-auto", className)}
			{...props}
		>
			<div ref={canvas} className="relative" style={{ height: frame.total }} />
			{Array.from({ length: visible.end - visible.start }, (_, i) => {
				let idx = visible.start + shift + i;
				if (!frame.items[idx]) return null;
				let container = cache.current.get(idx - shift);
				if (!container) return null;
				return createPortal(children(idx, width), container, slot(container));
			})}
		</div>
	);
}

/** How many items arrived above the item in view, found again by its identity; none if it wasn't. */
function arrived(
	held: { index: number; key: string } | null,
	key: ((index: number) => string | undefined) | undefined,
	count: number,
): number | undefined {
	if (!held || !key) return;
	for (let i = held.index; i < count; i++) if (key(i) === held.key) return i - held.index;
}

// Each container's own identity: an item keeps its container as items arrive around it, so keying
// its content by the container keeps that content mounted.
let slots = new WeakMap<HTMLDivElement, string>();
let made = 0;
function slot(container: HTMLDivElement): string {
	let id = slots.get(container);
	if (!id) slots.set(container, id = String(++made));
	return id;
}

export { ScrollView };
export type {
	ScrollViewHandle,
	ScrollViewRange,
};
