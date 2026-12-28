import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { ApprovalHistory, ApprovalRequest } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import { pageGlobals } from "./page-globals";

const { window } = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	HTMLElement: window.HTMLElement,
	customElements: window.customElements,
	Node: window.Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
pageGlobals(window);

type Watcher = { event(event: object): void; closed?(reason: string): void };
type Asked = { op: string; channelApprovals?: boolean };
const NEVER = new Promise<never>(() => {});
/** What the fake host was asked, and how it answers each request; a watch it accepts stays open. */
let asked: Asked[] = [];
let watches: { asked: Asked; watcher: Watcher }[] = [];
let answer: (asked: Asked) => unknown;
const reconnect = new Set<() => void>();
const host = {
	status: "open",
	settingsVersion: 0,
	people: {},
	subscribe: () => () => {},
	request: async (request: Asked) => void asked.push(request),
	channel: async (_channel: string, request: Asked, watcher?: Watcher) => {
		asked.push(request);
		const reply = await answer(request);
		if (watcher) watches.push({ asked: request, watcher });
		return reply;
	},
};
mock.module("../src/host", () => ({
	host,
	hosted: false,
	onOpen: (listener: () => void) => (reconnect.add(listener), () => void reconnect.delete(listener)),
}));

/** How many settled rows were drawn: each asks once what became of its request. */
let drawn = 0;
const cards = { ...await import("../src/approval-card") };
mock.module("../src/approval-card", () => ({
	...cards,
	answerOf: (...args: Parameters<typeof cards.answerOf>) => (drawn++, cards.answerOf(...args)),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { groupRequests, useChannelRequests, useRequestsOffered } = await import("../src/channel-requests");
const { publish } = await import("../src/details");
const { useTranscript } = await import("../src/transcript");
const { Requests } = await import("../src/panels/requests");

const channel = { id: "c", host: "here", owner: "me" } as Listing;
const request = (requestId: string, state: ApprovalRequest["state"], openedAt = 1000): ApprovalRequest => ({
	requestId,
	openedAt,
	callId: `call-${requestId}`,
	input: {},
	asked: { kind: "command", command: `run ${requestId}`, folder: "/repo" },
	state,
} as ApprovalRequest);
const allowed = { kind: "answered", decision: "allow", by: "me", at: 2000 } as const;
const denied = { kind: "answered", decision: "deny", by: "ines", label: "Ines", at: 2000 } as const;
const closed = { kind: "closed", reason: "turn-ended", at: 2000 } as const;
const open = { kind: "open" } as const;
const list = (chat: number, requests: ApprovalRequest[], history?: ApprovalHistory) =>
	JSON.parse(JSON.stringify({ kind: "approval-requests", chat, requests, history }));
const live = { kind: "live", chat: 1 };

const view: { offered?: boolean; chat?: boolean } = {};
function Watch({ chat = true, tab = true }: { chat?: boolean; tab?: boolean }) {
	return <>{chat && <Chat />}{tab && <List />}</>;
}
function Chat() {
	view.chat = useTranscript("c", 1, false, "here").live;
	return null;
}
function List() {
	useChannelRequests("c", "here", true);
	view.offered = useRequestsOffered("c");
	return <Requests channel={channel} channels={[]} user="me" />;
}

const sent = (op: string) => asked.filter((each) => each.op === op);
const lists = () => watches.filter((each) => each.asked.channelApprovals);
const says = (event: object) => act(async () => lists().at(-1)!.watcher.event(event));
const button = (name: string) => [...document.querySelectorAll("button")].find((each) => each.textContent?.startsWith(name))!;
const press = (name: string) => act(async () => button(name).click());

let root: ReturnType<typeof createRoot>;
const show = (props: Parameters<typeof Watch>[0] = {}) => act(async () => root.render(<Watch {...props} />));
beforeEach(() => {
	asked = [];
	watches = [];
	answer = ({ op }) => op === "info" ? { chats: [{ id: 1 }] } : undefined;
	root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
	await act(async () => root.unmount());
	document.body.replaceChildren();
});

// Why: a host from before the list refuses it. The tab must stay away, and the chat, which has
// nothing to do with it, must open and say nothing went wrong.
test("a host that refuses the list offers no tab, and the chat still opens", async () => {
	answer = ({ op, channelApprovals }) => {
		if (channelApprovals) throw new Error("Unrecognized key: channelApprovals");
		return op === "info" ? { chats: [{ id: 1 }] } : undefined;
	};
	await show();
	await act(async () => watches[0]!.watcher.event(live));
	expect(view).toEqual({ offered: false, chat: true });
});

// Why: before `live` the list may lack whole chats, so counts read then would be wrong.
test("the tab is offered once the whole list has arrived, a channel with no requests included", async () => {
	await show();
	await says(list(1, [request("a", allowed)]));
	expect(view.offered).toBeUndefined();
	expect(document.body.textContent).toBe("");
	await says(live);
	expect(view.offered).toBe(true);
	expect(document.body.textContent).toContain("All 1Allowed 1Denied 0Not answered 0");
});

// Why: the host's release ends every watch this window has on the channel, so whichever view closes
// first must not take the other's with it.
test("closing the chat keeps the list, closing the list keeps the chat, and the last one lets go", async () => {
	await show();
	await show({ chat: false });
	expect(sent("release")).toHaveLength(0);
	await show();
	await show({ tab: false });
	expect(sent("release")).toHaveLength(0);
	await show({ chat: false, tab: false });
	expect(sent("release")).toHaveLength(1);
});

// Why: after a drop the host replays everything. What is on screen must stay until the new list is
// whole, or every open row would close.
test("a list opened again keeps what it shows until the new one is whole", async () => {
	await show();
	await says(list(1, [request("a", allowed)]));
	await says(live);
	await act(async () => reconnect.forEach((listener) => listener()));
	expect(lists()).toHaveLength(2);
	expect(document.body.textContent).toContain("run a");
	await says(list(1, [request("a", allowed), request("b", denied)]));
	expect(document.body.textContent).not.toContain("run b");
	await says(live);
	expect(document.body.textContent).toContain("run b");
});

// Why: each filter's count is a promise about what it lists; a request still open has no answer, so
// only All may hold it.
test("each filter lists what it counts", async () => {
	await show();
	await says(list(1, [request("a", allowed), request("b", denied), request("d", open)]));
	await says(list(2, [request("a", closed)]));
	await says(live);
	const rows = () => document.querySelectorAll("ul ul > li").length;
	for (const [name, count] of [["All", 4], ["Allowed", 1], ["Denied", 1], ["Not answered", 1]] as const) {
		await press(name);
		expect([button(name).textContent, rows()]).toEqual([`${name} ${count}`, count]);
	}
});

// Why: every change sends a chat's whole list as new objects. Drawing each row again would cost a
// channel with many requests that much at every answer.
test("one answer draws one row, however many requests the channel has", async () => {
	const cost = async (count: number) => {
		await show();
		const all = Array.from({ length: count }, (_, index) => request(`r${index}`, allowed, index));
		await says(list(1, all));
		await says(list(2, [request("last", open)]));
		await says(live);
		drawn = 0;
		await says(list(1, [...all.slice(1), request("r0", denied, 0)].sort((a, b) => a.openedAt - b.openedAt)));
		const cost = drawn;
		await show({ chat: false, tab: false });
		return cost;
	};
	expect([await cost(3), await cost(300)]).toEqual([1, 1]);
});

const origins = (origin: ApprovalHistory["origins"][string]): ApprovalHistory => ({ messages: [], origins: { a: origin } }) as unknown as ApprovalHistory;
const opened = async (result: object, state: ApprovalRequest["state"] = allowed) => {
	answer = ({ op }) => op === "info" ? { chats: [{ id: 1 }] } : op === "history" ? { events: [{ kind: "result", call: "x", text: "out", error: true, ...result }] } : undefined;
	publish("c", { info: { chats: [{ id: 1 }] } as never, step: () => {} });
	await show();
	await says(list(1, [request("a", state)], origins({ step: { entry: 4, call: "x", result: 5, ...(state === allowed && { failed: true }) } })));
	await says(live);
	await press("run a");
	return document.body.textContent!;
};

// Why: a step a person allowed and then stopped has a result marked as an error too. Calling that a
// failure would blame the work for the person's own Stop, and a denied step never ran at all.
test("only an allowed step that went wrong by itself reads Failed", async () => {
	expect(await opened({ stopped: true })).toContain("Stopped");
	expect(document.body.textContent).not.toContain("Failed");
	expect(document.body.textContent).toContain("Show in chat");
	await show({ chat: false, tab: false });
	expect(await opened({})).toContain("Failed");
	await show({ chat: false, tab: false });
	const refused = await opened({}, denied);
	expect(refused).toContain("Show in chat");
	expect(refused).not.toMatch(/Failed|Output/);
});

// Why: a request can outlive its step. It must still be listed and open, with no way to a step that isn't there.
test("a request whose step is gone lists, opens and offers no Show in chat", async () => {
	await show();
	await says(list(1, [request("a", closed)]));
	await says(live);
	await press("run a");
	expect(document.body.textContent).toContain("Folder/repo");
	expect(document.body.textContent).not.toContain("Show in chat");
	expect(sent("history")).toHaveLength(0);
});

// Why: a message can lead to several requests, and two chats can each have a request `unreadable-0`.
test("requests group under their message, and never with another chat's", () => {
	const history = {
		messages: [{ entry: 2, at: 1, author: "me", text: "Push it" }],
		origins: { a: { message: 2 }, b: { message: 2 } },
	} as unknown as ApprovalHistory;
	const [first, second] = [1, 2].map((chat) => groupRequests(list(chat, [request("a", allowed), request("b", open), request("c", open)], history)));
	expect(first!.map(({ message, rows }) => [message?.text, rows.length])).toEqual([["Push it", 2], [undefined, 1]]);
	const keys = [...first!, ...second!].flatMap(({ key, rows }) => [key, ...rows.map((row) => row.key)]);
	const mine = new Set(first!.flatMap(({ key, rows }) => [key, ...rows.map((row) => row.key)]));
	expect(keys.filter((key) => mine.has(key))).toHaveLength(keys.length / 2);
});
