// Why: no person writes in a build's agent's chat, and the composer is the one way to. Its own watch
// says whose chat it is only once it has loaded, and says nothing when it fails, so the chat must be
// read-only before then: on the work log always, and by its address once the channel's builds are known.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

import type { Build } from "@ace/channel/protocol";

const dom = new JSDOM("<!doctype html><body></body>");
const { window } = dom;
Object.assign(globalThis, {
	window,
	location: window.location,
	document: window.document,
	navigator: window.navigator,
	getSelection: () => window.getSelection(),
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});
Object.assign(window, { matchMedia: globalThis.matchMedia });
Object.assign(window.document, { fonts: Object.assign(new Set(), { check: () => true, ready: Promise.resolve(), addEventListener() {}, removeEventListener() {} }) });
pageGlobals(window);
window.HTMLElement.prototype.scrollIntoView = () => {};
Object.assign(globalThis, {
	IntersectionObserver: class {
		observe() {}
		disconnect() {}
	},
	customElements: window.customElements,
	IS_REACT_ACT_ENVIRONMENT: true,
});

// A host whose watches never load, as while a chat opens or after its watch failed.
mock.module("../src/host", () => ({
	host: {
		status: "open",
		people: {},
		presence: {},
		channels: [],
		settingsVersion: 0,
		stalled: false,
		subscribe: () => () => {},
		channel: () => new Promise(() => {}),
		request: () => new Promise(() => {}),
	},
	onOpen: () => () => {},
	refused: async () => undefined,
	nativeToken: undefined,
}));
mock.module("../src/agent-avatar", () => ({ useAgentAvatar: () => "" }));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { publish } = await import("../src/details");
const { Conversation } = await import("../src/conversation");
const { WorkLog } = await import("../src/panels/work-log");

const CHANNEL = "c1";
const listing = { id: CHANNEL, name: "exports", owner: "me", host: "mac", state: "open", created: 0, project: "/p" };
const build: Build = {
	id: `1:${"a".repeat(64)}`,
	chat: 1,
	plan: { id: "p", hash: "a".repeat(64), title: "Retry", call: "w" },
	approved: { by: "me", at: 0 },
	state: { kind: "started" },
	agents: [{ chat: 2, role: "implementer", started: 0, state: "running" }],
};

let root: ReturnType<typeof createRoot> | undefined;
async function open(chat: number, beside?: "log") {
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () =>
		root!.render(
			<Conversation
				channel={listing as never}
				channels={[]}
				chat={chat}
				user="me"
				onDraftLoaded={() => {}}
				onOpen={() => {}}
				beside={beside}
			/>,
		)
	);
}
const composer = () => document.querySelector("[contenteditable=true], textarea");

afterEach(() => {
	act(() => root?.unmount());
	document.body.replaceChildren();
	publish(CHANNEL, { builds: { list: [], failures: [] } });
});

test("an agent's chat on the work log draws no composer before its watch loads", async () => {
	await open(2, "log");
	expect(composer()).toBeNull();
});

test("an agent's chat opened by its address draws no composer once the channel's builds are known", async () => {
	publish(CHANNEL, { builds: { list: [build], failures: [] } });
	await open(2);
	expect(composer()).toBeNull();
});

test("any other chat keeps its composer while it loads", async () => {
	publish(CHANNEL, { builds: { list: [build], failures: [] } });
	await open(1);
	expect(composer()).not.toBeNull();
});

// Why: a saved Work log can show a plan's agent before the channel's builds are read. Until they are, nothing says
// whose chat it is, and a line calling the agent Neuve would name the wrong one.
test("the Work log names a chat only once it knows whose it is", async () => {
	const named = () => [...document.querySelectorAll("[aria-label=Agents] h2")].map((each) => each.textContent);
	const saved = { ...listing, id: "c2" } as never;
	publish("c2", { info: { chats: [{ id: 1 }, { id: 2 }] } as never });
	root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => root!.render(<WorkLog channel={saved} channels={[]} user="me" chat={2} onShown={() => {}} main={1} active onOpen={() => {}} />));
	expect(named()).toEqual([]);
	await act(async () => publish("c2", { builds: { list: [build], failures: [] } }));
	expect(named()).toEqual(["Neuve", "Implementer"]);
});

// Why: a step in a chat that neither planned nor builds, such as a subagent's, opens on the Work log, which must then
// hold that chat's work, and must not once another agent is asked for. One shown once must not take the keyboard again
// when the person comes back to the tab, so the tab is told.
test("a chat outside the plan has a section while it is asked for", async () => {
	const shown = { ...listing, id: "c3" } as never;
	publish("c3", { info: { chats: [{ id: 1 }, { id: 2 }, { id: 3, parent: 2 }] } as never, builds: { list: [build], failures: [] } });
	root = createRoot(document.body.appendChild(document.createElement("div")));
	const show = async (chat: number) => {
		let sought = true;
		await act(async () => root!.render(<WorkLog channel={shown} channels={[]} user="me" chat={chat} sought onShown={() => (sought = false)} main={1} active onOpen={() => {}} />));
		await act(async () => void await new Promise((done) => requestAnimationFrame(done)));
		return [document.activeElement?.closest("section")?.getAttribute("aria-label"), document.querySelectorAll("[aria-label=Agents] section").length, sought];
	};
	expect(await show(3)).toEqual(["Subagent", 3, false]);
	expect(await show(2)).toEqual(["Implementer", 2, false]);
});
