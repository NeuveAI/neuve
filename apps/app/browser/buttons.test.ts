// Why: how large a button is to a finger, whether two of them share a point and whether text can be
// selected are settled by the browser's layout and hit testing, which tests without one do not have.
import { expect, test } from "bun:test";
import { join } from "node:path";

import { makeCanvas } from "./canvas";
import type { Page } from "./page";
import { describeAce } from "./setup";

const HEIGHT = 800;
const FINGER = 44;

/** What is wrong with each shown button for a finger, but those in a container that asks for a mouse's sizes: too small, or a corner of it that answers for something else. */
const missed = (page: Page) =>
	page.tab.evaluate<string[]>(`(() => {
		const shown = [...document.querySelectorAll("[data-slot=button]")].filter((each) =>
			each.checkVisibility({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true }) && !each.closest("[inert], [class*='--button-touch:0px']"));
		return shown.flatMap((each) => {
			const { left, top, right, bottom, width, height } = each.getBoundingClientRect();
			if (right <= 0 || bottom <= 0 || left >= innerWidth || top >= innerHeight) return [];
			const view = each.closest("[data-slot=scroll-view]")?.getBoundingClientRect();
			if (view && (top < view.top || bottom > view.bottom)) return [];
			const name = each.ariaLabel || each.textContent.trim();
			if (width < ${FINGER} || height < ${FINGER}) return [name + " is " + Math.round(width) + "×" + Math.round(height)];
			const x = left + width / 2, y = top + height / 2, reach = ${FINGER / 2} - 1;
			return [[-reach, 0], [reach, 0], [0, -reach], [0, reach]].flatMap(([dx, dy]) => {
				const hit = document.elementFromPoint(x + dx, y + dy);
				return each.contains(hit) ? [] : [name + " is covered at " + dx + "," + dy + " by " + (hit?.closest("button,a,[data-slot]")?.ariaLabel || hit?.className || hit)];
			});
		});
	})()`);

/** Every shown button that is taller than the row it is in: a bar, a form or a file's own header. */
const outgrown = (page: Page) =>
	page.tab.evaluate<string[]>(`[...document.querySelectorAll("[data-slot=button]")].filter((each) => each.checkVisibility() && !each.closest("[inert]")).flatMap((each) => {
		const row = each.closest("header, form, .sticky")?.getBoundingClientRect(), { top, bottom } = each.getBoundingClientRect();
		return row && (top < row.top - 1 || bottom > row.bottom + 1) ? [(each.ariaLabel || each.textContent.trim()) + " is " + Math.round(bottom - top) + " in " + Math.round(row.height)] : [];
	})`);

/** Shows this person the channel as someone else's that they may not ask, with a commit made after its review. */
const guest = (page: Page) =>
	page.tab.evaluate(`(() => {
		const dispatch = WebSocket.prototype.dispatchEvent;
		WebSocket.prototype.dispatchEvent = function (event) {
			if (event.type !== "message") return dispatch.call(this, event);
			const send = (data) => dispatch.call(this, new MessageEvent("message", { data }));
			send(event.data.replaceAll('"owner":"owner"', '"owner":"ines"'));
			const { id, event: { kind, chat } = {} } = JSON.parse(event.data);
			if (kind === "live") send(JSON.stringify({ id, event: { kind: "neuve:review:new-commits", chat, entry: 9999, at: Date.now(), review: "review", branch: "fix", reviewedHead: "a".repeat(40), head: "b".repeat(40), label: "fix against main" } }));
			return true;
		};
	})()`);

const REVIEW = "Request a new review";
const REASON = "Only people who may ask this channel's agent can request a review";

describeAce("Ace's buttons", (use, ace) => {
	// The reason lives in a layer that hover, focus, a press and a tap open by different rules.
	test("a button that can't be used says why to a pointer, the keyboard and a finger, and does nothing", use(async (page) => {
		await guest(page);
		await page.press("button", "Channel other");
		await page.find("button", REVIEW);
		await page.rest();
		const sent = () => page.tab.evaluate<number>("__sent");
		await page.tab.evaluate(`(() => {
			window.__sent = 0;
			const { send } = WebSocket.prototype;
			WebSocket.prototype.send = function (data) { if (JSON.parse(data).request?.op === "ask") __sent++; return send.call(this, data); };
		})()`);
		await page.hover("button", REVIEW);
		await page.find("tooltip", REASON);
		await page.moveTo(1, 1);
		await page.gone("tooltip", REASON);
		await page.press("button", REVIEW);
		await page.moveTo(1, 1);
		await page.key("Escape");
		await page.gone("tooltip", REASON);
		await page.key("Tab", 8);
		await page.key("Tab");
		await page.focuses("button", REVIEW);
		await page.find("tooltip", REASON);
		await page.key("Escape");
		await page.gone("tooltip", REASON);
		await page.key("Space");
		await page.find("tooltip", REASON);
		await page.key("Escape");
		await page.gone("tooltip", REASON);
		await page.tap(await page.find("button", REVIEW));
		await page.find("tooltip", REASON);
		expect(await sent()).toBe(0);
	}));

	// What went wrong is what a person pastes when they ask for help.
	test("the reason an answer was refused can be selected", use(async (page) => {
		await page.press("button", "Channel long");
		await page.find("tab", "long");
		await page.rest();
		await page.press("generic", "Message");
		await page.type("push");
		ace().play([{ tool: "bash", args: { command: "git push origin main" }, id: "refused" }, { text: "Done" }]);
		await page.key("Enter");
		await page.find("button", "Deny");
		await page.tab.evaluate(`(() => {
			const { send } = WebSocket.prototype;
			WebSocket.prototype.send = function (data) {
				const { id, request } = JSON.parse(data);
				if (request?.op !== "approval-answer") return send.call(this, data);
				WebSocket.prototype.send = send;
				setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ok: false, error: "The lane is gone" }) })));
			};
		})()`);
		await page.press("button", "Deny");
		await page.text("The lane is gone");
		await page.rest();
		const { left, right, y } = await page.tab.evaluate<{ left: number; right: number; y: number }>(`(() => {
			const range = document.createRange();
			range.selectNodeContents([...document.querySelectorAll("[role=alert]")].find((each) => each.textContent === "The lane is gone"));
			const { left, right, top, bottom } = range.getBoundingClientRect();
			return { left, right, y: (top + bottom) / 2 };
		})()`);
		expect(await page.select({ x: left + 1, y }, { x: right - 1, y })).toBe("The lane is gone");
		await page.press("button", "Deny");
		await page.gone("button", "Deny");
		await page.rest();
	}));

	// These rows have a set height, and the buttons in them grow for a finger.
	test("on a touch screen the rows over a canvas, a diff and each of its files hold their buttons", use(async (page) => {
		await Bun.write(join(ace().project, "worker.ts"), "export const retries = 3;\n");
		await page.touch();
		const seen: string[] = [];
		const look = async (name: string, button: string) => {
			await page.find("button", button);
			await page.rest();
			seen.push(...(await outgrown(page)).map((each) => `${name}: ${each}`));
		};
		await page.press("button", "New tab");
		await page.press("menuitem", "Diff");
		await look("diff", "Show file tree");
		await page.press("tab", "short");
		await makeCanvas(page, ace());
		await look("canvas", "Undo");
		expect(seen).toEqual([]);
	}));

	test("on a touch screen every button takes a finger, wide and narrow", use(async (page) => {
		await guest(page);
		await page.press("button", "Channel other");
		await page.find("button", REVIEW);
		await page.touch();
		for (const width of [1280, 320]) {
			await page.size(HEIGHT, width);
			await page.rest();
			expect({ width, missed: await missed(page) }).toEqual({ width, missed: [] });
		}
	}));
});
