import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import { unavailableBuildReason, type Build, type Plan } from "@ace/channel/protocol";

// A DOM for the real Plan panel; React reads these globals when it loads.
const dom = new JSDOM("<!doctype html><body></body>", { url: "https://example.com" });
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
mock.module("../src/agent-avatar", () => ({ useAgentAvatar: () => "" }));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { publish } = await import("../src/details");
const { mayStartPlans, planView } = await import("../src/plan-card");
const { Plan: PlanPanel } = await import("../src/panels/plan");

const REASON = unavailableBuildReason({ kind: "unavailable", reason: "shared" });
const approved = { by: "teammate", at: 0 };
const plan = (patch: Partial<Plan> = {}): Plan => ({ id: "p", hash: HASH, call: "w", title: "Retry", state: "approved", written: 0, approved, ...patch });
const build = (state: Build["state"], hash = HASH): Build => ({
	id: `1:${hash}`, chat: 1, plan: { id: "p", hash, title: "Retry", call: "w" }, approved, state, agents: [],
});
const HELD: Build["state"] = { kind: "unavailable", reason: "shared" };

// Why: starting work is the owner's authority over a plan someone else approved. Offered to anyone
// else, or for a plan that is replaced, already started or held back for another reason, the button
// would promise what the host refuses or start work nobody asked for.
test("only the owner may start a held-back plan, and only while Agent access is known to be off", () => {
	const channel = { owner: "me", state: "running" } as Parameters<typeof mayStartPlans>[0];
	expect(mayStartPlans(channel, "me", false)).toBe(true);
	expect(mayStartPlans(channel, "me", true)).toBe(false);
	expect(mayStartPlans(channel, "me", undefined)).toBe(false);
	expect(mayStartPlans(channel, "teammate", false)).toBe(false);
	expect(mayStartPlans({ ...channel, state: "archived" }, "me", false)).toBe(false);
});

test("a plan is startable only while it is the current one and sharing alone held it back", () => {
	const view = (value: Plan, builds: Build[], mayStart = true) => planView(value, (name) => name, { builds, mayStart });
	expect(view(plan(), [build(HELD)])).toMatchObject({ startable: true, notStarted: REASON });
	expect(view(plan(), [build(HELD)]).meta).toStartWith("teammate · ");
	expect(view(plan(), [build(HELD)], false)).toMatchObject({ notStarted: REASON });
	const refused: [Plan, Build[], boolean?][] = [
		[plan(), [build(HELD)], false],
		[plan({ state: "replaced" }), [build(HELD)]],
		[plan({ state: "draft", approved: undefined }), [build(HELD)]],
		[plan(), []],
		[plan(), [build(HELD, "b".repeat(64))]],
		[plan(), [build({ kind: "unavailable", reason: "hosted" })]],
		[plan(), [build({ kind: "starting" })]],
		[plan(), [build({ kind: "started" })]],
		[plan(), [build({ kind: "delivered", to: "1:c" })]],
		[plan(), [build({ kind: "paused", reason: "shared" })]],
		[plan(), [build({ kind: "stopped", by: "me", at: 0 })]],
		[plan(), [build({ kind: "failed", detail: "No worktree." })]],
	];
	for (const [value, builds, mayStart] of refused) expect(view(value, builds, mayStart).startable).toBeUndefined();
	expect(view(plan({ state: "replaced" }), [build(HELD)]).notStarted).toBe(REASON);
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
	expect(footer()!.textContent).toBe(`Not started. ${REASON}`);
});
