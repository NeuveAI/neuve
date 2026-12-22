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
/** Gives each element a width once, since a chat draws nothing until it knows its own. */
class Resize extends Observer {
	constructor(private readonly notify: (entries: { target: unknown; contentRect: { width: number; height: number } }[]) => void) {
		super();
	}
	override observe(target?: unknown) {
		setTimeout(() => this.notify([{ target, contentRect: { width: 800, height: 600 } }]));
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
	ResizeObserver: Resize,
	IntersectionObserver: Observer,
	DOMRect: class {},
	CSS: { escape: (value: string) => value, supports: () => false },
	IS_REACT_ACT_ENVIRONMENT: true,
});
Object.assign(window, {
	matchMedia: globalThis.matchMedia,
	ResizeObserver: Resize,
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

// jsdom lays nothing out, and a chat draws only the messages its viewport holds.
Object.defineProperty(window.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });

/** Everything the hosted service's contract lets a member ask. */
const ALLOWED = new Set(["hello", "channels", "create", "channel", "release", "models"]);
const HOST = "team.example.com";
const PROJECT = "acme/shop";
const LINKED = "0123456789abcdef";
const MODELS = [{ provider: "anthropic", modelId: "claude-opus-5-6", efforts: [] as string[] }];

type Asked = { op: string; request?: { op: string; [key: string]: unknown }; [key: string]: unknown };
let member: { user: string; github?: string } = { user: "github-42", github: "ana" };
/** Names the service gives its people beyond the member's own login. */
let people: Record<string, string> = {};
/** The models the team offers, and the linked channel's agent access as its watch reports it. */
let models = MODELS;
let shared: boolean | undefined = true;
/** What the linked channel already holds. */
let said: Record<string, unknown>[] = [];
let channels: Listing[] = [];
let asked: Asked[] = [];
/** Requests the service refuses for the test at hand, and why where its words matter. */
let refusing: string[] = [];
let because: string | undefined;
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
			this.push({ people: { ...(member.github && { [member.user]: member.github }), ...people } });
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
			if (!ALLOWED.has(request.op) || ["changes", ...refusing].includes(request.request?.op ?? request.op)) return this.push({ id, ok: false, error: because ?? `Refused ${request.request?.op ?? request.op}` });
			this.push({ id, ok: true, value: answer(request) });
			if (request.request?.op !== "watch") return;
			this.push({ id, event: {
				kind: "metadata", chat: 1, name: channels.find(({ id }) => id === request.channel)?.name, summary: "", revision: 1,
				...(shared !== undefined && { shared }), isolated: false, permissions: { mode: "default", allow: [], ask: [], deny: [] },
			} });
			for (const event of said) this.push({ id, event });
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
			return models;
		case "create": {
			const created = listing("fedcba9876543210", "fresh-start", member.user);
			channels = [...channels, created];
			sockets.at(-1)!.push({ channels });
			return created;
		}
	}
	const inner = request.request?.op;
	return inner === "info" ? { chats: [{ id: 1, busy: false }] } : inner === "models" ? models : null;
}

const native = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
const OWNER = "ace:hosted-user";
const signedIn = () => new Response("ok", { headers: { "x-neuve-hosted": "1", "x-neuve-user": member.user } });
const denied = (status = 401) => new Response("Sign in", { status, headers: { "x-neuve-hosted": "1" } });
let probe: () => Response = signedIn;
const fetched = mock(async (_url: string, _init?: RequestInit) => probe());
Object.assign(globalThis, { WebSocket: Socket, fetch: fetched });
Object.assign(window, { WebSocket: Socket, fetch: fetched });

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
let root: ReturnType<typeof createRoot> | undefined;
// The page makes its own root as it loads, so a test closes the page through this.
mock.module("react-dom/client", () => ({ createRoot: (element: Element) => root = createRoot(element) }));
const { enter, githubPicture, signInUrl, signedOut, unnamed } = await import("../src/hosted");
expect(await enter()).toBe(true);
window.history.replaceState(null, "", `/?channel=${LINKED}#token=${"a".repeat(64)}`);
const { App } = await import("../src/app");
const { host, refused } = await import("../src/host");
const { SignIn } = await import("../src/sign-in");
const { credit } = await import("../src/timeline");
const { pulse } = await import("../src/pulse");
const { placement } = await import("../src/placement");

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
let loads = 0;
/** Loads the page from its entry, as a browser does. */
async function load(path: string) {
	window.history.replaceState(null, "", path);
	const element = document.createElement("div");
	element.id = "root";
	document.body.append(element);
	await act(async () => void await import(`../src/main?load=${loads++}`));
	await until(() => element.textContent);
	if (host.status === "open") act(() => sockets.at(-1)!.push({ channels }));
}
async function close() {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
}
const button = (name: string) =>
	[...document.querySelectorAll<HTMLElement>("button, a, [role=menuitem]")].find((element) =>
		element.getAttribute("aria-label") === name || element.textContent?.trim() === name
	);

beforeEach(() => {
	probe = signedIn;
	member = { user: "github-42", github: "ana" };
	people = {};
	models = MODELS;
	shared = true;
	said = [];
	channels = [listing(LINKED, "exports", "github-2"), listing("00000000000000aa", "billing", "github-42")];
	asked = [];
	refusing = [];
	because = undefined;
	reload.mockClear();
	replace.mockClear();
	fetched.mockClear();
});
afterEach(async () => {
	await close();
	window.localStorage.clear();
	window.sessionStorage.clear();
});

test("the service's own marker decides sign-in, and a person's own host never asks for it", async () => {
	// Signed out, then revoked.
	for (const status of [401, 403]) {
		probe = () => denied(status);
		expect(await enter()).toBe(false);
	}
	// A private host's refusal carries no marker, so the app loads and explains it as before.
	probe = () => new Response("neuve ace", { status: 401 });
	expect(await enter()).toBe(true);
	probe = () => new Response("Bad gateway", { status: 502 });
	expect(enter()).rejects.toThrow("502");
	probe = signedIn;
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
	["the channel's owner", { user: "github-2", github: "ben" }],
	["another member", { user: "github-42", github: "ana" }],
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

async function type() {
	await until(() => sent("watch") && document.querySelector(".ProseMirror"));
	const editor = await paste();
	await until(() => button("Send") && !button("Send")!.hasAttribute("disabled"));
	return editor;
}
async function paste() {
	const editor = document.querySelector<HTMLElement>(".ProseMirror")!;
	const paste = new window.Event("paste", { bubbles: true, cancelable: true });
	const text = (type: string) => type === "text/plain" ? "add the export" : "";
	Object.assign(paste, { clipboardData: { getData: text, files: [], items: [], types: ["text/plain"] } });
	await act(async () => void editor.dispatchEvent(paste));
	return editor;
}
async function write() {
	await open(`/?channel=${LINKED}`);
	const editor = await type();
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
	member = { user: "github-2", github: "ben" };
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
	await until(() => !button("New channel")!.hasAttribute("disabled"));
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
	probe = () => denied(403);
	await act(async () => sockets.at(-1)!.end());
	await until(() => reload.mock.calls.length);
	await close();
	window.localStorage.setItem("ace-theme", "dark");
	window.localStorage.setItem("ace:draft:/channels/x", "unsent words");
	await load(`/?channel=${LINKED}#token=secret`);
	expect(button("Continue with GitHub")!.getAttribute("href")).toBe(`/auth/login?channel=${LINKED}`);
	expect(window.location.href).toBe(`${ORIGIN}/?channel=${LINKED}`);
	expect({ ...window.localStorage }).toEqual({ "ace-theme": "dark" });
	expect(window.sessionStorage.length).toBe(0);
});

test("a page waits for a server that isn't answering, then opens", async () => {
	probe = () => new Response("Bad gateway", { status: 502 });
	await load("/");
	expect(document.body.textContent).toContain(`Can't reach ${HOST}`);
	probe = signedIn;
	await until(() => button("New channel"));
});

test("a fresh page keeps a person's own draft and never shows it to the next person", async () => {
	const words = "add the export";
	await load(`/?channel=${LINKED}`);
	await type();
	await settle(600);
	// Closing a tab ends its own store; the one all tabs share stays.
	const reopen = async () => {
		await close();
		window.sessionStorage.clear();
		asked = [];
		await load(`/?channel=${LINKED}`);
		await until(() => sent("watch") && document.querySelector(".ProseMirror"));
		await settle();
	};
	await reopen();
	expect(document.querySelector(".ProseMirror")!.textContent).toContain(words);
	// The next person signs in from a tab that was already on the sign-in page.
	member = { user: "github-2", github: "ben" };
	await reopen();
	expect(document.body.textContent).not.toContain(words);
	expect(JSON.stringify({ ...window.localStorage })).not.toContain(words);
	expect(window.localStorage.getItem(OWNER)).toBe("github-2");
});

test("a tab the last person left open drops its own copy and keeps what the new person has", async () => {
	window.sessionStorage.setItem(OWNER, "github-2");
	window.sessionStorage.setItem("ace:page", "theirs");
	window.localStorage.setItem(OWNER, member.user);
	window.localStorage.setItem("ace:pinned-channels", "mine");
	expect(await enter()).toBe(true);
	expect({ ...window.sessionStorage }).toEqual({ [OWNER]: member.user });
	expect(window.localStorage.getItem("ace:pinned-channels")).toBe("mine");
});

test("a service that doesn't say who signed in opens nothing and erases nothing", async () => {
	window.localStorage.setItem("ace:pinned-channels", "someone's");
	for (const status of [200, 429]) {
		probe = () => new Response("", { status, headers: { "x-neuve-hosted": "1" } });
		expect(enter()).rejects.toThrow("without saying who signed in");
	}
	await load("/");
	expect(document.body.textContent).toContain(`Can't reach ${HOST}`);
	expect({ ...window.localStorage }).toEqual({ "ace:pinned-channels": "someone's" });
	probe = signedIn;
	await until(() => button("New channel"));
});

test("an open page loads again once another tab signs in as someone else, and for no other change", async () => {
	await load("/");
	const changed = (key: string) => window.dispatchEvent(new window.StorageEvent("storage", { key }));
	await act(async () => void changed("ace:pinned-channels"));
	expect(reload).not.toHaveBeenCalled();
	await act(async () => void changed(OWNER));
	expect(reload).toHaveBeenCalled();
});

test("an open page whose connection comes back as someone else loads again", async () => {
	await open(`/?channel=${LINKED}`);
	member = { user: "github-2", github: "ben" };
	await act(async () => sockets.at(-1)!.end());
	await until(() => reload.mock.calls.length);
});

test("Back to a page kept from before sign-out loads it again", () => {
	const shown = (persisted: boolean) => window.dispatchEvent(Object.assign(new window.Event("pageshow"), { persisted }));
	shown(false);
	expect(reload).not.toHaveBeenCalled();
	shown(true);
	expect(reload).toHaveBeenCalled();
});

test("Copy channel link copies the origin and the channel, and nothing else", async () => {
	const writeText = mock(async (_: string) => {});
	Object.defineProperty(window.navigator, "clipboard", { value: { writeText }, configurable: true });
	await open(`/?channel=${LINKED}`);
	await until(() => button("Copy channel link"));
	await act(async () => button("Copy channel link")!.click());
	expect(writeText.mock.calls).toEqual([[`${ORIGIN}/?channel=${LINKED}`]]);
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
	// The service answers 303, which a browser hands to a manual redirect as an opaque response.
	probe = () => Object.defineProperties(new Response(null, { status: 303 }), {
		type: { value: "opaqueredirect" },
		status: { value: 0 },
	});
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

/** Opens the page where people sign in with their company's account, as the member the service names. */
async function company(path: string) {
	member = { user: "oidc-3f9a" };
	people = { "oidc-3f9a": "Ana Souza", "oidc-77c1": "Ben" };
	channels = [
		{ ...listing(LINKED, "exports", "oidc-77c1"), ran: { chat: 1, at: Date.now(), outcome: "done", author: "oidc-77c1" } } as Listing,
		listing("00000000000000aa", "billing", member.user),
	];
	probe = () => {
		const response = signedIn();
		response.headers.set("x-neuve-login", "oidc");
		return response;
	};
	expect(await enter()).toBe(true);
	sockets.at(-1)!.push({ people });
	await open(path);
}
/** Later tests are a GitHub team's again. */
async function github() {
	await close();
	member = { user: "github-42", github: "ana" };
	probe = signedIn;
	await enter();
}
/** A channel's row, whose label also holds its age and badges. */
const channelRow = (name: string) =>
	[...document.querySelectorAll<HTMLElement>("button")].find((element) => element.textContent!.includes(name))!;
const sources = () => [...document.querySelectorAll("img, image, a")].map((element) => element.getAttribute("src") ?? element.getAttribute("href") ?? "");

// A company's names and account IDs are private to it, so no page may send one to GitHub.
test("a company's sign-in names the company account, keeps the channel and never mentions GitHub", async () => {
	probe = () => new Response("Sign in", { status: 401, headers: { "x-neuve-hosted": "1", "x-neuve-login": "oidc" } });
	expect(await enter()).toBe(false);
	await load(`/?channel=${LINKED}&denied=1`);
	expect(button("Continue with your company account")!.getAttribute("href")).toBe(`/auth/login?channel=${LINKED}`);
	expect(document.querySelector("[role=alert]")!.textContent).toContain("isn't a member of this team");
	expect(document.body.textContent).not.toContain("GitHub");
	await github();
});

test("a company's people appear by name, and none of them reaches GitHub", async () => {
	said = [{ kind: "message", chat: 1, entry: 1, at: Date.now(), author: "oidc-77c1", text: "ready for review", invoked: false }];
	const visited = mock((..._: unknown[]) => null);
	Object.assign(window, { open: visited });
	try {
		await company("/#dashboard");
		await until(() => document.body.textContent!.includes("Team pulse"));
		expect(document.body.textContent).toContain("Ben");
		expect(sources().filter((source) => source.includes("github"))).toEqual([]);
		await act(async () => channelRow("exports").click());
		await until(() => sent("watch"));
		await until(() => document.body.textContent!.includes("ready for review"));
		expect(document.body.innerHTML).not.toMatch(/github(usercontent)?\.com/);
		const read = [...document.querySelectorAll("[title], [aria-label]")].flatMap((element) => [element.getAttribute("title"), element.getAttribute("aria-label")]);
		expect([document.body.textContent, ...read].filter((words) => words?.includes("oidc-"))).toEqual([]);
		await act(async () => button("Open account menu")!.click());
		expect(button("Open account menu")!.textContent).toBe("AS");
		expect(document.body.textContent).not.toContain("GitHub");
		expect(visited).not.toHaveBeenCalled();
	} finally {
		await github();
	}
	expect(githubPicture("ana", 40)).toBe("https://github.com/ana.png?size=40");
});

test("a teammate's run in a hosted workspace is the workspace's, not its creator's machine or key", () => {
	const names = { "github-2": "ben", "github-42": "ana" };
	const line = credit("github-42", channels[0]!, "github-42", names, new Map());
	expect(line).toBe(`asked by you · ran on ${HOST} with the team's model account`);
	expect(placement(channels[0]!)).toEqual({ kind: "workspace", host: HOST });
});

test("a guest reads whether the agent can be asked, not that it always can", async () => {
	// A channel's last known access is kept while the page is open, so each case is its own channel.
	for (const [id, value, words] of [
		["00000000000000b1", true, "Teammates can invoke this channel's agents"],
		["00000000000000b2", false, "Only the channel owner can invoke this channel's agents"],
		["00000000000000b3", undefined, "isn't known yet"],
	] as const) {
		shared = value;
		channels = [listing(id, "exports", "github-2")];
		await open(`/?channel=${id}`);
		await until(() => button("Agent access")?.getAttribute("aria-pressed") === (value === undefined ? "mixed" : String(value)));
		// The button is disabled for a guest, so the keyboard reads the reason from around it.
		await act(async () => button("Agent access")!.parentElement!.focus());
		await until(() => document.body.textContent!.includes(words));
		await close();
	}
});

// The service refuses a channel it has no model for, so the page must not offer one it can't start.
test("without a team model no channel can start, the draft waits, and it sends once a model is back", async () => {
	models = [];
	await open("/#dashboard");
	await until(() => document.body.textContent!.includes("The team's model account isn't available. New channels can't start"));
	const editor = await paste();
	await settle();
	expect(button("New channel")!.hasAttribute("disabled")).toBe(true);
	expect(button("Send")!.hasAttribute("disabled")).toBe(true);
	await act(async () => {
		button("New channel")!.click();
		button("Send")!.click();
		editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	});
	await settle();
	expect(asked.some((value) => value.op === "create")).toBe(false);
	expect(document.body.textContent).not.toMatch(/provider|API key/i);
	expect(editor.textContent).toContain("add the export");

	models = MODELS;
	await act(async () => button("Check again")!.click());
	await until(() => !button("Send")!.hasAttribute("disabled"));
	expect(editor.textContent).toContain("add the export");
	await act(async () => button("Send")!.click());
	await until(() => sent("ask"));
	expect(sent("ask")!.request!.text).toContain("add the export");
});

test("the channels page offers no new channel without a team model, and does once the person comes back to one", async () => {
	models = [];
	await open("/#channels");
	await until(() => document.body.textContent!.includes("New channels can't start until it is"));
	const offers = () =>
		[...document.querySelectorAll("button")].filter((element) => !element.disabled)
			.map((element) => element.getAttribute("aria-label") || element.textContent!)
			.filter((label) => label.includes("New channel"));
	expect(offers()).toEqual([]);
	models = MODELS;
	await act(async () => void window.dispatchEvent(new window.Event("focus")));
	await until(() => offers().length);
	expect(document.body.textContent).not.toContain("New channels can't start");
});

test("a refused new channel keeps the draft and never points at a person's own provider key", async () => {
	await open("/#dashboard");
	await until(() => button("Automatic"));
	const editor = await paste();
	await until(() => !button("Send")!.hasAttribute("disabled"));
	refusing = ["create"];
	because = "Add a provider key for this channel before invoking an agent. Chat is still available.";
	models = [];
	await act(async () => button("Send")!.click());
	await until(() => document.body.textContent!.includes("Could not start channel"));
	await until(() => button("Send")!.hasAttribute("disabled"));
	expect(document.body.textContent).toContain("The team's model account isn't available. Chat is still available.");
	expect(document.body.textContent).not.toMatch(/provider/i);
	expect(editor.textContent).toContain("add the export");
});

test("without a team model a channel still reads and chats, and asking its agent keeps the draft", async () => {
	models = [];
	said = [{ kind: "message", chat: 1, entry: 1, at: Date.now(), author: "github-2", text: "ready for review", invoked: false }];
	await open(`/?channel=${LINKED}`);
	await until(() => document.body.textContent!.includes("You can still send messages in Chat mode"));
	expect(document.body.textContent).toContain("ready for review");
	const editor = await type();
	await act(async () => button("Send")!.click());
	await until(() => document.body.textContent!.includes("Your message is still here"));
	expect(sent("ask")).toBeUndefined();
	expect(editor.textContent).toContain("add the export");
	expect(document.body.textContent).not.toMatch(/provider/i);

	await act(async () => button("Neuve")!.click());
	await until(() => button("Chat"));
	await act(async () => button("Chat")!.click());
	await until(() => !button("Send")!.hasAttribute("disabled"));
	await act(async () => button("Send")!.click());
	await until(() => sent("say"));
	expect(sent("say")!.request).toMatchObject({ author: member.user, text: "add the export" });
	expect(sent("ask")).toBeUndefined();
	await until(() => !editor.textContent!.includes("add the export"));
});

test("someone the service no longer names goes by a neutral label, never an ID or a stranger's picture", async () => {
	said = [{ kind: "message", chat: 1, entry: 1, at: Date.now(), author: "oidc-dead", text: "ready for review", invoked: false }];
	try {
		await company("/#dashboard");
		channels = [...channels.slice(1), listing(LINKED, "exports", "oidc-dead")];
		act(() => sockets.at(-1)!.push({ channels }));
		await until(() => document.body.textContent!.includes("Teammate"));
		await act(async () => channelRow("exports").click());
		await until(() => document.body.textContent!.includes("ready for review"));
		const read = [...document.querySelectorAll("[title], [aria-label]")].flatMap((element) => [element.getAttribute("title"), element.getAttribute("aria-label")]);
		expect([document.body.textContent, ...read].filter((words) => words?.includes("oidc-"))).toEqual([]);
	} finally {
		await github();
	}
	// Two people without a name stay two people, and a GitHub team's own ID is no GitHub login either.
	const gone = [listing("00000000000000c1", "one", "github-7"), listing("00000000000000c2", "two", "github-8")];
	const rows = pulse(gone, undefined, {}, member.user, 0, Date.now());
	expect(rows.map(({ id, login }) => [id, login])).toEqual([["github-7", "Teammate"], ["github-8", "Teammate"]]);
	expect(githubPicture(rows[0]!.login, 40)).toBeUndefined();
	expect(unnamed("agent@exports")).toBe("agent@exports");
});

test("the dashboard says who reads a new channel and lists the team's one model", async () => {
	await open("/#dashboard");
	await until(() => document.body.textContent!.includes("Your team can read new channels"));
	expect(document.body.textContent).toContain(`Agents run on ${HOST} with the team's model account.`);
	await until(() => button("Automatic"));
	const options = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];
	await act(async () => button("Automatic")!.click());
	await until(() => options().length);
	expect(options().map((option) => option.textContent)).toEqual(["Automatic", "claude-opus-5-6"]);
	// The pick fills no search, so the list is whole again the next time it opens.
	await act(async () => options()[1]!.click());
	await until(() => button("claude-opus-5-6") && !options().length);
	await act(async () => button("claude-opus-5-6")!.click());
	await until(() => options().length);
	expect(options().map((option) => option.textContent)).toEqual(["Automatic", "claude-opus-5-6"]);
});

test("a link that can't open never leaves the last channel open in its place", async () => {
	await open("/?channel=00000000000000aa");
	await until(() => sent("watch"));
	await close();
	asked = [];
	await open("/?channel=ffffffffffffffff");
	await until(() => document.querySelector("h1[role=alert]"));
	expect(document.querySelector("h1[role=alert]")!.textContent).toBe("This channel isn't available");
	expect(document.querySelector(".ProseMirror")).toBeNull();
	expect(sent("watch")).toBeUndefined();
	await act(async () => channelRow("billing").click());
	await until(() => sent("watch"));
	expect(sent("watch")!.channel).toBe("00000000000000aa");
	expect(document.querySelector("h1[role=alert]")).toBeNull();
});
