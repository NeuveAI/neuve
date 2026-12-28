// Why: which card has the keyboard once it turns into a row, whether a step far above what the chat
// has loaded ends up on screen, and whether a finger can reach each filter are settled by a real
// page over a real channel, which tests without one do not have.
import { expect, test } from "bun:test";

import { GatewayClient } from "@ace/host/gateway-client";

import type { Page } from "./page";
import { describeAce } from "./setup";

/** More turns than a chat loads when it opens. */
const LATER = 14;

const requests = async (page: Page) => {
	await page.press("button", "New tab");
	await page.press("menuitem", "Permission requests");
	await page.find("radiogroup", "Permission requests");
};

/** What the keyboard is on, as a person reads it. */
const focused = (page: Page) => page.tab.evaluate<string>("document.activeElement.textContent");

describeAce("Permission requests", (use, ace) => {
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
		await page.press("generic", "Message");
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
			await page.press("generic", "Message");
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
		await page.tab.evaluate(`document.querySelector("li > button[aria-expanded=false]").click()`);
		await page.press("button", "Show in chat");
		await page.wait("the step on screen", () => page.tab.evaluate<boolean>(`(() => {
			const step = document.querySelector("[data-step=refused]");
			if (!step?.checkVisibility({ visibilityProperty: true })) return false;
			const { top, bottom } = step.getBoundingClientRect();
			return top >= 0 && bottom <= innerHeight;
		})()`));
		const on = (what: string) => page.tab.evaluate<boolean>(`!!document.activeElement.closest(${JSON.stringify(what)})`);
		await page.wait("the keyboard on the step", () => on("[data-step=refused]"));
		await page.key("ArrowDown");
		expect(await focused(page)).toBe("Details");
		await page.key("ArrowDown");
		expect([await on("[data-row]"), await focused(page)]).toEqual([true, expect.stringContaining("Done")]);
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
		const [url, token] = ace().url.split("#token=");
		const outside = new GatewayClient(`${url!.replace(/^http/, "ws")}ws`, token);
		try {
			const channel = await page.wait("the channel", async () => outside.channels.find(({ name }) => name === "short")?.id);
			const { chat } = await outside.channel<{ chat: number }>(channel, { op: "chat", author: "owner" });
			await outside.channel(channel, { op: "ask", chat, author: "owner", text: "Push from elsewhere", attended: true });
			await page.press("button", "Show in chat");
			await page.wait("the chat's line, chosen", () => page.tab.evaluate<boolean>(`!!document.querySelector("[aria-label=Agents] [aria-label=Neuve][aria-pressed=true]")`));
			await page.wait("its step", () => page.tab.evaluate<boolean>(`!!document.querySelector("[data-step=elsewhere]")`));
		} finally {
			outside.close();
		}
	}));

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
