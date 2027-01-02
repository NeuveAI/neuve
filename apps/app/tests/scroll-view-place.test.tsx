// Why: older turns load above the reader while a reply streams below. The row being read must stay
// where it is on screen, and rows on screen must not be drawn again, or a selection in them is lost.
import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
const view = dom.window as unknown as Window & typeof globalThis;
Object.defineProperty(view.HTMLElement.prototype, "clientHeight", { get: () => 250 });
// As in a browser, never less than the height.
Object.defineProperty(view.HTMLElement.prototype, "scrollHeight", { get: () => 250 });
Object.defineProperty(view.HTMLElement.prototype, "scrollTop", {
	get() {
		return (this as { top?: number }).top ?? 0;
	},
	set(value: number) {
		(this as { top?: number }).top = value;
	},
});
class Resize {
	constructor(private notify: (entries: { contentRect: { width: number } }[]) => void) {}
	observe() {
		this.notify([{ contentRect: { width: 800 } }]);
	}
	disconnect() {}
}
Object.assign(globalThis, {
	window: view,
	document: view.document,
	navigator: view.navigator,
	HTMLElement: view.HTMLElement,
	Node: view.Node,
	customElements: view.customElements,
	ResizeObserver: Resize,
	requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	IS_REACT_ACT_ENVIRONMENT: true,
});
(view.document as unknown as { fonts: { ready: Promise<void> } }).fonts = { ready: Promise.resolve() };

pageGlobals(window);
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ScrollStack, ScrollView, useScrollStack } = await import("@ace/ui");

type Row = { key: string; label: string; height?: number };
const rows = (prefix: string, count: number): Row[] =>
	Array.from({ length: count }, (_, i) => ({ key: `${prefix}${i}`, label: `${prefix}${i}` }));
const settle = () => act(async () => void await new Promise((done) => setTimeout(done, 20)));

/** A timeline of 100 px rows; the oldest row's key is the scroll view's head, as the timeline passes it. */
async function timeline(shown: Row[], reported: { start: number }[] = []) {
	const element = document.body.appendChild(document.createElement("div"));
	const root = createRoot(element);
	const draw = async (next: Row[], head = next[0]!.key) => {
		await act(async () =>
			root.render(
				<ScrollView
					count={next.length}
					height={(i) => next[i]!.height ?? 100}
					itemKey={(i) => next[i]!.key}
					head={head}
					onRangeChange={(range) => reported.push(range)}
				>
					{(i) => <p data-label={next[i]!.label}>{next[i]!.label}</p>}
				</ScrollView>,
			)
		);
		await settle();
	};
	await draw(shown);
	const scroller = element.firstElementChild as HTMLElement;
	return {
		draw,
		row: (label: string) => element.querySelector(`[data-label="${label}"]`),
		/** Where a row sits from the top of the view, in px. */
		offset: (label: string, all: Row[]) => all.findIndex((row) => row.label === label) * 100 - scroller.scrollTop,
		/** Leaves the bottom the way a person's wheel does. */
		read: async (top: number) => {
			scroller.scrollTop = top;
			scroller.dispatchEvent(new view.Event("wheel"));
			scroller.dispatchEvent(new view.Event("scroll"));
			await settle();
		},
	};
}

test("the row being read stays in place when a page lands above, even with a new row below", async () => {
	for (const below of [[], [{ key: "new", label: "new" }]]) {
		const shown = rows("m", 10);
		const chat = await timeline(shown);
		await chat.read(300);
		const before = chat.offset("m3", shown);
		const next = [...rows("o", 3), ...shown, ...below];
		await chat.draw(next);
		expect(chat.offset("m3", next)).toBe(before);
	}
});

test("rows on screen are not drawn again when older rows arrive or a step joins the newest group", async () => {
	const shown = [{ key: "m1", label: "M1" }, { key: "m2", label: "M2" }, { key: "a4", label: "turn" }];
	const chat = await timeline(shown);
	const read = chat.row("M2");
	const turn = chat.row("turn");
	// A step joins the running turn: its key is its newest row, which changes.
	const grown = [shown[0]!, shown[1]!, { key: "a5", label: "turn" }];
	await chat.draw(grown);
	expect(chat.row("turn")).toBe(turn);
	// Older rows arrive above, and a row below in the same render.
	await chat.draw([...rows("o", 2), ...grown, { key: "n1", label: "N1" }]);
	expect(chat.row("M2")).toBe(read);
	expect(chat.row("turn")).toBe(turn);
});

test("a reader at the top is told again when older steps join the folded turn there", async () => {
	// A folded turn keeps its height and key as older steps join it, so only its oldest step changes.
	const turn = [{ key: "a39", label: "turn", height: 1000 }];
	const reported: { start: number }[] = [];
	const chat = await timeline(turn, reported);
	await chat.read(0);
	const before = reported.length;
	await chat.draw(turn, "a10");
	expect(reported.length).toBeGreaterThan(before);
	expect(reported.at(-1)!.start).toBe(0);
});

// Chrome gives whole pixels only. WebKit starts a scroll from the keyboard with less than one in a frame.
test("a scroll up from the end that starts with half a pixel a frame is not taken back", async () => {
	const element = document.body.appendChild(document.createElement("div"));
	await act(async () => createRoot(element).render(<ScrollStack><div><section><p /></section></div></ScrollStack>));
	const area = element.firstElementChild as HTMLElement;
	Object.defineProperty(area, "scrollHeight", { value: 1000 });
	area.getBoundingClientRect = () => new view.DOMRect(0, 0, 800, 250);
	for (const each of area.querySelectorAll("*")) each.getBoundingClientRect = () => new view.DOMRect(0, -area.scrollTop, 800, 1000);
	const scroll = (by: number) => {
		area.scrollTop += by;
		area.dispatchEvent(new view.Event("scroll"));
	};
	scroll(750);
	for (let frame = 0; frame < 10; frame++) scroll(-0.5);
	expect(area.scrollTop).toBe(745);
});

/** A stack 250 px high over sections of these blocks, each as high as `heights` says at the time and hidden at 0. */
async function stacked(heights: number[][]) {
	const element = document.body.appendChild(document.createElement("div"));
	let place!: NonNullable<ReturnType<typeof useScrollStack>>;
	const Sections = () => {
		place = useScrollStack()!;
		return heights.map((blocks, section) => <section key={section}>{blocks.map((_, block) => <p key={block} />)}</section>);
	};
	await act(async () => createRoot(element).render(<ScrollStack><div><Sections /></div></ScrollStack>));
	const area = element.firstElementChild as HTMLElement;
	const sum = (values: number[]) => values.reduce((all, each) => all + each, 0);
	const box = (top: number, height: number) => height ? new view.DOMRect(0, top - area.scrollTop, 800, height) : new view.DOMRect();
	Object.defineProperty(area, "scrollHeight", { get: () => Math.max(250, sum(heights.flat())) });
	area.getBoundingClientRect = () => new view.DOMRect(0, 0, 800, 250);
	const sections = [...area.querySelectorAll("section")];
	sections.forEach((section, at) => {
		const top = () => sum(heights.slice(0, at).flat());
		section.getBoundingClientRect = () => box(top(), sum(heights[at]!));
		section.querySelectorAll("p").forEach((block, index) => {
			block.getBoundingClientRect = () => box(top() + sum(heights[at]!.slice(0, index)), heights[at]![index]!);
			block.checkVisibility = () => !block.hidden;
		});
	});
	return {
		area,
		place,
		sections,
		/** Scrolls by so much, or with 0 takes in what `heights` says now. */
		scroll: (by: number) => {
			sections.forEach((section, at) => section.querySelectorAll("p").forEach((block, index) => (block.hidden = !heights[at]![index])));
			area.scrollTop += by;
			area.dispatchEvent(new view.Event("scroll"));
		},
	};
}

// Why: moves under a pixel did not count as the person's, so a slow scroll into the next part of the
// log left the part before it held still. A screen with two pixels to the point gives such moves.
test("a scroll by half a pixel a frame reads on into the next section, which then stays where it is", async () => {
	const heights = [[600], [600]];
	const { area, scroll } = await stacked(heights);
	scroll(300);
	for (let frame = 0; frame < 400; frame++) scroll(0.5);
	expect(area.scrollTop).toBe(500);
	heights[0]![0]! += 100;
	scroll(0);
	expect(area.scrollTop).toBe(600);
});

// Why: a request that filled the view left nothing of its agent's in it. When that agent asked again, the log jumped to where the gone request was taken to be.
test("a request that goes and comes back moves nothing while its agent's rows are out of view", async () => {
	const heights = [[600], [1000, 200], [600]];
	const { area, scroll } = await stacked(heights);
	scroll(1610);
	heights[1]![1] = 0;
	scroll(0);
	heights[1]![1] = 200;
	scroll(0);
	expect(area.scrollTop).toBe(1610);
});

// Why: the keyboard ends the following without a scroll. The section asked for was not what is read then, so work above it pushed it away.
test("a section asked for stays where it is once it is no longer followed", async () => {
	const heights = [[600], [600], [600]];
	const { area, place, sections, scroll } = await stacked(heights);
	place.follow(sections[1]);
	expect(area.scrollTop).toBe(950);
	place.follow();
	heights[0]![0]! += 100;
	scroll(0);
	expect(area.scrollTop).toBe(1050);
});

// Why: all that is loaded of an agent can be one folded group. In a log that fits, no scroll could ever ask for the turns before them.
test("every section of a stack that fits is read", async () => {
	const { place, sections, scroll } = await stacked([[100], [100]]);
	scroll(0);
	expect(place.reads(sections[1]!)).toBe(true);
});
