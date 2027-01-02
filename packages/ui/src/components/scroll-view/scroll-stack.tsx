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
 * the person sees most of stays where it is on screen, and at the end they stay at the end.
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
			followed = undefined;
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
		// A scroll that starts slowly adds up to a pixel before it lets go.
		if (followed && Math.abs(off) < 1) return;
		if (Math.abs(off) >= 1) el.scrollTop = now + off;
		last = at();
		// An empty area has no end to be at.
		if (!followed && max - last < 1 && content.childElementCount > 0) followed = content;
		let block = opened ? content.firstElementChild : reading(content, box.top, box.top + el.clientHeight, read?.block);
		read = block ? { block, top: block.getBoundingClientRect().top - box.top } : undefined;
	};
	return {
		settle,
		follow(section?: HTMLElement) {
			last = area()!.scrollTop;
			followed = section;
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
			let at = followed ?? read?.block;
			return !!at && at.compareDocumentPosition(view) !== Node.DOCUMENT_POSITION_FOLLOWING;
		},
	};
}

/** The block being read: the one that takes up most of the area, or `before` while none has anything in it. */
function reading(content: Element, top: number, bottom: number, before?: Element): Element | undefined {
	let seen = (block: Element) => {
		let box = block.getBoundingClientRect();
		return Math.min(box.bottom, bottom) - Math.max(box.top, top);
	};
	// None can have more than one with over half. It spares the rest from being measured, which halves the boxes read in a scroll.
	if (before && seen(before) > (bottom - top) / 2) return before;
	let read = before;
	let most = 0;
	for (let block of content.querySelectorAll(":scope > * > :not(header, [data-placeholder])")) {
		let size = seen(block);
		if (size <= most) continue;
		read = block;
		most = size;
	}
	return read;
}

export { ScrollStack, useScrollStack };
