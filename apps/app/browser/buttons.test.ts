// Why: how large a button is to a finger, whether two of them share a point and whether text can be
// selected are settled by the browser's layout and hit testing, which tests without one do not have.
import { expect, test } from "bun:test";
import { join } from "node:path";

import { GatewayClient } from "@ace/host/gateway-client";

import type { Seed, SeedItem } from "../../../packages/channel/src/seed";
import { EDITED } from "./ace";
import { makeCanvas } from "./canvas";
import type { Page } from "./page";
import { onPlan } from "./plan";
import { describeAce } from "./setup";

const HEIGHT = 800;
const FINGER = 44;
/** The space the chat leaves over a card. */
const GAP = 12;

/** Every shown button that is taller than the row it is in: a bar, a form or a file's own header. */
const outgrown = (page: Page) =>
	page.tab.evaluate<string[]>(`[...document.querySelectorAll("[data-slot=button]")].filter((each) => each.checkVisibility() && !each.closest("[inert]")).flatMap((each) => {
		const row = each.closest("header, form, .sticky")?.getBoundingClientRect(), { top, bottom } = each.getBoundingClientRect();
		return row && (top < row.top - 1 || bottom > row.bottom + 1) ? [(each.ariaLabel || each.textContent.trim()) + " is " + Math.round(bottom - top) + " in " + Math.round(row.height)] : [];
	})`);

/** Each shown button `within` an element whose focus ring is cut off by what it is in, short of what scrolls, and the sides it loses. */
const cutRings = (page: Page, within = "body") =>
	page.tab.evaluate<string[]>(`(() => {
		const cut = [...document.querySelectorAll("${within} [data-slot=button]")].filter((each) => each.checkVisibility() && !each.disabled && !each.closest("[inert]")).flatMap((each) => {
			each.focus({ preventScroll: true, focusVisible: true });
			const name = each.ariaLabel || each.textContent.trim(), { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(each);
			if (outlineStyle !== "solid") return [name + " has no ring"];
			const reach = parseFloat(outlineWidth) + parseFloat(outlineOffset), ring = each.getBoundingClientRect();
			for (let box = each.parentElement; box; box = box.parentElement) {
				const { overflowX, overflowY, contain } = getComputedStyle(box);
				if (/auto|scroll/.test(overflowX + overflowY)) break;
				if (overflowX === "visible" && overflowY === "visible" && !/paint|content|strict/.test(contain)) continue;
				const { left, top } = box.getBoundingClientRect(), x = left + box.clientLeft, y = top + box.clientTop;
				const lost = Object.entries({ left: x - ring.left, top: y - ring.top, right: ring.right - x - box.clientWidth, bottom: ring.bottom - y - box.clientHeight }).filter(([, past]) => past + reach > 0.5);
				if (lost.length) return [name + " loses " + lost.map(([side]) => side).join(", ")];
			}
			return [];
		});
		document.activeElement.blur();
		return cut;
	})()`);

/** Leaves the chat for a page without one. */
const leave = async (page: Page) => {
	await page.press("link", "Dashboard");
	await page.wait("the chat to go", () => page.tab.evaluate<boolean>("!document.querySelector('[data-slot=scroll-view]')"));
};

/** Forgets what Ace keeps in this browser: a window as narrow as a phone closes the sidebar for the next one too. */
const forget = (page: Page) => page.tab.evaluate("localStorage.clear()");

/** Shows this person the channel as someone else's that they may not ask until `__share()`, with a commit made after its review. */
const guest = async (page: Page) => {
	await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
		const dispatch = WebSocket.prototype.dispatchEvent;
		// The channel's list of permission requests is a watch too, and passes over this.
		const shares = [];
		window.__share = () => shares.forEach((share) => share());
		WebSocket.prototype.dispatchEvent = function (event) {
			if (event.type !== "message") return dispatch.call(this, event);
			const send = (data) => dispatch.call(this, new MessageEvent("message", { data }));
			send(event.data.replaceAll('"owner":"owner"', '"owner":"ines"'));
			const { id, event: { kind, chat } = {} } = JSON.parse(event.data);
			if (kind === "live") shares.push(() => send(JSON.stringify({ id, event: { kind: "metadata", chat, shared: true, name: "other", summary: "Work", revision: 1 } })));
			if (kind === "live") send(JSON.stringify({ id, event: { kind: "neuve:review:new-commits", chat, entry: 9999, at: Date.now(), review: "review", branch: "fix", reviewedHead: "a".repeat(40), head: "b".repeat(40), label: "fix against main" } }));
			return true;
		};
	})()` });
	await page.tab.send("Page.reload");
	await page.find("button", "Channel other");
};

/** Whichever of the turn with the edited files, that card's first row, the plan's card and the row it is in needs another height than the one worked out for it. */
const misfit = (page: Page) =>
	page.tab.evaluate<string[]>(`(() => {
		const rows = [...document.querySelectorAll("[data-slot=scroll-view] [style*='content-visibility']")].filter((row) => row.textContent.includes("Edited 30 files"));
		const plan = document.querySelector("section[aria-label=Plan][style*='block-size']");
		const cards = [plan, document.querySelector("section[aria-label='Edited files'] > :first-child")].filter(Boolean);
		const natural = (each, more) => {
			const css = each.style.cssText;
			Object.assign(each.style, { blockSize: "auto", height: "auto", ...more });
			const { height } = each.getBoundingClientRect();
			each.style.cssText = css;
			return height;
		};
		const off = (each, taken) => Math.abs(taken - each.getBoundingClientRect().height) < 1 ? [] : [each.textContent.slice(0, 40) + " has " + each.getBoundingClientRect().height + " and needs " + taken];
		if (rows.length !== 1 || cards.length !== 2) return [rows.length + " turns and " + cards.length + " cards"];
		return [
			...rows.flatMap((row) => off(row, natural(row, { contain: "none", contentVisibility: "visible" }))),
			...cards.flatMap((card) => off(card, natural(card))),
			...off(plan.closest("[style*='content-visibility']"), natural(plan) + ${GAP}),
		];
	})()`);

/** Shows this person a plan's agents, an implementer for each of `parts`, the `first` with that chat, and a reviewer: Ace opens the work log behind the chat. */
const agents = async (page: Page, parts: string[], first = 2) => {
	const hash = "a".repeat(64), at = Date.now();
	const agent = { started: at, state: "done", caption: "Reading the worker's retry limits" };
	const builds = {
		builds: [{
			id: `1:${hash}`,
			chat: 1,
			plan: { id: "plan", hash, title: "Stop the retries", call: EDITED[0] },
			approved: { by: "owner", at },
			state: { kind: "started" },
			agents: [...parts.map((part, index) => ({ ...agent, chat: index ? index + 3 : first, role: "implementer", part })), { ...agent, chat: 3, role: "reviewer", by: 2 }],
		}],
		messages: [],
	};
	await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
		const dispatch = WebSocket.prototype.dispatchEvent;
		WebSocket.prototype.dispatchEvent = function (event) {
			const { id, event: { kind, chat } = {} } = event.type === "message" ? JSON.parse(event.data) : {};
			if (kind === "builds") return true;
			if (kind === "live") dispatch.call(this, new MessageEvent("message", { data: JSON.stringify({ id, event: { kind: "builds", chat, ...${JSON.stringify(builds)} } }) }));
			return dispatch.call(this, event);
		};
	})()` });
};

/** A chat that planned and its agent's, which both end with the same long answer. In another font its lines break elsewhere. */
const explained: Seed = {
	format: "ace-seed",
	version: 1,
	name: "explained",
	chats: [0, 1].map(() => ({
		model: { provider: "faux", modelId: "coder" },
		items: [
			{ author: "owner", text: "Explain", at: new Date(0).toISOString(), invoke: true },
			{
				agent: {
					kind: "pi.assistant",
					model: [{
						role: "assistant",
						content: [{ type: "text", text: "The worker retries three times, waits for the host and then gives up. ".repeat(80) }],
						api: "faux",
						provider: "faux",
						model: "coder",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "stop",
						timestamp: 1000,
					}],
				},
			} as SeedItem,
		],
	})),
};

const REVIEW = "Request a new review";
const REVIEW_ROW = "div:has(> [title^='New commit on'])";
/** The ends of the review button's words that don't fit in it. */
const cutWords = (page: Page) =>
	page.tab.evaluate<string[]>(`(() => {
		const button = document.querySelector("${REVIEW_ROW} > [data-slot=button]"), range = document.createRange();
		range.selectNodeContents(button);
		const words = range.getBoundingClientRect(), box = button.getBoundingClientRect();
		return [words.left < box.left && "start", words.right > box.right && "end"].filter(Boolean);
	})()`);
const REASON = "Only people who may ask this channel's agent can request a review";

/** Goes from the chat to the review button by keyboard, past nothing that has a tooltip. Right goes through the controls of a row that is one stop. */
const tabToReview = async (page: Page) => {
	await page.tab.evaluate(`document.querySelector("[role=tabpanel]").focus()`);
	const on = (what: string) => page.tab.evaluate<boolean>(what);
	for (let presses = 0; presses < 60 && !(await on(`document.activeElement.textContent.trim() === "${REVIEW}"`)); presses++) {
		await page.key((await on("document.activeElement.matches('[data-row]')")) ? "ArrowRight" : "Tab");
	}
	await page.focuses("button", REVIEW);
};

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
		// The page makes room for fingers before one lands on the button.
		await page.touch();
		await page.rest();
		await page.tap(await page.find("button", REVIEW));
		await page.find("tooltip", REASON);
		expect(await sent()).toBe(0);
	}));

	// The first tooltip of a page adds a stylesheet, which must not take away the row it opens from.
	test("the first Tab and the first tap after a page load show why, and the button keeps the keyboard", use(async (page) => {
		await guest(page);
		await page.press("button", "Channel other");
		for (const how of ["Tab", "tap"]) {
			await page.moveTo(1, 1);
			await page.tab.send("Page.reload");
			await page.find("button", REVIEW);
			await page.rest();
			if (how === "tap") {
				await page.touch();
				await page.rest();
				await page.tap(await page.find("button", REVIEW));
			} else await tabToReview(page);
			await page.find("tooltip", REASON);
			await page.rest();
			await page.find("tooltip", REASON);
			await page.focuses("button", REVIEW);
		}
	}));

	// The bubble is a layer that stays while the pointer or the keyboard does, whatever becomes of its words.
	test("the reason goes once the button can be used, and the button keeps the keyboard", use(async (page) => {
		await guest(page);
		await page.press("button", "Channel other");
		await page.find("button", REVIEW);
		await page.rest();
		await page.hover("button", REVIEW);
		await page.find("tooltip", REASON);
		await page.rest();
		await page.press("button", REVIEW);
		await page.focuses("button", REVIEW);
		await page.find("tooltip", REASON);
		await page.tab.evaluate(`(() => { window.__asked = document.activeElement; __share(); })()`);
		await page.wait("the button to work", () => page.tab.evaluate<boolean>("!__asked.ariaDisabled"));
		await page.rest();
		expect(await page.tab.evaluate(`[document.querySelectorAll("[role=tooltip]").length, __asked.textContent.trim(), document.activeElement === __asked]`)).toEqual([0, REVIEW, true]);
	}));

	// What went wrong is what a person pastes when they ask for help.
	test("the reason an answer was refused can be selected", use(async (page) => {
		await page.press("button", "Channel long");
		await page.find("tab", "long");
		await page.rest();
		await page.press("textbox", "Message");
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

	// A chat's rows clip what they hold, and a message's button shows only once a finger is on the message.
	test("a tap on a message shows all of its More button and hides none of a short message", use(async (page) => {
		await page.press("button", "Channel other");
		await page.touch();
		// The mouse that opened the channel would show the buttons of what it rests on; a new document has seen none.
		await page.tab.send("Page.reload");
		await page.text("Edited them");
		for (const width of [1280, 320]) {
			await page.size(2400, width);
			await page.rest();
			const messages = await page.tab.evaluate<{ id: string; x: number; y: number }[]>(`[...document.querySelectorAll("[data-message-id]")].map((each) => { const { left, top } = each.getBoundingClientRect(); return { id: each.dataset.messageId, x: left + 6, y: top + 17 }; })`);
			expect(messages).toHaveLength(7);
			for (const { id, x, y } of messages) {
				// The button goes once anything scrolls, as the check for a finger may do.
				const tap = async () => {
					await page.tap({ x, y });
					await page.wait("its More button", () => page.tab.evaluate<boolean>(`!!document.querySelector('[data-message-id="${id}"] [aria-label=More]')`));
					await page.rest();
				};
				await tap();
				expect({ width, id, missed: (await page.missed()).sort() }).toEqual({ width, id, missed: [] });
				await tap();
				expect(await page.tab.evaluate<boolean>(`(() => {
					const message = document.querySelector('[data-message-id="${id}"]'), bar = message.querySelector("[aria-label=More]").parentElement.getBoundingClientRect();
					const words = document.createTreeWalker(message, NodeFilter.SHOW_TEXT), range = document.createRange();
					for (let each; (each = words.nextNode());) {
						range.selectNodeContents(each);
						for (const { left, right, top, bottom } of range.getClientRects()) if (left < bar.right && right > bar.left && top < bar.bottom && bottom > bar.top) return true;
					}
					return false;
				})()`)).toBe(false);
				const more = await page.find("button", "More");
				await page.tap({ x: more.x, y: more.y - FINGER / 2 + 2 });
				await page.find("menuitem");
				await page.key("Escape");
				await page.gone("menuitem");
			}
		}
		await forget(page);
	}));

	// These rows have a set height or clip, and the buttons in them grow for a finger.
	test("on a touch screen the rows over a canvas, a diff and each of its files hold their buttons and the whole focus ring", use(async (page) => {
		await Bun.write(join(ace().project, "worker.ts"), "export const retries = 3;\n");
		await page.touch();
		const seen: string[] = [];
		const look = async (name: string, button: string) => {
			await page.find("button", button);
			await page.rest();
			seen.push(...[...(await outgrown(page)), ...(await cutRings(page))].map((each) => `${name}: ${each}`));
		};
		await page.press("button", "New tab");
		await page.press("menuitem", "Diff");
		await look("diff", "Files");
		await page.press("tab", "short");
		await makeCanvas(page, ace());
		await look("canvas", "Undo");
		expect(seen).toEqual([]);
	}));

	// The chat places its rows by these heights, so a card worked out for a mouse cuts off what a finger needs.
	test.each([["", false], [" while no chat shows", true]] as const)("cards are as tall as what they hold once a finger replaces the mouse%s", (_, away) => use(async (page) => {
		await onPlan(page);
		await page.press("button", "Channel other");
		await page.find("button", "Approve and implement");
		await page.size(4000);
		await page.rest();
		if (away) await leave(page);
		await page.touch();
		if (away) await page.press("link", "Channels");
		await page.find("button", "Approve and implement");
		await page.rest();
		expect(await misfit(page)).toEqual([]);
		await page.size(4000, 320);
		await page.rest();
		expect(await misfit(page)).toEqual([]);
		await forget(page);
	})());

	// The chat breaks lines and places rows by the widths of the text, which another font changes.
	test("the chat and the work log are as tall once their fonts load late as when they were there first, on screen or away from them", use(async (page) => {
		const heights = () => page.tab.evaluate<number[]>("[...document.querySelectorAll('[data-slot=scroll-view] [style*=content-visibility]')].filter((row) => row.textContent.includes('gives up')).map((row) => row.getBoundingClientRect().height)");
		const settled = async () => {
			await page.wait("the reply, in the chat and in the work log", async () => {
				await page.tab.evaluate(`document.querySelector("section[aria-label^=Implementer]").scrollIntoView({ block: "end" })`);
				return (await heights()).length === 2;
			});
			await page.rest();
			return heights();
		};
		const loaded = () => page.tab.evaluate<boolean>("[...document.fonts].some((font) => font.status === 'loaded')");
		const [url, token] = ace().url.split("#token=");
		const outside = new GatewayClient(`${url!.replace(/^http/, "ws")}ws`, token);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "explained")?.id);
		const { chats } = await outside.channel<{ chats: { id: number }[] }>(id, { op: "info" });
		outside.close();
		await agents(page, ["src/queue.ts"], chats[1]!.id);
		await page.tab.send("Page.reload");
		await page.press("button", "Channel explained");
		// One the person opens has a pane of its own.
		await page.press("button", "Close Work log");
		await page.press("button", "New tab");
		await page.press("menuitem", "Work log");
		const right = await settled();
		const held: string[] = [];
		page.tab.on("Fetch.requestPaused", ({ requestId }) => void held.push(requestId as string));
		await page.tab.send("Fetch.enable", { patterns: [{ urlPattern: "*.woff2*" }] });
		for (const away of [false, true]) {
			await page.tab.send("Page.reload", { ignoreCache: true });
			const early = await settled();
			expect(early.filter((height, index) => height === right[index])).toEqual([]);
			expect(await loaded()).toBe(false);
			if (away) await leave(page);
			for (const requestId of held.splice(0)) await page.tab.send("Fetch.continueRequest", { requestId });
			await page.wait("the fonts", loaded);
			if (away) await page.press("link", "Channels");
			expect({ away, heights: await settled() }).toEqual({ away, heights: right });
		}
		// In a phone's card what an agent is doing would shrink to a letter beside its name, so it is only read out.
		await page.size(HEIGHT, 320);
		await page.rest();
		expect(await page.tab.evaluate<string[]>(`[...document.querySelectorAll("bdi + bdi")].filter((each) => each.textContent.startsWith("Reading")).flatMap((note) => {
			const line = note.parentElement.getBoundingClientRect(), { top, width } = note.getBoundingClientRect();
			return top < line.bottom && width < 64 ? [note.previousElementSibling.textContent + "'s has " + width] : [];
		})`)).toEqual([]);
		await forget(page);
	}));

	// A person who follows an agent must see which one: the end of a name tells two implementers apart, and the date beside it is as wide as a short one.
	test("the work log says an agent's whole name in the narrowest window, also with larger text", use(async (page) => {
		const name = "Implementer · timeline/use-chat-keys.ts";
		await agents(page, ["packages/ui/src/components/timeline/use-chat-keys.ts", "packages/ui/src/components/canvas/use-chat-keys.ts"]);
		await page.tab.send("Page.reload");
		await page.press("button", "Channel long");
		await page.find("tab", "long");
		await page.rest();
		await page.press("tab", "Work log New");
		await page.find("heading", name);
		for (const text of [16, 20]) {
			await page.size(800, 320);
			await page.tab.evaluate(`document.documentElement.style.fontSize = "${text}px"`);
			await page.rest();
			// Its words end inside its box, and its box inside the header, above the chat.
			expect({ text, cut: await page.tab.evaluate<boolean>(`(() => {
				const heading = [...document.querySelectorAll("h2")].find((each) => each.textContent === "${name}"), header = heading.closest("header").getBoundingClientRect();
				const words = heading.firstElementChild.getBoundingClientRect(), box = heading.getBoundingClientRect();
				return words.right > box.right + 1 || words.bottom > header.bottom || box.right > header.right;
			})()`) }).toEqual({ text, cut: false });
		}
		await forget(page);
	}));

	// What stands beside the tabs, the pages and the channels gives up room in turn as the window narrows and the text grows.
	test("on a touch screen every control around the chat takes a finger, wide and narrow, also with larger text", use(async (page) => {
		await page.press("button", "Channel other");
		await page.press("button", "New tab");
		await page.press("menuitem", "Review");
		await page.find("tab", "Review");
		// A project on GitHub, for the most pages, with an archived channel.
		await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
			const { send, dispatchEvent } = WebSocket.prototype;
			WebSocket.prototype.send = function (data) {
				const { id, op } = JSON.parse(data);
				if (op !== "project-repo") return send.call(this, data);
				setTimeout(() => dispatchEvent.call(this, new MessageEvent("message", { data: JSON.stringify({ id, ok: true, value: "made-up/project" }) })));
			};
			WebSocket.prototype.dispatchEvent = function (event) {
				const archive = (value) => Array.isArray(value) ? value.map((each) => each?.name === "short" ? { ...each, state: "archived" } : each) : value;
				if (event.type !== "message") return dispatchEvent.call(this, event);
				const frame = JSON.parse(event.data);
				return dispatchEvent.call(this, new MessageEvent("message", { data: JSON.stringify({ ...frame, value: archive(frame.value), channels: archive(frame.channels) }) }));
			};
		})()` });
		await page.tab.send("Page.reload");
		await page.touch();
		await page.find("link", "Issues");
		await page.find("button", "Show archived channels");
		const tap = async (role: string, name: string) => page.tap(await page.find(role, name));
		for (const [width, text] of [[1280, 16], [900, 20], [430, 16], [360, 20], [320, 16], [320, 20]] as const) {
			await page.size(700, width);
			await page.tab.evaluate(`document.documentElement.style.fontSize = "${text}px"`);
			await page.rest();
			const look = async (what: string, within?: string) => {
				await page.rest();
				// A phone's pages scroll sideways, which would hide the account button until they are scrolled.
				const cut = await page.tab.evaluate<string[]>("[...document.querySelectorAll('nav, [data-group-header] .truncate')].filter((each) => each.scrollWidth > each.clientWidth).map((each) => each.textContent)");
				expect({ width, text, what, cut, missed: await page.missed(within), wide: await page.tab.evaluate("document.documentElement.scrollWidth") }).toEqual({ width, text, what, cut: [], missed: [], wide: width });
			};
			await look("a channel");
			if (width < 640) {
				for (const menu of ["New tab", "Channel access"]) {
					await tap("button", menu);
					await page.find("menu");
					await look(`${menu}'s menu`, "[role=menu]");
					await page.key("Escape");
					await page.gone("menu");
				}
				await tap("button", "Toggle channels sidebar");
				await look("the channel list", ".layout\\:left");
				// The newest channel is first, and the largest text leaves room for one row, so this one may need a scroll.
				await page.tab.evaluate("document.querySelector('[aria-label=\"Channel other\"]').scrollIntoView({ block: 'nearest' })");
				await tap("button", "Channel other");
			}
			await tap("button", "Toggle details sidebar");
			await look("the details", ".layout\\:right");
			await tap("button", "Close details sidebar");
			await tap("link", "Dashboard");
			await page.find("button", "New channel");
			await look("the Dashboard");
			await tap("link", "Channels");
			await page.find("tab", "Review");
		}
		await forget(page);
	}));

	// The narrowest chat beside the channel list is not as narrow as the one in the narrowest window, which hides that list.
	test("every button in a chat shows its whole focus ring, and on a touch screen takes a finger, wide and narrow", use(async (page) => {
		await guest(page);
		await page.press("button", "Channel other");
		await page.find("button", REVIEW);
		await page.size(HEIGHT, 700);
		await page.drag("separator", "Resize sidebar", 40, 10);
		for (const touch of [false, true]) {
			if (touch) {
				await page.touch();
				// A window as narrow as a phone closed the channel list.
				await page.size(HEIGHT);
				await page.press("button", "Toggle channels sidebar");
				await page.find("separator", "Resize sidebar");
			}
			for (const [width, within] of [[1280, "body"], [780, "[data-slot=scroll-view]"], [700, REVIEW_ROW], [320, "body"]] as const) {
				await page.size(HEIGHT, width);
				await page.rest();
				await tabToReview(page);
				expect({ touch, width, cut: await cutRings(page, within), missed: touch ? (await page.missed(within)).sort() : [] }).toEqual({ touch, width, cut: [], missed: [] });
				expect({ touch, width, words: await cutWords(page) }).toEqual({ touch, width, words: [] });
			}
		}
		await forget(page);
	}));

	// Stop response and Cancel edit show only while an agent answers or a message is edited, right beside the button that sends.
	test("a finger reaches Stop response, Cancel edit and the button beside them in the narrowest window", use(async (page) => {
		await page.press("button", "Channel short");
		ace().play([]);
		await page.press("textbox", "Message");
		await page.type("go");
		await page.press("button", "Send");
		await page.touch();
		await page.size(HEIGHT, 320);
		await page.find("button", "Stop response");
		await page.tap(await page.find("textbox", "Message"));
		await page.type("next");
		await page.find("button", "Send");
		await page.rest();
		const footer = "[class*='composer:footer']";
		expect(await page.missed(footer)).toEqual([]);
		ace().reply(null);
		await page.gone("button", "Stop response");
		await page.tap(await page.find("StaticText", " go"));
		await page.tap(await page.find("button", "More"));
		await page.tap(await page.find("menuitem", "Edit"));
		await page.find("button", "Cancel edit");
		await page.find("button", "Save edit");
		await page.rest();
		expect(await page.missed(footer)).toEqual([]);
		await page.tap(await page.find("button", "Cancel edit"));
		await page.gone("button", "Cancel edit");
		await page.rest();
		// The text would open a phone's keyboard.
		expect(await page.tab.evaluate<string>("document.activeElement.tagName")).toBe("BODY");
		// A queued message above a long draft, over a phone's keyboard.
		ace().play([]);
		await page.tap(await page.find("button", "Send"));
		await page.find("button", "Stop response");
		await page.tap(await page.find("textbox", "Message"));
		await page.type("then");
		await page.tap(await page.find("button", "Send"));
		await page.find("region", "Queued messages");
		await page.type("some words that wrap ".repeat(24));
		await page.size(360, 320);
		await page.rest();
		expect(await page.missed(footer)).toEqual([]);
		// The channel list names a channel at work differently, and the next test opens this one.
		await page.tap(await page.find("button", "Stop response"));
		await page.gone("button", "Stop response");
		await forget(page);
	}));

	// The cases above trust this check, so what it must name and what it must let pass is put before it here.
	test("the check for a finger names a small button that nothing widens, wherever it is, and no control that takes the 44px round it", use(async (page) => {
		await page.touch();
		await page.tab.evaluate(`(() => {
			const button = (name, width, height, style = "") => '<button aria-label="' + name + '" style="flex:none;width:' + width + 'px;height:' + height + 'px;' + style + '"></button>';
			const area = (name) => button(name, 36, 20, "position:relative").replace("></", '><i style="position:absolute;left:-4px;top:-12px;width:44px;height:44px"></i></');
			const row = (...held) => '<div style="display:flex;align-items:center;gap:60px;height:60px">' + held.join("") + "</div>";
			const scroller = (style, held) => '<div style="height:120px;width:400px;overflow-y:auto;position:relative;' + style + '">' + held + "</div>";
			const box = document.createElement("div");
			box.id = "made-up";
			box.style.cssText = "position:fixed;inset:0;z-index:9999;padding:40px;background:white";
			box.innerHTML = row(button("alone", 36, 20), area("alone, widened"), button("nearly", 43, 43), button("large", 44, 44))
				+ row('<div style="display:flex;align-items:center">' + button("beside", 36, 20) + button("neighbour", 60, 44) + "</div>")
				+ scroller("", button("at the edge", 36, 20, "display:block") + '<div style="height:130px"></div>' + row(button("scrolled out", 36, 20), area("scrolled out, widened")) + '<div style="height:60px"></div>')
				+ scroller("", '<div style="height:96px"></div>' + area("4px inside the edge, widened").replace("position:relative", "position:relative;display:block;margin-left:20px") + '<div style="height:60px"></div>')
				+ scroller("scroll-padding-bottom:50px", '<div style="height:60px"></div>' + row(button("under a bar", 60, 44), button("small under a bar", 36, 20)) + '<div style="height:120px"></div><div style="position:sticky;bottom:0;height:50px;background:gray"></div>');
			document.body.append(box);
		})()`);
		expect((await page.missed("#made-up")).sort()).toEqual(["alone is 36×20", "at the edge is 36×20", "beside is 36×20", "nearly is 43×43", "scrolled out is 36×20", "small under a bar is 36×20"]);
	}));
}, [explained]);
