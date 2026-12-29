// Why: which card has the keyboard once it turns into a row, whether a step far above what the chat
// has loaded ends up on screen, and whether a finger can reach each filter are settled by a real
// page over a real channel, which tests without one do not have.
import { expect, test } from "bun:test";

import { GatewayClient } from "@ace/host/gateway-client";

import type { Page } from "./page";
import { describeAce } from "./setup";

/** More turns than a chat loads when it opens. */
const LATER = 14;

/** Opens the settled row of this command. */
const row = (page: Page, command: string) =>
	page.tab.evaluate(`[...document.querySelectorAll("li > button[aria-expanded=false]")].find((each) => each.textContent.startsWith(${JSON.stringify(command)})).click()`);

const requests = async (page: Page) => {
	await page.press("button", "New tab");
	await page.press("menuitem", "Permission requests");
	await page.find("radiogroup", "Permission requests");
};

/** Forgets the tabs that earlier pages left open, so that a new one opens beside the chat. */
const fresh = async (page: Page) => {
	await page.tab.evaluate(`[localStorage, sessionStorage].forEach((kept) => Object.keys(kept).filter((key) => key.startsWith("ace:channel-layout")).forEach((key) => kept.removeItem(key)))`);
	await page.tab.send("Page.reload");
};

/** Whether the keyboard is within what this selector finds. */
const on = (page: Page, what: string) => page.tab.evaluate<boolean>(`!!document.activeElement.closest(${JSON.stringify(what)})`);

/** Waits until all of this step's line is on screen; what it opens to may be taller than the chat. */
const onScreen = (page: Page, step: string) =>
	page.wait("the step on screen", () => page.tab.evaluate<boolean>(`(() => {
		const step = document.querySelector("[data-step=${step}] > *");
		if (!step?.checkVisibility({ visibilityProperty: true })) return false;
		const { top, bottom } = step.getBoundingClientRect();
		return top >= 0 && bottom <= innerHeight;
	})()`));

/** What the keyboard is on, as a person reads it. */
const focused = (page: Page) => page.tab.evaluate<string>("document.activeElement.textContent");

describeAce("Permission requests", (use, ace) => {
	/** Makes a chat in this channel over a connection of its own, as another window does. */
	const elsewhere = async (page: Page, name: string) => {
		const [url, token] = ace().url.split("#token=");
		const outside = new GatewayClient(`${url!.replace(/^http/, "ws")}ws`, token);
		const channel = await page.wait("the channel", async () => outside.channels.find((each) => each.name === name)?.id);
		const { chat } = await outside.channel<{ chat: number }>(channel, { op: "chat", author: "owner" });
		return { outside, ask: (text: string) => outside.channel(channel, { op: "ask", chat, author: "owner", text, attended: true }) };
	};

	test("a request answered from its tab keeps the keyboard, and Show in chat lands on its step above what is loaded", use(async (page) => {
		// Too narrow for two panes, so only one tab shows at a time.
		await page.size(800, 1000);
		ace().play([
			{ tool: "bash", args: { command: "git push origin main" }, id: "refused" },
			...Array.from({ length: LATER + 1 }, () => ({ text: "Done" })),
		]);
		await page.press("button", "Channel other");
		await page.find("tab", "other");
		await page.rest();
		await page.press("textbox", "Message");
		await page.type("push");
		await page.key("Enter");
		await page.find("button", "Deny");
		await requests(page);
		await page.find("radio", "All 1");
		await page.find("radio", "Denied 0");
		await page.press("button", "Deny");
		await page.find("radio", "Denied 1");
		expect(await focused(page)).toStartWith("git push origin main");

		await page.press("tab", "other");
		for (let turn = 1; turn <= LATER; turn++) {
			await page.press("textbox", "Message");
			await page.type(`more ${turn}`);
			await page.key("Enter");
			await page.wait(`turn ${turn}`, () => page.tab.evaluate<boolean>(`document.body.innerText.includes("more ${turn}")`));
			await page.rest();
		}
		await page.tab.send("Page.reload");
		await page.press("tab", "Permission requests");
		await page.find("radio", "Denied 1");
		await page.rest();
		expect(await page.tab.evaluate("document.querySelector('[data-step=refused]')")).toBeNull();
		await row(page, "git push origin main");
		await page.press("button", "Show in chat");
		await onScreen(page, "refused");
		await page.wait("the keyboard on the step", () => on(page, "[data-step=refused]"));
		await page.key("ArrowDown");
		expect(await focused(page)).toBe("Details");
		await page.key("ArrowDown");
		expect([await on(page, "[data-row]"), await focused(page)]).toEqual([true, expect.stringContaining("Done")]);
	}));

	// This window hears of such a chat, as of a subagent's, only from the request it makes.
	test("a request from a chat made outside this window opens that chat", use(async (page) => {
		// Too narrow for two panes, and loaded again, so the channel's own chat has not been on screen.
		await page.size(800, 1000);
		await page.press("button", "Channel short");
		await page.find("tab", "short");
		await requests(page);
		await page.tab.send("Page.reload");
		await page.text("No permission requests yet");
		await page.rest();
		ace().play([{ tool: "bash", args: { command: "git push origin elsewhere" }, id: "elsewhere" }, { text: "Done" }]);
		const { outside, ask } = await elsewhere(page, "short");
		try {
			await ask("Push from elsewhere");
			await page.press("button", "Show in chat");
			await page.wait("the chat's line, chosen", () => page.tab.evaluate<boolean>(`!!document.querySelector("[aria-label=Agents] [aria-label=Neuve][aria-pressed=true]")`));
			await onScreen(page, "elsewhere");
			await page.wait("the keyboard on the step, which still waits", () => on(page, "[data-step=elsewhere]"));
			// A channel that waits for an answer has another name in the list, where the next page looks for it.
			await page.press("button", "Deny");
			await page.gone("button", "Deny");
		} finally {
			outside.close();
		}
	}));

	// The chat draws no row until it has its size, and its newest rows first, so a landing asked for before then can miss.
	test("Show in chat opens the Work log on a step late in another chat's long turn, with the keyboard on it", use(async (page) => {
		await page.press("button", "Channel other");
		await page.find("tab", "other");
		await requests(page);
		const text = Array.from({ length: 12 }, (_, line) => `- line ${line}`).join("\n");
		ace().play([
			...Array.from({ length: 45 }, (_, step) => ({ tool: "bash", args: { command: `echo ${step}` }, id: `before-${step}` })),
			{ tool: "bash", args: { command: "git push origin late" }, id: "late" },
			...Array.from({ length: 20 }, () => ({ text })),
		]);
		const { outside, ask } = await elsewhere(page, "other");
		try {
			await ask("Push after the rest");
			await page.press("button", "Deny");
			await page.gone("button", "Deny");
			for (let turn = 1; turn < 5; turn++) await ask(`Then ${turn}`);
			await page.tab.send("Page.reload");
			await page.find("radiogroup", "Permission requests");
			await page.rest();
			expect(await page.all("tab", "Work log")).toEqual([]);
			await row(page, "git push origin late");
			await page.press("button", "Show in chat");
			await onScreen(page, "late");
			await page.wait("the keyboard on the step", () => on(page, "[data-step=late]"));
		} finally {
			outside.close();
		}
	}));

	// Both then show the same chat, so both have the step, and only the Chat tab was asked for it.
	test("Show in chat leaves a Work log open on the same chat where it is", use(async (page) => {
		await page.size(800, 1280);
		// Only a chat that planned has its line in the Work log beside its agents', and the scripted model plans nothing.
		await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
			const dispatch = WebSocket.prototype.dispatchEvent;
			const agents = [{ chat: 2, role: "implementer", started: 1, state: "done" }];
			const builds = [{ id: "b", chat: 1, plan: { id: "p", hash: "h", title: "Retry", call: "w" }, approved: { by: "owner", at: 1 }, state: { kind: "started" }, agents }];
			WebSocket.prototype.dispatchEvent = function (event) {
				const { id, event: { kind, chat } = {} } = event.type === "message" ? JSON.parse(event.data) : {};
				if (kind === "live") dispatch.call(this, new MessageEvent("message", { data: JSON.stringify({ id, event: { kind: "builds", chat, builds, messages: [] } }) }));
				return dispatch.call(this, event);
			};
		})()` });
		await fresh(page);
		await page.find("tab", "short");
		await page.rest();
		ace().play([{ tool: "bash", args: { command: "git push origin twice" }, id: "twice" }, { text: "Done" }]);
		await page.press("textbox", "Message");
		await page.type("push");
		await page.key("Enter");
		await page.press("button", "Deny");
		await page.gone("button", "Deny");
		// Ace opens the Work log behind the chat; one the person opens has a pane of its own.
		await page.press("button", "Close Work log");
		await page.press("button", "New tab");
		await page.press("menuitem", "Work log");
		await page.tab.evaluate(`document.querySelector("[aria-label=Agents] button").click()`);
		const log = "[role=tabpanel]:has([aria-label=Agents])";
		await page.wait("the same chat in the Work log", () => page.tab.evaluate<boolean>(`document.querySelector("${log}").innerText.includes("push")`));
		await requests(page);
		await row(page, "git push origin twice");
		await page.press("button", "Show in chat");
		await page.wait("the keyboard on the step", () => on(page, "[data-step=twice]"));
		await page.rest();
		expect(await on(page, log)).toBe(false);
		expect(await page.tab.evaluate(`document.querySelectorAll("${log} [data-step=twice]").length`)).toBe(0);
	}));

	// What opens makes the list taller without a scroll, so the list still counted as at its end.
	test.each(["row", "Details"] as const)("a request whose %s was opened stays where it is read when another arrives", (what) => use(async (page) => {
		await page.size(800, 1280);
		await fresh(page);
		await page.press("button", "Channel short");
		await page.find("tab", "short");
		await page.rest();
		ace().play([
			{ tool: "bash", args: { command: `git push origin ${what}` }, id: what }, ...(what === "row" ? [{ text: "Done" }] : []),
			{ tool: "bash", args: { command: `git push origin after-${what}` }, id: `after-${what}` }, { text: "Done" }, { text: "Done" },
		]);
		await page.press("textbox", "Message");
		await page.type("push");
		await page.key("Enter");
		await page.find("button", "Deny");
		if (what === "row") {
			await page.press("button", "Deny");
			await page.gone("button", "Deny");
		}
		await requests(page);
		await page.rest();
		// So low that what opens reaches past the end.
		await page.size(420, 1280);
		await page.rest();
		const opener = `[...document.querySelectorAll("[role=tabpanel]:has([role=radiogroup]) ul ul > li")].at(-LAST).querySelector(${JSON.stringify(what === "row" ? "button" : "summary")})`;
		const top = (last: number) => page.tab.evaluate<number>(`Math.round(${opener.replace("LAST", String(last))}.getBoundingClientRect().top)`);
		await page.tab.evaluate(`${opener.replace("LAST", "1")}.click()`);
		await page.rest();
		const before = await top(1);
		const { outside, ask } = await elsewhere(page, "short");
		try {
			await ask("Push after");
			await page.wait("the next request", () => page.tab.evaluate<boolean>(`document.querySelector("[role=tabpanel]:has([role=radiogroup])").textContent.includes("after-${what}")`));
			await page.rest();
			expect(await top(2)).toBe(before);
			// An open request renames the channel's row, where the next page looks for it.
			for (let open = what === "row" ? 1 : 2; open > 0; open--) {
				await page.tab.evaluate(`[...document.querySelectorAll("[role=tabpanel]:has([role=radiogroup]) button")].find((each) => each.textContent === "Deny").click()`);
				await page.rest();
			}
			await page.gone("button", "Deny");
		} finally {
			outside.close();
		}
	})());

	// The landing waits for a frame, which a busy or hidden tab gives late. Whoever has moved on by then must not be pulled back.
	// A list still rolling under the button is no such move, and must not cost the landing that was just asked for.
	test.each([
		// First, as a tab opened in a narrow window stays in the chat's own pane.
		["a list still scrolling doesn't stop the chat from landing on a step", "list", true],
		["a person who presses elsewhere before the chat lands on a step keeps their place", "press", false],
		["a person who scrolls the chat before it lands on a step keeps their place", "wheel", false],
	] as const)("%s", (_, how, lands) => use(async (page) => {
		// Too narrow for two panes, so the chat shows only once it is asked for, except beside the list that scrolls.
		await page.size(800, how === "list" ? 1280 : 1000);
		ace().play([{ tool: "bash", args: { command: `git push origin ${how}` }, id: how }, { text: "Done" }]);
		await page.press("button", "Channel long");
		await page.find("tab", "long");
		await page.rest();
		await page.press("textbox", "Message");
		await page.type("push");
		await page.key("Enter");
		await page.press("button", "Deny");
		await page.gone("button", "Deny");
		await requests(page);
		await page.rest();
		await row(page, `git push origin ${how}`);
		await page.find("button", "Show in chat");
		await page.tab.evaluate(`void (() => {
			const real = window.requestAnimationFrame, held = [];
			window.requestAnimationFrame = (callback) => held.push(callback);
			window.__frames = () => { window.requestAnimationFrame = real; held.splice(0).forEach((callback) => real(callback)); };
			[...document.querySelectorAll("button")].find((each) => each.textContent === "Show in chat").click();
		})()`);
		const { x, top } = await page.find("textbox", "Message");
		await page.wait("the step", () => page.tab.evaluate<boolean>(`!!document.querySelector("[data-step=${how}]")`));
		if (how === "press") await page.press("textbox", "Message");
		else if (how === "wheel") await page.wheel(x, top - 200, -100);
		else {
			const list = await page.find("button", "Show in chat");
			await page.wheel(list.x, list.y, 100);
		}
		await Bun.sleep(300);
		await page.tab.evaluate("__frames()");
		await Bun.sleep(1000);
		// Not where the keyboard is instead: showing a tab puts it on that tab a frame later, too.
		expect(await on(page, `[data-step=${how}]`)).toBe(lands);
	})());

	// A tab saved while the host could send the list must not outlive that, nor take the chat with it.
	test("a host that can't send the list has no tab for it, not even a saved one, and the chat opens", use(async (page) => {
		await requests(page);
		await page.press("button", "New tab");
		await page.find("menuitem", "Permission requests");
		await page.key("Escape");
		const { identifier } = (await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
			const { send } = WebSocket.prototype;
			WebSocket.prototype.send = function (data) {
				const { id, request } = JSON.parse(data);
				if (!request?.channelApprovals) return send.call(this, data);
				setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ok: false, error: '✖ Unrecognized key: "channelApprovals"\\n  → at request' }) })));
			};
		})()` })) as { identifier: string };
		await page.tab.send("Page.reload");
		await page.text("Answer 2");
		await page.gone("tab", "Permission requests");
		await page.rest();
		await page.press("button", "New tab");
		await page.find("menuitem", "Diff");
		await page.gone("menuitem", "Permission requests");
		expect(await page.tab.evaluate(`[...document.querySelectorAll("[role=alert]")].map((each) => each.textContent).join("")`)).toBe("");
		await page.tab.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
	}));

	test("on a narrow touch screen every filter can be reached and is as tall as a finger", use(async (page) => {
		await page.touch();
		await page.size(700, 320);
		await requests(page);
		const wrong = await page.tab.evaluate<string[]>(`(() => {
			const bar = document.querySelector("[role=radiogroup][aria-label='Permission requests']").parentElement;
			return [...bar.querySelectorAll("[role=radio]")].flatMap((each) => {
				each.scrollIntoView({ inline: "nearest" });
				const { left, right, height } = each.getBoundingClientRect();
				return height >= 44 && left >= 0 && right <= innerWidth ? [] : [each.textContent + " " + [left, right, height]];
			}).concat(document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : []);
		})()`);
		expect(wrong).toEqual([]);
	}));
});
