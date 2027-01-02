// Why: a finished review that waits on a person must reach them without taking their keyboard. The
// layout holds it while they type in the pane it would cover, and it must still come forward once
// they leave that pane: a click inside the pane, or the window going to the background, is not
// leaving it, and a review is shown only once its tab is in front.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

import type { Asked } from "../src/layout/layout";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/", pretendToBeVisual: true });
const { window } = dom;
let box = { width: 1600, height: 900 };
/** Whether a layout waits for `measure` to learn its size, as in a tab the browser has not drawn yet. */
let late = false;
let measure = () => {};
class ResizeObserver {
	constructor(private callback: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
	observe() {
		measure = () => this.callback([{ contentRect: box }]);
		if (!late) measure();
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
pageGlobals(window);
Object.assign(globalThis, { customElements: window.customElements, IS_REACT_ACT_ENVIRONMENT: true });

const host = {
	status: "open",
	subscribe: () => () => {},
	request: async () => {},
	onRename: undefined as ((request: object) => unknown) | undefined,
};
mock.module("../src/host", () => ({ host }));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const Split = await import("@ace/split-tabs");
const { Layout: Shell } = await import("@ace/ui");
const { Layout } = await import("../src/layout/layout");
const { read, write } = await import("../src/layout/storage");
const { openReview, openReviewWhenShown } = await import("../src/review-destination");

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
	write(id, { state: api.get(), meta: { review: { type: "review", path }, terminal: { type: "terminal", chat: 1 } }, reviews: { 1: review } });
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

type Given = Partial<Parameters<typeof Layout>[0]>;

/** A channel's tabs as saved, or only its chat, and every way one of them is asked for. */
function channel(id: string) {
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	const opener: { current?: (tab: Asked) => void } = {};
	const run = async (open: () => unknown) => {
		act(() => void open());
		await settle();
	};
	const draw = (given: Given = {}) =>
		run(() =>
			root!.render(
				<Shell>
					<Layout
						id={id}
						name="channel"
						chat={1}
						terminals
						opener={opener}
						render={(data, uid) => <textarea data-input={uid} defaultValue={data.type} />}
						{...given}
					/>
				</Shell>,
			)
		);
	return {
		draw,
		ask: (tab: Asked) => run(() => opener.current!(tab)),
		review: (path: string) => run(() => openReview(id, path)),
		watch: (live: number, name: string) =>
			run(() => host.onRename!({ channel: id, live, name, expires: Date.now() + 60_000 })),
	};
}

/** The one tab of this kind: whether it shares the chat's pane, is in front, and has the keyboard. */
function where(id: string, type: string) {
	const { state, meta } = read(id);
	const [uid, ...others] = state.tabs.filter((uid) => meta[uid]!.type === type);
	expect(others).toEqual([]);
	const pane = Split.host(state, uid!)!;
	return {
		type,
		pane: pane.tabs.includes("chat") ? "chat's" : "beside",
		front: pane.active === uid,
		keyboard: document.activeElement === label(uid!),
	};
}

const asks: Asked[] = [{ type: "plan", plan: "p1" }, { type: "work", chat: 2 }, { type: "diff" }];

// Why: each kind of tab has its own place on purpose, and only that place tells a shared opener's
// callers apart. What opens by itself never takes the keyboard.
test("each kind of tab opens in its own place with room beside the chat", async () => {
	for (const asked of asks) {
		const id = `room-${asked.type}`;
		const { draw, ask } = channel(id);
		await draw();
		await ask(asked);
		expect(where(id, asked.type)).toEqual({
			type: asked.type,
			pane: asked.type === "diff" ? "chat's" : "beside",
			front: true,
			keyboard: true,
		});
		act(() => root!.unmount());
	}

	const linked = channel("room-review");
	await linked.draw();
	await linked.review(path);
	expect(where("room-review", "review")).toEqual({ type: "review", pane: "chat's", front: true, keyboard: true });
	act(() => root!.unmount());

	const watched = channel("room-live");
	await watched.draw();
	await watched.watch(7, "Safari");
	expect(where("room-live", "live")).toEqual({ type: "live", pane: "beside", front: true, keyboard: false });
	// Its app opened again: the tab follows the app's new window.
	await watched.watch(8, "Safari");
	expect(where("room-live", "live")).toEqual({ type: "live", pane: "beside", front: true, keyboard: true });
	expect(Object.values(read("room-live").meta)).toContainEqual({ type: "live", window: 8, name: "Safari" });
	act(() => root!.unmount());

	const started = channel("room-started");
	await started.draw({ reviews: { finished: [] } });
	await started.draw({ reviews: { newest: reviews.newest, finished: [] } });
	expect(where("room-started", "review")).toEqual({ type: "review", pane: "beside", front: true, keyboard: false });
	act(() => root!.unmount());

	const itself = channel("room-itself");
	await itself.draw();
	await itself.draw({ plan: "p1", changed: true, work: 1, shells: [{ terminal: "t1" }] });
	expect(where("room-itself", "plan")).toEqual({ type: "plan", pane: "beside", front: true, keyboard: false });
	for (const type of ["diff", "work", "terminal"])
		expect(where("room-itself", type)).toEqual({ type, pane: "chat's", front: false, keyboard: false });
});

test("each kind of tab opens in its own place in a window with no room for two panes", async () => {
	box = { width: 780, height: 900 };
	try {
		for (const asked of asks) {
			const id = `one-${asked.type}`;
			const { draw, ask } = channel(id);
			await draw();
			await ask(asked);
			expect(where(id, asked.type)).toEqual({ type: asked.type, pane: "chat's", front: true, keyboard: true });
			act(() => root!.unmount());
		}
		const itself = channel("one-itself");
		await itself.draw({ reviews: { finished: [] } });
		await itself.draw({ plan: "p1", changed: true, work: 1, reviews: { newest: reviews.newest, finished: [] } });
		for (const type of ["plan", "diff", "work", "review"])
			expect(where("one-itself", type)).toEqual({ type, pane: "chat's", front: false, keyboard: false });
	} finally {
		box = { width: 1600, height: 900 };
	}
});

// The narrow layout shows only the pane last used. What a person asks for opens there, in view.
test("each kind of tab opens in its own place when a narrow window hides the chat's pane", async () => {
	box = { width: 780, height: 900 };
	const save = (id: string) => {
		const api = Split.create(Split.initial("chat"));
		api.open({ tab: "tab-1", to: { side: "right" } });
		write(id, { state: api.get(), meta: { "tab-1": { type: "terminal", chat: 1, terminal: "t1" } } });
	};
	try {
		for (const asked of asks) {
			const id = `narrow-${asked.type}`;
			save(id);
			const { draw, ask } = channel(id);
			await draw();
			expect(document.querySelectorAll("[data-layout-zone]")).toHaveLength(1);
			await ask(asked);
			expect(where(id, asked.type)).toEqual({ type: asked.type, pane: "beside", front: true, keyboard: true });
			act(() => root!.unmount());
		}
		save("narrow-itself");
		const itself = channel("narrow-itself");
		await itself.draw();
		await itself.draw({ plan: "p1", changed: true, work: 1 });
		expect(where("narrow-itself", "plan")).toEqual({ type: "plan", pane: "beside", front: false, keyboard: false });
		for (const type of ["diff", "work"])
			expect(where("narrow-itself", type)).toEqual({ type, pane: "chat's", front: false, keyboard: false });
	} finally {
		box = { width: 1600, height: 900 };
	}
});

test("asking again shows the open tab, at what was asked for, under the person's name", async () => {
	const api = Split.create(Split.initial("chat"));
	for (const tab of ["tab-1", "tab-2", "tab-3", "tab-4"]) api.open({ tab, background: true });
	write("again", {
		state: api.get(),
		meta: {
			"tab-1": { type: "plan", chat: 1, plan: "p1", name: "My plan" },
			"tab-2": { type: "work", chat: 2, name: "My log" },
			"tab-3": { type: "diff", chat: 1, name: "My diff" },
			"tab-4": { type: "review", path, title: "First review", name: "My review" },
		},
		diff: true,
		plans: { 1: "p1" },
		work: 1,
	});
	const { draw, ask, review: link } = channel("again");
	await draw({ plan: "p1", changed: true, work: 1 });

	// The agent's newer plan is shown in the open tab without bringing it forward.
	await draw({ plan: "p2", changed: true, work: 1 });
	expect(front("chat")).toBe(true);

	for (const asked of [{ type: "plan", plan: "p3" }, { type: "work" }, { type: "diff" }] satisfies Asked[]) {
		await ask(asked);
		expect(where("again", asked.type)).toMatchObject({ front: true, keyboard: true });
	}
	await link(path);
	expect(read("again").meta["tab-4"]).toMatchObject({ title: "First review" });
	const next = path.replace(review, "01M67KE42FHX345RCRHW57DRQ6");
	await link(next);
	expect(read("again").meta).toEqual({
		chat: { type: "chat" },
		"tab-1": { type: "plan", chat: 1, plan: "p3", name: "My plan" },
		"tab-2": { type: "work", name: "My log" },
		"tab-3": { type: "diff", chat: 1, name: "My diff" },
		"tab-4": { type: "review", path: next, name: "My review" },
	});
});

/** A channel whose Diff tab stands beside the chat. */
function withDiff(id: string) {
	const api = Split.create(Split.initial("chat"));
	api.open({ tab: "tab-1", to: { side: "right" } });
	write(id, { state: api.get(), meta: { "tab-1": { type: "diff", chat: 1 } }, diff: true });
	return channel(id);
}

/** The canvas's tab, and the tabs in the pane it is in. */
function canvasTab(id: string, panel: string) {
	const { state, meta } = read(id);
	const uid = state.tabs.find((uid) => {
		const data = meta[uid];
		return data?.type === "canvas" && data.panel === panel;
	});
	return uid && { uid, with: Split.host(state, uid)!.tabs.filter((tab) => tab !== uid) };
}

// Why: a canvas covers whatever is beside the chat, so it must never cover the chat instead, take the
// keyboard, or land in the pane someone is typing in.
test("a canvas opens in the pane beside the chat, in front, and leaves the keyboard alone", async () => {
	const { draw, ask } = withDiff("canvas");
	await draw({ changed: true });
	act(() => input("chat").focus());
	await draw({ changed: true, canvas: "a" });
	const a = canvasTab("canvas", "a")!;
	expect(a.with).toEqual(["tab-1"]);
	const { state } = read("canvas");
	expect(state.focus).toBe(Split.host(state, "chat")!.uid);
	expect([front("chat"), front(a.uid)]).toEqual([true, true]);
	expect(document.activeElement).toBe(input("chat"));

	await draw({ changed: true, canvas: "b" });
	const b = canvasTab("canvas", "b")!;
	expect(b.with).toEqual(["tab-1", a.uid]);
	expect([front("chat"), front(b.uid)]).toEqual([true, true]);
	expect(document.activeElement).toBe(input("chat"));

	await ask({ type: "canvas", panel: "a" });
	expect([front("chat"), front(a.uid)]).toEqual([true, true]);
	expect(document.activeElement).toBe(label(a.uid));

	act(() => input(a.uid).focus());
	await draw({ changed: true, canvas: "c" });
	expect(canvasTab("canvas", "c")).toBeUndefined();
	expect(document.activeElement).toBe(input(a.uid));
	act(() => input("chat").focus());
	await settle();
	expect(front(canvasTab("canvas", "c")!.uid)).toBe(true);
	expect(document.activeElement).toBe(input("chat"));
});

test("Open moves a canvas from behind the chat to beside it", async () => {
	for (const pane of ["diff", "none"]) {
		const id = `behind-${pane}`;
		const api = Split.create(Split.initial("chat"));
		if (pane === "diff") api.open({ tab: "tab-1", to: { side: "right" } });
		api.open({ tab: "tab-2", to: { pane: Split.host(api.get(), "chat")!.uid }, background: true });
		write(id, { state: api.get(), meta: { "tab-1": { type: "diff", chat: 1 }, "tab-2": { type: "canvas", panel: "a" } }, diff: true });
		const { draw, ask } = channel(id);
		await draw({ changed: true });
		await ask({ type: "canvas", panel: "a" });
		expect(canvasTab(id, "a")!.with).toEqual(pane === "diff" ? ["tab-1"] : []);
		expect([front("chat"), front("tab-2")]).toEqual([true, true]);
		expect(document.activeElement).toBe(label("tab-2"));
		act(() => root!.unmount());
	}
});

test("a canvas known before the window is measured still opens beside the chat", async () => {
	late = true;
	try {
		const { draw } = channel("late");
		await draw({ canvas: "a" });
		act(() => measure());
		await settle();
		expect(where("late", "canvas")).toEqual({ type: "canvas", pane: "beside", front: true, keyboard: false });
	} finally {
		late = false;
	}
});

// Why: a review picked from a pull request's history reaches the tabs while they mount, before
// anything has subscribed to what they hold. Missed there, its tab opens blank.
test("a review picked before its channel shows opens when it mounts", async () => {
	openReviewWhenShown("picked", path);
	await channel("picked").draw();
	const { state, meta } = read("picked");
	const uid = state.tabs.find((uid) => uid !== "chat")!;
	expect(front(uid)).toBe(true);
	expect(label(uid).textContent).toBe("Review");
	expect(input(uid).value).toBe("review");
	expect(meta[uid]).toEqual({ type: "review", path });
});
