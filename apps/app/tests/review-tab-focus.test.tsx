// Why: a finished review that waits on a person must reach them without taking their keyboard. The
// layout holds it while they type in the pane it would cover, and it must still come forward once
// they leave that pane: a click inside the pane, or the window going to the background, is not
// leaving it, and a review is shown only once its tab is in front.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/", pretendToBeVisual: true });
const { window } = dom;
let box = { width: 1600, height: 900 };
class ResizeObserver {
	constructor(private callback: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
	observe() {
		this.callback([{ contentRect: box }]);
	}
	disconnect() {}
}
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	location: window.location,
	history: window.history,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
	ResizeObserver,
	CSS: { escape: (value: string) => value, supports: () => false },
});
Object.assign(window, { matchMedia: globalThis.matchMedia, ResizeObserver });
for (const name of ["customElements", "HTMLElement", "HTMLIFrameElement", "Element", "Node", "Text", "Event", "FocusEvent", "MouseEvent", "PointerEvent", "KeyboardEvent", "MutationObserver", "DOMRect", "AbortController", "AbortSignal"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

mock.module("../src/host", () => ({
	host: { status: "open", subscribe: () => () => {}, request: async () => {} },
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const Split = await import("@ace/split-tabs");
const { Layout: Shell } = await import("@ace/ui");
const { Layout } = await import("../src/layout/layout");
const { read, write } = await import("../src/layout/storage");

const review = "01M67KE42FHX345RCRHW57DRQ5";
const path = `/review/${"a".repeat(64)}/cycles/${review}`;
const reviews = {
	newest: { review, path },
	finished: [{ review, path, range: "b..h", waits: true }],
};
let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	localStorage.clear();
	sessionStorage.clear();
});

/**
 * A channel with the Review tab behind a terminal in its own pane beside the chat, or with one pane
 * where it sits behind the chat.
 */
function mount(id: string, waiting: boolean, one = false) {
	const api = Split.create(Split.initial("chat"));
	const chat = Split.host(api.get(), "chat")!.uid;
	if (one) api.open({ tab: "review", to: { pane: chat }, background: true });
	else {
		api.open({ tab: "review", to: { pane: chat, side: "right" } });
		api.open({ tab: "terminal", to: { pane: Split.host(api.get(), "review")!.uid } });
	}
	write(id, api.get(), { review: { type: "review", path }, terminal: { type: "terminal", chat: 1 } }, false, {}, undefined, { 1: review });
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	const render = (props: { reviews?: typeof reviews }) =>
		act(() =>
			root!.render(
				<Shell>
					<Layout
						id={id}
						name="channel"
						chat={1}
						terminals
						reviews={props.reviews}
						render={(data, uid) => data.type === "review" ? <div>review</div> : <textarea data-input={uid} />}
					/>
				</Shell>,
			)
		);
	render({ reviews: { newest: reviews.newest, finished: [] } });
	return { finish: () => waiting && render({ reviews }) };
}

const input = (uid: string) => document.querySelector<HTMLTextAreaElement>(`[data-input="${uid}"]`)!;
const label = (uid: string) => document.querySelector<HTMLElement>(`[data-layout-tab="${uid}"]`)!;
const front = (uid: string) => label(uid).getAttribute("aria-selected") === "true";
const raised = (id: string) => read(id).raised;
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

/**
 * Moves focus as a person's click does: the browser fires focusout with the keyboard on the page
 * body and runs the page's pending work before the focusin, where a script's `focus()` fires both
 * at once.
 */
async function click(from: HTMLElement, to: HTMLElement) {
	to.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }));
	to.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
	Object.defineProperty(document, "activeElement", { configurable: true, get: () => document.body });
	from.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true, relatedTarget: to }));
	await settle();
	delete (document as { activeElement?: Element }).activeElement;
	act(() => {
		to.focus();
		to.dispatchEvent(new window.MouseEvent("pointerup", { bubbles: true }));
		to.click();
	});
	await settle();
}

/** A press on something that takes no focus: the keyboard falls to the page body during it. */
async function press(from: HTMLElement, on: Element) {
	act(() => {
		on.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }));
		from.blur();
		on.dispatchEvent(new window.MouseEvent("pointerup", { bubbles: true }));
	});
	await settle();
}

const zone = (pane: string) => document.querySelector(`[data-layout-zone][data-layout-pane="${pane}"]`)!;
const strip = (pane: string) => document.querySelector(`[data-layout-tabs][data-layout-pane="${pane}"]`)!;

test("a click inside the Review tab's pane keeps the waiting review held", async () => {
	const { finish } = mount("a", true);
	act(() => input("terminal").focus());
	finish();
	await settle();
	expect(front("terminal")).toBe(true);
	expect(document.activeElement).toBe(input("terminal"));

	// The Terminal tab's label takes focus on the way to its click, passing through the page body.
	await click(input("terminal"), label("terminal"));
	expect(front("terminal")).toBe(true);
	expect(raised("a")).toEqual([]);

	// The window going to the background leaves the focused element focused: still held.
	act(() => {
		input("terminal").focus();
		input("terminal").dispatchEvent(new window.FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
	});
	await settle();
	expect(front("terminal")).toBe(true);
	expect(raised("a")).toEqual([]);

	// Into the chat beside it: the review comes forward, the keyboard stays, and it is shown.
	act(() => input("chat").focus());
	await settle();
	expect(front("review")).toBe(true);
	expect(document.activeElement).toBe(input("chat"));
	expect(raised("a")).toEqual([review]);
});

test("a press on something that takes no focus counts where it lands", async () => {
	const { finish } = mount("d", true);
	act(() => input("terminal").focus());
	finish();
	await settle();
	const home = label("terminal").dataset.layoutPane!;
	const chat = label("chat").dataset.layoutPane!;
	// In the Review tab's pane, such as the empty end of its tab strip: still held.
	await press(input("terminal"), strip(home));
	expect(front("terminal")).toBe(true);
	expect(raised("d")).toEqual([]);
	// In the chat's pane: it comes forward.
	act(() => input("terminal").focus());
	await press(input("terminal"), zone(chat));
	expect(front("review")).toBe(true);
	expect(raised("d")).toEqual([review]);
});

test("the keyboard falling to the page body lets a held review come forward", async () => {
	const { finish } = mount("b", true);
	act(() => input("terminal").focus());
	finish();
	await settle();
	expect(front("terminal")).toBe(true);
	act(() => input("terminal").blur());
	await settle();
	expect(front("review")).toBe(true);
	expect(raised("b")).toEqual([review]);
});

test("a window wider than the narrow layout that shows one pane brings the review forward at once", async () => {
	box = { width: 780, height: 900 };
	try {
		const { finish } = mount("c", true, true);
		act(() => input("chat").focus());
		finish();
		await settle();
		expect(document.querySelectorAll("[data-layout-zone]")).toHaveLength(1);
		expect(front("review")).toBe(true);
		expect(raised("c")).toEqual([review]);
	} finally {
		box = { width: 1600, height: 900 };
	}
});
