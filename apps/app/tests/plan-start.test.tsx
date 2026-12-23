import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import { unavailableBuildReason, type Build, type Plan, type PlanComment } from "@ace/channel/protocol";
import type { PlanStarts } from "../src/plan-card";
import type { Item } from "../src/transcript";

// A DOM for the real Plan panel; React reads these globals when it loads.
const dom = new JSDOM("<!doctype html><body></body>", { url: "https://example.com" });
const { window } = dom;
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	getSelection: () => window.getSelection(),
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});
for (const name of ["customElements", "HTMLElement", "CSSStyleSheet", "ShadowRoot", "DocumentFragment", "HTMLTextAreaElement", "Element", "Node", "Text", "Range", "NodeFilter", "Event", "MutationObserver"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HASH = "a".repeat(64);
let starts: unknown[] = [];
let answer: { resolve: () => void; reject: (error: Error) => void } | undefined;
mock.module("../src/host", () => ({
	host: {
		status: "open",
		people: {},
		subscribe: () => () => {},
		channel: (_channel: string, request: { op: string }) => {
			if (request.op === "plan") return Promise.resolve({ hash: HASH, text: "# Retry\n\nFive times.\n" });
			starts.push(request);
			return new Promise<void>((resolve, reject) => void (answer = { resolve, reject }));
		},
	},
	onOpen: () => () => {},
}));
// The panel asks for the agent's picture once each time it draws.
let draws = 0;
mock.module("../src/agent-avatar", () => ({ useAgentAvatar: () => (draws++, "") }));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { publish } = await import("../src/details");
const { enter } = await import("../src/hosted");
const { planView } = await import("../src/plan-card");
const { Plan: PlanPanel } = await import("../src/panels/plan");

const REASON = unavailableBuildReason({ kind: "unavailable", reason: "shared" });
const approved = { by: "teammate", at: 0 };
const plan = (patch: Partial<Plan> = {}): Plan => ({ id: "p", hash: HASH, call: "w", title: "Retry", state: "approved", written: 0, approved, ...patch });
const build = (state: Build["state"], hash = HASH): Build => ({
	id: `1:${hash}`, chat: 1, plan: { id: "p", hash, title: "Retry", call: "w" }, approved, state, agents: [],
});
const HELD: Build["state"] = { kind: "unavailable", reason: "shared" };

const STARTS: PlanStarts = { builds: [build(HELD)], channel: { owner: "me", state: "running" }, user: "me", shared: false };
const view = (patch: Partial<PlanStarts> = {}, value = plan()) => planView(value, (name) => name, { ...STARTS, ...patch });
const MINE = plan({ approved: { by: "me", at: 0 } });

// Why: starting work is the owner's authority over a plan someone else approved. Offered to anyone
// else, or for a plan that is replaced, already started or held back for another reason, the button
// or the hint would promise what the host refuses or start work nobody asked for.
test("a held-back plan tells each person how it can start, and only its owner may start it", () => {
	expect(view()).toMatchObject({ startable: true, notStarted: REASON });
	expect(view().meta).toStartWith("teammate · ");
	const hinted: [Partial<PlanStarts>, Plan, string][] = [
		[{ user: "teammate" }, plan(), "The channel owner can start it with Agent access off."],
		[{ user: "teammate", shared: true }, plan(), "The channel owner can start it with Agent access off."],
		[{ shared: true }, plan(), "You can start it with Agent access off."],
		[{ shared: true }, MINE, "Turning Agent access off can start it."],
	];
	for (const [starts, value, hint] of hinted) {
		expect(view(starts, value).notStarted).toBe(`${REASON} ${hint}`);
		expect(view(starts, value).startable).toBeUndefined();
	}
});

test("a plan nobody is known to be able to start keeps its reason alone, and one not held back has none", () => {
	for (const user of ["me", "teammate"]) {
		for (const [starts, value] of [
			[{ shared: undefined }, plan()],
			[{ channel: { owner: "me", state: "archived" } }, plan()],
			[{}, plan({ state: "replaced" })],
			[{ shared: true }, plan({ state: "replaced" })],
		] as [Partial<PlanStarts>, Plan][]) {
			expect(view({ user, ...starts }, value).notStarted).toBe(REASON);
			expect(view({ user, ...starts }, value).startable).toBeUndefined();
		}
		const hosted: Build["state"] = { kind: "unavailable", reason: "hosted" };
		expect(view({ user, builds: [build(hosted)] }).notStarted).toBe(unavailableBuildReason(hosted));
		expect(view({ user, builds: [build(hosted)] }).startable).toBeUndefined();
	}
	const others: [Plan, Build[]][] = [
		[plan({ state: "draft", approved: undefined }), [build(HELD)]],
		[plan(), []],
		[plan(), [build(HELD, "b".repeat(64))]],
		[plan(), [build({ kind: "starting" })]],
		[plan(), [build({ kind: "started" })]],
		[plan(), [build({ kind: "delivered", to: "1:c" })]],
		[plan(), [build({ kind: "paused", reason: "shared" })]],
		[plan(), [build({ kind: "stopped", by: "me", at: 0 })]],
		[plan(), [build({ kind: "failed", detail: "No worktree." })]],
	];
	for (const [value, builds] of others) {
		expect(view({ builds }, value).notStarted).toBeUndefined();
		expect(view({ builds }, value).startable).toBeUndefined();
	}
});

let root: ReturnType<typeof createRoot> | undefined;
async function open(shared: boolean) {
	publish("c1", { plans: { chat: 1, list: [plan()] }, builds: { list: [build(HELD)], messages: [] }, shared });
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<PlanPanel channel={{ id: "c1", owner: "me", state: "running" } as never} chat={1} user="me" />));
}
const footer = () => document.querySelector("section[aria-label=Plan] footer");
const button = () => footer()?.querySelector("button");

afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	document.body.innerHTML = "";
	window.localStorage.clear();
	starts = [];
	answer = undefined;
});

// Why: the tab is where the owner reads the plan before starting it. It must ask for the version
// approved, once however often it is pressed, and leave a composer already planning a revision in Plan.
test("Start work in the Plan tab asks once for the approved version and keeps the composer's mode", async () => {
	const mode = "ace:mode:/channels/c1/1";
	window.localStorage.setItem(mode, JSON.stringify("plan"));
	await open(false);
	expect(footer()!.textContent).toContain(REASON);
	expect(button()!.textContent).toBe("Start work");
	await act(async () => button()!.click());
	expect(button()!.textContent).toBe("Starting…");
	await act(async () => button()!.click());
	expect(starts).toEqual([{ op: "plan-approve", chat: 1, author: "me", plan: "p", hash: HASH }]);
	await act(async () => answer!.resolve());
	act(() => publish("c1", { builds: { list: [build({ kind: "starting" })], messages: [] } }));
	expect(footer()).toBeNull();
	expect(window.localStorage.getItem(mode)).toBe(JSON.stringify("plan"));
});

test("a refused start says why, and the action goes once Agent access is back on", async () => {
	await open(false);
	await act(async () => button()!.click());
	await act(async () => answer!.reject(new Error("A later plan has already replaced this plan.")));
	expect(footer()!.querySelector("[role=alert]")!.textContent).toBe("A later plan has already replaced this plan.");
	expect(button()!.textContent).toBe("Start work");
	act(() => publish("c1", { shared: true }));
	expect(button()).toBeNull();
	expect(footer()!.textContent).toBe(`Not started. ${REASON} You can start it with Agent access off.`);
});

// Why: a hosted plan names people from the chat's transcript, which changes with every word an agent
// writes. The tab must name who approved and commented, and never draw a long plan for those words.
test("a hosted plan names people the service no longer lists, and draws only when a name changes", async () => {
	const native = globalThis.fetch;
	const answers = (headers: Record<string, string>) => Object.assign(globalThis, { fetch: async () => new Response("ok", { headers }) });
	const post = (entry: number, author: string, label?: string): Item => ({ kind: "message", key: `e${entry}`, entry, at: 0, author, label, text: "hi", invoked: false });
	const note = (id: string, author: string): PlanComment => ({
		id, plan: "p", author, at: 0, text: "Why five?", placement: { kind: "stays", hash: HASH, lines: [{ line: 3, text: "Five times." }] }, replies: [],
		anchor: { hash: HASH, lines: [{ line: 3, text: "Five times." }], quote: "Five" },
	});
	try {
		answers({ "x-neuve-hosted": "1", "x-neuve-user": "me" });
		expect(await enter(() => {})).toBe(true);
		const said = [post(1, "oidc-dead", "Carol Reyes"), post(2, "oidc-old")];
		const list = [plan({ approved: { by: "oidc-dead", at: 0 } })];
		publish("c1", { items: said, planComments: { chat: 1, list: [note("a", "oidc-dead"), note("b", "oidc-old")] } });
		await open(false);
		act(() => publish("c1", { plans: { chat: 1, list } }));
		const text = () => document.querySelector("section[aria-label=Plan]")!.textContent!;
		expect(text()).toContain("Carol Reyes");
		// Each comment starts with its author's initial: Carol's, and that of a Teammate nobody can name.
		expect(text()).toContain("CWhy five?");
		expect(text()).toContain("TWhy five?");
		draws = 0;
		for (let entry = 3; entry < 23; entry++) act(() => publish("c1", { items: [...said, post(entry, "agent@exports")] }));
		expect(draws).toBe(0);
		act(() => publish("c1", { items: [...said, post(23, "oidc-dead", "Carol Lima")] }));
		expect(draws).toBe(1);
		expect(text()).toContain("Carol Lima");
		expect(text()).not.toContain("Carol Reyes");
	} finally {
		answers({});
		await enter(() => {});
		Object.assign(globalThis, { fetch: native });
	}
});
