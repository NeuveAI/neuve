// Why: a hosted service's page is used by people who don't own its host. The app must ask that
// service only what it allows them, show no control it would refuse, open the channel a link names,
// and keep nothing of a session that ended. The real app and its real gateway client run here
// against a stand-in service that refuses every other request.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

import { unavailableBuildReason } from "@ace/channel/protocol";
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
pageGlobals(window);
Object.assign(globalThis, { customElements: window.customElements, localStorage: window.localStorage, sessionStorage: window.sessionStorage, history: window.history, document: window.document, navigator: window.navigator });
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
	fonts: Object.assign(new Set(), { ready: Promise.resolve(), addEventListener() {}, removeEventListener() {} }),
});
Object.assign(window.Element.prototype, {
	scrollIntoView() {},
	scrollTo() {},
	getAnimations: () => [],
	hasPointerCapture: () => false,
});

Object.assign(window.Range.prototype, { getClientRects: () => [], getBoundingClientRect: () => new window.DOMRect() });

// jsdom lays nothing out, and a chat draws only the messages its viewport holds.
Object.defineProperty(window.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
// Nothing is laid out here, and a title bar without a width would fold its buttons into menus.
Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 100_000 });

/**
 * Every address the page gives something the browser fetches, such as a picture preloaded by an
 * image that never joins the page, which looking through the page would miss.
 */
let requested: string[] = [];
const FETCHED = "img, image, link, script, iframe, source, video, audio";
for (const [name, at] of [["setAttribute", 0], ["setAttributeNS", 1]] as const) {
	const native = window.Element.prototype[name] as (...values: string[]) => void;
	Object.assign(window.Element.prototype, {
		[name](this: Element, ...values: string[]) {
			if (/^(xlink:)?(src|srcset|href|poster)$/i.test(values[at]!) && this.matches(FETCHED)) requested.push(String(values[at + 1]));
			return native.apply(this, values);
		},
	});
}
for (const [type, name] of [["HTMLImageElement", "src"], ["HTMLImageElement", "srcset"], ["HTMLLinkElement", "href"], ["HTMLScriptElement", "src"], ["HTMLIFrameElement", "src"]] as const) {
	const native = Object.getOwnPropertyDescriptor(window[type].prototype, name)!;
	Object.defineProperty(window[type].prototype, name, { ...native, set(value: string) {
		requested.push(String(value));
		native.set!.call(this, value);
	} });
}
Object.assign(globalThis, { Image: window.Image });
/** What the page asked of anyone but the service, over every way it asks. */
const elsewhere = () => [...requested, ...fetched.mock.calls.map(([url]) => url)]
	.filter((url) => /^(https?|wss?):$/.test(new URL(url, ORIGIN).protocol) && new URL(url, ORIGIN).host !== HOST);

/** Everything the hosted service's contract lets a member ask. */
const ALLOWED = new Set(["hello", "channels", "create", "channel", "release", "models"]);
const HOST = "team.example.com";
const PROJECT = "acme/shop";
const LINKED = "0123456789abcdef";
const MODELS = [{ provider: "anthropic", modelId: "claude-opus-5-6", efforts: [] as string[] }];
const WITHDRAWAL = "This model is no longer available. Choose a model offered by the hosted workspace.";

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
/** Keeps the service from answering `withheld`, which is who a connection is, until the test lets it. */
let unsaid: (() => void)[] | undefined;
let withheld = "hello";
let sockets: Socket[] = [];
/** Reports the linked channel's settings again, as its watch does once one changes. */
let report = () => {};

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
		const reply = () => setTimeout(() => {
			if (this.readyState !== 1) return;
			if (!ALLOWED.has(request.op) || ["changes", ...refusing].includes(request.request?.op ?? request.op) || (request.request?.op === "plan" && !planRead(request))) return this.push({ id, ok: false, error: because ?? `Refused ${request.request?.op ?? request.op}` });
			// As the service does, it takes a new channel's model only while the team offers it.
			const named = request.op === "create" && request.model as { provider: string; modelId: string } | undefined;
			if (named && !models.some((model) => model.provider === named.provider && model.modelId === named.modelId)) return this.push({ id, ok: false, error: WITHDRAWAL });
			this.push({ id, ok: true, value: answer(request) });
			if (request.request?.op !== "watch") return;
			// The watch for permission requests carries nothing else.
			if (request.request.channelApprovals) return this.push({ id, event: { kind: "live", chat: 1 } });
			report = () => this.push({ id, event: {
				kind: "metadata", chat: 1, name: channels.find(({ id }) => id === request.channel)?.name, summary: "", revision: 1,
				...(shared !== undefined && { shared }), isolated: false, permissions: { mode: "default", allow: [], ask: [], deny: [] },
			} });
			report();
			for (const event of said) this.push({ id, event });
			this.push({ id, event: { kind: "live", chat: 1 } });
		});
		if (request.op === withheld && unsaid) unsaid.push(reply);
		else reply();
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
	return inner === "info" ? { chats: [{ id: 1, busy: false }] } : inner === "models" ? models : inner === "plan" ? planRead(request) : null;
}

const native = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
const OWNER = "ace:hosted-user";
const signedIn = () => new Response("ok", { headers: { "x-neuve-hosted": "1", "x-neuve-user": member.user } });
const denied = (status = 401) => new Response("Sign in", { status, headers: { "x-neuve-hosted": "1" } });
let probe: () => Response | Promise<Response> = signedIn;
const fetched = mock(async (_url: string, _init?: RequestInit) => probe());
Object.assign(globalThis, { WebSocket: Socket, fetch: fetched });
Object.assign(window, { WebSocket: Socket, fetch: fetched });

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
let root: ReturnType<typeof createRoot> | undefined;
const leave = () => root?.unmount();
// The page makes its own root as it loads, so a test closes the page through this.
mock.module("react-dom/client", () => ({ createRoot: (element: Element) => root = createRoot(element) }));
const { enter, githubPicture, signInUrl, signedOut, unnamed } = await import("../src/hosted");
expect(await enter(leave)).toBe(true);
window.history.replaceState(null, "", `/?channel=${LINKED}#token=${"a".repeat(64)}`);
const { toast } = await import("@ace/ui");
const { App } = await import("../src/app");
const { host, refused } = await import("../src/host");
const { SignIn } = await import("../src/sign-in");
const { chatNames, credit, toEvents } = await import("../src/timeline");
const { apply } = await import("../src/transcript");
const { pulse } = await import("../src/pulse");
const { placement } = await import("../src/placement");
const { Dashboard } = await import("../src/dashboard");
const { EditMessage } = await import("../src/edit-message");
const { projects } = await import("../src/projects");
const { schema } = await import("../../../packages/ui/src/components/rich-text/schema");

const settle = (ms = 60) => act(async () => void await new Promise((resolve) => setTimeout(resolve, ms)));
/** Waits for the page to reach a state, however long its requests take to answer. */
async function until(reached: () => unknown) {
	for (let tries = 0; !reached(); tries++) {
		if (tries > 100) throw new Error(`Never reached: ${reached}`);
		await settle(20);
	}
}
const sent = (op: string) => asked.find((value) => value.request?.op === op);
/** Whose page this is, as the last `enter` learned. */
let entered = "github-42";
async function open(path: string) {
	if (entered !== member.user) await enterAs();
	window.history.replaceState(null, "", path);
	await until(() => host.status === "open");
	act(() => sockets.at(-1)!.push({ channels }));
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<App />));
	await settle();
}
async function enterAs() {
	expect(await enter(leave)).toBe(true);
	entered = member.user;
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
	await act(async () => void toast.dismiss());
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
}
const button = (name: string) =>
	[...document.querySelectorAll<HTMLElement>("button, a, [role=menuitem], [role=menuitemradio]")].find((element) =>
		element.getAttribute("aria-label") === name || element.textContent?.trim() === name
	);

beforeEach(async () => {
	probe = signedIn;
	member = { user: "github-42", github: "ana" };
	await enterAs();
	window.localStorage.clear();
	window.sessionStorage.clear();
	unsaid = undefined;
	withheld = "hello";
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
	requested = [];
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
		expect(await enter(leave)).toBe(false);
	}
	// A private host's refusal carries no marker, so the app loads and explains it as before.
	probe = () => new Response("neuve ace", { status: 401 });
	expect(await enter(leave)).toBe(true);
	probe = () => new Response("Bad gateway", { status: 502 });
	expect(enter(leave)).rejects.toThrow("502");
	probe = signedIn;
	expect(await enter(leave)).toBe(true);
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

async function type(words?: string) {
	await until(() => sent("watch") && document.querySelector(".ProseMirror"));
	const editor = await paste(words);
	await until(() => button("Send") && !button("Send")!.hasAttribute("disabled"));
	return editor;
}
async function paste(words = "add the export") {
	const editor = document.querySelector<HTMLElement>(".ProseMirror")!;
	const paste = new window.Event("paste", { bubbles: true, cancelable: true });
	const text = (type: string) => type === "text/plain" ? words : "";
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

test("a member asks a linked channel's agent, and the ask names only the channel, its chat and the member", async () => {
	await write();
	expect(sent("ask")).toEqual({
		op: "channel",
		channel: LINKED,
		request: { op: "ask", chat: 1, author: member.user, text: "@neuve add the export", attended: true },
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
	asked = [];
	refusing = [];
	await act(async () => button("Agent access")!.click());
	await settle();
	expect(asked).toEqual([{ op: "channel", channel: LINKED, request: { op: "share", author: member.user, shared: false } }]);
	// Only the channel's own report changes what the page shows.
	expect(button("Agent access")!.getAttribute("aria-pressed")).toBe("true");
	shared = false;
	act(() => report());
	await until(() => button("Agent access")!.getAttribute("aria-pressed") === "false");
});

/** Holds the plan tests' plans, since the app remembers a channel's plans for as long as the page lives. */
const PLANNED = "00000000000000bb";
const PLAN_HASH = "a".repeat(64);
const PLAN_TEXT = "Try each export five times.";
/** A plan ana approved in ben's channel while Agent access was on, so no agent was started for it. */
const heldBack = () => {
	const approved = { by: "github-42", at: Date.now() };
	const plan = { id: "p1", hash: PLAN_HASH, title: "Retry failed exports", call: "c1" };
	return [
		{ kind: "message", chat: 1, entry: 1, at: Date.now(), author: "github-42", text: "plan the retries", invoked: true },
		{ kind: "tool", chat: 1, at: Date.now(), model: "", call: "c1", name: "plan_write", args: {} },
		{ kind: "result", chat: 1, call: "c1", error: false, text: "Written." },
		{ kind: "plans", chat: 1, plans: [{ ...plan, state: "approved", written: 0, approved }] },
		{ kind: "builds", chat: 1, messages: [], builds: [
			{ id: `1:${PLAN_HASH}`, chat: 1, plan, approved, state: { kind: "unavailable", reason: "shared" }, agents: [] },
		] },
	];
};
/** Opens ben's channel that holds the plan. */
async function openPlanned() {
	said = heldBack();
	channels = [listing(PLANNED, "retries", "github-2")];
	await open(`/?channel=${PLANNED}`);
}
/** What a plan read gives, or nothing when its channel and chat don't hold that plan. */
function planRead({ channel, request }: Asked) {
	const plans = said.flatMap((event) => event.kind === "plans" && event.chat === request!.chat ? event.plans as { id: string; hash: string }[] : []);
	const plan = channel === PLANNED ? plans.find(({ id }) => id === request!.plan) : undefined;
	return plan && { hash: plan.hash, text: PLAN_TEXT };
}
/** The plan's card in the chat, which the Plan tab shares its name with but not its Open plan button. */
const planCard = () => [...document.querySelectorAll<HTMLElement>("section[aria-label=Plan]")]
	.find((card) => [...card.querySelectorAll("button")].some((value) => value.textContent === "Open plan"));
const startWork = () => [...planCard()?.querySelectorAll("button") ?? []].find((value) => value.textContent === "Start work");

// Why: a teammate's approval never starts work by itself once Agent access is off, so this button is
// the owner's only way to start the plan both people already agreed on, and a refusal must not end it.
test("the owner starts the plan a teammate approved, and can try again after a refusal", async () => {
	member = { user: "github-2", github: "ben" };
	people = { "github-42": "ana" };
	shared = false;
	refusing = ["plan", "plan-approve"];
	await openPlanned();
	await until(startWork);
	expect(planCard()!.textContent).toContain("ana");
	await act(async () => startWork()!.click());
	await until(() => document.body.textContent!.includes("Refused plan-approve"));
	expect(document.body.textContent).toContain("Could not start the plan");
	asked = [];
	refusing = ["plan"];
	await until(startWork);
	await act(async () => startWork()!.click());
	await until(() => sent("plan-approve"));
	expect(sent("plan-approve")!.request).toEqual({ op: "plan-approve", chat: 1, author: "github-2", plan: "p1", hash: PLAN_HASH });
});

// Why: people decide on a plan from what its tab shows, so a refused read must say so there.
test("a plan's text loads, and a refused read on the next visit says so", async () => {
	await openPlanned();
	await until(() => document.body.textContent!.includes(PLAN_TEXT));
	await close();
	refusing = ["plan"];
	await openPlanned();
	await until(() => document.querySelector("section[aria-label=Plan] [role=alert]")?.textContent === "Refused plan");
	expect(document.body.textContent).not.toContain(PLAN_TEXT);
});

test.each([
	["the owner while Agent access is on", { user: "github-2", github: "ben" }, true, "You can start it with Agent access off."],
	["a teammate once it is off", { user: "github-42", github: "ana" }, false, "The channel owner can start it with Agent access off."],
])("%s reads why the approved plan has not started and who can start it, and is offered no start", async (_, who, access, hint) => {
	member = who;
	shared = access;
	refusing = ["plan"];
	await openPlanned();
	await until(() => planCard() && document.querySelector("section[aria-label=Build]"));
	expect(document.querySelector("section[aria-label=Build]")!.textContent).toContain(`${unavailableBuildReason({ kind: "unavailable", reason: "shared" })} ${hint}`);
	expect(startWork()).toBeUndefined();
});

test("an account outside the team reads why, and can sign in again to the same channel", async () => {
	window.history.replaceState(null, "", `/?channel=${LINKED}&denied=1`);
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<SignIn />));
	expect(document.querySelector("[role=alert]")!.textContent).toBe("That GitHub account isn’t a member of this team. Ask the team owner or workspace operator to add it.");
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

test("with no draft, a new channel starts on Automatic once the team withdraws the picked model", async () => {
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
	await until(() => document.body.textContent!.includes("This channel isn’t available"));
	expect(asked.some((value) => value.op === "channel")).toBe(false);
	expect(window.location.search).toBe("");
});

const BROKEN = [
	["no ID", "?channel="],
	["no value", "?channel"],
	["a short ID", "?channel=0123456789abcde"],
	["a channel's name", "?channel=billing"],
	["two channels", `?channel=00000000000000aa&channel=${LINKED}`],
	["the same channel twice", "?channel=00000000000000aa&channel=00000000000000aa"],
	["a channel and an empty one", "?channel=00000000000000aa&channel="],
	["a page and no ID", "?channel=#dashboard"],
];

test.each(BROKEN)("a link with %s says so and never opens the channel left open last", async (_, link) => {
	await open("/?channel=00000000000000aa");
	await until(() => sent("watch"));
	await close();
	// A run that waits on this person is where a plain first visit would start.
	channels = channels.map((value) => ({ ...value, ran: { chat: 1, at: Date.now(), outcome: "failed", author: member.user } }) as Listing);
	asked = [];
	await open(`/${link}`);
	await until(() => document.querySelector("h1[role=alert]"));
	expect(document.querySelector("h1[role=alert]")!.textContent).toBe("This channel link isn’t valid");
	expect(document.querySelector(".ProseMirror")).toBeNull();
	expect(asked.some((value) => value.op === "channel")).toBe(false);
	expect(window.location.href).toBe(`${ORIGIN}/`);
	// Going back to the page, or loading it again, finds nothing to resume either.
	await close();
	await open("/");
	expect(document.querySelector(".ProseMirror")).toBeNull();
	expect(asked.some((value) => value.op === "channel")).toBe(false);
});

test("a first visit through a broken link stays where the person goes next", async () => {
	// A run that failed since this person first came is where a plain first visit starts.
	const failed = { chat: 1, at: Date.now() + 60_000, outcome: "failed", author: member.user };
	channels = channels.map((value) => ({ ...value, ran: failed }) as Listing);
	await open("/");
	await until(() => sent("watch"));
	await close();
	window.localStorage.clear();
	window.sessionStorage.clear();
	asked = [];
	await open("/?channel=");
	await until(() => document.querySelector("h1[role=alert]"));
	await act(async () => [...document.querySelectorAll<HTMLElement>("a, button")].find((element) => element.textContent!.includes("Dashboard") || element.getAttribute("aria-label") === "Dashboard")!.click());
	await settle();
	expect(document.body.textContent).toContain("Your team can read new channels");
	expect(asked.some((value) => value.op === "channel")).toBe(false);
});

test("a plain address resumes the channel left open last", async () => {
	await open("/?channel=00000000000000aa");
	await until(() => sent("watch"));
	await close();
	asked = [];
	await open("/");
	await until(() => sent("watch"));
	expect(sent("watch")!.channel).toBe("00000000000000aa");
});

test.each(BROKEN)("signing in from a link with %s says the link is broken and opens no channel", async (_, link) => {
	window.history.replaceState(null, "", `/${link}`);
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<SignIn />));
	expect(document.body.textContent).toContain("This channel link isn’t valid");
	expect(button("Continue with GitHub")!.getAttribute("href")).toBe("/auth/login");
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
	expect(document.body.textContent).toContain(`Can’t reach ${HOST}`);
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
	expect(await enter(leave)).toBe(true);
	expect({ ...window.sessionStorage }).toEqual({ [OWNER]: member.user });
	expect(window.localStorage.getItem("ace:pinned-channels")).toBe("mine");
});

test("a service that doesn't say who signed in opens nothing and erases nothing", async () => {
	window.localStorage.setItem("ace:pinned-channels", "someone's");
	for (const status of [200, 429]) {
		probe = () => new Response("", { status, headers: { "x-neuve-hosted": "1" } });
		expect(enter(leave)).rejects.toThrow("without saying who signed in");
	}
	await load("/");
	expect(document.body.textContent).toContain(`Can’t reach ${HOST}`);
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

const doc = (words: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: words }] }] });
const drafted = (words: string, user = member.user) =>
	window.localStorage.setItem(`ace:draft:${user}:/channels/${LINKED}`, doc(words));
const ben = { user: "github-2", github: "ben" };

// Another tab can sign in as someone else between the page's question over HTTP and its socket.
test("a page asked for as one person and connected as another shows neither's work and starts over", async () => {
	window.localStorage.setItem(OWNER, member.user);
	drafted("ana's words");
	const ana = signedIn();
	probe = () => ana;
	member = ben;
	await load(`/?channel=${LINKED}`).catch(() => {});
	await until(() => reload.mock.calls.length);
	await settle();
	expect(document.querySelector(".ProseMirror")).toBeNull();
	expect(document.body.textContent).toBe("");
	expect(asked.filter((value) => value.op === "channel")).toEqual([]);
	// The page the browser then loads is Ben's, and holds nothing of Ana's.
	await close();
	probe = signedIn;
	await load(`/?channel=${LINKED}`);
	entered = member.user;
	await until(() => sent("watch") && document.querySelector(".ProseMirror"));
	expect(document.querySelector(".ProseMirror")!.textContent).not.toContain("ana's words");
	expect(JSON.stringify({ ...window.localStorage })).not.toContain("ana's words");
	expect(window.localStorage.getItem(OWNER)).toBe(ben.user);
});

test("a connection sends nothing until it says it is still this person's", async () => {
	await open(`/?channel=${LINKED}`);
	await type();
	// The same person comes back: what the page asked meanwhile goes once the service has said so.
	unsaid = [];
	asked = [];
	await act(async () => sockets.at(-1)!.end());
	await until(() => host.status === "open");
	await settle();
	expect([...new Set(asked.map((value) => value.op))]).toEqual(["hello"]);
	const waiting = unsaid;
	unsaid = undefined;
	await act(async () => waiting.forEach((reply) => reply()));
	await until(() => sent("watch"));
	expect(reload).not.toHaveBeenCalled();
	// Someone else does: a message sent in that moment never leaves, and the page goes.
	await until(() => !button("Send")!.hasAttribute("disabled"));
	unsaid = [];
	asked = [];
	member = ben;
	await act(async () => sockets.at(-1)!.end());
	await until(() => host.status === "open");
	const refusal = host.channel(LINKED, { op: "say", chat: 1, author: "github-42", text: "ana's words" }).then(() => "sent", () => "refused");
	const others: (() => void)[] = unsaid;
	unsaid = undefined;
	await act(async () => others.forEach((reply) => reply()));
	expect(await refusal).toBe("refused");
	await until(() => reload.mock.calls.length);
	await settle();
	expect([...new Set(asked.map((value) => value.op))]).toEqual(["hello"]);
	expect(document.body.textContent).toBe("");
});

// A page waiting to load again could still be typed in, and drafts are saved with every key.
test("once another tab signs in, this one can't write into the next person's stores", async () => {
	await load(`/?channel=${LINKED}`);
	await type();
	window.localStorage.clear();
	window.localStorage.setItem(OWNER, ben.user);
	await act(async () => void window.dispatchEvent(new window.StorageEvent("storage", { key: OWNER })));
	expect(reload).toHaveBeenCalled();
	expect(document.querySelector(".ProseMirror")).toBeNull();
	await settle();
	expect({ ...window.localStorage }).toEqual({ [OWNER]: ben.user });
});

/** Loads the page as `who` in a new tab, and waits for its composer. */
async function visit(who: typeof member, path: string) {
	await close();
	window.sessionStorage.clear();
	member = who;
	probe = signedIn;
	asked = [];
	await load(path);
	entered = who.user;
	await until(() => document.querySelector(".ProseMirror") && (!path.includes("channel=") || sent("watch")));
	await settle();
	return document.querySelector<HTMLElement>(".ProseMirror")!;
}
/** Gives the browser's shared store new contents, as another tab does, before the open page hears of it. */
function become(stores: Record<string, string>) {
	window.localStorage.clear();
	for (const [key, value] of Object.entries(stores)) window.localStorage.setItem(key, value);
}
const recall = (editor: HTMLElement) =>
	act(async () => void editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })));
const ana = { user: "github-42", github: "ana" };

// The browser tells other tabs who signed in only after the stores changed hands, and a tab in
// that gap still saves with every key.
test.each([["a channel", `/?channel=${LINKED}`], ["the Dashboard", "/"]])("words typed in %s before the tab hears of a new sign-in never reach the new person", async (_, path) => {
	await visit(ben, path);
	await paste("ben's own words");
	const bens = { ...window.localStorage };
	expect(JSON.stringify(bens)).toContain("ben's own words");
	become({});
	const old = await visit(ana, path);
	become(bens);
	await paste("ana's words");
	expect(old.textContent).toContain("ana's words");
	expect(reload).not.toHaveBeenCalled();
	const next = await visit(ben, path);
	expect(next.textContent).toContain("ben's own words");
	expect(document.body.textContent).not.toContain("ana's words");
});

test("a message sent before the tab hears of a new sign-in is recalled by its sender alone", async () => {
	const path = `/?channel=${LINKED}`;
	await visit(ana, path);
	become({ [OWNER]: ben.user });
	await type("ana's words");
	await act(async () => button("Send")!.click());
	await until(() => sent("ask"));
	const next = await visit(ben, path);
	await recall(next);
	expect(next.textContent).not.toContain("ana's words");
	// Her own next tab still recalls what she sends.
	become({});
	await visit(ana, path);
	await type("ana's words");
	await act(async () => button("Send")!.click());
	await until(() => sent("ask"));
	const again = await visit(ana, path);
	expect(again.textContent).not.toContain("ana's words");
	await recall(again);
	expect(again.textContent).toContain("ana's words");
});

test("a person's draft is back when they load the page again, and gone once it is sent", async () => {
	const path = `/?channel=${LINKED}`;
	await visit(ana, path);
	await paste("ana's words");
	expect((await visit(ana, path)).textContent).toContain("ana's words");
	await until(() => !button("Send")!.hasAttribute("disabled"));
	await act(async () => button("Send")!.click());
	await until(() => sent("ask"));
	await until(() => !Object.keys(window.localStorage).some((key) => key.startsWith("ace:draft:")));
	expect((await visit(ana, path)).textContent).not.toContain("ana's words");
});

const shop = () => projects([{ path: PROJECT, name: "shop", repo: PROJECT }], [], HOST)[0]!;

/** Each composer that keeps a sent message until it is accepted: its page, its draft's scope, and the request that is held and sent. */
const SENDERS = [
	["a channel", `/?channel=${LINKED}`, `/channels/${LINKED}`, "channel", "ask"],
	["the Dashboard", "/#dashboard", `/projects/${shop().id}/dashboard`, "create", "create"],
] as const;
const kept = (scope: string, user = ana.user) => window.localStorage.getItem(`ace:draft:${user}:${scope}`);
/** Sends ana's words, and returns what lets the service answer them. */
async function sendHeld([, path, scope, held, op]: (typeof SENDERS)[number]) {
	await visit(ana, path);
	await paste("ana's words");
	await until(() => button("Send") && !button("Send")!.hasAttribute("disabled"));
	withheld = held;
	const waiting: (() => void)[] = unsaid = [];
	await act(async () => button("Send")!.click());
	await until(() => asked.some((value) => (value.request?.op ?? value.op) === op));
	unsaid = undefined;
	expect(kept(scope)).toContain("ana's words");
	return async () => {
		await act(async () => waiting.forEach((reply) => reply()));
		await settle();
	};
}

test.each(SENDERS)("a message from %s accepted after its sender left is not their draft, and they can recall it", async (...sender) => {
	const [, path, scope] = sender;
	const answer = await sendHeld(sender);
	await close();
	await answer();
	await until(() => !kept(scope));
	const again = await visit(ana, path);
	expect(again.textContent).not.toContain("ana's words");
	await recall(again);
	expect(again.textContent).toContain("ana's words");
});

test.each(SENDERS)("a message from %s refused after its sender left is still their draft", async (...sender) => {
	refusing = [sender[4]];
	const answer = await sendHeld(sender);
	await close();
	await answer();
	expect((await visit(ana, sender[1])).textContent).toContain("ana's words");
});

test.each(SENDERS)("a message from %s that is never answered is still their draft", async (...sender) => {
	await sendHeld(sender);
	await act(async () => sockets.at(-1)!.end());
	await until(() => host.status === "open");
	expect((await visit(ana, sender[1])).textContent).toContain("ana's words");
});

test.each(SENDERS)("a message from %s accepted once its sender is back leaves their open composer", async (...sender) => {
	const [, path, scope] = sender;
	const answer = await sendHeld(sender);
	const again = await visit(ana, path);
	expect(again.textContent).toContain("ana's words");
	await answer();
	await until(() => !again.textContent!.includes("ana's words"));
	expect(kept(scope)).toBeNull();
});

test.each(SENDERS)("a message from %s accepted once its sender is back and writing keeps what they wrote", async (...sender) => {
	const [, path, scope] = sender;
	const answer = await sendHeld(sender);
	const again = await visit(ana, path);
	await paste("newer ");
	const newer = kept(scope);
	expect(newer).toContain("newer ");
	await answer();
	expect(again.textContent).toContain("newer ");
	expect(kept(scope)).toBe(newer);
});

test.each(SENDERS)("a message accepted in %s still open leaves another tab's newer draft and its model", async (...sender) => {
	const [, path, scope] = sender;
	const answer = await sendHeld(sender);
	const newer = JSON.stringify({ ...JSON.parse(doc("newer words")), model: "anthropic/claude-opus-5-6" });
	window.localStorage.setItem(`ace:draft:${ana.user}:${scope}`, newer);
	await answer();
	await until(() => !document.querySelector(".ProseMirror")?.textContent?.includes("ana's words"));
	expect(kept(scope)).toBe(newer);
	expect((await visit(ana, path)).textContent).toContain("newer words");
});

test("a message accepted after its sender left clears neither newer words nor the next person's draft", async () => {
	const [channel] = SENDERS;
	let answer = await sendHeld(channel);
	await close();
	drafted("newer words", ana.user);
	await answer();
	expect((await visit(ana, channel[1])).textContent).toContain("newer words");
	become({});
	answer = await sendHeld(channel);
	await close();
	become({ [OWNER]: ben.user });
	drafted("ben's own words", ben.user);
	await answer();
	expect((await visit(ben, channel[1])).textContent).toContain("ben's own words");
	expect(JSON.stringify({ ...window.localStorage })).not.toContain("ana's words");
});

/**
 * Another tab of this browser on `scope`'s draft. It runs its own copy of the draft code, so it shares
 * with the page only what tabs share: the stores and the browser's channels between them.
 */
async function otherTab(scope: string, user = ana.user) {
	const { useDraft }: typeof import("../../../packages/ui/src/hooks/use-draft") = await import(`../../../packages/ui/src/hooks/use-draft?tab=${loads++}`);
	const heard = mock((_: string) => {});
	let draft!: ReturnType<typeof useDraft>;
	const Tab = () => {
		draft = useDraft(`${user}:${scope}`, (words) => heard(words.textContent));
		return null;
	};
	const made = createRoot(document.createElement("div"));
	await act(async () => made.render(<Tab />));
	return {
		heard,
		clear: () => draft.clear(),
		/** Settles `saved`, a draft as it was stored, as the channel's yes to it does. */
		accept: (saved: string) => draft.accepted(schema.nodeFromJSON(JSON.parse(saved))),
		close: () => act(async () => made.unmount()),
	};
}

// Why: a sent message left in another tab's composer, with Send ready, reads as unsent and is easily
// sent twice. Each tab is its own document, so only a word between them can settle it there.
test.each(SENDERS)("a message accepted in another tab leaves the composer open in %s", async (_, path, scope) => {
	const page = await visit(ana, path);
	await paste("ana's words");
	const other = await otherTab(scope);
	other.accept(kept(scope)!);
	await until(() => !page.textContent!.includes("ana's words"));
	await other.close();
	expect(kept(scope)).toBeNull();
	await paste("the next words");
	expect(kept(scope)).toContain("the next words");
});

test.each(SENDERS)("a message from %s reaches the other tabs once it is accepted, and never when it is refused", async (...sender) => {
	const other = await otherTab(sender[2]);
	refusing = [sender[4]];
	await (await sendHeld(sender))();
	refusing = [];
	for (const left of [false, true]) {
		const answer = await sendHeld(sender);
		if (left) await close();
		expect(other.heard).not.toHaveBeenCalled();
		await answer();
		await until(() => other.heard.mock.calls.length);
		expect(other.heard.mock.calls).toEqual([[expect.stringContaining("ana's words")]]);
		other.heard.mockClear();
	}
	await other.close();
});

// Why: a person's words belong to one draft, so a page without it must not even be handed them.
test("accepted words reach only that draft's tabs, settle each composer once and leave nothing listening", async () => {
	const native = globalThis.BroadcastChannel;
	const listening = new Set<BroadcastChannel>();
	const handed = new Set<string>();
	Object.assign(globalThis, { BroadcastChannel: class extends native {
		constructor(name: string) {
			super(name);
			listening.add(this);
			this.addEventListener("message", ({ data }) => void (JSON.stringify(data).includes("ana's words") && handed.add(name)));
		}
		override close() {
			listening.delete(this);
			super.close();
		}
	} });
	try {
		const [[, path, scope], [, , another]] = SENDERS;
		const page = await visit(ana, path);
		await paste("ana's words");
		const same = await otherTab(scope);
		const others = [await otherTab(another), await otherTab(scope, ben.user)];
		same.accept(kept(scope)!);
		await until(() => !page.textContent!.includes("ana's words"));
		await settle();
		expect([...handed]).toEqual([`ace:draft:${ana.user}:${scope}`]);
		expect(same.heard).toHaveBeenCalledTimes(1);
		for (const other of others) expect(other.heard).not.toHaveBeenCalled();
		for (const tab of [same, ...others]) await tab.close();
		await close();
		expect(listening.size).toBe(0);
	} finally {
		Object.assign(globalThis, { BroadcastChannel: native });
	}
});

// Why: what another tab says must never cost the person words they haven't sent.
test("another tab's clear, another draft, another person and an older message leave the words here", async () => {
	const [, path, scope] = SENDERS[0];
	const page = await visit(ana, path);
	await paste("ana's words");
	const older = kept(scope)!;
	const others = [await otherTab(scope), await otherTab(SENDERS[1][2]), await otherTab(scope, ben.user)] as const;
	const [same, elsewhere, bens] = others;
	same.clear();
	elsewhere.accept(older);
	bens.accept(older);
	await settle();
	expect(page.textContent).toContain("ana's words");
	await paste("newer ");
	const newer = kept(scope)!;
	same.accept(older);
	await settle();
	expect(page.textContent).toContain("newer ");
	expect(kept(scope)).toBe(newer);
	// The tabs could hear each other all along.
	same.accept(newer);
	await until(() => !page.textContent!.includes("newer "));
	for (const other of others) await other.close();
});

test("a browser without channels between tabs still settles a message in its own", async () => {
	const native = globalThis.BroadcastChannel;
	const [, , scope] = SENDERS[0];
	try {
		for (const missing of [undefined, class { constructor() { throw new Error("Refused"); } }]) {
			Object.assign(globalThis, { BroadcastChannel: missing });
			drafted("ana's words", ana.user);
			const only = await otherTab(scope);
			only.accept(kept(scope)!);
			expect(only.heard).toHaveBeenCalledTimes(1);
			expect(kept(scope)).toBeNull();
			await only.close();
		}
	} finally {
		Object.assign(globalThis, { BroadcastChannel: native });
	}
});

test("an edit accepted after it was cancelled leaves the next edit open with its words", async () => {
	await until(() => host.status === "open");
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	const done = mock(() => {});
	const edit = (entry: number, text: string) =>
		act(async () => root!.render(<EditMessage key={entry} channel={LINKED} chat={1} user={ana.user} entry={entry} text={text} agents members={[]} builds={[]} onDone={done} />));
	await edit(1, "first");
	await paste("changed ");
	withheld = "channel";
	const waiting: (() => void)[] = unsaid = [];
	await act(async () => button("Save edit")!.click());
	await until(() => sent("edit"));
	unsaid = undefined;
	await edit(2, "second");
	const next = kept(`/channels/${LINKED}/1/edit`);
	expect(next).toContain("second");
	await act(async () => waiting.forEach((reply) => reply()));
	await settle();
	expect(done).not.toHaveBeenCalled();
	expect(document.querySelector(".ProseMirror")!.textContent).toContain("second");
	expect(kept(`/channels/${LINKED}/1/edit`)).toBe(next);
});

// Why: the box reads stored text and writes it back in its own form, with names as mentions. Saving a message nobody changed must not rewrite it, and a real edit leaves the names the person didn't touch.
test.each([
	["alpha (@ines) knows", "alpha (@ines) knows now", 0],
	["**@neuve beta @ines knows it**", "**@neuve beta @ines knows it now**", 1],
	["__alpha__ knows", "**alpha** knows now", 0],
])("an edit of %p is sent only once the person changes it, with its names as they were", async (text, kept, mentions) => {
	await until(() => host.status === "open");
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	const done = mock(() => {});
	await act(async () => root!.render(<EditMessage channel={LINKED} chat={1} user={ana.user} entry={1} text={text} agents members={[{ name: "ines" }]} builds={[]} onDone={done} />));
	expect(document.querySelectorAll("[data-mention-name=ines]")).toHaveLength(mentions);
	await act(async () => button("Save edit")!.click());
	expect(done).toHaveBeenCalledTimes(1);
	expect(sent("edit")).toBeUndefined();
	await paste(" now");
	await act(async () => button("Save edit")!.click());
	await until(() => sent("edit"));
	expect(sent("edit")!.request.text).toBe(kept);
});

test("words that don't say whose they are, from any earlier version, are never taken up", async () => {
	for (const scope of [`/channels/${LINKED}`, ...[shop().id, ...shop().checkouts].map((id) => `/projects/${id}/dashboard`)]) {
		window.localStorage.setItem(`ace:draft:${scope}`, doc("someone's words"));
		window.localStorage.setItem(`ace:history:${scope}`, `[${doc("someone's words")}]`);
	}
	window.localStorage.setItem(OWNER, ana.user);
	for (const path of ["/", `/?channel=${LINKED}`]) {
		const editor = await visit(ana, path);
		await recall(editor);
		expect(editor.textContent).not.toContain("someone's words");
	}
});

test("a person's own host keeps drafts where it always has, and still adopts a checkout's", async () => {
	probe = () => new Response("ok");
	expect(await enter(leave)).toBe(true);
	const project = shop();
	const checkout = `ace:draft:/projects/${[...project.checkouts][0]}/dashboard`;
	const kept = `ace:draft:/projects/${project.id}/dashboard`;
	expect(checkout).not.toBe(kept);
	window.sessionStorage.setItem(checkout, doc("my older words"));
	window.history.replaceState(null, "", "/#dashboard");
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<Dashboard project={project} repos={[]} channels={[]} user="ana" people={{}} presence={undefined} attention={new Map()} local connected onInit={async () => {}} onProject={() => {}} onRemove={() => {}} onChannel={() => {}} onCreate={async () => {}} team={{ check() {} }} />));
	await settle();
	expect(document.querySelector(".ProseMirror")!.textContent).toContain("my older words");
	expect(window.sessionStorage.getItem(checkout)).toBeNull();
	expect(Object.keys(window.localStorage).filter((key) => key.startsWith("ace:draft:"))).toEqual([kept]);
});

test("an edit under way is saved as its author's", async () => {
	said = [{ kind: "message", chat: 1, entry: 1, at: Date.now(), author: ana.user, text: "ready for review", invoked: false }];
	await visit(ana, `/?channel=${LINKED}`);
	await until(() => document.querySelector("[data-message-id]"));
	await act(async () => void document.querySelector("[data-message-id]")!.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true })));
	await act(async () => button("More")!.click());
	await until(() => document.querySelector("[role=menuitem]"));
	await act(async () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) => item.textContent!.startsWith("Edit"))!.click());
	await until(() => document.querySelector(".ProseMirror")?.textContent?.includes("ready for review"));
	become({ [OWNER]: ben.user });
	await paste("ana's words");
	const kept = Object.entries({ ...window.localStorage }).filter(([, value]) => value.includes("ana's words")).map(([key]) => key);
	expect(kept).toEqual([`ace:draft:${ana.user}:/channels/${LINKED}/1/edit`]);
});

const answered = (user: string) => new Response("ok", { headers: { "x-neuve-hosted": "1", "x-neuve-user": user } });

// The answer to a page's question can arrive after someone else signed in and began to work.
test.each([
	["the last person", undefined, () => answered(ana.user)],
	["the last person, in stores the new one already had", ben.user, () => answered(ana.user)],
	["nobody", undefined, () => denied(401)],
	["nobody, after a revoked session", ana.user, () => denied(403)],
])("a late answer that names %s leaves the new person's work and opens their page", async (_, before, late) => {
	let answer!: (response: Response) => void;
	probe = () => new Promise((resolve) => answer = resolve);
	if (before) window.localStorage.setItem(OWNER, before);
	const loading = load(`/?channel=${LINKED}`);
	await until(() => answer);
	become({ [OWNER]: ben.user });
	drafted("ben's own words", ben.user);
	member = ben;
	probe = signedIn;
	sockets.at(-1)!.end();
	answer(late());
	await loading;
	entered = ben.user;
	await settle();
	expect(JSON.stringify({ ...window.localStorage })).toContain("ben's own words");
	await until(() => document.querySelector(".ProseMirror"));
	expect(window.localStorage.getItem(OWNER)).toBe(ben.user);
	expect(document.querySelector(".ProseMirror")!.textContent).toContain("ben's own words");
});

/** A service that gives each of `answers` in turn, over and over, and gives up long after a page should have. */
function turns(...answers: (() => Response)[]) {
	let asks = 0;
	return () => asks < 12 ? answers[asks++ % answers.length]!() : new Response("Unavailable", { status: 503 });
}
const stored = () => ({ local: { ...window.localStorage }, session: { ...window.sessionStorage } });
/** Fills this browser's stores with Ben's work. */
function bens() {
	drafted("ben's own words", ben.user);
	for (const store of [window.localStorage, window.sessionStorage]) store.setItem(OWNER, ben.user);
	window.sessionStorage.setItem("ace:mark", "ben's");
	return stored();
}

test.each([
	["someone else, then nobody", () => answered(ana.user), () => denied(401)],
	["nobody, then someone else", () => denied(403), () => answered(ana.user)],
	["two other people", () => answered(ana.user), () => answered("github-7")],
	["someone else, then fail", () => answered(ana.user), () => new Response("Bad gateway", { status: 502 })],
])("answers that name %s are asked for twice at most and erase nothing", async (_, first, second) => {
	const before = bens();
	probe = turns(first, second);
	fetched.mockClear();
	const outcome = await enter(leave).then(() => "entered", () => "refused");
	expect(fetched).toHaveBeenCalledTimes(2);
	expect(outcome).toBe("refused");
	expect(stored()).toEqual(before);
});

test("a page whose answers disagree waits as for a server it can't reach, then opens with the work intact", async () => {
	const before = bens();
	probe = turns(() => answered(ana.user), () => denied(401));
	fetched.mockClear();
	await load(`/?channel=${LINKED}`);
	const asks = fetched.mock.calls.length;
	expect(document.body.textContent).toContain(`Can’t reach ${HOST}. Reconnecting…`);
	// Only the page's own retry asks again.
	await until(() => fetched.mock.calls.length > asks);
	await settle();
	const after = fetched.mock.calls.length;
	const left = stored();
	member = ben;
	probe = signedIn;
	// A browser opens the page's connection only once it knows whose page it is.
	await until(() => !document.body.textContent!.includes("Can’t reach"));
	sockets.at(-1)!.end();
	await until(() => document.querySelector(".ProseMirror"));
	entered = ben.user;
	expect([asks, after]).toEqual([2, 4]);
	expect(left).toEqual(before);
	expect(document.querySelector(".ProseMirror")!.textContent).toContain("ben's own words");
});

test("a second answer that names the stores' owner opens their page and erases nothing", async () => {
	const before = bens();
	probe = turns(() => denied(401), () => answered(ben.user));
	fetched.mockClear();
	expect(await enter(leave)).toBe(true);
	entered = ben.user;
	expect(fetched).toHaveBeenCalledTimes(2);
	expect(stored()).toEqual(before);
});

test("two answers that agree erase nothing once someone else took the browser between them", async () => {
	const answers: ((response: Response) => void)[] = [];
	probe = () => answers.length < 2 ? new Promise((resolve) => answers.push(resolve)) : new Response("Unavailable", { status: 503 });
	window.localStorage.setItem(OWNER, "github-7");
	fetched.mockClear();
	const entering = enter(leave).then(() => "entered", () => "refused");
	await until(() => answers.length === 1);
	answers[0]!(answered(ana.user));
	await until(() => answers.length === 2);
	const before = bens();
	answers[1]!(answered(ana.user));
	expect(await entering).toBe("refused");
	expect(fetched).toHaveBeenCalledTimes(2);
	expect(stored()).toEqual(before);
});

test("signing out or in as someone else still clears the browser, and the same person is asked for once", async () => {
	for (const [answer, left] of [[() => denied(401), {}], [() => answered(ben.user), { [OWNER]: ben.user }]] as const) {
		become({ [OWNER]: ana.user, "ace:pinned-channels": "ana's" });
		drafted("ana's words", ana.user);
		probe = answer;
		await enter(leave);
		expect({ ...window.localStorage }).toEqual(left);
	}
	entered = ben.user;
	fetched.mockClear();
	await enter(leave);
	expect(fetched).toHaveBeenCalledTimes(1);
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

test("Settings keeps the open channel in the address, so signing in again still returns to it", async () => {
	await open(`/?channel=${LINKED}`);
	await act(async () => window.dispatchEvent(new window.Event("ace:settings")));
	await settle();
	expect(window.location.href).toBe(`${ORIGIN}/?channel=${LINKED}#settings/general`);
	await act(async () => button("Close")!.click());
	await settle();
	expect(window.location.href).toBe(`${ORIGIN}/?channel=${LINKED}`);
});

// Why: a new browser remembers no page, so only the address can say that Close goes to its channel.
test("a link to Settings over a channel opens that channel behind it, also where no page is remembered", async () => {
	await open("/?channel=00000000000000aa#settings/general");
	await until(() => sent("watch"));
	expect(sent("watch")!.channel).toBe("00000000000000aa");
	expect(window.location.href).toBe(`${ORIGIN}/?channel=00000000000000aa#settings/general`);
	await act(async () => button("Close")!.click());
	await settle();
	expect(window.location.href).toBe(`${ORIGIN}/?channel=00000000000000aa`);
});

// Why: Back brings Settings' own older address with it, which has to name the channel open now for a reload to open that one.
test("Back into Settings has the channel open now in the address, so a reload still opens it", async () => {
	await open(`/?channel=${LINKED}`);
	await act(async () => window.dispatchEvent(new window.Event("ace:settings")));
	await settle();
	await act(async () => button("Close")!.click());
	await settle();
	await act(async () => channelRow("billing").click());
	await settle();
	await act(async () => window.history.back());
	await until(() => window.location.hash === "#settings/general");
	await settle();
	expect(window.location.href).toBe(`${ORIGIN}/?channel=00000000000000aa#settings/general`);
});

test("the command palette offers no way to another team, since this page is one", async () => {
	await open("/");
	await act(async () => void window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true })));
	const options = [...document.querySelectorAll("[role=option]")].map((element) => element.textContent!);
	expect(options.some((option) => option.startsWith("Neuve: Settings"))).toBe(true);
	expect(options.filter((option) => option.includes("Team"))).toEqual([]);
	expect(document.querySelector("input[placeholder='https://team.example.com']")).toBeNull();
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
	await enterAs();
	sockets.at(-1)!.push({ people });
	await open(path);
}
/** Later tests are a GitHub team's again. */
async function github() {
	await close();
	member = { user: "github-42", github: "ana" };
	probe = signedIn;
	await enterAs();
}
/** A channel's row, whose label also holds its age and badges. */
const channelRow = (name: string) =>
	[...document.querySelectorAll<HTMLElement>("button")].find((element) => element.textContent!.includes(name))!;
const sources = () => [...document.querySelectorAll("img, image, a")].map((element) => element.getAttribute("src") ?? element.getAttribute("href") ?? "");

// A company's names and account IDs are private to it, so no page may send one to GitHub.
test("a company's sign-in names the company account, keeps the channel and never mentions GitHub", async () => {
	probe = () => new Response("Sign in", { status: 401, headers: { "x-neuve-hosted": "1", "x-neuve-login": "oidc" } });
	expect(await enter(leave)).toBe(false);
	await load(`/?channel=${LINKED}&denied=1`);
	expect(button("Continue with your company account")!.getAttribute("href")).toBe(`/auth/login?channel=${LINKED}`);
	expect(document.querySelector("[role=alert]")!.textContent).toBe("That company account isn’t a member of this team. Ask the team owner or workspace operator to add it.");
	expect(document.body.textContent).not.toContain("GitHub");
	await github();
});

/** Goes everywhere a person's name shows: the Dashboard's pulse, a channel's chat and the account menu. */
async function tour(author: string) {
	await until(() => document.body.textContent!.includes("Team pulse"));
	await act(async () => channelRow("exports").click());
	await until(() => document.body.textContent!.includes("ready for review"));
	await act(async () => button("Open account menu")!.click());
	await until(() => button("Sign out"));
	expect(sent("watch")!.channel).toBe(LINKED);
	expect(said[0]!.author).toBe(author);
}
const review = (author: string) => [{ kind: "message", chat: 1, entry: 1, at: Date.now(), author, text: "ready for review", invoked: false }];

test("a GitHub team's pictures are asked of GitHub, by login and nothing else", async () => {
	said = review("github-2");
	people = { "github-2": "ben" };
	channels = channels.map((value) => value.id === LINKED ? { ...value, ran: { chat: 1, at: Date.now(), outcome: "done", author: "github-2" } } as Listing : value);
	await open("/#dashboard");
	act(() => sockets.at(-1)!.push({ people: { [member.user]: "ana", ...people } }));
	await tour("github-2");
	const asks = new Set(elsewhere());
	// The pulse's, the chat's and the menu's, whose picture is only ever preloaded here.
	for (const url of ["https://github.com/ben.png?size=40", "https://github.com/ben.png?size=64", "https://github.com/ana.png"]) expect([...asks]).toContain(url);
	expect([...asks].filter((url) => !/^https:\/\/github\.com\/(ana|ben|acme)\.png(\?size=\d+)?$/.test(url))).toEqual([]);
	expect(button("GitHub profile")).toBeDefined();
});

test("a company's pages ask nothing of anyone but its service, preloads included", async () => {
	said = review("oidc-77c1");
	try {
		await company("/#dashboard");
		await tour("oidc-77c1");
		expect(elsewhere()).toEqual([]);
		expect(button("GitHub profile")).toBeUndefined();
	} finally {
		await github();
	}
});

test("a company's people appear by name, and none of them reaches GitHub", async () => {
	said = review("oidc-77c1");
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
		expect(document.querySelector("[aria-label='Open account menu'] [data-slot=avatar-fallback]")!.textContent).toBe("AS");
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
		["00000000000000b1", true, "Teammates can invoke this channel’s agents"],
		["00000000000000b2", false, "Only the channel owner can invoke this channel’s agents"],
		["00000000000000b3", undefined, "isn’t known yet"],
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

/** The ways a service leaves its team without a model: it lists none, or refuses to list any. */
const WITHDRAWN: [string, () => void][] = [
	["no team model", () => void (models = [])],
	["the team's models refused", () => {
		refusing = ["models"];
		because = "Hosted models are unavailable. Try again later.";
	}],
	["agents paused by the host", () => {
		refusing = ["models"];
		because = "The host has paused sandboxes. You can still chat with your team.";
	}],
];

// The service refuses a channel it has no model for, so the page must not offer one it can't start.
test.each(WITHDRAWN)("with %s no channel can start, the draft waits, and it sends once a model is back", async (_, withdraw) => {
	withdraw();
	await open("/#dashboard");
	await until(() => document.body.textContent!.includes("The team’s agents aren’t available right now. New channels can’t start"));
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
	refusing = [];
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
	await until(() => document.body.textContent!.includes("New channels can’t start until they are"));
	const offers = () =>
		[...document.querySelectorAll("button")].filter((element) => !element.disabled)
			.map((element) => element.getAttribute("aria-label") || element.textContent!)
			.filter((label) => label.includes("New channel"));
	expect(offers()).toEqual([]);
	models = MODELS;
	await act(async () => void window.dispatchEvent(new window.Event("focus")));
	await until(() => offers().length);
	expect(document.body.textContent).not.toContain("New channels can’t start");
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
	expect(document.body.textContent).toContain("The team’s agents aren’t available right now. Chat is still available.");
	expect(document.body.textContent).not.toMatch(/provider/i);
	expect(editor.textContent).toContain("add the export");
});

test.each(WITHDRAWN)("with %s a channel still reads and chats, and asking its agent keeps the draft", async (_, withdraw) => {
	withdraw();
	said = [{ kind: "message", chat: 1, entry: 1, at: Date.now(), author: "github-2", text: "ready for review", invoked: false }];
	await open(`/?channel=${LINKED}`);
	await until(() => document.body.textContent!.includes("You can still send messages in Chat mode"));
	expect(document.body.textContent).toContain("ready for review");
	const editor = await type();
	await act(async () => button("Send")!.click());
	await until(() => document.body.textContent!.includes("Your message is still here. Switch to Chat"));
	expect(document.body.textContent).not.toContain("Hosted models are unavailable");
	expect(sent("ask")).toBeUndefined();
	expect(editor.textContent).toContain("add the export");
	expect(document.body.textContent).not.toMatch(/provider/i);

	await act(async () => button("Mode: Neuve")!.click());
	await until(() => button("Chat"));
	await act(async () => button("Chat")!.click());
	await until(() => !button("Send")!.hasAttribute("disabled"));
	await act(async () => button("Send")!.click());
	await until(() => sent("say"));
	expect(sent("say")!.request).toMatchObject({ author: member.user, text: "add the export" });
	expect(sent("ask")).toBeUndefined();
	await until(() => !editor.textContent!.includes("add the export"));
});

test("a connection lost while asking the agent is told as that, not as a missing model", async () => {
	await open(`/?channel=${LINKED}`);
	const editor = await type();
	withheld = "models";
	unsaid = [];
	await act(async () => button("Send")!.click());
	await until(() => unsaid!.length);
	await act(async () => sockets.at(-1)!.end());
	await until(() => document.body.textContent!.includes("Could not invoke agent"));
	expect(document.body.textContent).toContain("Disconnected from the host");
	expect(document.body.textContent).not.toContain("The team’s agents aren’t available right now");
	expect(editor.textContent).toContain("add the export");
	expect(sent("ask")).toBeUndefined();
	unsaid = undefined;
	await until(() => host.status === "open" && !button("Send")!.hasAttribute("disabled"));
	expect(document.body.textContent).not.toContain("The team’s agents aren’t available right now");
	// The refusal stays until the agent is asked again.
	expect(document.body.textContent).toContain("Could not invoke agent");
	await act(async () => button("Send")!.click());
	await until(() => sent("ask") && !document.querySelector("[data-slot=toast]"));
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

/** A message as the service replays it, with the name it verified for the sender, if it saved one. */
const post = (entry: number, author: string, label?: unknown) =>
	({ kind: "message", chat: 1, entry, at: Date.now(), author, ...(label !== undefined && { label }), text: `note ${entry}`, invoked: false });
/** Who a replayed chat says sent each message, and the ID each stays attributed to. */
function senders(events: unknown[], people: Record<string, string>) {
	const { items } = (events as Parameters<typeof apply>[1][]).reduce(apply, { items: [], typing: {} } as unknown as Parameters<typeof apply>[0]);
	return toEvents(items, LINKED, false, { text: "" }, chatNames(items, people), new Map(), {}, {}, {}, () => undefined, {})
		.map((event) => "sender" in event && typeof event.sender === "object" ? [event.sender.value, event.sender.display] : []);
}

// Why: a restarted service names only who has been back, while its history holds everyone. A saved
// name may only fill that gap: it must not replace a current one or stand in for the sender's ID.
test("an absent sender goes by the name saved with their message, and a current name comes first", async () => {
	const history = [
		post(1, "oidc-dead", "Carol Reyes"),
		{ kind: "edited", chat: 1, entry: 1, at: Date.now(), text: "note 1, corrected" },
		post(2, "oidc-77c1", "Benjamin"),
		post(3, "oidc-old"),
		post(4, "oidc-blank", " "),
		post(5, "agent@exports", "Carol Reyes"),
	];
	const people = { "oidc-77c1": "Ben" };
	expect(senders(history, people)).toEqual([
		["oidc-dead", "Carol Reyes"], ["oidc-77c1", "Ben"], ["oidc-old", "Teammate"], ["oidc-blank", "Teammate"], ["agent@exports", "#exports"],
	]);
	expect(people).toEqual({ "oidc-77c1": "Ben" });
	// Once they are back, their current name takes over, and one person never goes by two names.
	expect(senders(history, { ...people, "oidc-dead": "Carol Lima" })[0]).toEqual(["oidc-dead", "Carol Lima"]);
	expect(senders([post(1, "oidc-dead", "Carol Reyes"), post(2, "oidc-dead", "Carol Lima")], {}).map(([, name]) => name)).toEqual(["Carol Lima", "Carol Lima"]);
	// A person's own host knows people by their logins and takes no name from a message.
	probe = () => new Response("ok");
	try {
		expect(await enter(leave)).toBe(true);
		expect(senders([post(1, "carol@example.com", "Someone Else")], {})).toEqual([["carol@example.com", "carol"]]);
	} finally {
		probe = signedIn;
		await enterAs();
	}
});

test("a name saved with a company message shows in the chat and is asked of no one", async () => {
	said = [post(1, "oidc-dead", "Carol Reyes")];
	try {
		await company("/#dashboard");
		await act(async () => channelRow("exports").click());
		await until(() => document.body.textContent!.includes("Carol Reyes"));
		const read = [...document.querySelectorAll("[title], [aria-label]")].flatMap((element) => [element.getAttribute("title"), element.getAttribute("aria-label")]);
		expect([document.body.textContent, ...read].filter((words) => words?.includes("oidc-"))).toEqual([]);
		expect(elsewhere()).toEqual([]);
	} finally {
		await github();
	}
});

test("a saved name that matches a teammate's login never takes that teammate's picture", async () => {
	people = { "github-2": "ben" };
	// A chat opened again first draws what it last held, so each wait is for words only its own message has.
	said = [post(7, "github-9", "ben")];
	await open("/");
	act(() => sockets.at(-1)!.push({ people: { [member.user]: "ana", ...people } }));
	await act(async () => channelRow("exports").click());
	const lane = () => document.querySelector("[data-hover-message-id]");
	await until(() => lane()?.textContent!.includes("note 7"));
	expect(lane()!.textContent).toContain("ben");
	expect(lane()!.querySelector("img")).toBeNull();
	// The teammate's own message still has it.
	await close();
	said = [post(8, "github-2", "ben")];
	await open(`/?channel=${LINKED}`);
	await until(() => lane()?.textContent!.includes("note 8"));
	expect(lane()!.querySelector("img")!.getAttribute("src")).toBe("https://github.com/ben.png?size=64");
});

// A team's models are always connected servers', whose saved picks a person's own host keeps even unlisted.
const STUDIO = "endpoint:studio:58055a906fb394760b19";
const PRIMARY = { provider: STUDIO, modelId: "primary", efforts: [] as string[] };
const SECONDARY = { provider: STUDIO, modelId: "secondary", efforts: [] as string[] };
const label = (model: typeof PRIMARY) => `${model.modelId} · studio`;
const named = (model: typeof PRIMARY) => ({ provider: model.provider, modelId: model.modelId });
const creates = () => asked.filter((value) => value.op === "create");
const submit = () => act(async () => button("Send")!.click());
/** Types a prompt on the Dashboard while its picker shows `saved`, picked on an earlier visit. */
async function prompt(saved: typeof PRIMARY, shows = label(saved)) {
	pick(`${saved.provider}/${saved.modelId}`);
	await open("/#dashboard");
	await until(() => button(shows));
	const editor = await paste();
	await until(() => !button("Send")!.hasAttribute("disabled"));
	return editor;
}

// The picker names where a prompt goes, so nothing but the person may send it anywhere else.
test.each([["unseen", false], ["seen on coming back to the page", true]])("a pick withdrawn before Send, %s, is refused with the words kept, and another pick sends them", async (_, seen) => {
	models = [PRIMARY, SECONDARY];
	const editor = await prompt(PRIMARY);
	models = [SECONDARY];
	if (seen) {
		asked = [];
		await act(async () => void window.dispatchEvent(new window.Event("focus")));
		await until(() => asked.some((value) => value.op === "models"));
		await settle();
	}
	asked = [];
	expect(button(seen ? `${label(PRIMARY)} (earlier setup)` : label(PRIMARY))).toBeDefined();
	await submit();
	await until(() => creates().length);
	await settle();
	expect(creates().map((value) => value.model)).toEqual([named(PRIMARY)]);
	expect(sent("ask")).toBeUndefined();
	expect(document.body.textContent).toContain(WITHDRAWAL);
	expect(editor.textContent).toContain("add the export");
	// The options are asked for again, and the pick stays until the person makes another.
	expect(asked.at(-1)!.op).toBe("models");
	await until(() => button(`${label(PRIMARY)} (earlier setup)`));
	await act(async () => button(`${label(PRIMARY)} (earlier setup)`)!.click());
	await until(() => document.querySelector("[data-open] [role=option]"));
	asked = [];
	await act(async () => [...document.querySelectorAll<HTMLElement>("[data-open] [role=option]")].find((option) => option.textContent === label(SECONDARY))!.click());
	await until(() => button(label(SECONDARY)));
	await submit();
	await until(() => sent("ask"));
	expect(creates().map((value) => value.model)).toEqual([named(SECONDARY)]);
});

test.each([["still offered", [PRIMARY, SECONDARY], named(PRIMARY)], ["withdrawn", [SECONDARY], undefined]] as const)("from the channels page, which shows no picker, a channel starts on a saved pick only while it is offered: %s", async (_, offered, model) => {
	models = [...offered];
	pick(`${STUDIO}/primary`);
	await open("/#channels");
	await start();
	expect(document.body.textContent).not.toContain(WITHDRAWAL);
	expect(creates().map((value) => value.model)).toEqual([model]);
});

test("a prompt goes to the shown model when the team's models can't be read again", async () => {
	models = [PRIMARY, SECONDARY];
	await prompt(PRIMARY);
	refusing = ["models"];
	asked = [];
	await submit();
	await until(() => sent("ask"));
	expect(creates().map((value) => value.model)).toEqual([named(PRIMARY)]);
});

test("with no draft, a pick withdrawn before the page opened shows Automatic, and a prompt then written stays on it", async () => {
	models = [SECONDARY];
	await prompt(PRIMARY, "Automatic");
	expect(document.body.textContent).not.toContain("primary");
	models = [PRIMARY, SECONDARY];
	asked = [];
	await act(async () => void window.dispatchEvent(new window.Event("focus")));
	await until(() => asked.some((value) => value.op === "models"));
	await settle();
	expect(button("Automatic")).toBeDefined();
	await submit();
	await until(() => sent("ask"));
	expect(creates().map((value) => value.model)).toEqual([undefined]);
});

/** Picks a model in another of this person's tabs. */
const pickElsewhere = (model: typeof PRIMARY) => act(async () => {
	pick(`${model.provider}/${model.modelId}`);
	// The stored setting listens on the runtime's own global.
	globalThis.dispatchEvent(Object.assign(new RuntimeEvent("storage"), { key: `ace:last-model:${host.url}` }));
});

test("a pick in another tab leaves a prompt under way on its own model", async () => {
	models = [PRIMARY, SECONDARY];
	await prompt(PRIMARY);
	await pickElsewhere(SECONDARY);
	asked = [];
	expect(button(label(PRIMARY))).toBeDefined();
	await submit();
	await until(() => sent("ask"));
	expect(creates().map((value) => value.model)).toEqual([named(PRIMARY)]);
});

/** What the Dashboard's draft is saved as. */
const DRAFT = `ace:draft:${ana.user}:/projects/${shop().id}/dashboard`;
const WITHDRAWN_PICK = `${label(PRIMARY)} (earlier setup)`;
const NOTICE = "The team no longer offers primary · studio.";
/** Remembers `model` in a browser that is already ana's, so opening a page keeps it. */
function remember(model: typeof PRIMARY) {
	window.localStorage.setItem(OWNER, ana.user);
	pick(`${model.provider}/${model.modelId}`);
}
/** Loads the Dashboard as a reload does, once its picker shows. */
async function reopen() {
	const editor = await visit(ana, "/");
	await until(() => document.querySelector("button[role=combobox]"));
	return editor;
}
const shown = () => document.querySelector("button[role=combobox]")?.textContent;
async function choose(name: string) {
	await act(async () => document.querySelector<HTMLElement>("button[role=combobox]")!.click());
	await until(() => document.querySelector("[data-open] [role=option]"));
	await act(async () => [...document.querySelectorAll<HTMLElement>("[data-open] [role=option]")].find((option) => option.textContent === name)!.click());
	await until(() => shown() === name && !document.querySelector("[data-open] [role=option]"));
}
async function sendDraft() {
	await until(() => !button("Send")!.hasAttribute("disabled"));
	asked = [];
	await submit();
	await until(() => creates().length);
	await settle();
	return creates()[0]!.model;
}

// Words and the model they were written for come back together, whatever changed in between.
test.each(["another choice", "Automatic"])("a draft whose model the team withdrew comes back on that model, is refused with its words kept, and sends on %s", async (choice) => {
	models = [PRIMARY, SECONDARY];
	remember(PRIMARY);
	await reopen();
	await paste();
	expect(document.body.textContent).not.toContain(NOTICE);
	models = [SECONDARY];
	const editor = await reopen();
	expect(editor.textContent).toContain("add the export");
	expect(shown()).toBe(WITHDRAWN_PICK);
	expect(document.body.textContent).toContain(NOTICE);
	expect(await sendDraft()).toEqual(named(PRIMARY));
	expect(document.body.textContent).toContain(WITHDRAWAL);
	expect(sent("ask")).toBeUndefined();
	// A refused send changes nothing: the next reload still finds both.
	expect((await reopen()).textContent).toContain("add the export");
	expect(shown()).toBe(WITHDRAWN_PICK);
	if (choice === "Automatic") await act(async () => button("Use Automatic")!.click());
	else await choose(label(SECONDARY));
	expect(document.body.textContent).not.toContain(NOTICE);
	expect(document.querySelector(".ProseMirror")!.textContent).toContain("add the export");
	expect(await sendDraft()).toEqual(choice === "Automatic" ? undefined : named(SECONDARY));
	expect(sent("ask")!.request!.text).toContain("add the export");
	await until(() => window.localStorage.getItem(DRAFT) === null);
});

test("a draft keeps its model when another tab changes the start for new channels", async () => {
	models = [PRIMARY, SECONDARY];
	remember(PRIMARY);
	await reopen();
	await paste();
	remember(SECONDARY);
	expect((await reopen()).textContent).toContain("add the export");
	expect(shown()).toBe(label(PRIMARY));
	// Leaving for a channel and coming back opens the Dashboard anew.
	await act(async () => channelRow("billing").click());
	await until(() => sent("watch"));
	await act(async () => document.querySelector<HTMLElement>('a[href="#dashboard"]')!.click());
	await until(() => shown() === label(PRIMARY));
	await act(async () => sockets.at(-1)!.end());
	await until(() => host.status === "open");
	expect(shown()).toBe(label(PRIMARY));
	expect(await sendDraft()).toEqual(named(PRIMARY));
});

test("a model picked after the words, or Automatic chosen for them, comes back with them", async () => {
	models = [PRIMARY, SECONDARY];
	remember(PRIMARY);
	await reopen();
	await paste();
	await choose(label(SECONDARY));
	remember(PRIMARY);
	await reopen();
	expect(shown()).toBe(label(SECONDARY));
	await choose("Automatic");
	remember(PRIMARY);
	await reopen();
	expect(shown()).toBe("Automatic");
	expect(await sendDraft()).toBeUndefined();
});

test("words typed before the models are listed belong to the model then shown", async () => {
	models = [PRIMARY, SECONDARY];
	remember(PRIMARY);
	withheld = "models";
	const waiting: (() => void)[] = unsaid = [];
	await visit(ana, "/");
	await paste();
	expect(shown()).toBeUndefined();
	expect(JSON.parse(window.localStorage.getItem(DRAFT)!).model).toBeUndefined();
	unsaid = undefined;
	withheld = "hello";
	await act(async () => waiting.forEach((reply) => reply()));
	await until(() => shown() === label(PRIMARY));
	remember(SECONDARY);
	await reopen();
	expect(shown()).toBe(label(PRIMARY));
});

test.each([["cleared", ""], ["replaced by a space", "\u00a0"]])("once its words are %s a draft holds no model, and an empty start stays on what the team offers", async (_, left) => {
	models = [PRIMARY, SECONDARY];
	remember(PRIMARY);
	const editor = await reopen();
	await paste();
	// The editor reads what a person deletes from its own DOM.
	const line = document.createElement("p");
	line.textContent = left;
	await act(async () => editor.replaceChildren(line));
	await until(() => window.localStorage.getItem(DRAFT) === null);
	models = [SECONDARY];
	await reopen();
	expect(shown()).toBe("Automatic");
	expect(document.body.textContent).not.toContain(NOTICE);
	asked = [];
	await act(async () => button("New channel")!.click());
	await until(() => creates().length);
	expect(creates().map((value) => value.model)).toEqual([undefined]);
});

test("a draft saved before drafts kept a model comes back on the remembered pick, even one withdrawn", async () => {
	models = [SECONDARY];
	remember(PRIMARY);
	window.localStorage.setItem(DRAFT, doc("add the export"));
	expect((await reopen()).textContent).toContain("add the export");
	expect(shown()).toBe(WITHDRAWN_PICK);
	expect(document.body.textContent).toContain(NOTICE);
	expect(await sendDraft()).toEqual(named(PRIMARY));
	expect(document.querySelector(".ProseMirror")!.textContent).toContain("add the export");
});

// A person's tabs share the draft, so a tab may only rebind the words it shows.
test("a pick in a tab without the draft's words leaves the draft and its model alone", async () => {
	models = [PRIMARY, SECONDARY];
	remember(PRIMARY);
	const newer = JSON.stringify({ ...JSON.parse(doc("newer words")), model: `${STUDIO}/primary` });
	for (const words of ["", "older words"]) {
		window.localStorage.removeItem(DRAFT);
		await reopen();
		if (words) await paste(words);
		window.localStorage.setItem(DRAFT, newer);
		await choose(label(SECONDARY));
		expect(window.localStorage.getItem(DRAFT)).toBe(newer);
		remember(PRIMARY);
	}
});

const garbled: [string, unknown][] = [["an empty string", ""], ["a number", 5], ["an object", { provider: STUDIO }], ["null", null], ["no provider or name", "/"], ["blanks", " / "], ["no slash", "garbage"], ["no name", `${STUDIO}/`]];
const saved = () => JSON.parse(window.localStorage.getItem(DRAFT)!);

test.each(garbled)("a draft from before drafts kept a model opens on Automatic when the remembered pick is %s", async (_, value) => {
	models = [PRIMARY, SECONDARY];
	remember(PRIMARY);
	window.localStorage.setItem(`ace:last-model:${host.url}`, JSON.stringify(value));
	window.localStorage.setItem(DRAFT, doc("add the export"));
	expect((await reopen()).textContent).toContain("add the export");
	expect(shown()).toBe("Automatic");
	expect(document.body.textContent).not.toContain("no longer offers");
	expect(await sendDraft()).toBeUndefined();
});

// A draft that says it had a model, though not which, must not quietly take any other.
test.each(garbled)("a draft whose own model is %s keeps its words and starts nothing until the person chooses", async (_, value) => {
	models = [PRIMARY, SECONDARY];
	remember(PRIMARY);
	window.localStorage.setItem(DRAFT, JSON.stringify({ ...JSON.parse(doc("add the export")), model: value }));
	await reopen();
	// Neither opening it nor writing more settles it.
	await paste(" today");
	const editor = await reopen();
	expect(editor.textContent).toContain("add the export");
	expect(editor.textContent).toContain("today");
	expect(shown()).toBe("Choose a model");
	expect(document.body.textContent).toContain("The model saved with this draft can't be read.");
	expect(document.body.textContent).not.toContain("no longer offers");
	asked = [];
	await act(async () => {
		button("Send")!.click();
		button("New channel")!.click();
		editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	});
	await settle();
	expect(creates()).toEqual([]);
	await choose(label(SECONDARY));
	expect(document.body.textContent).not.toContain("can't be read");
	expect(saved().model).toBe(`${STUDIO}/secondary`);
	expect(await sendDraft()).toEqual(named(SECONDARY));
	expect(sent("ask")!.request!.text).toContain("today");
});

test("Use Automatic settles a draft whose own model can't be read", async () => {
	models = [PRIMARY, SECONDARY];
	remember(PRIMARY);
	window.localStorage.setItem(DRAFT, JSON.stringify({ ...JSON.parse(doc("add the export")), model: null }));
	await reopen();
	await act(async () => button("Use Automatic")!.click());
	expect(saved().model).toBe("auto");
	remember(PRIMARY);
	await reopen();
	expect(shown()).toBe("Automatic");
	expect(await sendDraft()).toBeUndefined();
});

/** A second page of ana's over the same stores, whose team's models arrive when `list` says so. */
async function tab(first?: typeof models) {
	const element = document.createElement("div");
	document.body.append(element);
	const page = createRoot(element);
	const list = (models?: typeof PRIMARY[]) => act(async () => page.render(<Dashboard project={shop()} repos={[]} channels={[]} user={ana.user} people={{}} presence={undefined} attention={new Map()} local connected onInit={async () => {}} onProject={() => {}} onRemove={() => {}} onChannel={() => {}} onCreate={async () => {}} team={{ models: models as never, check() {} }} />));
	await list(first as never);
	const picker = () => element.querySelector<HTMLElement>("button[role=combobox]");
	return {
		list,
		shows: () => picker()?.textContent,
		words: () => element.querySelector(".ProseMirror")!.textContent,
		async type(words: string) {
			const paste = new window.Event("paste", { bubbles: true, cancelable: true });
			Object.assign(paste, { clipboardData: { getData: (type: string) => type === "text/plain" ? words : "", files: [], items: [], types: ["text/plain"] } });
			await act(async () => void element.querySelector(".ProseMirror")!.dispatchEvent(paste));
		},
		async choose(name: string) {
			await act(async () => picker()!.click());
			await until(() => document.querySelector("[data-open] [role=option]"));
			await act(async () => [...document.querySelectorAll<HTMLElement>("[data-open] [role=option]")].find((option) => option.textContent === name)!.click());
			await until(() => picker()!.textContent === name && !document.querySelector("[data-open] [role=option]"));
		},
		close: () => act(async () => page.unmount()),
	};
}

test.each([["without that model", [PRIMARY]], ["with it", [PRIMARY, SECONDARY]]])("a tab whose first list arrives late, %s, leaves the model chosen for the same words in another", async (_, late) => {
	remember(PRIMARY);
	const first = await tab();
	await first.type("add the export");
	const second = await tab([PRIMARY, SECONDARY]);
	expect(second.words()).toContain("add the export");
	await second.choose(label(SECONDARY));
	await first.list(late);
	await until(() => first.shows());
	expect(second.shows()).toBe(label(SECONDARY));
	expect(saved().model).toBe(`${STUDIO}/secondary`);
	await first.close();
	await second.close();
	models = late;
	expect((await reopen()).textContent).toContain("add the export");
	expect(shown()).toBe(late.includes(SECONDARY) ? label(SECONDARY) : `${label(SECONDARY)} (earlier setup)`);
});

test("the last tab in which a model is chosen for the same words decides it, by the picker or Use Automatic", async () => {
	remember(PRIMARY);
	const first = await tab([PRIMARY, SECONDARY]);
	await first.type("add the export");
	const second = await tab([PRIMARY, SECONDARY]);
	await second.choose(label(SECONDARY));
	await first.choose("Automatic");
	expect(saved().model).toBe("auto");
	await second.choose(label(PRIMARY));
	expect(saved().model).toBe(`${STUDIO}/primary`);
	await second.list([SECONDARY]);
	await act(async () => button("Use Automatic")!.click());
	expect(saved().model).toBe("auto");
	await first.close();
	await second.close();
});

test("on a person's own host the picker still follows their latest pick in any tab, whatever a draft was written for", async () => {
	models = [PRIMARY, SECONDARY];
	probe = () => new Response("ok");
	expect(await enter(leave)).toBe(true);
	pick(`${STUDIO}/primary`);
	window.localStorage.setItem(`ace:draft:/projects/${shop().id}/dashboard`, JSON.stringify({ ...JSON.parse(doc("add the export")), model: `${STUDIO}/secondary` }));
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<Dashboard project={shop()} repos={[]} channels={[]} user="ana" people={{}} presence={undefined} attention={new Map()} local connected onInit={async () => {}} onProject={() => {}} onRemove={() => {}} onChannel={() => {}} onCreate={async () => {}} team={{ check() {} }} />));
	await until(() => button(label(PRIMARY)));
	await pickElsewhere(SECONDARY);
	await until(() => button(label(SECONDARY)));
	expect(document.querySelector(".ProseMirror")!.textContent).toContain("add the export");
});

test("the dashboard says who reads a new channel and lists the team's one model", async () => {
	await open("/#dashboard");
	await until(() => document.body.textContent!.includes("Your team can read new channels"));
	expect(document.body.textContent).toContain(`Agents run on ${HOST} with the team's model account.`);
	await until(() => button("Automatic"));
	const options = () => [...document.querySelectorAll<HTMLElement>("[data-open] [role=option]")];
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
	expect(document.querySelector("h1[role=alert]")!.textContent).toBe("This channel isn’t available");
	expect(document.querySelector(".ProseMirror")).toBeNull();
	expect(sent("watch")).toBeUndefined();
	await act(async () => channelRow("billing").click());
	await until(() => sent("watch"));
	expect(sent("watch")!.channel).toBe("00000000000000aa");
	expect(document.querySelector("h1[role=alert]")).toBeNull();
});
