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

const LIST = "[role=tabpanel]:has(section[aria-label='Permission requests'])";

const listed = (page: Page) => page.wait("the requests", () => page.tab.evaluate<boolean>(`!!document.querySelector("${LIST}")?.checkVisibility()`));

const requests = async (page: Page, menu = "New tab") => {
	await page.press("button", menu);
	await page.press("menuitem", "Permission requests");
	await listed(page);
};

/** Forgets the tabs that earlier pages left open, so that a new one opens beside the chat. */
const fresh = async (page: Page) => {
	await page.tab.evaluate(`[localStorage, sessionStorage].forEach((kept) => Object.keys(kept).filter((key) => key.startsWith("ace:channel-layout")).forEach((key) => kept.removeItem(key)))`);
	await page.tab.send("Page.reload");
};

/** Whether the list is too long for its tab and at its end. */
const atEnd = (page: Page) =>
	page.tab.evaluate<boolean>(`(() => {
		const { scrollHeight, scrollTop, clientHeight } = document.querySelector("${LIST} .overflow-y-auto");
		return scrollTop > 0 && scrollHeight - scrollTop - clientHeight < 1;
	})()`);

/** Whether the keyboard is within what this selector finds. */
const on = (page: Page, what: string) => page.tab.evaluate<boolean>(`!!document.activeElement.closest(${JSON.stringify(what)})`);

/** Waits until all of this step's line is on screen; what it opens to may be taller than the chat. */
const onScreen = (page: Page, step: string) =>
	page.wait("the step on screen", () => page.tab.evaluate<boolean>(`(() => {
		const step = document.querySelector("[data-step=${step}] > *");
		if (!step?.checkVisibility({ visibilityProperty: true })) return false;
		const { top, bottom } = step.getBoundingClientRect(), chat = step.closest("[data-scroll-stack], [data-slot=scroll-view]:not([data-scroll-stack] *)").getBoundingClientRect();
		// On the work log its agent's line lies over the top.
		const line = step.closest("[data-scroll-stack] section")?.querySelector("header").getBoundingClientRect().bottom ?? 0;
		return top >= Math.max(0, chat.top, line) && bottom <= Math.min(innerHeight, chat.bottom);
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
		const ask = (text: string) => outside.channel<{ submission: number }>(channel, { op: "ask", chat, author: "owner", text, attended: true });
		return { outside, ask, ended: ({ submission }: { submission: number }) => outside.channel(channel, { op: "wait", submission }) };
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
		await page.press("button", "Deny");
		await page.gone("button", "Deny");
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
		await listed(page);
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

		await page.press("tab", "Permission requests");
		await listed(page);
		await page.tab.evaluate(`document.querySelector("${LIST} button[title='Show in chat']").focus()`);
		await page.hold("Enter");
		await page.wait("the keyboard on the message", () => on(page, "[data-message-id]"));
		expect(await focused(page)).toContain("push");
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
			await page.find("button", "Show in work log");
			expect(await page.tab.evaluate(`document.querySelector("${LIST} li > button[title]").title`)).toBe("Show in work log");
			await page.press("button", "Show in work log");
			await page.find("heading", "Neuve");
			await onScreen(page, "elsewhere");
			await page.wait("the keyboard on the step, which still waits", () => on(page, "[data-step=elsewhere]"));
			// The step again, and the message over it, which the Work log leaves out: its chat has loaded by now.
			for (const button of ["li li button:not([aria-expanded])", "li > button[title]"]) {
				await page.press("tab", "Permission requests");
				await listed(page);
				await page.tab.evaluate(`[...document.querySelectorAll("${LIST} ${button}")].find((each) => (each.title || each.textContent) === "Show in work log").focus()`);
				await page.key("Space");
				await page.wait(`the keyboard on the step from ${button}`, () => on(page, "[data-step=elsewhere]"));
				await page.rest();
				expect(await on(page, "[data-step=elsewhere]")).toBe(true);
				await onScreen(page, "elsewhere");
			}
			// A channel that waits for an answer has another name in the list, where the next page looks for it.
			await page.press("button", "Deny");
			await page.gone("button", "Deny");
		} finally {
			outside.close();
		}
	}));

	// A chat shown again is drawn as it was left until its watch has caught up, and what was loaded into that copy goes with it.
	test("Show in work log reaches a step above what is loaded in a chat the Work log showed a moment ago", use(async (page) => {
		await page.size(800, 1280);
		await fresh(page);
		await page.press("button", "Channel short");
		await page.find("tab", "short");
		await requests(page);
		const { outside, ask, ended } = await elsewhere(page, "short");
		const push = (id: string) => ({ tool: "bash", args: { command: `git push origin ${id}` }, id });
		ace().play([push("left-early"), ...Array.from({ length: LATER + 1 }, () => ({ text: "Done" })), push("left-late"), { text: "Done" }]);
		try {
			for (const id of ["left-early", "left-late"]) {
				const pushed = await ask(`Push ${id}`);
				await page.press("button", "Deny");
				await page.gone("button", "Deny");
				await ended(pushed);
				for (let turn = 1; id === "left-early" && turn <= LATER; turn++) await ended(await ask(`Then ${turn}`));
			}
			// Read again, so that the chat has only its newest turns.
			await page.tab.send("Page.reload");
			await listed(page);
			await page.rest();
			for (const id of ["left-late", "left-early"]) {
				await row(page, `git push origin ${id}`);
				// The chat shown again catches up late, so that the step is looked for while the chat is still drawn as it was left.
				if (id === "left-early") {
					await page.tab.evaluate(`(() => {
						const dispatch = WebSocket.prototype.dispatchEvent;
						WebSocket.prototype.dispatchEvent = function (event) {
							if (event.type !== "message" || !JSON.parse(event.data).event) return dispatch.call(this, event);
							setTimeout(() => dispatch.call(this, new MessageEvent("message", { data: event.data })), 700);
							return true;
						};
					})()`);
				}
				await page.tab.evaluate(`[...document.querySelectorAll("li:has(> button[aria-expanded=true])")].find((each) => each.textContent.startsWith("git push origin ${id}")).querySelector("div:last-child > button").click()`);
				await onScreen(page, id);
				await page.wait("the keyboard on the step", () => on(page, `[data-step=${id}]`));
				if (id === "left-early") break;
				await page.press("button", "Close Work log");
				await page.gone("tab", "Work log");
			}
			await Bun.sleep(1000);
			expect(await on(page, "[data-step=left-early]")).toBe(true);
		} finally {
			outside.close();
		}
	}));

	// The chat draws no row until it has its size, and its newest rows first, so a landing asked for before then can miss.
	test("Show in work log opens it on a step late in another chat's long turn, with the keyboard on it", use(async (page) => {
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
			await listed(page);
			await page.rest();
			expect(await page.all("tab", "Work log")).toEqual([]);
			await row(page, "git push origin late");
			await page.press("button", "Show in work log");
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
		ace().play([{ tool: "bash", args: { command: "git push origin twice" }, id: "twice" }, { text: "Not sent" }]);
		await page.press("textbox", "Message");
		await page.type("push");
		await page.key("Enter");
		await page.press("button", "Deny");
		await page.gone("button", "Deny");
		// Ace opens the Work log behind the chat; one the person opens has a pane of its own.
		await page.press("button", "Close Work log");
		await page.press("button", "New tab");
		await page.press("menuitem", "Work log");
		const log = "[role=tabpanel]:has([aria-label=Agents])";
		await page.wait("the same chat in the Work log", () => page.tab.evaluate<boolean>(`document.querySelector("${log}").innerText.includes("git push origin twice")`));
		await requests(page);
		await row(page, "git push origin twice");
		await page.press("button", "Show in chat");
		await page.wait("the keyboard on the step", () => on(page, "[data-step=twice]"));
		await page.rest();
		expect(await on(page, log)).toBe(false);
		expect(await page.tab.evaluate(`document.querySelectorAll("${log} [data-step=twice] [aria-expanded=true]").length`)).toBe(0);
		// The keyboard's ring on Stop in an agent's line, at the top of the log, still shows whole.
		ace().play([]);
		await page.press("textbox", "Message");
		await page.type("again");
		await page.key("Enter");
		await page.find("button", "Stop");
		await page.focus("button", "Stop");
		expect(await page.tab.evaluate<number>(`(() => {
			const stop = document.activeElement, { outlineOffset, outlineWidth } = getComputedStyle(stop);
			const room = stop.getBoundingClientRect().top - stop.closest(".overflow-y-auto").getBoundingClientRect().top;
			return room - parseFloat(outlineOffset) - parseFloat(outlineWidth);
		})()`)).toBeGreaterThanOrEqual(0);
		ace().reply(null);
		await page.gone("button", "Stop");
	}));

	// What opens makes the list taller without a scroll, so the list still counted as at its end.
	test.each([
		["a row that was opened", "row", "empty"],
		["a card whose Details were opened", "Details", "long"],
	] as const)("%s stays where it is read when another request arrives", (_, what, channel) => use(async (page) => {
		await page.size(800, 1280);
		await fresh(page);
		await page.press("button", `Channel ${channel}`);
		await page.find("tab", channel);
		await page.rest();
		const steps = (id: string) => [{ tool: "bash", args: { command: `git push origin ${id}` }, id }, { text: "Done" }];
		ace().play(what === "row" ? ["first-row", "row", "after-row", "then-row", "last-row"].flatMap(steps) : [steps("Details")[0]!, steps("after-Details")[0]!, { text: "Done" }, { text: "Done" }, ...steps("last-Details")]);
		for (const _ of what === "row" ? [1, 2] : [1]) {
			await page.press("textbox", "Message");
			await page.type("push");
			await page.key("Enter");
			await page.find("button", "Deny");
			if (what === "Details") break;
			await page.press("button", "Deny");
			await page.gone("button", "Deny");
			await page.rest();
		}
		await requests(page);
		await page.rest();
		const list = LIST;
		const opener = (last: number) => `[...document.querySelectorAll("${list} ul ul > li")].at(-${last}).querySelector(${JSON.stringify(what === "row" ? "button" : "summary")})`;
		const top = (last: number) => page.tab.evaluate<number>(`Math.round(${opener(last)}.getBoundingClientRect().top)`);
		const press = async (last: number) => {
			await page.tab.evaluate(`${opener(last)}.click()`);
			await page.rest();
		};
		// So low that what opens reaches past the end.
		await page.size(420, 1280);
		await page.rest();
		await press(1);
		if (what === "row") {
			// Then just high enough for one open row, so that closing one of two leaves the list at its end, and the other to be read.
			const more = await page.tab.evaluate<number>(`(() => { const { scrollHeight, clientHeight } = document.querySelector("${list} .overflow-y-auto"); return scrollHeight - clientHeight; })()`);
			await press(1);
			await page.size(420 + more, 1280);
			await page.rest();
			for (const last of [2, 1, 2]) await press(last);
			expect(await page.tab.evaluate(`${opener(1)}.ariaExpanded`)).toBe("true");
		}
		const before = await top(1);
		const { outside, ask } = await elsewhere(page, channel);
		const arrives = async (id: string) => {
			await ask(`Push ${id}`);
			await page.wait("the next request", () => page.tab.evaluate<boolean>(`[...document.querySelectorAll("${list} button")].some((each) => each.textContent === "Deny") && document.querySelector("${list}").textContent.includes("git push origin ${id}")`));
			await page.rest();
		};
		const deny = async () => {
			await page.tab.evaluate(`[...document.querySelectorAll("${list} button")].find((each) => each.textContent === "Deny").click()`);
			await page.rest();
		};
		try {
			await arrives(`after-${what}`);
			expect(await top(2)).toBe(before);
			// With the keyboard elsewhere, as when another window answers, nothing but the filters' going moves the list.
			if (what === "row") await page.focus("tab", "Permission requests");
			await deny();
			if (what === "row") expect(await top(2)).toBe(before);
			// The answer takes the open Details away without a press on them, and the open row is scrolled past. Either way
			// nothing open is in view any more, so the list follows its end again.
			if (what === "row") {
				await arrives("then-row");
				await deny();
				await page.size(240, 1280);
				await page.rest();
				await page.tab.evaluate(`document.querySelector("${list} .overflow-y-auto").scrollTo(0, 1e6)`);
				await page.rest();
			} else await deny();
			await page.gone("button", "Deny");
			await arrives(`last-${what}`);
			expect(await atEnd(page)).toBe(true);
			await deny();
			// An open request renames the channel's row, where the next page looks for it.
			await page.gone("button", "Deny");
		} finally {
			outside.close();
		}
	})());

	// Such a card's Details open by themselves, as they are all it can show. Nobody opened them to read.
	test("the list follows a request this version can't read, and the one after it", use(async (page) => {
		await page.size(800, 1280);
		const { identifier } = (await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
			const dispatch = WebSocket.prototype.dispatchEvent;
			WebSocket.prototype.dispatchEvent = function (event) {
				const message = event.type === "message" ? JSON.parse(event.data) : {};
				if (message.event?.kind !== "approval-requests") return dispatch.call(this, event);
				for (const request of message.event.requests) if (JSON.stringify(request).includes("unreadable")) request.asked = { kind: "later" };
				return dispatch.call(this, new MessageEvent("message", { data: JSON.stringify(message) }));
			};
		})()` })) as { identifier: string };
		await fresh(page);
		await page.press("button", "Channel long");
		await page.find("tab", "long");
		await requests(page);
		await page.size(320, 1280);
		await page.rest();
		const push = (id: string) => ({ tool: "bash", args: { command: `git push origin ${id}` }, id });
		ace().play([push("unreadable"), push("readable"), { text: "Done" }, push("last"), { text: "Done" }, { text: "Done" }]);
		const list = LIST;
		const first = await elsewhere(page, "long");
		const next = await elsewhere(page, "long");
		try {
			await first.ask("Push one");
			await page.wait("the open Details", () => page.tab.evaluate<boolean>(`!!document.querySelector("${list} details[open]")`));
			await page.rest();
			expect(await atEnd(page)).toBe(true);
			await next.ask("Push another");
			await page.wait("the next request", () => page.tab.evaluate<boolean>(`document.querySelector("${list}").textContent.includes("git push origin readable")`));
			await page.rest();
			expect(await atEnd(page)).toBe(true);
			await page.tab.send("Page.reload");
			await page.wait("the list again", () => page.tab.evaluate<boolean>(`!!document.querySelector("${list} details[open]")`));
			await page.rest();
			expect(await atEnd(page)).toBe(true);
			// Whoever closes such Details and opens them again is reading them.
			await page.tab.evaluate(`[...document.querySelectorAll("${list} button")].findLast((each) => each.textContent === "Deny").click()`);
			await page.rest();
			await page.tab.evaluate(`document.querySelector("${list} details[open] > summary").focus()`);
			for (const open of [false, true]) {
				await page.key("Space");
				await page.rest();
				expect(await page.tab.evaluate("document.activeElement.parentElement.open")).toBe(open);
			}
			// The keyboard brought its line into view, away from the end.
			await page.tab.evaluate(`document.querySelector("${list} .overflow-y-auto").scrollTo(0, 1e6)`);
			await page.rest();
			expect(await atEnd(page)).toBe(true);
			const top = () => page.tab.evaluate<number>("Math.round(document.activeElement.getBoundingClientRect().top)");
			const before = await top();
			await next.ask("Push last");
			await page.wait("the last request", () => page.tab.evaluate<boolean>(`document.querySelector("${list}").textContent.includes("git push origin last")`));
			await page.rest();
			expect(await top()).toBe(before);
			for (const _ of [1, 2]) {
				await page.tab.evaluate(`[...document.querySelectorAll("${list} button")].find((each) => each.textContent === "Deny").click()`);
				await page.rest();
			}
			await page.gone("button", "Deny");
		} finally {
			first.outside.close();
			next.outside.close();
			await page.tab.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
		}
	}));

	// The filters go with the last request that waits, whoever answers it, and the browser shortens the list's scroll as they do.
	test("another window's answer that takes the filters away leaves what is read in place, and the keyboard in the tab", use(async (page) => {
		await page.size(800, 1280);
		await page.press("button", "Channel long");
		await page.find("tab", "long");
		await requests(page);
		await page.size(360, 1280);
		const push = (id: string) => ({ tool: "bash", args: { command: `git push origin ${id}` }, id });
		const first = await elsewhere(page, "long");
		const next = await elsewhere(page, "long");
		await use(async (other) => {
			await other.press("button", "Channel long");
			await listed(other);
			const waiting = (page: Page) => page.tab.evaluate<number>(`[...document.querySelectorAll("${LIST} button")].filter((each) => each.textContent === "Deny").length`);
			const deny = async () => {
				const before = await waiting(other);
				await other.tab.evaluate(`[...document.querySelectorAll("${LIST} button")].findLast((each) => each.textContent === "Deny").click()`);
				await other.wait("the answer", async () => await waiting(other) < before);
				await page.wait("the answer", async () => await waiting(page) < before);
				await page.rest();
			};
			ace().play([push("above"), push("opened"), { text: "Done" }, { text: "Done" }]);
			await first.ask("Push one");
			await other.wait("the first request", async () => await waiting(other) === 1);
			await next.ask("Push another");
			await other.wait("the next request", async () => await waiting(other) === 2);
			await deny();
			await page.tab.front();
			await row(page, "git push origin opened");
			await page.tab.evaluate(`document.querySelector("${LIST} [role=radio][aria-checked=true]").focus()`);
			await page.rest();
			await page.tab.evaluate(`document.querySelector("${LIST} .overflow-y-auto").scrollTo(0, 1e6)`);
			await page.rest();
			expect(await atEnd(page)).toBe(true);
			const top = () => page.tab.evaluate<number>(`Math.round([...document.querySelectorAll("li > button[aria-expanded=true]")].find((each) => each.textContent.startsWith("git push origin opened")).getBoundingClientRect().top)`);
			const before = await top();
			await deny();
			expect(await page.all("radio")).toEqual([]);
			expect({ top: await top(), on: await page.tab.evaluate<string | null>("document.activeElement.role") }).toEqual({ top: before, on: "tabpanel" });
		})().finally(() => {
			first.outside.close();
			next.outside.close();
		});
	}));

	// The landing waits for a frame, which a busy or hidden tab gives late. Whoever has moved on by then must not be pulled back.
	// A list still rolling under the button is no such move, and must not cost the landing that was just asked for.
	test.each([
		// First, as a tab opened in a narrow window stays in the chat's own pane.
		["a list still scrolling doesn't stop the chat from landing on a step", "list", true],
		["a person who presses elsewhere before the chat lands on a step keeps their place", "press", false],
		["a person who presses a key before the chat lands on a step keeps their place", "key", false],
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
		else if (how === "key") await page.key("Escape");
		else if (how === "wheel") await page.wheel(x, top - 200, -100);
		else {
			const list = await page.find("button", "Show in chat");
			await page.wheel(list.x, list.y, 100);
		}
		await Bun.sleep(300);
		const place = () => page.tab.evaluate<number>(`Math.round(document.querySelector("[role=tabpanel]:has([data-step=${how}]) [data-slot=scroll-view]").scrollTop)`);
		const before = await place();
		await page.tab.evaluate("__frames()");
		await Bun.sleep(1000);
		expect(await place()).toBe(before);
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

	test("on a narrow touch screen a finger can press everything in the tab", use(async (page) => {
		ace().play([...["finger", "thumb"].map((id) => ({ tool: "bash", args: { command: `git push origin ${id}` }, id })), { text: "Done" }]);
		await page.press("textbox", "Message");
		await page.type("push");
		await page.key("Enter");
		await page.find("button", "Deny");
		await page.touch();
		await page.size(700, 320);
		await requests(page, "Tabs");
		expect(await page.missed(LIST)).toEqual([]);
		await page.press("button", "Deny");
		await page.text("git push origin thumb");
		await page.press("button", "Allow");
		await page.find("radiogroup", "Permission requests");
		await page.rest();
		await row(page, "git push origin finger");
		await page.find("button", "Show in chat");
		expect(await page.missed(LIST)).toEqual([]);
		expect(await page.tab.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
	}));
}, [{ format: "ace-seed", version: 1, name: "empty", chats: [{ model: { provider: "faux", modelId: "coder" }, items: [{ author: "owner", text: "Start", at: "2026-01-01T00:00:00.000Z" }] }] }]);
