import { type ComponentPropsWithoutRef, createContext, use, useEffect, useMemo, useRef } from "react";

type Stack = {
	/** Keeps the person's place after a change in `view`, in which what they read there `moved` down so far. */
	settle: (view: Element, moved: number) => void;
	/**
	 * Goes to the end of a section and stays at it as the content changes, until the person scrolls.
	 * One that fits is shown from its start. Given none, it follows nothing.
	 */
	follow: (section?: HTMLElement) => void;
	/**
	 * Whether `view` holds what the person reads or comes before it, where older rows arrive above all they read.
	 * They read the first section until they first scroll or ask for one.
	 */
	reads: (view: Element) => boolean;
};

const StackContext = createContext<Stack | null>(null);

/** The area that scrolls the views around this one, or null for a view that scrolls by itself. */
const useScrollStack = () => use(StackContext);

/**
 * One area that scrolls several views as one. Its child holds sections, each a header and then blocks,
 * of which one marked `data-placeholder` has nothing to read yet. Whatever changes, the block that
 * the person reads stays where it is on screen, and at the end they stay at the end. They read what
 * they saw most of when they last scrolled, or what they last opened or closed: only they change it.
 * Once it goes or leaves the view, they read what came before it, never what comes after.
 */
function ScrollStack({ children, ...props }: Omit<ComponentPropsWithoutRef<"div">, "style">) {
	let area = useRef<HTMLDivElement>(null);
	let place = useMemo(() => keeper(() => area.current), []);
	useEffect(() => {
		let el = area.current!;
		let settle = () => place.settle();
		// It answers after layout and before paint, so a change is never seen out of place.
		let observer = new ResizeObserver(settle);
		observer.observe(el);
		observer.observe(el.firstElementChild!);
		el.addEventListener("scroll", settle, { passive: true });
		return () => {
			observer.disconnect();
			el.removeEventListener("scroll", settle);
		};
	}, [place]);
	return (
		<StackContext value={place}>
			{/* The browser keeps no place when a style of what it holds changes, as a view's rows do. */}
			<div
				ref={area}
				data-scroll-stack
				style={{ overflowAnchor: "none" }}
				onClickCapture={event => place.press(event.target as Element)}
				onKeyDown={event => {
					if (event.key === "Tab" && event.target === area.current) place.enter();
				}}
				{...props}
			>
				{children}
			</div>
		</StackContext>
	);
}

/** Moves the area only by as much as its content moved what is kept, and takes any other move for the person's. */
function keeper(area: () => HTMLElement | null) {
	let followed: Element | undefined;
	// What the person went to the end of, which they then read. Content that got shorter can bring the end to them too.
	let asked: Element | undefined;
	let read: { block: Element; top: number } | undefined;
	let last = 0;
	let opened = true;

	let settle = (view?: Element, moved = 0) => {
		let el = area();
		// One that is hidden has no layout, and keeps what it held.
		if (!el?.clientHeight) return;
		let content = el.firstElementChild!;
		let max = el.scrollHeight - el.clientHeight;
		// Past an end while it bounces, it is at that end.
		let at = () => Math.max(0, Math.min(el.scrollTop, max));
		let now = at();
		// Content that got shorter took the area back to its new end.
		last = Math.min(last, max);
		let scrolled = now - last;
		if (Math.abs(scrolled) >= 1) {
			followed = asked = undefined;
			opened = false;
		}
		let box = el.getBoundingClientRect();
		let off = 0;
		if (followed) {
			let { top, bottom, height } = followed.getBoundingClientRect();
			off = height > el.clientHeight ? bottom - box.top - el.clientHeight : top - box.top;
		} else if (read?.block.checkVisibility()) {
			off = read.block.getBoundingClientRect().top - box.top - (read.top - scrolled);
			if (view && read.block.contains(view)) off += moved;
		}
		let bottom = box.top + el.clientHeight;
		let stays = Math.abs(scrolled) < 1;
		// A scroll that starts slowly adds up to a pixel before it counts.
		if (stays && Math.abs(off) < 1 && (followed || read && max - last >= 1 && shown(read.block, box.top, bottom) > 0)) return;
		if (Math.abs(off) >= 1) el.scrollTop = now + off;
		last = at();
		// An empty area has no end to be at.
		if (!followed && max - last < 1 && content.childElementCount > 0) {
			followed = content;
			// They can scroll to nothing in one that fits.
			if (!stays || max < 1) asked = content;
		}
		let block = opened ? content.firstElementChild : reading(content, box.top, bottom, read?.block, stays && !asked);
		read = block ? { block, top: block.getBoundingClientRect().top - box.top } : undefined;
	};
	return {
		settle,
		follow(section?: HTMLElement) {
			last = area()!.scrollTop;
			followed = asked = section;
			if (!section) return;
			opened = false;
			settle();
		},
		/** Keeps what opens or closes at a press where it is, also in a block that takes up less of the area than another. */
		press(target: Element) {
			let block = target.closest("summary, [aria-expanded]:not([aria-haspopup])")?.closest("[data-scroll-stack] > * > * > :not(header)");
			if (block) read = { block, top: block.getBoundingClientRect().top - area()!.getBoundingClientRect().top };
		},
		/** Puts the keyboard, while it is on the area itself, on the header over what is read, for Tab to go on from there. */
		enter() {
			read?.block.parentElement!.querySelector("header")?.focus({ preventScroll: true });
		},
		reads(view: Element) {
			let at = asked ?? read?.block;
			return !!at && at.compareDocumentPosition(view) !== Node.DOCUMENT_POSITION_FOLLOWING;
		},
	};
}

/** How much of the block is in view, and nothing or less for one that is out of it. */
function shown(block: Element, top: number, bottom: number) {
	let box = block.getBoundingClientRect();
	return Math.min(box.bottom, bottom) - Math.max(box.top, top);
}

/**
 * The block being read: the one that takes up most of the area, or `before` while none has anything in it.
 * One that has nothing to read yet counts below `before`, as it is what the person went on to.
 * With `stays` it is `before` while any of it is in view, and then no later one, nearest to it if none is in view.
 */
function reading(content: Element, top: number, bottom: number, before?: Element, stays?: boolean): Element | undefined {
	// None can have more than one with over half. It spares the rest from being measured, which halves the boxes read in a scroll.
	if (before && shown(before, top, bottom) > (stays ? 0 : (bottom - top) / 2)) return before;
	let blocks = [...content.querySelectorAll(":scope > * > :not(header, [hidden])")].filter(block => {
		let below = before?.compareDocumentPosition(block) === Node.DOCUMENT_POSITION_FOLLOWING;
		return block === before || (below ? !stays : !block.matches("[data-placeholder]"));
	});
	let read = (stays ? blocks.at(-1) : undefined) ?? before;
	let most = 0;
	for (let block of blocks) {
		let size = shown(block, top, bottom);
		if (size <= most) continue;
		read = block;
		most = size;
	}
	return read;
}

export { ScrollStack, useScrollStack };
