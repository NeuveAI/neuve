// Why: a hosted service's page is used by people who don't own its host. The app must ask that
// service only what it allows them, show no control it would refuse, open the channel a link names,
// and keep nothing of a session that ended. The real app and its real gateway client run here
// against a stand-in service that refuses every other request.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import type { Listing } from "@ace/host/protocol";

const ORIGIN = "https://team.example.com";
const dom = new JSDOM("<!doctype html><body></body>", { url: `${ORIGIN}/`, pretendToBeVisual: true });
const { window } = dom;
const reload = mock(() => {});
const replace = mock((_: string) => {});
// jsdom can't navigate, so the page's address is real and leaving it is recorded.
const address = { reload, replace };
for (const name of ["href", "origin", "protocol", "host", "hostname", "port", "pathname", "search", "hash"] as const) {
	Object.defineProperty(address, name, { get: () => window.location[name] });
}
// The stand-in socket stays on the runtime's own events; the page's are jsdom's.
const RuntimeEvent = globalThis.Event;
class Observer {
	observe() {}
	unobserve() {}
	disconnect() {}
	takeRecords() {
		return [];
	}
}
for (const name of ["HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLIFrameElement", "SVGElement", "Element", "Node", "NodeFilter", "Text", "Range", "Selection", "Event", "CustomEvent", "MutationObserver", "DocumentFragment", "ShadowRoot", "DOMParser", "customElements", "KeyboardEvent", "MouseEvent", "FocusEvent", "InputEvent", "CSSStyleSheet", "AbortController", "AbortSignal", "localStorage", "sessionStorage", "history", "document", "navigator"]) {
	const value = window[name as keyof typeof window];
	if (value !== undefined) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
Object.assign(globalThis, {
	window,
	location: address,
	getSelection: () => window.getSelection(),
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	ResizeObserver: Observer,
	IntersectionObserver: Observer,
	DOMRect: class {},
	CSS: { escape: (value: string) => value, supports: () => false },
	IS_REACT_ACT_ENVIRONMENT: true,
});
Object.assign(window, {
	matchMedia: globalThis.matchMedia,
	ResizeObserver: Observer,
	IntersectionObserver: Observer,
	PointerEvent: window.MouseEvent,
});
Object.assign(globalThis, {
	PointerEvent: window.MouseEvent,
	// The timeline measures its text; any width will do.
	OffscreenCanvas: class {
		getContext() {
			return { font: "", measureText: (text: string) => ({ width: text.length * 8 }) };
		}
	},
});
Object.assign(window.document, {
	fonts: { ready: Promise.resolve(), check: () => true, addEventListener() {}, removeEventListener() {} },
});
Object.assign(window.Element.prototype, {
	scrollIntoView() {},
	scrollTo() {},
	getAnimations: () => [],
	hasPointerCapture: () => false,
});

/** Everything the hosted service's contract lets a member ask. */
const ALLOWED = new Set(["hello", "channels", "create", "channel", "release", "models"]);
const HOST = "team.example.com";
const PROJECT = "acme/shop";
const LINKED = "0123456789abcdef";
const MODELS = [{ provider: "anthropic", modelId: "claude-opus-5-6", efforts: [] }];

type Asked = { op: string; request?: { op: string; [key: string]: unknown }; [key: string]: unknown };
let member = { user: "github:1", github: "ana" };
let channels: Listing[] = [];
let asked: Asked[] = [];
/** Channel requests the service refuses for the test at hand. */
let refusing: string[] = [];
let sockets: Socket[] = [];

const listing = (id: string, name: string, owner: string): Listing => ({
	id, name, owner, host: HOST, project: PROJECT, repo: PROJECT, created: Date.now(), active: Date.now(), state: "dormant",
});

/** The service's side of `/ws`, which refuses what the contract leaves out, and a lane's changes. */
class Socket extends EventTarget {
	static OPEN = 1;
	readyState = 0;
	constructor(readonly url: string, readonly protocols?: string[]) {
		super();
		sockets.push(this);
		setTimeout(() => {
			this.readyState = 1;
			this.dispatchEvent(new RuntimeEvent("open"));
			this.push({ projects: [{ path: PROJECT, name: "shop", repo: PROJECT }] });
			this.push({ people: { [member.user]: member.github } });
		});
	}
	push(frame: unknown) {
		this.dispatchEvent(Object.assign(new RuntimeEvent("message"), { data: JSON.stringify(frame) }));
	}
	send(raw: string) {
		const { id, ...request } = JSON.parse(raw) as Asked & { id: number };
		asked.push(request);
		setTimeout(() => {
			if (this.readyState !== 1) return;
			if (!ALLOWED.has(request.op) || ["changes", ...refusing].includes(request.request?.op ?? "")) return this.push({ id, ok: false, error: `Refused ${request.request?.op ?? request.op}` });
			this.push({ id, ok: true, value: answer(request) });
			if (request.request?.op !== "watch") return;
			this.push({ id, event: {
				kind: "metadata", chat: 1, name: "exports", summary: "", revision: 1,
				shared: true, isolated: false, permissions: { mode: "default", allow: [], ask: [], deny: [] },
			} });
			this.push({ id, event: { kind: "live", chat: 1 } });
		});
	}
	close() {
		this.end();
	}
	end() {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.dispatchEvent(new RuntimeEvent("close"));
	}
}

function answer(request: Asked): unknown {
	switch (request.op) {
		case "hello":
			return { ...member, host: HOST, hosted: true };
		case "channels":
			return channels;
		case "models":
			return MODELS;
		case "create": {
			const created = listing("fedcba9876543210", "fresh-start", member.user);
			channels = [...channels, created];
			sockets.at(-1)!.push({ channels });
			return created;
		}
	}
	const inner = request.request?.op;
	return inner === "info" ? { chats: [{ id: 1, busy: false }] } : inner === "models" ? MODELS : null;
}

const native = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
let probe = () => new Response("ok", { headers: { "x-neuve-hosted": "1" } });
const denied = () => new Response("Sign in", { status: 401, headers: { "x-neuve-hosted": "1" } });
const fetched = mock(async (_url: string, _init?: RequestInit) => probe());
Object.assign(globalThis, { WebSocket: Socket, fetch: fetched });
Object.assign(window, { WebSocket: Socket, fetch: fetched });

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { clearSession, enter, signInUrl, signedOut } = await import("../src/hosted");
expect(await enter()).toBe(true);
window.history.replaceState(null, "", `/?channel=${LINKED}#token=${"a".repeat(64)}`);
const { App } = await import("../src/app");
const { host, refused } = await import("../src/host");
const { SignIn } = await import("../src/sign-in");

let root: ReturnType<typeof createRoot> | undefined;
const settle = (ms = 60) => act(async () => void await new Promise((resolve) => setTimeout(resolve, ms)));
/** Waits for the page to reach a state, however long its requests take to answer. */
async function until(reached: () => unknown) {
	for (let tries = 0; !reached(); tries++) {
		if (tries > 100) throw new Error(`Never reached: ${reached}`);
		await settle(20);
	}
}
const sent = (op: string) => asked.find((value) => value.request?.op === op);
async function open(path: string) {
	window.history.replaceState(null, "", path);
	await until(() => host.status === "open");
	act(() => sockets.at(-1)!.push({ channels }));
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<App />));
	await settle();
}
const button = (name: string) =>
	[...document.querySelectorAll<HTMLElement>("button, a, [role=menuitem]")].find((element) =>
		element.getAttribute("aria-label") === name || element.textContent?.trim() === name
	);

beforeEach(() => {
	probe = () => new Response("ok", { headers: { "x-neuve-hosted": "1" } });
	member = { user: "github:1", github: "ana" };
	channels = [listing(LINKED, "exports", "github:2"), listing("00000000000000aa", "billing", "github:1")];
	asked = [];
	refusing = [];
	reload.mockClear();
	replace.mockClear();
	fetched.mockClear();
});
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	window.localStorage.clear();
	window.sessionStorage.clear();
});

test("the service's own marker decides sign-in, and a person's own host never asks for it", async () => {
	probe = denied;
	expect(await enter()).toBe(false);
	// A private host's refusal carries no marker, so the app loads and explains it as before.
	probe = () => new Response("neuve ace", { status: 401 });
	expect(await enter()).toBe(true);
	probe = () => new Response("Bad gateway", { status: 502 });
	expect(enter()).rejects.toThrow("502");
	probe = () => new Response("ok", { headers: { "x-neuve-hosted": "1" } });
	expect(await enter()).toBe(true);
	expect(signedOut(new Response(null, { status: 401 }))).toBe(false);
	expect(signInUrl(`?channel=${LINKED}&denied=1`)).toBe(`/auth/login?channel=${LINKED}`);
	expect(signInUrl("")).toBe("/auth/login");
	expect(signInUrl("?channel=https://elsewhere.example&user=github:1")).toBe("/auth/login");
});

test("a token in the address never reaches the service", () => {
	expect(sockets[0]!.url).toBe(`wss://${HOST}/ws`);
	expect(sockets[0]!.protocols).toBeUndefined();
	expect(window.location.hash).toBe("");
});

test.each([
	["the channel's owner", { user: "github:2", github: "ben" }],
	["another member", { user: "github:1", github: "ana" }],
])("a link opens its channel for %s, who is asked nothing and offered nothing the service refuses", async (_, who) => {
	member = who;
	await open(`/?channel=${LINKED}`);
	await until(() => sent("watch"));
	await settle();
	expect(sent("watch")!.channel).toBe(LINKED);
	expect(asked.map((value) => value.op).filter((op) => !ALLOWED.has(op))).toEqual([]);
	expect(asked.flatMap((value) => value.request ? [value.request.op] : []).filter((op) => op === "fetch" || op === "build-merge")).toEqual([]);
	expect(window.location.href).toBe(`${ORIGIN}/?channel=${LINKED}`);
	expect(button("Copy channel link")).toBeDefined();
	for (const name of ["Team setup", "Channel desktop tools", "Issues", "PRs"]) expect(button(name)).toBeUndefined();
});

async function write() {
	await open(`/?channel=${LINKED}`);
	await until(() => sent("watch") && document.querySelector(".ProseMirror"));
	const editor = document.querySelector<HTMLElement>(".ProseMirror")!;
	const paste = new window.Event("paste", { bubbles: true, cancelable: true });
	const text = (type: string) => type === "text/plain" ? "add the export" : "";
	Object.assign(paste, { clipboardData: { getData: text, files: [], items: [], types: ["text/plain"] } });
	await act(async () => void editor.dispatchEvent(paste));
	await until(() => button("Send") && !button("Send")!.hasAttribute("disabled"));
	await act(async () => button("Send")!.click());
	await until(() => sent("ask"));
	return editor;
}

test("a member asks a linked channel's agent, and the ask names only the channel and the member", async () => {
	await write();
	expect(sent("ask")).toMatchObject({
		op: "channel",
		channel: LINKED,
		request: { op: "ask", author: member.user, text: "@neuve add the export" },
	});
});

test("a refused ask says so, keeps the words and can be sent again", async () => {
	refusing = ["ask"];
	const editor = await write();
	await until(() => document.body.textContent!.includes("Refused ask"));
	expect(editor.textContent).toContain("add the export");
	asked = [];
	refusing = [];
	await until(() => !button("Send")!.hasAttribute("disabled"));
	await act(async () => button("Send")!.click());
	await until(() => sent("ask") && !editor.textContent!.includes("add the export"));
});

test("a refused share says so, still shows the real access and can be tried again", async () => {
	member = { user: "github:2", github: "ben" };
	refusing = ["share"];
	await open(`/?channel=${LINKED}`);
	await until(() => button("Agent access") && !button("Agent access")!.hasAttribute("disabled"));
	await act(async () => button("Agent access")!.click());
	await until(() => document.body.textContent!.includes("Refused share"));
	await until(() => !button("Agent access")!.hasAttribute("disabled"));
	expect(button("Agent access")!.getAttribute("aria-pressed")).toBe("true");
});

test("an account outside the team reads why, and can sign in again to the same channel", async () => {
	window.history.replaceState(null, "", `/?channel=${LINKED}&denied=1`);
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<SignIn />));
	expect(document.querySelector("[role=alert]")!.textContent).toContain("isn't a member of this team");
	expect(button("Continue with GitHub")!.getAttribute("href")).toBe(`/auth/login?channel=${LINKED}`);
});

/** Starts a channel from an open page and gives the request that made it. */
async function start() {
	await act(async () => button("New channel")!.click());
	await until(() => window.location.search);
	return asked.find((value) => value.op === "create")!;
}
const pick = (model: string) => window.localStorage.setItem(`ace:last-model:${host.url}`, JSON.stringify(model));

test("a new channel starts on the picked model while the team offers it", async () => {
	pick("anthropic/claude-opus-5-6");
	await open("/");
	expect((await start()).model).toEqual({ provider: "anthropic", modelId: "claude-opus-5-6" });
});

test("a new channel starts on Automatic once the team withdraws the picked model", async () => {
	pick("anthropic/withdrawn");
	await open("/");
	await until(() => document.body.textContent!.includes("Automatic"));
	expect(document.body.textContent).not.toContain("withdrawn");
	expect((await start()).model).toBeUndefined();
});

test("a new channel starts in the project the service listed, and the address follows it", async () => {
	await open("/");
	await start();
	expect(asked.find((value) => value.op === "create")).toMatchObject({ op: "create", project: PROJECT });
	expect(Object.keys(asked.find((value) => value.op === "create")!).sort().filter((key) => !["op", "project", "name", "model"].includes(key))).toEqual([]);
	expect(window.location.search).toBe("?channel=fedcba9876543210");
	expect(asked.map((value) => value.op).filter((op) => !ALLOWED.has(op))).toEqual([]);
});

test("a link to a channel the account can't see says so and opens nothing", async () => {
	await open("/?channel=ffffffffffffffff");
	await until(() => document.body.textContent!.includes("This channel isn't available"));
	expect(asked.some((value) => value.op === "channel")).toBe(false);
	expect(window.location.search).toBe("");
});

test("an ended session loads the page again, and signing in finds nothing left of it", async () => {
	await open(`/?channel=${LINKED}`);
	probe = denied;
	await act(async () => sockets.at(-1)!.end());
	await until(() => reload.mock.calls.length);
	window.localStorage.setItem("ace-theme", "dark");
	window.localStorage.setItem("ace:draft:/channels/x", "unsent words");
	clearSession();
	expect({ ...window.localStorage }).toEqual({ "ace-theme": "dark" });
	expect(window.sessionStorage.length).toBe(0);
});

test("a session that came back as someone else clears the page before showing it to them", async () => {
	await open(`/?channel=${LINKED}`);
	window.localStorage.setItem("ace:draft:/channels/x", "unsent words");
	member = { user: "github:2", github: "ben" };
	await act(async () => sockets.at(-1)!.end());
	await until(() => reload.mock.calls.length);
	expect(window.localStorage.getItem("ace:draft:/channels/x")).toBeNull();
});

test("a dropped connection with the session still good keeps the page", async () => {
	expect(await refused()).toBeUndefined();
	expect(reload).not.toHaveBeenCalled();
	act(() => host.wake());
	await settle();
});

test("Sign out posts to the service and leaves only once it answered", async () => {
	await open("/");
	const menu = document.querySelector<HTMLElement>("[aria-label='Open account menu']")!;
	const pick = async () => {
		await act(async () => menu.click());
		await settle();
		await act(async () => button("Sign out")!.click());
		await settle();
	};
	fetched.mockClear();
	probe = () => new Response("no", { status: 500 });
	await pick();
	expect(fetched.mock.calls.at(-1)).toEqual(["/auth/logout", { method: "POST", redirect: "manual" }]);
	expect(replace).not.toHaveBeenCalled();
	probe = () => new Response(null, { status: 204 });
	await pick();
	expect(replace.mock.calls).toEqual([["/"]]);
});

test("Settings holds only this browser's appearance", async () => {
	await open("/");
	await act(async () => window.dispatchEvent(new window.Event("ace:settings")));
	await settle();
	const sections = document.querySelector("nav[aria-label='Settings sections']")!;
	expect([...sections.querySelectorAll("button")].map((element) => element.textContent)).toEqual(["General"]);
	expect(document.body.textContent).toContain("Theme");
	expect(document.body.textContent).not.toContain("Projects folder");
	expect(document.body.textContent).not.toContain("Default model");
	expect(asked.map((value) => value.op).filter((op) => !ALLOWED.has(op))).toEqual([]);
});

process.on("exit", () => Object.assign(globalThis, native));
