// Why: the browser keeps the model new channels start on. Picking a connected server's model in one
// chat must stay that chat's choice; the next unrelated channel must not send its work to the server.
// A native model picked in a chat still becomes the start for new channels, as before. The channel
// runs an ask after a select even when the select fails, so the composer must not send while a pick
// awaits its answer, or the message runs on the old model; only the latest pick's answer counts.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import type { ModelOption, ModelRef } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
const { window } = dom;
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	localStorage: window.localStorage,
	getSelection: () => window.getSelection(),
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	// A fine pointer, so Enter submits as it does on a desktop browser.
	matchMedia: (query: string) => ({ matches: query === "(any-pointer: fine)", addEventListener() {}, removeEventListener() {} }),
});
Object.assign(window, { matchMedia: globalThis.matchMedia });
for (const name of ["customElements", "HTMLElement", "CSSStyleSheet", "ShadowRoot", "DocumentFragment", "HTMLTextAreaElement", "Element", "Node", "Text", "Range", "NodeFilter", "Event", "MutationObserver", "KeyboardEvent", "PointerEvent", "MouseEvent", "FocusEvent"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER = { provider: "endpoint:studio:58055a906fb394760b19", modelId: "primary" };
const NATIVE = { provider: "work", modelId: "opus" };
const MODELS: ModelOption[] = [
	{ ...NATIVE, efforts: ["low", "high"] },
	{ ...SERVER, efforts: [] },
];
type Request = { op: string; model?: ModelRef; effort?: string; text?: string };
const sent: Request[] = [];
// While set, each select waits for the test to answer it, in the order they were asked.
let holding = false;
const held: { resolve: () => void; reject: (error: Error) => void }[] = [];
mock.module("../src/host", () => ({
	host: {
		url: "test",
		status: "open",
		accounts: [],
		settingsVersion: 0,
		subscribe: () => () => {},
		request: async () => undefined,
		channel: async (_: string, request: Request) => {
			if (request.op === "models") return MODELS;
			sent.push(request);
			if (request.op === "select") {
				if (holding) await new Promise<void>((resolve, reject) => held.push({ resolve, reject }));
				return { model: request.model, effort: request.effort ?? "off" };
			}
		},
	},
	onOpen: () => () => {},
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Toaster } = await import("@ace/ui");
const { Composer, LAST_MODEL } = await import("../src/composer");

const channel = { id: "c1", host: "box", name: "Work", owner: "me", project: "/work", created: 0 } as Listing;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	localStorage.clear();
	sent.length = 0;
	held.length = 0;
	holding = false;
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
async function composer(current: ModelRef, draft?: string) {
	root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () =>
		root!.render(
			<>
				<Composer
					channel={channel}
					chat={1}
					user="me"
					current={current}
					currentEffort="off"
					busy={false}
					waiting="Send"
					ready
					draft={draft}
					onDraftLoaded={() => {}}
					returned={[]}
					members={[]}
					builds={[]}
				/>
				<Toaster />
			</>,
		)
	);
	await settle();
}
const picker = () => document.querySelector<HTMLElement>("button[role=combobox]")!;
/** Opens the composer's model picker and picks the row named `name`. */
async function pick(name: string) {
	await act(async () => picker().click());
	await settle();
	const option = [...document.querySelectorAll<HTMLElement>("[role=option]")]
		.find((element) => element.textContent?.includes(name))!;
	await act(async () => option.click());
	await settle();
}
const asks = () => sent.filter((request) => request.op === "ask");
const editor = () => document.querySelector<HTMLElement>("[contenteditable=true]")!;
async function enter() {
	await act(async () => {
		editor().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	});
	await settle();
}
const send = () => document.querySelector<HTMLButtonElement>("button[aria-label=Send]")!;

test("a server's model picked in a chat leaves the start for new channels as it was", async () => {
	localStorage.setItem(LAST_MODEL, JSON.stringify("auto"));
	await composer(NATIVE);
	await pick("primary · studio");
	expect(sent.at(-1)?.model).toEqual(SERVER);
	expect(JSON.parse(localStorage.getItem(LAST_MODEL)!)).toBe("auto");
});

test("a native model picked in a chat becomes the start for new channels", async () => {
	localStorage.setItem(LAST_MODEL, JSON.stringify("auto"));
	await composer(SERVER);
	await pick("opus");
	expect(sent.at(-1)?.model).toEqual(NATIVE);
	expect(JSON.parse(localStorage.getItem(LAST_MODEL)!)).toBe("work/opus");
});

test("nothing is sent while a picked model awaits the chat, and a refused pick keeps the draft", async () => {
	holding = true;
	await composer(NATIVE, "Check the build");
	await pick("primary · studio");
	expect(picker().textContent).toBe("primary · studio");
	expect(send().disabled).toBe(true);
	await enter();
	await act(async () => send().click());
	expect(asks()).toEqual([]);

	await act(async () => held[0]!.reject(new Error("The server did not answer.")));
	await settle();
	expect(document.body.textContent).toContain("Could not change the model");
	expect(picker().textContent).toBe("opus");
	expect(editor().textContent).toContain("Check the build");
	expect(asks()).toEqual([]);
	// Once the chat has answered, the same draft sends.
	await enter();
	expect(asks()).toHaveLength(1);
	expect(asks()[0]!.text).toContain("Check the build");
});

test("only the latest of rapid picks decides what the composer shows and when it sends", async () => {
	holding = true;
	await composer(NATIVE, "Check the build");
	await pick("primary · studio");
	await pick("opus");
	// The earlier pick's refusal arrives while the later one still waits: it changes nothing.
	await act(async () => held[0]!.reject(new Error("The server did not answer.")));
	await settle();
	expect(document.body.textContent).not.toContain("Could not change the model");
	expect(picker().textContent).toBe("opus");
	expect(send().disabled).toBe(true);
	await act(async () => held[1]!.resolve());
	await settle();
	expect(send().disabled).toBe(false);
	await enter();
	expect(asks()).toHaveLength(1);
	expect(asks()[0]!.text).toContain("Check the build");
});
