import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { ApprovalHistory, ApprovalRequest } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import { pageGlobals } from "./page-globals";

const { window } = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
Object.assign(globalThis, {
	window,
	document: window.document,
	location: window.location,
	navigator: window.navigator,
	HTMLElement: window.HTMLElement,
	customElements: window.customElements,
	getComputedStyle: window.getComputedStyle,
	requestAnimationFrame: window.requestAnimationFrame,
	cancelAnimationFrame: window.cancelAnimationFrame,
	Node: window.Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
pageGlobals(window);
/** What the page brought into view, in order. */
const revealed: string[] = [];
Object.assign(window.Element.prototype, { scrollIntoView(this: Element) { revealed.push(this.textContent ?? ""); } });

type Watcher = { event(event: object): void; closed?(reason: string): void };
type Asked = { op: string; channelApprovals?: boolean; chat?: number; through?: number; requestId?: string; decision?: string };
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

/** What a host from before the list says, in its own words. */
const UNKNOWN = '✖ Unrecognized key: "channelApprovals"\n  → at request';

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
function Watch({ chat = true, tab = true, ...rest }: { chat?: boolean; tab?: boolean } & Partial<Listing>) {
	return <>{chat && <Chat />}{tab && <List {...rest} />}</>;
}
function Chat() {
	view.chat = useTranscript("c", 1, false, "here").live;
	return null;
}
function List(listing: Partial<Listing>) {
	const value = { ...channel, ...listing };
	useChannelRequests(value);
	view.offered = useRequestsOffered("c");
	return <div role="tabpanel" tabIndex={0}><Requests channel={value} channels={[]} chat={1} user="me" /></div>;
}

const sent = (op: string) => asked.filter((each) => each.op === op);
const lists = () => watches.filter((each) => each.asked.channelApprovals);
const says = (event: object) => act(async () => lists().at(-1)!.watcher.event(event));
const button = (name: string) => [...document.querySelectorAll("button")].find((each) => each.textContent?.startsWith(name))!;
const press = (name: string) => act(async () => button(name).click());
/** The cards' own buttons, whose names also begin a filter's. */
const choices = (name: "Allow" | "Deny") => [...document.querySelectorAll("button")].filter((each) => each.textContent === name);
const choose = (name: "Allow" | "Deny", card = 0) => act(async () => choices(name).at(card)!.click());

const until = async (seen: () => unknown) => {
	for (const end = Date.now() + 5000; !seen();) {
		if (Date.now() > end) throw new Error(`Not within 5 s: ${seen}`);
		await act(() => new Promise<void>((resolve) => setTimeout(resolve)));
	}
};

/** The two ways the host takes a watch of the list, once it knows of it. */
const accept = ({ op }: Asked) => op === "info" ? { chats: [{ id: 1 }] } : undefined;
const refuse = (asked: Asked) => {
	if (asked.channelApprovals) throw new Error("Neuve is pausing or shutting down");
	return accept(asked);
};

let root: ReturnType<typeof createRoot>;
const show = (props: Parameters<typeof Watch>[0] = {}) => act(async () => root.render(<Watch {...props} />));
beforeEach(() => {
	asked = [];
	watches = [];
	answer = accept;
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
		if (channelApprovals) throw new Error(UNKNOWN);
		return op === "info" ? { chats: [{ id: 1 }] } : undefined;
	};
	await show();
	await act(async () => watches[0]!.watcher.event(live));
	expect(view).toEqual({ offered: false, chat: true });
});

// Why: a host that is closing, or a worker that is busy, refuses once and then works. Taking that for a host that
// can't send the list would close a person's tab for good.
test("a refusal that isn't about the list asks again, and never closes the tab", async () => {
	let refusals = 1;
	answer = ({ op, channelApprovals }) => {
		if (channelApprovals && refusals-- > 0) throw new Error("Neuve is pausing or shutting down");
		return op === "info" ? { chats: [{ id: 1 }] } : undefined;
	};
	await show();
	await until(() => lists().length);
	await says(list(1, [request("a", open)]));
	await says(live);
	expect(view.offered).toBe(true);
	// Refused every time, the list it has stays, and says why it can't be answered.
	refusals = Infinity;
	await act(async () => lists().at(-1)!.watcher.closed!("The channel closed"));
	await until(() => choices("Allow")[0]!.getAttribute("aria-disabled"));
	expect(view.offered).toBe(true);
	expect(document.body.textContent).toContain("run a");
	await choose("Allow");
	expect(sent("approval-answer")).toHaveLength(0);
});

// Why: once asking again by itself has failed, nothing but a person or a new connection brings the list back, and the
// chat has a button for it only when the chat failed too. The button must not leave the keyboard nowhere when it goes.
test.each([
	["never came", false],
	["stopped coming", true],
])("a list that %s can be asked for again from its tab, once per press", async (_, came) => {
	if (!came) answer = refuse;
	await show();
	if (came) {
		await says(list(1, [request("a", open)]));
		await says(live);
		answer = refuse;
		await act(async () => lists().at(-1)!.watcher.closed!("The channel closed"));
	}
	await until(() => button("Try again"));
	expect(document.querySelector("[role=alert]")!.textContent).toBe("Neuve is pausing or shutting downTry again");
	const asks = () => asked.filter((each) => each.channelApprovals).length;
	const before = asks();
	button("Try again").focus();
	await press("Try again");
	await until(() => asks() > before);
	expect([asks() - before, document.activeElement]).toEqual([1, button("Try again")]);

	const taken = Promise.withResolvers<void>();
	answer = ({ op, channelApprovals }) => channelApprovals ? taken.promise : accept({ op });
	await press("Try again");
	await press("Trying again…");
	expect(asks() - before).toBe(2);
	await act(async () => taken.resolve());
	await says(list(1, [request("a", open), request("b", allowed), request("d", denied)]));
	await says(live);
	expect(document.querySelector("[role=alert]")).toBeNull();
	expect(document.activeElement!.textContent).toBe("All 3");
	await choose("Allow");
	expect(sent("approval-answer")).toHaveLength(1);
});

// Why: a new connection brings the list back too, and takes the button from under a keyboard that never pressed it.
test("a list that comes back by itself takes the keyboard Try again had", async () => {
	answer = refuse;
	await show();
	await until(() => button("Try again"));
	await act(async () => button("Try again").focus());
	answer = accept;
	await act(async () => reconnect.forEach((listener) => listener()));
	await says(live);
	expect(document.querySelector("[role=alert]")).toBeNull();
	// With nothing to filter there are no filters, and the tab's panel takes it.
	expect(document.activeElement!.role).toBe("tabpanel");
});

// Why: a channel's watch ends before its listing says the host is gone or the channel is moving. Dropping the list at
// either leaves a tab with nothing in it, and an open request in a list that stays must not take an answer nobody gets.
test.each([
	["offline", { state: "offline" }, "here is offline"],
	["moving", { moving: "studio" }, "Moving to studio…"],
	["starting its workspace", { computing: "starting" }, "Starting the cloud workspace…"],
] as [string, Partial<Listing>, string][])("the list stays while the channel is %s, and nothing in it can be answered until it is back", async (_, listing, why) => {
	await show();
	await says(list(1, [request("a", allowed), request("b", open)]));
	await says(live);
	answer = () => {
		throw new Error("The channel is moving");
	};
	await act(async () => lists().at(-1)!.watcher.closed!("The channel closed"));
	await until(() => choices("Allow")[0]!.getAttribute("aria-disabled"));
	await show(listing);
	expect(document.body.textContent).toContain("run aAllowed by you");
	expect(document.body.textContent).toContain("run b");
	await choose("Allow");
	await until(() => document.body.textContent!.includes(why));
	await choose("Deny");
	expect(sent("approval-answer")).toHaveLength(0);

	answer = () => undefined;
	await show();
	await says(list(1, [request("a", allowed), request("b", open)]));
	await says(live);
	await choose("Deny");
	expect(sent("approval-answer")).toHaveLength(1);
});

// Why: a tab opened while its channel is away has no list to keep, and an empty panel would not say why.
test("a tab with no list yet says why the channel is away", async () => {
	await show({ state: "offline" });
	expect(document.body.textContent).toBe("here is offline");
});

// Why: the list is one tab over every chat, so an answer names its request's chat, not the one beside the tab; and
// a filter that hides the card mustn't let its opposite follow it.
test("an answer goes to its request's own chat, once, whatever the filter shows meanwhile", async () => {
	const reply = Promise.withResolvers<void>();
	answer = ({ op }) => op === "info" ? { chats: [{ id: 1 }, { id: 2 }] } : op === "approval-answer" ? reply.promise : undefined;
	await show();
	await says(list(1, [request("same", open, 1), request("d", denied, 3)]));
	await says(list(2, [request("same", open, 2)]));
	await says(live);
	await choose("Allow", 1);
	await press("Denied");
	await press("All ");
	await choose("Deny", 1);
	const answered = () => sent("approval-answer").map(({ chat, requestId, decision }) => [chat, requestId, decision]);
	expect(answered()).toEqual([[2, "same", "allow"]]);
	await choose("Deny");
	expect(answered()).toEqual([[2, "same", "allow"], [1, "same", "deny"]]);
	await act(async () => reply.resolve());
});

// Why: until the channel says whether it is shared, buttons offered to a teammate may be ones the channel refuses.
test("a teammate can answer only once the channel is known to be shared", async () => {
	const theirs = { owner: "ines", id: "theirs" };
	const seen = async (details?: object) => {
		if (details) await act(async () => publish("theirs", details));
		return choices("Allow").length > 0;
	};
	await act(async () => root.render(<List {...theirs} />));
	await says(list(1, [request("a", open)]));
	await says(live);
	expect(await seen()).toBe(false);
	expect(await seen({ shared: true })).toBe(true);
	expect(await seen({ shared: false })).toBe(false);
});

// Why: before `live` the list may lack whole chats, so counts read then would be wrong.
test("the tab is offered once the whole list has arrived, a channel with no requests included", async () => {
	await show();
	await says(list(1, [request("a", allowed)]));
	expect(view.offered).toBeUndefined();
	expect(document.body.textContent).toBe("");
	await says(live);
	expect(view.offered).toBe(true);
	expect(document.body.textContent).toContain("run aAllowed by you");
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

// Why: a request still open is in no filter but All, so one filter beside All can already narrow the list. One that
// lists all there is can't.
test("the filters are there while one of them lists fewer requests than All", async () => {
	const filters = () => [...document.querySelectorAll("[role=radio]")].map((each) => each.textContent);
	await show();
	await says(list(1, [request("a", open), request("b", open)]));
	await says(live);
	expect(filters()).toEqual([]);
	await says(list(1, [request("a", open), request("b", open), request("d", denied)]));
	expect(filters()).toEqual(["All 3", "Denied 1"]);
	await press("Denied");
	expect([...document.querySelectorAll("ul ul > li")].map((each) => each.textContent)).toEqual([expect.stringContaining("run d")]);
	await says(list(1, [request("a", denied), request("b", denied), request("d", denied)]));
	expect(filters()).toEqual([]);
});

// Why: a request that waits is read before it is answered, so it opens by itself. Once answered it closes like any
// other, and Allow goes with it, which must not leave the keyboard nowhere.
test("a request that waits is open until it is answered, and its row then has the keyboard", async () => {
	await show();
	await says(list(1, [request("a", open), request("b", allowed)]));
	await says(live);
	const expanded = () => [button("run a"), button("run b")].map((row) => row.getAttribute("aria-expanded"));
	expect(expanded()).toEqual(["true", "false"]);
	choices("Allow")[0]!.focus();
	await choose("Allow");
	await says(list(1, [request("a", allowed), request("b", allowed)]));
	expect([expanded(), document.activeElement]).toEqual([["false", "false"], button("run a")]);
});

// Why: in a narrow tab the filters reach past its edge, and WebKit leaves the one that takes the
// keyboard cut off there.
test("the filter that takes the keyboard is brought into view", async () => {
	await show();
	await says(list(1, [request("a", denied), request("b", allowed)]));
	await says(live);
	revealed.length = 0;
	await act(async () => document.querySelectorAll<HTMLElement>("[role=radio]")[2]!.focus());
	expect(revealed).toEqual(["Denied 1"]);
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
/** Opens the only row, whose step gave this result. The host is asked for that result alone, and not before. */
const opened = async (result: object, state: ApprovalRequest["state"] = allowed) => {
	asked = [];
	answer = (asked) => asked.op === "history" ? { events: [{ kind: "result", chat: 1, call: "x", text: "out", error: true, ...result }] } : accept(asked);
	publish("c", { info: { chats: [{ id: 1 }, { id: 2 }] } as never, step: () => {} });
	await show();
	await says(list(2, [request("a", state)], origins({ step: { entry: 4, call: "x", result: 5, ...(state === allowed && { failed: true }) } })));
	await says(live);
	expect(sent("history")).toEqual([]);
	await press("run a");
	expect(sent("history")).toEqual([expect.objectContaining({ chat: 2, through: 5 })]);
	return document.body.textContent!;
};

// Why: a step a person allowed and then stopped has a result marked as an error too. Calling that a
// failure would blame the work for the person's own Stop, and a denied step never ran at all.
test("only an allowed step that went wrong by itself reads Failed", async () => {
	expect(await opened({ stopped: true })).toContain("Stopped");
	expect(document.body.textContent).not.toContain("Failed");
	// Its chat is not the one beside the tab, so the Work log shows it.
	expect(document.body.textContent).toContain("Show in work log");
	await show({ chat: false, tab: false });
	expect(await opened({})).toContain("Failed");
	await show({ chat: false, tab: false });
	const refused = await opened({}, denied);
	expect(refused).toContain("Show in work log");
	expect(refused).not.toMatch(/Failed|Output/);
});

// Why: the list marks each of these steps as failed, but none failed by itself, and the chat says so. Its result
// alone tells them apart.
test.each([
	["a restart cut short", { interrupted: true }, "Stopped"],
	["another agent's message cut short", { handoff: true }, "Stopped"],
	["another agent's message kept from starting", { handoff: true, unrun: true }, "Not run"],
	["the channel refused to start", { unrun: true }, "Not run"],
])("an allowed step %s reads as it does in the chat", async (_, result, words) => {
	await opened(result);
	expect(document.querySelector("section section h3")!.textContent).toBe(words);
	expect(document.body.textContent).not.toContain("Failed");
});

// Why: a screenshot is a result with no words. Its row would open to nothing, though the chat shows the picture.
test("an allowed step whose result is only an image shows the image", async () => {
	expect(await opened({ text: "", error: false, chat: 3, images: [{ mimeType: "image/png" }, { mimeType: "image/png" }] })).toContain("Output");
	expect([...document.querySelectorAll("section img")].map((each) => each.getAttribute("src"))).toEqual(["/images/c/3/x/0", "/images/c/3/x/1"]);
	await show({ chat: false, tab: false });
	// What a refused step has is a note to the agent.
	expect(await opened({ handoff: true, images: [{ mimeType: "image/png" }] }, denied)).toContain("Not run");
	expect(document.querySelector("section img, [aria-label=Output]")).toBeNull();
});

// Why: a request can outlive its step. It must still be listed and open, with no way to a step that isn't there.
test("a request whose step is gone lists, opens and offers no way to it", async () => {
	await show();
	await says(list(1, [request("a", closed)]));
	await says(live);
	await press("run a");
	expect(document.body.textContent).toContain("Folder/repo");
	expect(document.body.textContent).not.toContain("Show in");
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
