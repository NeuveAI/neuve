import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

import type { ChatMode } from "@ace/channel/protocol";

import { useLocalStorage } from "../../../packages/ui/src/hooks/use-local-storage";

const { window } = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	localStorage: window.localStorage,
	addEventListener: window.addEventListener.bind(window),
	removeEventListener: window.removeEventListener.bind(window),
	IS_REACT_ACT_ENVIRONMENT: true,
});
mock.module("@ace/ui", () => ({ useLocalStorage }));
const { createRoot } = await import("react-dom/client");
const { askMode, usePlanReturn, useChatMode } = await import("../src/composer-mode");

type ChatModeState = ReturnType<typeof useChatMode>;
type PlanReturn = ReturnType<typeof usePlanReturn>;

function Composer({ channel, chat, stored, drawn }: {
	channel: string;
	chat: number;
	stored: ChatMode | undefined;
	drawn: (state: ChatModeState) => void;
}) {
	drawn(useChatMode(channel, chat, stored));
	return null;
}

function Plan({ channel, chat, drawn }: { channel: string; chat: number; drawn: (approve: PlanReturn) => void }) {
	drawn(usePlanReturn(channel, chat));
	return null;
}

// The app keeps one composer across a channel's chats, beside the plan a person approves.
let composer = createRoot(document.createElement("div"));
const plan = createRoot(document.createElement("div"));

/** Closes the composer and opens a new one. */
function reopen() {
	act(() => composer.unmount());
	composer = createRoot(document.createElement("div"));
}

/** Draws the open composer for a chat: its mode, and the change that draw offers. */
function chatMode(channel: string, chat: number, stored: ChatMode | undefined) {
	let state!: ChatModeState;
	act(() => composer.render(createElement(Composer, { channel, chat, stored, drawn: (next) => void (state = next) })));
	const [mode, change] = state;
	return [mode, (next: string, chosen?: boolean) => act(() => change(next, chosen))] as const;
}

/** Draws the chat's plan: approving it gives the call made once approval succeeds. */
function planReturn(channel: string, chat: number) {
	let approve!: PlanReturn;
	act(() => plan.render(createElement(Plan, { channel, chat, drawn: (next) => void (approve = next) })));
	return () => {
		const succeed = approve();
		return () => act(() => succeed());
	};
}

beforeEach(() => reopen());
afterAll(() =>
	act(() => {
		composer.unmount();
		plan.unmount();
	})
);

// Why: if two chats of a channel shared the remembered mode, a composer left on Plan in the
// planning chat would open the channel's next chat in Plan, and nothing would say why.
test("a composer left on Plan in one chat leaves the channel's other chats be", () => {
	chatMode("c1", 1, undefined)[1]("plan", true);
	reopen();
	expect(chatMode("c1", 1, undefined)[0]).toBe("plan");
	expect(chatMode("c1", 2, undefined)[0]).toBe("ace");
	expect(chatMode("c2", 1, undefined)[0]).toBe("ace");
});

// Why: a browser that never chose a mode for a planning chat must not take it out of plan mode
// on its next send, so it opens in the chat's stored mode until a person chooses one here.
test("a chat this browser hasn't remembered opens in its stored mode, and a choice here wins", () => {
	expect(chatMode("c3", 1, "plan")[0]).toBe("plan");
	chatMode("c3", 1, "plan")[1]("chat", true);
	reopen();
	expect(chatMode("c3", 1, "plan")[0]).toBe("chat");
});

// Why: in a fresh browser the composer's mount, before the chat's details arrive, reports the mode
// as "chat" and then as "ace" from its empty draft. Were either applied or remembered, the planning
// chat would open in the agent's mode, and its next send would take it out of plan mode. These
// calls are the ones the running app makes.
test("nothing but a menu choice is remembered, and nothing moves the mode before the stored one is known", () => {
	const [, change] = chatMode("c5", 1, undefined);
	change("chat");
	change("chat");
	change("ace");
	expect(localStorage.getItem("ace:mode:/channels/c5/1")).toBeNull();
	expect(chatMode("c5", 1, "plan")[0]).toBe("plan");
	// Once it is known, a draft's marker moves the mode while the chat is open, unremembered.
	chatMode("c5", 1, "ace")[1]("chat");
	expect(chatMode("c5", 1, "ace")[0]).toBe("chat");
	expect(localStorage.getItem("ace:mode:/channels/c5/1")).toBeNull();
});

// Why: the old per-channel value, read by any chat, would bring one chat's mode back to all of them.
test("the channel's old remembered mode is removed and each chat's stays", () => {
	localStorage.setItem("ace:mode:/channels/c4", '"chat"');
	localStorage.setItem("ace:mode:/channels/c4/1", '"plan"');
	expect(chatMode("c4", 2, undefined)[0]).toBe("ace");
	expect(localStorage.getItem("ace:mode:/channels/c4")).toBeNull();
	expect(chatMode("c4", 1, undefined)[0]).toBe("plan");
});

// Why: a channel that predates the mode refuses a message carrying one, so a message in the agent's
// mode the chat already has must stay the plain ask. Plan is always carried: only a channel that
// knows modes stores it, and a Plan message is how a person who plans on cancels an approved plan's
// exit still waiting on a busy chat.
test("an ask carries the agent's mode only when it changes the chat's, and Plan always", () => {
	expect(askMode("ace", undefined)).toBeUndefined();
	expect(askMode("ace", "ace")).toBeUndefined();
	expect(askMode("plan", "plan")).toBe("plan");
	expect(askMode("plan", undefined)).toBe("plan");
	expect(askMode("ace", "plan")).toBe("ace");
	expect(askMode("chat", "plan")).toBeUndefined();
});

// Why: approving takes the planning chat out of Plan, so the approving person's composer goes back
// to the mode it left for Plan. A choice the person makes while the approval is answered stays: one
// out of Plan, and a new Plan session begun from another mode.
test("approving returns the composer to the mode it had before Plan, and no further", () => {
	for (const before of ["chat", "ace"]) {
		const [, change] = chatMode(before, 1, "ace");
		change(before, true);
		chatMode(before, 1, "ace")[1]("plan", true);
		reopen();
		expect(chatMode(before, 1, "plan")[0]).toBe("plan");
		planReturn(before, 1)()();
		expect(chatMode(before, 1, "ace")[0]).toBe(before);
	}
	chatMode("moved", 1, "ace")[1]("plan", true);
	const moved = planReturn("moved", 1)();
	chatMode("moved", 1, "plan")[1]("chat", true);
	moved();
	expect(chatMode("moved", 1, "ace")[0]).toBe("chat");
	chatMode("again", 1, "ace")[1]("chat", true);
	chatMode("again", 1, "ace")[1]("plan", true);
	const again = planReturn("again", 1)();
	chatMode("again", 1, "plan")[1]("ace", true);
	chatMode("again", 1, "plan")[1]("plan", true);
	again();
	expect(chatMode("again", 1, "plan")[0]).toBe("plan");
	// A chat that opened in Plan from its stored mode, with nothing chosen here, returns to the agent's.
	planReturn("seeded", 1)()();
	expect(chatMode("seeded", 1, "ace")[0]).toBe("ace");
});
