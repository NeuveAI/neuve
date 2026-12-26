// Why: the browser keeps the model new channels start on. Picking a connected server's model in one
// chat must stay that chat's choice; the next unrelated channel must not send its work to the server.
// A native model picked in a chat becomes the start for new channels. The channel
// runs an ask after a select even when the select fails, so the composer must not send while a pick
// awaits its answer, or the message runs on the old model; only the latest pick's answer counts.
// A new channel opened without a message must start as its picker shows: one that starts on a model
// the host no longer lists shows Automatic, yet refuses the first server model picked in it.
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
	sessionStorage: window.sessionStorage,
	location: window.location,
	history: window.history,
	getSelection: () => window.getSelection(),
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	CSS: { escape: (value: string) => value },
	ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
	OffscreenCanvas: class { getContext() { return { font: "", measureText: (text: string) => ({ width: text.length }) }; } },
	// A fine pointer, so Enter submits as it does on a desktop browser.
	matchMedia: (query: string) => ({ matches: query === "(any-pointer: fine)", addEventListener() {}, removeEventListener() {} }),
});
Object.assign(window, { matchMedia: globalThis.matchMedia });
Object.assign(window.document, { fonts: { ready: Promise.resolve(), check: () => true, addEventListener() {}, removeEventListener() {} } });
// The terminal the app bundles probes a canvas as it loads; this DOM has none.
window.HTMLCanvasElement.prototype.getContext = () => null;
for (const name of ["customElements", "HTMLElement", "CSSStyleSheet", "ShadowRoot", "DocumentFragment", "HTMLTextAreaElement", "Element", "Node", "Text", "Range", "NodeFilter", "Event", "MutationObserver", "KeyboardEvent", "PointerEvent", "MouseEvent", "FocusEvent", "DOMRect", "AbortController"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER = { provider: "endpoint:studio:58055a906fb394760b19", modelId: "primary" };
const NATIVE = { provider: "work", modelId: "opus" };
const MODELS: ModelOption[] = [
	{ ...NATIVE, efforts: ["low", "high"] },
	{ ...SERVER, efforts: [] },
];
type Request = { op: string; channel?: string; model?: ModelRef; effort?: string; text?: string };
const sent: Request[] = [];
// While set, each select waits for the test to answer it, in the order they were asked.
let holding = false;
const held: { resolve: () => void; reject: (error: Error) => void }[] = [];
/** What the host answers `models` with: its list, or a refusal. */
let listing: () => ModelOption[] = () => MODELS;
/** The `model` each new channel was created with. */
const created: (ModelRef | undefined)[] = [];
/** Whether the host has no runtime for the sandboxes its person switched on. */
let unsandboxed = false;
/** The model each channel was last given, by its creation or an accepted select, as `info` reports it. */
const kept = new Map<string, ModelRef | undefined>();
/** What the app asked to be told of the host's changes. */
const listeners = new Set<() => void>();
const NONE: never[] = [];
const NOBODY = {};
const PROJECTS = [{ path: "/work", name: "work" }];
const channel = { id: "c1", host: "box", name: "Work", owner: "me", project: "/work", created: 0, state: "live" } as Listing;
const host = {
	url: "test",
	status: "open",
	accounts: NONE,
	channels: NONE as Listing[],
	projects: PROJECTS,
	people: NOBODY,
	presence: NOBODY,
	asks: NONE,
	settingsVersion: 0,
	onUnsandboxed: undefined as ((channel: Listing) => void) | undefined,
	subscribe: (listener: () => void) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	},
	watchPull: () => () => {},
	request: async (request: Request) => {
		if (request.op === "hello") return { user: "me", host: "box" };
		if (request.op === "models") return listing();
		if (request.op === "project-repo") return null;
		if (request.op === "settings") return {};
		if (request.op === "create" || request.op === "fork") {
			const id = `new-${created.push(request.model)}`;
			kept.set(id, request.model);
			host.channels = [...host.channels, { ...channel, id, name: id, created: Date.now() }];
			return { id, name: id, project: "/work", ...(unsandboxed ? { unsandboxed } : {}) };
		}
		// Anything else the shell asks for stays unanswered, as while the host is busy.
		return new Promise(() => {});
	},
	channel: async (id: string, request: Request, watch?: { event(event: { kind: "live"; chat: number }): void }) => {
		if (request.op === "models") return MODELS;
		if (request.op === "info") {
			return { id, name: id, project: "/work", owner: "me", shared: false, desktop: false, chats: [{ id: 1, busy: false, model: kept.get(id) }] };
		}
		if (request.op === "watch") return watch?.event({ kind: "live", chat: 1 });
		sent.push({ channel: id, ...request });
		if (request.op === "select") {
			if (holding) await new Promise<void>((resolve, reject) => held.push({ resolve, reject }));
			kept.set(id, request.model);
			return { model: request.model, effort: request.effort ?? "off" };
		}
		if (request.op !== "ask") return new Promise(() => {});
	},
};
mock.module("../src/host", () => ({
	refused: async () => undefined,
	nativeToken: undefined,
	host,
	onOpen: () => () => {},
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Toaster } = await import("@ace/ui");
const { Composer, LAST_MODEL } = await import("../src/composer");
const { App } = await import("../src/app");

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	localStorage.clear();
	sessionStorage.clear();
	sent.length = 0;
	held.length = 0;
	created.length = 0;
	kept.clear();
	host.channels = NONE;
	holding = false;
	unsandboxed = false;
	listing = () => MODELS;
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

test("a chat's picker shows Automatic for a model no longer listed, and a server's earlier setup by name", async () => {
	await composer({ provider: "codex", modelId: "gone" });
	expect(picker().textContent).toBe("Automatic");
	await act(async () => root!.unmount());
	document.body.replaceChildren();
	await composer({ provider: "endpoint:studio:earlier", modelId: "primary" });
	expect(picker().textContent).toBe("primary · studio (earlier setup)");
});

/** Opens the app on `page` with `stored` as this browser's model. */
async function app(page: "channels" | "dashboard", stored: unknown) {
	localStorage.setItem(LAST_MODEL, JSON.stringify(stored));
	sessionStorage.setItem("ace:page", JSON.stringify(page));
	await open();
}
/** Mounts the app over what this browser and the host already hold. */
async function open() {
	root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => root!.render(<App />));
	await settle();
}
/** Clicks a New channel button: the empty page's, or the sidebar's once a channel is open. */
async function clickNew() {
	const button = [...document.querySelectorAll("button")]
		.find((element) => element.textContent === "New channel" || element.ariaLabel === "New channel")!;
	await act(async () => button.click());
	await settle();
}
/** Clicks New channel with `stored` remembered, and returns the model the channel was created with. */
async function newChannel(stored: string) {
	await app("channels", stored);
	await clickNew();
	expect(created).toHaveLength(1);
	expect(JSON.parse(localStorage.getItem(LAST_MODEL)!)).toBe(stored);
	return created[0];
}

test("New channel leaves out a model no longer listed, and a server picked in it stays with that channel", async () => {
	await app("channels", "codex/gone");
	await clickNew();
	expect(picker().textContent).toBe("Automatic");
	await pick("primary · studio");

	// Reopened, the app has only the host's answer to show the pick from.
	await act(async () => root!.unmount());
	document.body.replaceChildren();
	await open();
	expect(picker().textContent).toBe("primary · studio");

	await clickNew();
	expect(picker().textContent).toBe("Automatic");
	await pick("primary · studio");
	expect(picker().textContent).toBe("primary · studio");

	expect(created).toEqual([undefined, undefined]);
	expect(sent.filter((request) => request.op === "select")).toMatchObject([
		{ channel: "new-1", model: SERVER },
		{ channel: "new-2", model: SERVER },
	]);
	expect(localStorage.getItem(LAST_MODEL)).toBe(JSON.stringify("codex/gone"));
});

// Why: a person who switched sandboxes on would otherwise not know that these agents have none.
test("a new channel and a fork made without the sandbox the person switched on each warn, and others say nothing", async () => {
	const warning = () => document.querySelector("[data-sonner-toast][data-type=warning][data-removed=false]");
	await app("channels", "work/opus");
	await clickNew();
	expect(created).toHaveLength(1);
	expect(warning()).toBeNull();

	unsandboxed = true;
	await clickNew();
	expect(created).toHaveLength(2);
	expect(warning()?.textContent).toBe("Sandboxes aren't available, so this channel's agents run directly on this host, with your permissions.");
	await act(async () => warning()!.querySelector<HTMLElement>("[data-close-button]")!.click());
	await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
	expect(warning()).toBeNull();

	await act(async () => listeners.forEach((listener) => listener()));
	const row = [...document.querySelectorAll<HTMLElement>(".group\\/menu")].find((element) => element.textContent?.includes("new-1"))!;
	await act(async () => row.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
	await settle();
	const fork = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((element) => element.textContent?.startsWith("Fork"))!;
	await act(async () => fork.click());
	await settle();
	expect(created).toHaveLength(3);
	expect(document.querySelectorAll("[data-sonner-toast][data-removed=false]")).toHaveLength(1);
	expect(warning()?.textContent).toBe("Sandboxes aren't available, so this channel's agents run directly on this host, with your permissions.Forked new-1 into new-3");
	expect(warning()?.getAttribute("data-y-position")).toBe("top");
});

test("a channel on this host that lost its sandbox warns, and one on another host does not", async () => {
	await app("channels", "work/opus");
	const warnings = () => [...document.querySelectorAll("[data-sonner-toast][data-type=warning]")].map((element) => element.textContent);
	await act(async () => host.onUnsandboxed!({ ...channel, host: "elsewhere" }));
	await settle();
	expect(warnings()).toEqual([]);
	await act(async () => host.onUnsandboxed!(channel));
	await settle();
	expect(warnings()).toEqual(["Sandboxes aren't available, so this channel's agents run directly on this host, with your permissions.Work"]);
});

test("New channel starts on a remembered model the host lists", async () => {
	expect(await newChannel("work/opus")).toEqual(NATIVE);
});

test("New channel stays on a server's earlier setup, which holds instead of moving elsewhere", async () => {
	expect(await newChannel("endpoint:studio:earlier/primary")).toEqual({ provider: "endpoint:studio:earlier", modelId: "primary" });
});

test("New channel keeps the remembered model when the host's list is empty or fails", async () => {
	const gone = { provider: "codex", modelId: "gone" };
	listing = () => [];
	expect(await newChannel("codex/gone")).toEqual(gone);
	await act(async () => root!.unmount());
	document.body.replaceChildren();
	created.length = 0;
	host.channels = NONE;
	listing = () => {
		throw new Error("Not connected to the host");
	};
	expect(await newChannel("codex/gone")).toEqual(gone);
});

test("a message sent from the dashboard keeps the model it was written for", async () => {
	const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Check the build" }] }] };
	localStorage.setItem(`ace:draft:/projects/${JSON.stringify(["box", "/work"])}/dashboard`, JSON.stringify(doc));
	await app("dashboard", "codex/gone");
	await act(async () => send().click());
	await settle();
	expect(created).toEqual([{ provider: "codex", modelId: "gone" }]);
	expect(asks()[0]!.text).toContain("Check the build");
});

test.each([[{ provider: "work" }], ["garbage"], ["/"]])("a remembered model that names none, %j, shows and sends as Automatic", async (stored) => {
	const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Check the build" }] }] };
	localStorage.setItem(`ace:draft:/projects/${JSON.stringify(["box", "/work"])}/dashboard`, JSON.stringify(doc));
	await app("dashboard", stored);
	expect(picker().textContent).toBe("Automatic");
	await act(async () => send().click());
	await settle();
	expect(created).toEqual([undefined]);
});
