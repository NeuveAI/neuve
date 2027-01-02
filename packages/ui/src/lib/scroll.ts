/** Single item in a scroll frame. */
type FrameItem = {
	top: number;
	height: number;
	bottom: number;
};

/** Pre-computed layout frame for virtual scrolling. */
export type Frame = {
	items: FrameItem[];
	total: number;
};

/** Build a layout frame from item count and a height-per-index function. */
export function frame(count: number, height: (index: number) => number, gap = 0, end = 0): Frame {
	let items: FrameItem[] = Array.from({ length: count });
	let y = 0;
	for (let i = 0; i < count; i++) {
		let h = height(i);
		items[i] = { top: y, height: h, bottom: y + h };
		y += h + gap;
	}
	return { items, total: (count > 0 ? y - gap : 0) + end };
}

/**
 * Binary search for the range of items visible in the viewport.
 * Returns `{ start, end }` where `end` is exclusive.
 */
export function visible(
	frame: Frame,
	scroll: number,
	viewport: number,
	overscan = 0,
): { start: number; end: number } {
	let { items } = frame;
	if (items.length === 0) return { start: 0, end: 0 };

	let min = scroll - overscan;
	let max = scroll + viewport + overscan;

	let low = 0;
	let high = items.length;
	while (low < high) {
		let mid = (low + high) >> 1;
		if (items[mid]!.bottom > min) high = mid;
		else low = mid + 1;
	}
	let start = low;

	low = start;
	high = items.length;
	while (low < high) {
		let mid = (low + high) >> 1;
		if (items[mid]!.top >= max) high = mid;
		else low = mid + 1;
	}

	return { start, end: low };
}

/** What scrolls a view: the element around it marked `data-scroll-stack`, which scrolls every view in it as one, or the view itself. */
export function scroller(view: HTMLElement): HTMLElement {
	return view.closest<HTMLElement>("[data-scroll-stack]") ?? view;
}

/** Where in a view the part on show starts, negative while the view starts further down its stack, and how tall that part can be. */
export function shown(view: HTMLElement) {
	let by = scroller(view);
	let top = by === view ? view.scrollTop : by.getBoundingClientRect().top - view.getBoundingClientRect().top;
	return { by, top, height: by.clientHeight };
}

const INTENT = 500;
const INPUTS = ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"] as const;

/** Whether a scroll of `el` now is the person's own: their wheel, touch, press or key on it just before. */
export function intent(el: HTMLElement) {
	let at = Number.NEGATIVE_INFINITY;
	let mark = () => {
		at = performance.now();
	};
	for (let input of INPUTS) el.addEventListener(input, mark, { passive: true });
	return {
		manual: () => performance.now() - at < INTENT,
		stop: () => {
			for (let input of INPUTS) el.removeEventListener(input, mark);
		},
	};
}
