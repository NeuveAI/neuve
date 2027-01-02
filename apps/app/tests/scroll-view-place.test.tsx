// Why: older turns load above the reader while a reply streams below. The row being read must stay
// where it is on screen, and rows on screen must not be drawn again, or a selection in them is lost.
import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
const view = dom.window as unknown as Window & typeof globalThis;
Object.defineProperty(view.HTMLElement.prototype, "clientHeight", { get: () => 250 });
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
const { ScrollStack, ScrollView } = await import("@ace/ui");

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

// Why: moves under a pixel did not count as the person's, so a slow scroll into the next part of the
// log left the part before it held still. A screen with two pixels to the point gives such moves.
test("a scroll by half a pixel a frame reads on into the next section, which then stays where it is", async () => {
	const element = document.body.appendChild(document.createElement("div"));
	await act(async () => createRoot(element).render(<ScrollStack><div><section><p /></section><section><p /></section></div></ScrollStack>));
	const area = element.firstElementChild as HTMLElement;
	const [first, second] = area.querySelectorAll("p");
	let above = 600;
	Object.defineProperty(area, "scrollHeight", { get: () => above + 600 });
	area.getBoundingClientRect = () => new view.DOMRect(0, 0, 800, 250);
	first!.getBoundingClientRect = () => new view.DOMRect(0, -area.scrollTop, 800, above);
	second!.getBoundingClientRect = () => new view.DOMRect(0, above - area.scrollTop, 800, 600);
	const scroll = (by: number) => {
		area.scrollTop += by;
		area.dispatchEvent(new view.Event("scroll"));
	};
	scroll(300);
	for (let frame = 0; frame < 400; frame++) scroll(0.5);
	expect(area.scrollTop).toBe(500);
	above += 100;
	scroll(0);
	expect(area.scrollTop).toBe(600);
});
