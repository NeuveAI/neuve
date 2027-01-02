// Why: the chat places each row at a height worked out before it is drawn, moves the keyboard by what
// is on screen and tells a screen reader what changed. Fonts, layout, focus and a live run settle
// all three, and tests without a browser have none of them.
import { expect, test } from "bun:test";

import { GatewayClient } from "@ace/host/gateway-client";

import type { Seed, SeedItem } from "../../../packages/channel/src/seed";
import { connect } from "./ace";
import { makeCanvas } from "./canvas";
import { drawAlone } from "./composers";
import type { Page } from "./page";
import { describeAce } from "./setup";

const AT = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
const say = (at: number, content: object[], end?: { stopReason: "error"; errorMessage: string }): SeedItem => ({
	agent: {
		kind: "pi.assistant",
		model: [{
			role: "assistant",
			content,
			api: "faux",
			provider: "faux",
			model: "coder",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			...end,
			timestamp: at,
		}],
	},
} as SeedItem);
/** A step's result as the host stores it: what it printed, then in the host's own words why it ended early, if it did. */
const ran = (at: number, id: string, output: string, end?: readonly [code: string, message: string], toolName = "bash"): SeedItem => ({
	agent: {
		kind: "pi.tool-result",
		data: { diagnostics: end ? [{ code: end[0], message: end[1], severity: "error" }] : [] },
		model: [{
			role: "toolResult",
			toolCallId: id,
			toolName,
			content: [output, end ? `<harness>\n[error] ${end[1]}\n</harness>` : ""].filter(Boolean).map((text) => ({ type: "text", text })),
			isError: !!end,
			timestamp: at,
		}],
	},
});

/** Runs whose recaps hold paths and whose replies hold code, tables and lists: what wraps in more than one font. */
const TURNS = [
	["Checked `packages/ui/src/components/timeline/layout.ts` and moved the row height into `packages/ui/src/lib/control-height.ts` so both agree.", "Here it is:\n\n```ts\nconst a = 1;\nconst b = 2;\n```"],
	["Read `apps/neuve-host/src/native-review-preparation-retry.ts`, then fixed `apps/app/src/conversation.tsx`.", "Run this:\n\n```bash\nbun test\n```\n\nThen look at the output."],
	["Fixed the login test and ran it again.", "### Head\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two"],
	[undefined, "> quoted\n\n`inline code at the end of a line that wraps around somewhere in the middle`"],
] as const;
const REACTIONS = ["👍", "🎉", "👀", "🚀", "❤️", "😄", "🙏", "🔥", "✅", "💯"];
const wrapped: Seed = {
	format: "ace-seed",
	version: 1,
	name: "wrapped",
	chats: [{
		model: { provider: "faux", modelId: "coder" },
		items: TURNS.flatMap(([, reply], turn): SeedItem[] => {
			const at = AT + turn * 5 * MINUTE;
			return [
				{ author: "owner", text: `Task ${turn + 1}`, at: new Date(at).toISOString(), invoke: true, ...(turn ? {} : { reactions: REACTIONS.map((emoji) => ({ from: "ines", emoji })) }) },
				say(at + 1000, [{ type: "toolCall", id: `call-${turn}`, name: "bash", arguments: { command: "bun test" } }]),
				ran(at + 95_000, `call-${turn}`, turn === 3 ? "wide ".repeat(200) : "ok\n"),
				say(at + 100_000, [{ type: "text", text: reply }]),
			];
		}),
		captions: {
			groups: { "call-2": { calls: ["call-2"], text: "Fixed the login test and checked that signing in still works" } },
			recaps: Object.fromEntries(TURNS.flatMap(([text], turn) => text ? [[`call-${turn}`, { calls: [`call-${turn}`], text }]] : [])),
		},
	}],
};

/** What a command's step and its turn say of how it ended, and the output, code and words its result is stored with. A call with no result says nothing. */
const ENDS = {
	aborted: ["Stopped", ", 1 step stopped", "ok\n", ["aborted", "Tool bash was aborted"]],
	interrupted: ["Stopped", ", 1 step stopped", "ok\n", ["interrupted", "Tool bash was interrupted and may have partially run"]],
	handoff: ["Stopped", ", 1 step stopped", "", ["handoff", "Stopped: #worker sent a message to this chat."]],
	skipped: ["Not run", "", "", ["handoff_skipped", "Not run: #worker sent a message to this chat."]],
	blocked: ["Not run", "", "", ["blocked", "Tool call blocked: This command needs a person’s permission."]],
	failed: ["Failed", ", ran 1 tool call", "ok\n", ["tool_error", "Command exited with code 1"]],
	missing: ["", "", undefined, undefined],
} as const;
const ended: Seed = {
	format: "ace-seed",
	version: 1,
	name: "ended",
	chats: [{
		model: { provider: "faux", modelId: "coder" },
		items: Object.entries(ENDS).flatMap(([code, [, , output, end]], turn): SeedItem[] => {
			const at = AT + turn * 5 * MINUTE;
			return [
				{ author: "owner", text: `Case ${code}`, at: new Date(at).toISOString(), invoke: true },
				say(at + 1000, [{ type: "toolCall", id: code, name: "bash", arguments: { command: `run ${code}` } }]),
				...(output === undefined ? [] : [ran(at + 2000, code, output, end)]),
				say(at + 3000, [{ type: "text", text: `End ${code}` }]),
			];
		}),
	}],
};

/** A chat whose last run failed, so it offers Retry. */
const refused: Seed = {
	format: "ace-seed",
	version: 1,
	name: "refused",
	chats: [{
		model: { provider: "faux", modelId: "coder" },
		items: [
			// From another channel, whose name is longer than a phone's line.
			{ author: "agent@onboarding-emails-and-first-run-experience", text: "The copy is ready", at: new Date(AT - MINUTE).toISOString(), invoke: false },
			{ author: "owner", text: "Go", at: new Date(AT).toISOString(), invoke: true },
			say(AT + 1000, [], { stopReason: "error", errorMessage: "Overloaded" }),
		],
	}],
};

/** What both the chat and the details sidebar say of how a sub-agent ended, and the code and words its result is stored with. The sidebar says stopped of a call that has no result, of which the chat says nothing. */
const HELPERS = {
	aborted: ["Stopped", "aborted", "Tool subagent was aborted"],
	interrupted: ["Stopped", "interrupted", "Tool subagent was interrupted and may have partially run"],
	failed: ["Failed", "tool_error", "Subagent chat 2 ended unanswered with faux/coder (no answer was recorded)"],
	blocked: ["Not run", "blocked", "Tool call blocked: This chat can’t start more."],
	missing: [""],
} as const;
const helped: Seed = {
	format: "ace-seed",
	version: 1,
	name: "helped",
	chats: [{
		model: { provider: "faux", modelId: "coder" },
		items: Object.entries(HELPERS).flatMap(([code, [, ...end]], turn): SeedItem[] => {
			const at = AT + turn * 5 * MINUTE;
			return [
				{ author: "owner", text: `Case ${code}`, at: new Date(at).toISOString(), invoke: true },
				say(at + 1000, [{ type: "toolCall", id: code, name: "subagent", arguments: { task: `Look into ${code}` } }]),
				...(end.length ? [ran(at + 2000, code, "", end as unknown as readonly [string, string], "subagent")] : []),
				say(at + 3000, [{ type: "text", text: `End ${code}` }]),
			];
		}),
	}],
};

/** What a plan's five agents work on. */
const PARTS = ["queue", "worker", "timer", "export", "use-chat-keys-and-edges.ts"];
/** The chat that planned, with `main` turns, its agents' own, each with more turns than a chat loads when it opens and the last with a page of messages after them, the thread they talk in, and one without messages. */
const planned = (name: string, main: number): Seed => ({
	format: "ace-seed",
	version: 1,
	name,
	chats: ["main", ...PARTS, "thread", "idle"].map((part) => ({
		model: { provider: "faux", modelId: "coder" },
		items: Array.from({ length: { main, thread: 0, idle: 0 }[part] ?? 14 }).flatMap((_, turn): SeedItem[] => {
			const at = AT + turn * 5 * MINUTE;
			return [
				{ author: "owner", text: `Go on with ${part} ${turn}`, at: new Date(at).toISOString(), invoke: true },
				say(at + 1000, [{ type: "toolCall", id: `${part}-${turn}`, name: "bash", arguments: { command: "bun test" } }, ...(turn === 12 ? ["look", "miss"].map((step) => ({ type: "toolCall", id: `${part}-${step}`, name: "read", arguments: { path: `src/${step}.ts` } })) : [])]),
				ran(at + 95_000, `${part}-${turn}`, "ok\n"),
				...(turn === 12 ? [ran(at + 96_000, `${part}-look`, "ok\n", undefined, "read"), ran(at + 97_000, `${part}-miss`, "", ["tool_error", "No such file"], "read")] : []),
				say(at + 100_000, [{ type: "text", text: `The ${part} is done with ${turn}. ${"It waits until the one before it has ended. ".repeat(6)}` }], part === "queue" && turn === 13 ? { stopReason: "error", errorMessage: "Rate limited until noon." } : undefined),
			];
		}).concat(part === PARTS[4] ? Array.from({ length: 14 }, (_, turn) => ({ author: "owner", text: `Keep going ${turn}`, at: new Date(AT + (80 + turn) * MINUTE).toISOString(), invoke: false })) : []),
		captions: { groups: { [`${part}-12`]: { calls: [`${part}-12`, `${part}-look`, `${part}-miss`], text: "Checking how the queue ends" } }, recaps: {} },
	})),
});
const team = planned("team", 1);
/** One whose planning chat has three pages before the turns it opens with. */
const longPlan = planned("long-plan", 65);
/** One whose planning chat took a step only in every fifth of its turns, the last of which wrote the plan, so that its section is short beside its agents'. */
const shortPlan: Seed = (({ chats: [main, ...agents], ...rest }) => ({
	...rest,
	chats: [{
		...main!,
		items: Array.from({ length: 31 }).flatMap((_, turn): SeedItem[] => {
			const at = AT + turn * 5 * MINUTE;
			return [
				{ author: "owner", text: `Go on ${turn}`, at: new Date(at).toISOString(), invoke: true },
				...(turn % 5 ? [] : turn < 30
					? [say(at + 1000, [{ type: "toolCall", id: `main-${30 - turn}`, name: "bash", arguments: { command: "bun test" } }]), ran(at + 2000, `main-${30 - turn}`, "ok\n")]
					: [say(at + 1000, [{ type: "toolCall", id: "main-0", name: "read", arguments: { path: "src/queue.ts" } }]), ran(at + 2000, "main-0", Array.from({ length: 80 }, (_, line) => `line ${line}\n`).join(""), undefined, "read")]),
				say(at + 3000, [{ type: "text", text: `Done with ${turn}.` }]),
			];
		}),
		captions: { groups: Object.fromEntries([0, 5, 10, 15, 20, 25, 30].map((turn) => [`main-${30 - turn}`, { calls: [`main-${30 - turn}`], text: `Looking at part ${turn}.` }])), recaps: {} },
	}, ...agents.map((agent) => agent.items.length > 60 ? { ...agent, items: agent.items.slice(0, -5) } : agent)],
}))(planned("short-plan", 1));

/**
 * Opens `team`, or the channel `name`, as a plan's build, whose export agent waits for an answer unless it is `exporting` something else, whose queue agent's last run its provider refused and whose last
 * two talk in the thread, and gives each agent's chat by its part. The page keeps what it asks the channel for.
 * With `asking`, the export agent asks to run that command, and the chats before its own answer late, and not while `__held` is set. The page can name others in `__slow`.
 * In the page, `__start` starts an agent for the log, who has done nothing yet, right above the timer agent.
 */
const openTeam = async (page: Page, ace: string, asking?: string, name = "team", exporting = "waiting") => {
	const [url, token] = ace.split("#token=");
	const outside = new GatewayClient(`${url!.replace(/^http/, "ws")}ws`, token);
	const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === name)?.id);
	const chats = (await outside.channel<{ chats: { id: number }[] }>(id, { op: "info" })).chats.map((chat) => chat.id);
	if (asking) await outside.channel(id, { op: "ask", chat: chats[4]!, author: "owner", text: asking, attended: true });
	outside.close();
	const slow = asking ? chats.slice(1, 4) : [];
	const [thread, idle] = chats.slice(-2);
	const said = Array.from({ length: 8 }, (_, turn) => ({ kind: "message", chat: thread, entry: turn + 1, at: AT + turn * MINUTE, author: `agent@${chats[5 - turn % 2]}`, to: `agent@${chats[4 + turn % 2]}`, text: `Ready for ${turn}`, invoked: false }));
	const failure = { role: "implementer", turn: "t", at: AT, reason: "retry-budget-exhausted", attempts: 3 };
	const agents = PARTS.map((part, index) => ({ chat: chats[index + 1]!, role: "implementer", part, started: AT, ...(index ? { state: part === "export" ? exporting : "done" } : { state: "failed", failure }) }));
	const builds = [{ id: "b", chat: chats[0], plan: { id: "p", hash: "h", title: "Retry", call: "main-0" }, approved: { by: "owner", at: AT }, state: { kind: "started" }, agents }];
	const messages = [{ build: "b", from: chats[1], to: chats[0], at: Date.now(), text: "Failed after 3 attempts.", kind: "agent-failure", failure, deliveries: [] }];
	await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
		window.__asked = [];
		const { send, dispatchEvent } = WebSocket.prototype;
		WebSocket.prototype.send = function (data) {
			const { op, chat } = JSON.parse(data).request ?? {};
			if (op) window.__asked.push(op + " " + chat);
			return send.call(this, data);
		};
		const late = new WeakSet();
		WebSocket.prototype.dispatchEvent = function (event) {
			const { id, event: { kind, chat, usageChanged } = {} } = event.type === "message" ? JSON.parse(event.data) : {};
			if (kind === "builds") return true;
			if (kind === "run" || usageChanged) window.__asked.push("told " + chat);
			if ((window.__slow ?? ${JSON.stringify(slow)}).includes(chat) && !late.has(event)) {
				late.add(event);
				const arrive = () => window.__held ? setTimeout(arrive, 50) : this.dispatchEvent(event);
				return setTimeout(arrive, 1500);
			}
			const tell = (event) => dispatchEvent.call(this, new MessageEvent("message", { data: JSON.stringify({ id, event }) }));
			if (kind === "live") {
				const plan = ${JSON.stringify(builds)};
				const plans = () => tell({ kind: "builds", chat, builds: structuredClone(plan), messages: ${JSON.stringify(messages)}, agentThread: ${thread} });
				plans();
				// Each watch of a chat hears of it, as from the host.
				const start = window.__start;
				window.__start = () => (start?.(), plan[0].agents.splice(2, 0, { chat: ${idle}, role: "implementer", part: "log", started: ${AT}, state: "running" }), plans());
			}
			if (kind === "live" && chat === ${thread}) ${JSON.stringify(said)}.forEach(tell);
			return dispatchEvent.call(this, event);
		};
	})()` });
	await page.tab.send("Page.reload");
	await page.press("button", `Channel ${name}`);
	await page.find("tab", "Work log New");
	await page.rest();
	return Object.fromEntries(["main", ...PARTS].map((part, index) => [part, chats[index]!]));
};

/** Unfolds the turn that ends in `End <code>` down to its steps and gives what its head said. */
const unfold = (page: Page, code: string) =>
	page.wait(`the turn ${code}`, () => page.tab.evaluate<string>(`(() => {
		const row = [...document.querySelectorAll("[data-slot=scroll-view] [style*='content-visibility']")].find((each) => each.textContent.includes("End ${code}"));
		const head = row?.querySelector("button[aria-controls$='-working']");
		const closed = head?.ariaExpanded === "false" ? [head] : [...(row?.querySelectorAll("button[aria-controls$='-tools'][aria-expanded=false]") ?? [])];
		for (const each of closed) each.click();
		return !closed.length && head?.textContent;
	})()`));

/** What a step's line tells a screen reader after its command, and whether it is marked as a failure. */
const step = (page: Page, id: string) =>
	page.wait(`the step ${id}`, () => page.tab.evaluate<[string, boolean] | false>(`(() => {
		const line = document.querySelector('[data-step="${id}"]')?.firstElementChild;
		return !!line && [(line.ariaLabel ?? line.textContent).split(", ").slice(1).join(", "), line.matches(".text-destructive")];
	})()`));

/** Every drawn row whose content does not take the height the chat gave it, and by how much. A turn's head is drawn at a height worked out too, so its words are let take their own. */
const misplaced = (page: Page) =>
	page.tab.evaluate<string[]>(`(() => {
		const rows = [...document.querySelectorAll("[data-slot=scroll-view] [style*='content-visibility']")].filter((row) => row.querySelector("[data-message-id]"));
		if (rows.length < 8) return [rows.length + " rows drawn"];
		return rows.flatMap((row) => {
			const given = row.getBoundingClientRect().height, css = row.style.cssText;
			const head = row.querySelector("button[aria-controls$='-working']"), set = head?.style.cssText;
			Object.assign(row.style, { height: "auto", contain: "none", contentVisibility: "visible" });
			if (head) Object.assign(head.style, { blockSize: "auto", minBlockSize: matchMedia("(pointer: coarse)").matches ? "44px" : "36px" });
			const taken = row.getBoundingClientRect().height;
			row.style.cssText = css;
			if (head) head.style.cssText = set;
			return Math.abs(taken - given) < 1 ? [] : [row.textContent.slice(0, 40) + ": " + given + " given, " + taken + " taken"];
		});
	})()`);

/** Whether the counts beside a group's name stay in its row, and can be read whole where it is not `narrow`. */
const counted = (page: Page, narrow: boolean) =>
	page.tab.evaluate<boolean>(`(() => {
		const words = [...document.querySelectorAll("button[aria-expanded] span")].find((each) => !each.children.length && each.textContent === "Ran 1 command");
		return !!words && (${narrow} || words.scrollWidth <= words.clientWidth) && words.getBoundingClientRect().right <= words.closest("button").getBoundingClientRect().right;
	})()`);

/** Forgets what Ace keeps in this browser: a window as narrow as a phone closes the sidebar for the next one too. */
const forget = (page: Page) => page.tab.evaluate("localStorage.clear()");

/** The name of what the keyboard is on. */
const at = (page: Page) => page.tab.evaluate<string>(`document.activeElement.ariaLabel || document.activeElement.textContent.trim().slice(0, 40)`);

/** Whether the keyboard is on a message, a card or something on one. */
const inRow = (page: Page) => page.tab.evaluate<boolean>("!!document.activeElement.closest('[data-row]')");

/** Presses Tab, back with `shift`, until the keyboard is in what `where` matches, or 40 times. */
const tabTo = async (page: Page, where: string, shift = false) => {
	for (let presses = 0; presses < 40 && !(await page.tab.evaluate<boolean>(`!!document.activeElement.closest(${JSON.stringify(where)})`)); presses++) await page.key("Tab", shift ? 8 : 0);
};
const CHAT = "[data-slot=scroll-view]", BOX = "[aria-label=Message]";

/** Whether the caret is in the message box, where WebKit gives it the keys that scroll. */
const caretInBox = (page: Page) => page.tab.evaluate<boolean>(`document.querySelector("${BOX}").contains(getSelection().anchorNode)`);

/** Collects each line the page tells a screen reader from here on, and each it already holds when it is drawn. */
const listen = (page: Page) =>
	page.tab.evaluate(`(() => {
		window.__told = [];
		new MutationObserver((records) => {
			for (const { target, addedNodes } of records) {
				for (const node of addedNodes)
					if (node.nodeType === 1) for (const line of node.querySelectorAll("[aria-live=polite].sr-only > *")) __told.push(line.textContent);
				if ((target.nodeType === 1 ? target : target.parentElement)?.closest("[aria-live=polite].sr-only"))
					__told.push(...(addedNodes.length ? [...addedNodes].map((node) => node.textContent) : target.nodeType === 3 ? [target.data] : []));
			}
		}).observe(document.body, { subtree: true, childList: true, characterData: true });
	})()`);
const told = (page: Page) => page.tab.evaluate<string[]>("__told");

/** The task each message with buttons asks for, or all it says. */
const buttonsOn = (page: Page) =>
	page.tab.evaluate<string[]>(`[...document.querySelectorAll("[data-message-toolbar]")].map((bar) => { const { textContent } = bar.closest("[data-message-id]"); return textContent.match(/ Task \\d/)?.[0] ?? textContent; })`);

/** Each card whose pill is cut short or whose state has no room, that runs past its edge, whose button touches its top or the head's or the footer's words, whose footer breaks a word, or that needs another height than the one counted for it. */
const misdrawn = (page: Page) =>
	page.tab.evaluate<string[]>(`[...document.querySelectorAll("[data-card]")].flatMap((each) => {
		const { card, counted } = each.dataset;
		const wrong = [...each.querySelectorAll("[data-slot=state-pill]")].filter((state) => {
			const words = document.createRange();
			words.selectNodeContents(state);
			return words.getBoundingClientRect().right > state.getBoundingClientRect().right - parseFloat(getComputedStyle(state).paddingRight);
		}).map((state) => card + ", cuts " + state.textContent);
		for (const count of each.querySelectorAll("span"))
			if (/^\\d+ units? need/.test(count.textContent) && count.scrollWidth > count.clientWidth) wrong.push(card + ", cuts " + count.textContent);
		for (const state of each.querySelectorAll("header bdi.font-medium"))
			if (state.scrollWidth > state.clientWidth && state.clientWidth < 48) wrong.push(card + ", leaves no room for " + state.textContent);
		const section = each.querySelector("section");
		if (section.scrollWidth > section.clientWidth) wrong.push(card + ", runs past its edge");
		const edge = section.getBoundingClientRect(), said = [...each.querySelectorAll("footer > p, header bdi")];
		for (const nodes = document.createNodeIterator(each.querySelector("footer > p") ?? new Text(), NodeFilter.SHOW_TEXT); nodes.nextNode();) {
			const { data } = nodes.referenceNode, word = document.createRange();
			for (const { 0: letters, index } of data.matchAll(/(?<!\\S)[\\p{L}’]+(?!\\S)/gu)) {
				word.setStart(nodes.referenceNode, index);
				word.setEnd(nodes.referenceNode, index + letters.length);
				if (word.getClientRects().length > 1) wrong.push(card + ", breaks " + letters);
			}
		}
		for (const button of each.querySelectorAll("footer :is(a, button), header :is(a, button):not([aria-expanded])")) {
			const { left, right, top, bottom } = button.getBoundingClientRect();
			if (left < edge.left + 8 || right > edge.right - 8) wrong.push(card + ", pushes out " + button.textContent);
			if (top < edge.top + 4) wrong.push(card + ", crowds its top edge with " + button.textContent);
			for (const words of said.map((part) => part.getBoundingClientRect()))
				if (words.top < bottom && words.bottom > top && words.right > left && words.left < right) wrong.push(card + ", puts its words under " + button.textContent);
		}
		if (counted === undefined) return wrong;
		for (const part of each.querySelectorAll("section, footer, p")) part.style.blockSize = "auto";
		const { height } = each.getBoundingClientRect();
		return Math.abs(height - counted) < 1 ? wrong : [...wrong, card + ", needs " + height + " and has " + counted];
	})`);

/** Whether the message box was drawn since this was last asked: React hands its elements new props each time it draws them. */
const redrawn = (page: Page) =>
	page.tab.evaluate<boolean>(`(() => {
		const bar = document.querySelector("[aria-label='Composer options']"), before = globalThis.drawn;
		globalThis.drawn = bar[Object.keys(bar).find((key) => key.startsWith("__reactProps"))];
		return drawn !== before;
	})()`);

describeAce("Ace's chat", (use, ace) => {
	const open = async (page: Page, channel: string, text: string) => {
		await page.press("button", `Channel ${channel}`);
		await page.text(text);
		await page.rest();
	};

	const send = async (page: Page, text: string) => {
		await page.press("textbox", "Message");
		await page.type(text);
		await page.press("button", "Send");
	};
	/** Streams `word` until the chat shows it live, which it does from a reply's second commit on. */
	const stream = (page: Page, word: string) =>
		page.wait(`the reply "${word}"`, async () => {
			ace().reply(`${word} `);
			await Bun.sleep(200);
			return page.tab.evaluate<boolean>(`document.body.textContent.includes("${word} ${word}")`);
		});

	test("each row is as tall as what it holds, at a desk's and a phone's width, for a mouse and a finger", use(async (page) => {
		await open(page, "wrapped", "quoted");
		await page.tab.evaluate(`[...document.querySelectorAll("button[aria-expanded=false]")].find((each) => each.textContent.includes("Fixed the login test")).click()`);
		await page.text("Ran 1 command");
		await page.rest();
		const wrong: string[] = [];
		const look = async (width: number, name: string) => {
			await page.size(4000, width);
			await page.rest();
			wrong.push(...(await misplaced(page)).map((row) => `${name} ${width}: ${row}`));
			if (!(await counted(page, width < 1280))) wrong.push(`${name} ${width}: a group's counts are cut off`);
		};
		for (const width of [1280, 375, 320]) await look(width, "mouse");
		await page.touch();
		for (const width of [1280, 320]) await look(width, "finger");
		await forget(page);
		expect(wrong).toEqual([]);
	}));

	// An empty stop shows no keyboard and says nothing, and a new channel is the first chat a person meets.
	test("a chat without messages is no Tab stop, and its first message makes it one from both sides", use(async (page) => {
		await page.press("button", "Channel blank");
		await page.wait("the chat", () => page.tab.evaluate<boolean>(`!!document.querySelector("${CHAT}")`));
		await page.press("textbox", "Message");
		for (let presses = 0; presses < 10 && !(await page.tab.evaluate<boolean>("document.activeElement.matches('[role=tab]')")); presses++) {
			await page.key("Tab", 8);
			expect(await page.tab.evaluate<number>("document.activeElement.offsetWidth")).toBeGreaterThan(0);
		}
		expect(await at(page)).toBe("blank");

		ace().play([{ text: "First answer" }]);
		await tabTo(page, BOX);
		await page.type("Hello");
		await page.key("Enter");
		await page.wait("the answer", () => page.tab.evaluate<boolean>(`document.querySelector("${CHAT}").textContent.includes("First answer")`));
		await page.rest();
		await tabTo(page, CHAT, true);
		expect(await at(page)).toStartWith("Neuve, ");
		await page.press("tab", "blank");
		await tabTo(page, CHAT);
		expect(await at(page)).toStartWith("Neuve, ");
		ace().play([]);
	}));

	test("the chat is one Tab stop, and arrows reach each message and everything on it", use(async (page) => {
		await open(page, "wrapped", "quoted");
		await page.press("textbox", "Message");
		await page.key("Tab", 8);
		for (let presses = 0; presses < 40 && !(await page.tab.evaluate<boolean>("!!document.activeElement.closest('[data-row]')")); presses++) await page.key("Tab", 8);
		expect(await at(page)).toStartWith("Neuve, ");
		await page.find("toolbar", "Message actions");
		await page.key("ArrowUp");
		expect(await at(page)).toStartWith("Worked for");
		await page.key("ArrowUp");
		expect(await at(page)).toStartWith("owner, ");
		expect((await page.all("toolbar", "Message actions")).length).toBe(1);
		await page.key("ArrowRight");
		expect(await at(page)).toBe("Add reaction");
		await page.key("ArrowRight");
		await page.key("ArrowLeft");
		await page.key("ArrowLeft");
		expect(await at(page)).toStartWith("owner, ");
		await page.tab.evaluate("void (window.__from = document.activeElement)");
		for (const close of ["Escape", "Cancel"] as const) {
			for (let presses = 0; presses < 10 && (await at(page)) !== "More"; presses++) await page.key("ArrowRight");
			await page.key("Space");
			await page.find("menuitem", "Delete");
			await page.key("End");
			await page.key("Space");
			await page.find("button", "Delete message");
			await page.rest();
			if (close === "Cancel") await page.focus("button", close);
			await page.key(close === "Cancel" ? "Space" : close);
			await page.gone("dialog");
			await page.rest();
			expect([close, await page.tab.evaluate<boolean>("document.activeElement === __from")]).toEqual([close, true]);
			expect(await buttonsOn(page)).toEqual([" Task 4"]);
		}
		const before = await page.tab.evaluate<string>("document.activeElement.textContent");
		await page.key("Tab");
		expect(await page.tab.evaluate<boolean>("!!document.activeElement.closest('[data-row]')")).toBe(false);
		await page.key("Tab", 8);
		expect(await page.tab.evaluate<string>("document.activeElement.textContent")).toBe(before);
		// The pointer takes the buttons back from the keyboard with its first move.
		await page.hover("StaticText", " Task 3");
		await page.wait("the buttons where the pointer is", () => page.tab.evaluate<boolean>(`document.querySelector("[data-message-toolbar]")?.parentElement.textContent.includes("Task 3") ?? false`));
		// Safari puts the keyboard on what scrolls sideways only where a tab index allows it.
		for (const [key, name] of [["ArrowDown", "Worked for"], ["Space", "Worked for"], ["ArrowDown", "Ran 1 command"], ["Space", "Ran 1 command"], ["ArrowDown", "bash bun test"], ["Space", "bash bun test"], ["ArrowDown", "wide wide"]] as const) {
			await page.key(key);
			await page.rest();
			expect(await at(page)).toStartWith(name);
		}
		expect(await page.tab.evaluate<string | null>("document.activeElement.getAttribute('tabindex')")).toBe("-1");
		expect(await caretInBox(page)).toBe(false);
		// The chat is entered where the keyboard last was, a control as well as a message.
		await page.press("textbox", "Message");
		await tabTo(page, CHAT, true);
		expect([await at(page), await caretInBox(page)]).toEqual([expect.stringMatching(/^wide wide/), false]);
		await page.key("ArrowDown");
		expect(await at(page)).toStartWith("Neuve, ");
	}));

	test("the chat takes the caret from the message box, and the draft keeps its place and the words selected in it", use(async (page) => {
		await open(page, "wrapped", "quoted");
		let draft = "one two three four five";
		const select = (start: number, end: number) => page.tab.evaluate(`(() => {
			const texts = document.createTreeWalker(document.querySelector("${BOX}"), NodeFilter.SHOW_TEXT);
			while (!texts.nextNode().data.includes("${draft}"));
			const first = texts.currentNode.data.indexOf("${draft}");
			getSelection().setBaseAndExtent(texts.currentNode, first + ${start}, texts.currentNode, first + ${end});
		})()`);
		await page.press("textbox", "Message");
		await page.type(draft);
		await page.rest();
		// The caret after the first word, then a word selected, from each side.
		for (const [from, start, end] of [["below", 3, 3], ["below", 5, 8], ["above", 3, 3], ["above", 5, 6]] as const) {
			await page.press("textbox", "Message");
			await select(start, end);
			// Within 300 ms of a press on it, the message box takes a caret at its start for the person's own.
			await page.rest();
			if (from === "above") await page.press("tab", "wrapped");
			expect([from, await caretInBox(page)]).toEqual([from, true]);
			await tabTo(page, CHAT, from === "below");
			expect([from, await caretInBox(page)]).toEqual([from, false]);
			for (const key of ["ArrowUp", "ArrowUp", "ArrowDown"] as const) await page.key(key);
			await tabTo(page, BOX);
			await page.rest();
			await page.type("X");
			draft = `${draft.slice(0, start)}X${draft.slice(end)}`;
			expect([from, await page.tab.evaluate<string>(`document.querySelector("${BOX}").textContent`)]).toEqual([from, expect.stringMatching(new RegExp(`\\b${draft}$`))]);
		}
		// A press on a message's edge puts no caret of its own there.
		await page.press("textbox", "Message");
		await page.rest();
		const edge = await page.tab.evaluate<{ x: number; y: number }>(`(() => {
			const { right, top, height } = [...document.querySelectorAll("[data-row]")].at(-1).getBoundingClientRect();
			return { x: right - 4, y: top + height / 2 };
		})()`);
		await page.pressAt(edge.x, edge.y);
		expect([await inRow(page), await caretInBox(page)]).toEqual([true, false]);
		await page.press("textbox", "Message");
		await select(0, draft.length);
		await page.rest();
		await page.key("Backspace");
		await page.wait("the draft gone", () => page.tab.evaluate<boolean>(`!document.querySelector("${BOX}").textContent.includes("X")`));
	}));

	test.each(["mouse", "finger"])("a message pressed after a row that folds, or after an arrow key, shows its buttons and keeps them, by %s", (pointer) => use(async (page) => {
		await page.size(2400);
		await open(page, "wrapped", "quoted");
		if (pointer === "finger") {
			// Chrome reports its resting mouse again after a tap, so the page starts over without one.
			await page.touch();
			await page.tab.send("Page.reload");
			await page.rest();
			await page.tap(await page.find("button", "Channel wrapped"));
			await page.text("quoted");
			await page.rest();
		}
		const press = async (found: { x: number; y: number }) => {
			await (pointer === "finger" ? page.tap(found) : page.pressAt(found.x, found.y));
			// Longer than the buttons wait before they go.
			await Bun.sleep(300);
			await page.rest();
		};
		const fold = () => page.tab.evaluate<{ x: number; y: number }>(`(() => {
			const { x, y, width, height } = document.querySelector("button[aria-controls$='-working']").getBoundingClientRect();
			return { x: x + width / 2, y: y + height / 2 };
		})()`);
		// On the message, then in the empty space beside it.
		for (const beside of [0, 200]) {
			await press(await fold());
			const { x, y } = await page.find("StaticText", " Task 2");
			await press({ x: x + beside, y });
			expect([beside, await buttonsOn(page)]).toEqual([beside, [" Task 2"]]);
		}
		await page.focus("button", "More");
		await page.key("ArrowLeft");
		// The first press also takes the keyboard off "More"; the second has only the press to go by.
		for (const task of [" Task 3", " Task 4"]) {
			await press(await page.find("StaticText", task));
			expect(await buttonsOn(page)).toEqual([task]);
		}
		await forget(page);
	})());

	test("the ring round Neuve's picture while it works is drawn whole", use(async (page) => {
		ace().play([]);
		await page.press("textbox", "Message");
		await page.type("Go");
		await page.press("button", "Send");
		const cut = () => page.tab.evaluate<string[] | undefined>(`(() => {
			const picture = document.querySelector("[data-ring]"), out = [];
			if (!picture) return;
			const ring = picture.getBoundingClientRect(), reach = -parseFloat(getComputedStyle(picture, "::after").top);
			for (let each = picture.parentElement; each; each = each.parentElement) {
				const { contain, contentVisibility, overflow } = getComputedStyle(each), { top, right, bottom, left } = each.getBoundingClientRect();
				if (contentVisibility === "visible" && overflow === "visible" && !/paint|content|strict/.test(contain)) continue;
				if (ring.top - reach < top || ring.left - reach < left || ring.right + reach > right || ring.bottom + reach > bottom) out.push(each.className || each.style.cssText);
			}
			return out;
		})()`);
		for (const width of [1280, 320]) {
			await page.size(800, width);
			await page.rest();
			expect(await page.wait("the ring", cut)).toEqual([]);
		}
		ace().reply(null);
		// A window as narrow as a phone closes the sidebar for the next page too.
		await page.tab.evaluate("localStorage.clear()");
	}));

	test("each card in each state is as tall as counted and shows its state, its footer's words and its buttons, at a phone's width and at the widest", use(async (page) => {
		for (const pointer of ["mouse", "finger"]) {
			if (pointer === "finger") await page.touch();
			await drawAlone(page, "cards.tsx");
			await page.wait("the cards", () => page.tab.evaluate<boolean>("!!document.querySelector('[data-card]')"));
			// A question's last part has the most buttons.
			await page.tab.evaluate("for (const last of document.querySelectorAll('[role=tab]:last-child')) last.click()");
			await page.rest();
			expect([pointer, ...(await misdrawn(page))]).toEqual([pointer]);
			// The page's own size, as the browser's setting also reaches every tab behind this one.
			await page.tab.evaluate("void (document.documentElement.style.fontSize = '20px')");
			expect([`${pointer}, larger text`, ...(await misdrawn(page))]).toEqual([`${pointer}, larger text`]);
		}
	}));

	test("a screen reader is told once of each finished reply, question and permission request", use(async (page) => {
		await listen(page);
		await open(page, "wrapped", "quoted");
		await open(page, "short", "Answer 2");
		expect(await told(page)).toEqual([]);
		ace().play([]);
		await send(page, "go");
		await stream(page, "first");
		expect(await told(page)).toEqual([]);
		ace().reply(null);
		await page.wait("the end of the run", async () => (await told(page)).length > 0);
		const args = { questions: [{ header: "Scope", question: "Which part?", options: [{ label: "One", description: "" }, { label: "Two", description: "" }], multiple: false }] };
		ace().play([{ tool: "question", id: "ask", args }]);
		await send(page, "again");
		await page.find("button", "Submit answer");
		await open(page, "wrapped", "quoted");
		await page.press("button", "Channel short");
		// On a phone held sideways its keyboard leaves room for the message box alone, which the answer being typed needs.
		const field = "[aria-label='Custom answer for Scope']";
		await page.touch();
		await page.rest();
		await page.tap(await page.find("textbox", "Custom answer for Scope"));
		await page.focuses("textbox", "Custom answer for Scope");
		await page.size(220, 844);
		await page.wait("the window to be that short", () => page.tab.evaluate<boolean>("innerHeight === 220"));
		await page.rest();
		await page.type("Both");
		await page.rest();
		expect(await page.tab.evaluate<number>(`(({ x, top, bottom }) => Array.from({ length: bottom - top }, (_, y) => document.elementFromPoint(x + 20, top + y)).filter((each) => each?.matches("${field}")).length)(document.querySelector("${field}").getBoundingClientRect())`)).toBeGreaterThan(20);
		// A drag up on the card goes to its end, and one down on the message box then shows that end whole.
		for (const [y, yDistance] of [[80, -300], [80, -300], [170, 300]]) await page.tab.send("Input.synthesizeScrollGesture", { x: 400, y, yDistance, speed: 1000, gestureSourceType: "touch" });
		await page.rest();
		await page.tap(await page.find("button", "Submit answer"));
		await page.gone("button", "Submit answer");
		await page.size(800);
		await stream(page, "second");
		ace().reply(null);
		await page.wait("the end of the second run", async () => (await told(page)).length > 3);
		await page.rest();
		ace().play([{ tool: "question", id: "pass", args: { questions: [...args.questions, { ...args.questions[0]!, header: "Order" }] } }, { tool: "bash", id: "push", args: { command: "git push origin main" } }]);
		await send(page, "push");
		await page.find("button", "Skip");
		await page.tab.evaluate(`(() => {
			const { send } = WebSocket.prototype;
			WebSocket.prototype.send = function (data) {
				const { request } = JSON.parse(data);
				if (request?.call) globalThis.answered = request;
				return send.call(this, data);
			};
		})()`);
		// Held on Next, Enter goes to the last question and submits nothing.
		await page.press("radio", "One");
		await page.press("button", "Next");
		await page.press("radio", "One");
		await page.press("button", "Previous");
		await page.focus("button", "Next");
		await page.hold("Enter");
		await page.focuses("button", "Submit answers");
		await page.press("button", "Skip");
		await page.press("button", "Deny");
		expect(await page.tab.evaluate<object>("answered")).toEqual({ op: "skip", chat: 1, call: "pass", author: "owner" });
		await page.gone("button", "Deny");
		await stream(page, "third");
		await page.press("button", "Stop response");
		await page.wait("the end of the third run", async () => (await told(page)).length > 6);
		await page.rest();
		expect(await told(page)).toEqual(["Neuve replied", "Neuve needs your input", "Neuve needs your input", "Neuve replied", "Neuve needs your input", "Neuve needs permission: Command", "Neuve stopped"]);
	}));

	test("on a short screen nothing moves under a press that answers a card or sends, though it moves the keyboard", use(async (page) => {
		await page.tab.evaluate(`(() => {
			globalThis.messageTop = () => [...document.querySelectorAll("[aria-label=Message]")].find((each) => each.checkVisibility()).getBoundingClientRect().top;
			addEventListener("click", () => globalThis.clicked = messageTop(), true);
		})()`);
		/** Brings a button into view and notes where the message box is, as a press can move it before the page hears of the press. */
		const shown = async (name: string) => {
			await page.rest();
			await page.wait(`${name} in view`, () => page.tab.evaluate<boolean>(`(() => {
				const button = [...document.querySelectorAll("button")].find((each) => each.checkVisibility() && (each.ariaLabel ?? each.textContent) === "${name}");
				button.scrollIntoView({ block: "nearest" });
				const { x, y, width, height } = button.getBoundingClientRect();
				return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
			})()`));
			await page.tab.evaluate("void (globalThis.before = messageTop(), globalThis.clicked = undefined)");
			return page.find("button", name);
		};
		/** How far the message box had moved when the press became a click. */
		const moved = () => page.wait("a click", () => page.tab.evaluate<number[]>("clicked !== undefined && [clicked - before]"));
		const args = { questions: [{ header: "Scope", question: "Which part?", options: [{ label: "One", description: "" }, { label: "Two", description: "" }], multiple: false }] };
		await open(page, "other", "Answer 2");
		ace().play([{ tool: "question", id: "first", args }, { tool: "bash", id: "command", args: { command: "git push origin main" } }, { tool: "question", id: "second", args }]);
		await send(page, "go");
		await page.find("button", "Skip");
		await page.type("next");
		await page.size(220, 844);
		// An answer at the card's end is still under the pointer when the button is let go.
		const { x, y } = await page.wait("an answer at the card's end", () => page.tab.evaluate<{ x: number; y: number }>(`(() => {
			const label = [...document.querySelectorAll("label")].find((each) => each.checkVisibility() && each.textContent === "Two");
			const area = label.closest("[data-slot=request-card]").closest(".overflow-y-auto");
			area.scrollTop += label.getBoundingClientRect().bottom - area.getBoundingClientRect().bottom;
			area.parentElement.scrollTop = 0;
			const { x, width, bottom } = label.getBoundingClientRect(), at = { x: x + width / 2, y: bottom - 6 };
			return label.contains(document.elementFromPoint(at.x, at.y)) && at;
		})()`));
		const chosen = () => page.tab.evaluate<string>(`document.querySelector("[data-slot=request-card] input:checked")?.closest("label").textContent ?? ""`);
		expect(await chosen()).toBe("");
		const mouse = (type: string) => page.tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
		await mouse("mousePressed");
		await page.rest();
		await mouse("mouseReleased");
		await page.wait("the answer", async () => (await chosen()) === "Two");
		await page.press("textbox", "Message");
		await page.size(320, 360);
		const skip = await shown("Skip");
		await page.focuses("textbox", "Message");
		await page.pressAt(skip.x, skip.y);
		expect(await moved()).toEqual([0]);
		await page.find("button", "Deny");
		await page.press("textbox", "Message");
		await page.touch();
		await page.size(331, 667);
		// A person sees what they are about to send, and can take it out again, while a card waits.
		await page.tab.evaluate(`(() => {
			const clipboardData = new DataTransfer();
			clipboardData.items.add(new File(["x"], "note.txt", { type: "text/plain" }));
			document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
		})()`);
		await page.find("button", "Remove note.txt");
		await page.tap(await shown("Remove note.txt"));
		expect(await moved()).toEqual([0]);
		await page.gone("button", "Remove note.txt");
		const deny = await shown("Deny");
		await page.focuses("textbox", "Message");
		await page.tap(deny);
		expect(await moved()).toEqual([0]);
		await page.gone("button", "Deny");
		await page.find("button", "Submit answer");
		await page.size(400, 360);
		await page.focus("textbox", "Custom answer for Scope");
		await page.type("Both");
		const button = await shown("Send");
		await page.focuses("textbox", "Custom answer for Scope");
		await page.tap(button);
		expect(await moved()).toEqual([0]);
		await page.wait("an empty message box", () => page.tab.evaluate<boolean>("![...document.querySelectorAll('[aria-label=Message]')].some((each) => each.textContent.includes('next'))"));
		await page.size(800);
		await page.press("button", "Stop response");
		await page.gone("button", "Submit answer");
		// A window as narrow as a phone closes the sidebar for the next one too.
		await page.tab.evaluate("localStorage.clear()");
	}));

	test("a reply that ended while the person was in another chat is not told when they come back", use(async (page) => {
		await page.size(4000);
		await open(page, "ended", "End missing");
		await listen(page);
		ace().play([]);
		await send(page, "leave");
		await stream(page, "away");
		await open(page, "wrapped", "quoted");
		ace().reply(null);
		await open(page, "ended", "End missing");
		await page.gone("button", "Stop response");
		await page.rest();
		expect(await told(page)).toEqual([]);
	}));

	test("the first plan's agents open a thread behind the chat, and what a person asks there is answered there alone", use(async (page) => {
		await page.press("button", "Channel planned");
		await page.wait("the chat", () => page.tab.evaluate<boolean>(`!!document.querySelector("${CHAT}")`));
		await page.press("button", "Mode: Neuve");
		await page.press("menuitemradio", "Plan");
		ace().play([{ tool: "plan_write", id: "plan", args: { text: "# Stop the retries\n\nStop at the first answer.\n" } }]);
		await send(page, "Plan it");
		await page.find("button", "Approve and implement");
		ace().play([{ text: "On it" }, { text: "Only the docs are left" }, { text: "" }]);
		// The card moves up as its turn ends and folds.
		await page.rest();
		await page.press("button", "Approve and implement");
		await page.find("tab", "Agent thread New");
		await page.find("tab", "Work log New");
		const shown = () => page.tab.evaluate<string>(`[...document.querySelectorAll("${CHAT}")].find((each) => !each.closest("[inert]")).textContent`);
		expect(await shown()).toContain("Plan it");
		await page.find("image", "done");

		await page.press("tab", "Agent thread New");
		await page.wait("the brief under the New line", async () => /New.*Neuveto Implementer/.test(await shown()));
		await page.press("textbox", "Message");
		await page.type("@impl");
		await page.wait("the implementer in the list", () => page.tab.evaluate<boolean>("!!document.querySelector('[role=option][aria-selected=true]')?.textContent.startsWith('Implementer')"));
		await page.key("Enter");
		await page.type("what is left?");
		await page.key("Enter");
		const answered = await page.wait("the answer", async () => (await shown()).match(/what is left\?.*Implementerto owner.*Only the docs are left/)?.[0]);
		expect(answered.match(/what is left/g)).toHaveLength(1);
		await page.press("tab", "planned");
		await page.rest();
		expect(await shown()).not.toMatch(/what is left|Only the docs/);

		// An answer that came while the person was away is marked on the tab and by the New line alone.
		const working = () => page.tab.evaluate<boolean>("!!document.querySelector('[aria-label=\"Channel planned\"] svg')");
		await page.press("tab", "Agent thread");
		ace().play([]);
		await page.press("textbox", "Message");
		await page.type("@impl");
		await page.key("Enter");
		await page.type("and after that?");
		await page.key("Enter");
		await page.press("button", "Channel blank");
		await page.wait("the implementer to start", working);
		ace().reply("The release notes");
		ace().reply(null);
		await page.wait("the implementer to finish", async () => !(await working()));
		await page.press("button", "Channel planned");
		await page.wait("the answer under the New line", async () => /New.*The release notes/.test(await shown()));
		expect(await page.all("region", "While you were away")).toEqual([]);
		await page.press("tab", "planned");

		// A tab the person closed stays closed until they open it again.
		await page.press("tab", "Agent thread");
		await page.press("button", "Close Agent thread");
		await page.tab.send("Page.reload");
		await page.find("tab", "Work log New");
		await page.rest();
		expect(await page.all("tab", "Agent thread")).toEqual([]);
		await page.press("tab", "planned");
		await page.press("button", "New tab");
		await page.press("menuitem", "Agent thread");
		await page.wait("the thread", async () => (await shown()).includes("Only the docs are left"));
		ace().play([]);
		await forget(page);
	}));

	test("whom an agent's message is to and its time stay beside a long name in the narrowest window, and read whole where there is room", use(async (page) => {
		await openTeam(page, ace().url);
		await page.press("tab", "Agent thread New");
		await page.text("Ready for 7");
		for (const width of [1280, 320]) {
			await page.size(2400, width);
			await page.rest();
			expect(await misplaced(page)).toEqual([]);
			expect(await page.tab.evaluate<string[]>(`[...document.querySelectorAll("${CHAT} [data-message-lane]")].filter((lane) => lane.checkVisibility({ visibilityProperty: true })).flatMap((lane) => {
				const to = [...lane.querySelectorAll("bdi")].find((each) => each.textContent.startsWith("to "));
				if (!to) return [lane.textContent + ": no one"];
				const box = to.parentElement.getBoundingClientRect(), said = lane.querySelector("[data-message-id]").getBoundingClientRect();
				const whole = to.scrollWidth <= to.clientWidth || (${width} < 1280 && to.clientWidth >= 40 && to.title === to.textContent);
				return !whole || to.parentElement.lastElementChild.getBoundingClientRect().right > box.right + 1 || box.bottom > said.top + 1 ? [to.textContent] : [];
			})`)).toEqual([]);
		}
		await page.size(800);
		await forget(page);
	}));

	// Why: a person opens the log to answer. What it asks is at the end of a chat longer than the window, and what
	// loads above it later must not take it away again.
	test("Open work log shows a waiting agent's line and its request, and stays there while the rest loads", use(async (page) => {
		ace().play([{ tool: "bash", args: { command: "git push origin export" }, id: "push" }, { text: "Done" }]);
		const of = await openTeam(page, ace().url, "Push it");
		for (const width of [1280, 320]) {
			await page.size(800);
			await page.press("tab", "team");
			await page.rest();
			await page.size(800, width);
			await page.tab.send("Page.reload");
			await page.find("button", "Open work log");
			// Of each frame painted with the request in it: how far the line is from the log's top, and the request from its line
			// and from the log's end. An observer made in a frame gives where things are once that frame's layout is settled.
			await page.tab.evaluate(`(() => {
				window.__painted = [];
				const look = () => {
					const log = document.querySelector("[data-scroll-stack]"), section = log?.querySelector('section[aria-label="Implementer · export"]'), card = section?.querySelector("[data-slot=request-card]");
					if (card) {
						const observer = new IntersectionObserver((entries) => {
							observer.disconnect();
							const [box, line, asked] = [log, section.querySelector("header"), card].map((each) => entries.find(({ target }) => target === each).boundingClientRect);
							window.__painted.push([line.top - box.top, asked.top - line.bottom, box.bottom - asked.bottom].map(Math.round).join());
						});
						for (const each of [log, section.querySelector("header"), card]) observer.observe(each);
					}
					requestAnimationFrame(look);
				};
				requestAnimationFrame(look);
			})()`);
			await page.press("button", "Open work log");
			await page.wait("the request", () => page.tab.evaluate<number>("window.__painted.length"));
			await Bun.sleep(4000);
			const painted = await page.tab.evaluate<string[]>("[...new Set(window.__painted)]");
			const [line, above, below] = painted[0]!.split(",").map(Number);
			expect([painted.length, line, above! >= 0, below! >= 0]).toEqual([1, 0, true, true]);
			expect(await page.tab.evaluate("document.activeElement.parentElement.ariaLabel")).toBe("Implementer · export");
			// The one before it was near while its own was loading, and came in after.
			expect(await page.tab.evaluate<string[]>("window.__asked")).toContain(`watch ${of.timer}`);
		}
		await page.press("button", "Deny");
		await page.size(800);
		await forget(page);
	}));

	// Why: the agent above loaded first and pushed the one asked for out of reach while it held nothing yet, so its chat was never read and its step never found.
	test("Show in work log lands on its step though the agent above it grows by more than the view before that step has loaded", use(async (page) => {
		const of = await openTeam(page, ace().url, undefined, "long-plan");
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "long-plan")?.id);
		ace().play([{ tool: "bash", args: { command: "git push origin export" }, id: "far" }, { text: "Done" }]);
		await outside.channel(id, { op: "ask", chat: of.export!, author: "owner", text: "Push it", attended: true });
		await page.find("button", "Deny");
		ace().play([{ text: Array.from({ length: 100 }, (_, part) => `- Part ${part}`).join("\n") }]);
		const { submission } = await outside.channel<{ submission: number }>(id, { op: "ask", chat: of.timer!, author: "owner", text: "Sum up", attended: true });
		await outside.channel(id, { op: "wait", submission });
		await page.press("button", "New tab");
		await page.press("menuitem", "Permission requests");
		await page.find("button", "Show in work log");
		await page.tab.evaluate(`void (window.__slow = [${of.export}], window.__held = true)`);
		await page.press("button", "Show in work log");
		const section = (part: string) => `document.querySelector('section[aria-label="Implementer · ${part}"]')`;
		await page.wait("the agent above", () => page.tab.evaluate<boolean>(`${section("timer")}?.offsetHeight > 2 * document.querySelector("[data-scroll-stack]").clientHeight + 300`));
		await page.rest();
		expect(await page.tab.evaluate<boolean>(`!!${section("export")}.querySelector("[data-placeholder]")`)).toBe(true);
		await page.tab.evaluate("void (window.__held = false)");
		await page.wait("the keyboard on the step", () => page.tab.evaluate<boolean>("!!document.activeElement.closest('[data-step=far]')"));
		await page.rest();
		expect(await page.tab.evaluate<boolean>(`((step, log, line) => step.top >= line.bottom && step.bottom <= log.bottom)(...[document.activeElement, document.querySelector("[data-scroll-stack]"), ${section("export")}.querySelector("header")].map((each) => each.getBoundingClientRect()))`)).toBe(true);
		await outside.channel(id, { op: "stop", chat: of.export!, author: "owner" });
		outside.close();
		await forget(page);
	}));

	// A section above the reader grows from one line to many turns as it loads, and only a real page scrolls.
	test("the Work log lands on an agent far down, loads what comes near, and moves nothing the person reads", use(async (page) => {
		const of = await openTeam(page, ace().url);
		const watched = () => page.tab.evaluate<string[]>("window.__asked").then((asked) => PARTS.filter((part) => asked.includes(`watch ${of[part]}`)));
		// The chat asks for the agent that waits. The log is behind it and watches none.
		expect(await watched()).toEqual(["export"]);
		await page.press("button", "Open work log");
		const name = (part: string) => `Implementer · ${part}`;
		/** How far a section's heading is below the top of the log, and how tall the section is. */
		const place = (part: string) => page.tab.evaluate<[number, number]>(`(() => {
			const section = document.querySelector('section[aria-label="${name(part)}"]'), { height } = section.getBoundingClientRect();
			return [section.firstElementChild.getBoundingClientRect().top - section.closest("[data-scroll-stack]").getBoundingClientRect().top, height];
		})()`);
		const end = () => page.tab.evaluate<number>(`document.querySelector('section[aria-label="${name("export")}"]').getBoundingClientRect().bottom - document.querySelector("[data-scroll-stack]").getBoundingClientRect().bottom`);
		await page.wait("the export agent's work", async () => (await place("export"))[1] > 1000);
		await page.rest();
		expect([Math.round((await place("export"))[0]), Math.round(await end())]).toEqual([0, 0]);
		expect(await page.tab.evaluate("document.activeElement.parentElement.ariaLabel")).toBe(name("export"));
		// Those on the way there were not.
		expect(await watched()).not.toContain("worker");

		// Tab goes to a row on screen, at most bringing the rest of it in, and not to the section's first or last.
		const top = () => page.tab.evaluate<number>("document.querySelector('[data-scroll-stack]').scrollTop");
		const from = await top();
		await tabTo(page, "[data-row]");
		expect([await inRow(page), Math.abs((await top()) - from) < 200]).toEqual([true, true]);

		const { x, y } = await page.tab.evaluate<{ x: number; y: number }>(`(() => { const { left, top, width, height } = document.querySelector("[data-scroll-stack]").getBoundingClientRect(); return { x: left + width / 2, y: top + height / 2 }; })()`);
		/** Turns the wheel, waits for what loads, and gives how far off the row the person was reading then is. */
		const read = async (by: number) => {
			const from = await page.tab.evaluate<number>(`(() => {
				const log = document.querySelector("[data-scroll-stack]"), box = log.getBoundingClientRect();
				window.__row = [...log.querySelectorAll("[data-row]")].find((row) => row.getBoundingClientRect().top > box.top + ${by < 0 ? 60 : 400});
				window.__at = log.scrollTop;
				return window.__row.getBoundingClientRect().top;
			})()`);
			const text = await page.tab.evaluate<string>("window.__row.textContent");
			await page.wheel(x, y, by);
			await page.rest();
			const now = await page.tab.evaluate<number | null>(`[...document.querySelectorAll("[data-scroll-stack] [data-row]")].find((row) => row.textContent === ${JSON.stringify(text)})?.getBoundingClientRect().top ?? null`);
			return now === null ? "gone" : Math.round(now - from + by);
		};
		const moved: (number | string)[] = [];
		// What two sections load comes at once, so the one above grows in the frame the one being read does.
		await page.tab.evaluate("__host.hold = true");
		for (let turns = 0; turns < 40 && !(await watched()).includes("worker"); turns++) moved.push(await read(-300));
		expect(await watched()).toContain("worker");
		// The agent asked for has loaded back to its start.
		expect(await page.tab.evaluate<string[]>(`window.__asked.filter((each) => each === "history ${of.export}")`)).toHaveLength(1);
		const tall = (await place("export"))[1];
		for (let turns = 0; turns < 10; turns++) moved.push(await read(-300));
		expect(moved.filter((off) => typeof off === "string" || Math.abs(off) > 1)).toEqual([]);
		await page.tab.evaluate("__host.hold = false");
		// As tall as it was near the view.
		expect((await place("export"))[1]).toBe(tall);
		/** What a section says, brought to its end. */
		const says = (label: string) => page.tab.evaluate<string>(`((section) => (section.scrollIntoView({ block: "end" }), section.innerText))(document.querySelector('section[aria-label="${label}"]'))`);
		// How a run ended is one row in its agent's own section, after its work, with the reason that nothing else tells.
		const queue = await page.wait("how the queue agent's run ended", async () => /Failed after 3 attempts\s+Rate limited until noon\.\s*$/.test(await says(name("queue"))) && says(name("queue")));
		expect([queue.match(/Rate limited/g)?.length, /is done with 13/.test(queue), /Go on with/.test(queue)]).toEqual([1, true, false]);
		// That it failed is red on its line too. A group with a failed step has its mark, and says so to a screen reader. What names a row stands out from what the agent wrote.
		expect(await page.tab.evaluate(`(() => {
			const section = document.querySelector('section[aria-label="${name("queue")}"]'), find = (selector, words) => [...section.querySelectorAll(selector)].findLast((each) => each.textContent.includes(words));
			const group = find("button[aria-controls$=-tools]", "Checking how the queue ends"), weight = (each) => getComputedStyle(each).fontWeight;
			const red = getComputedStyle(find("[data-row]", "Failed after 3 attempts").querySelector("svg")).color;
			return {
				line: getComputedStyle(find("header bdi", "Failed after 3 attempts")).color === red,
				mark: [...group.querySelectorAll("svg")].filter((icon) => getComputedStyle(icon).color === red).length,
				told: group.textContent.match(/1 step failed/g)?.length,
				weights: [group, find(".content", "Failed after 3 attempts"), find(".content", "Rate limited"), find(".content", "is done with 13")].map(weight),
			};
		})()`)).toEqual({ line: true, mark: 1, told: 1, weights: ["500", "500", "400", "400"] });
		// Messages alone fill the last agent's newest page, so the one before it loads without being asked for.
		await page.wait("the last agent's work", async () => /is done with 13/.test(await says(name(PARTS[4]!))));
		// Neuve's has its steps, and not what it or the person wrote, which the Chat tab shows.
		const neuve = await page.wait("Neuve's steps", async () => /Ran 1 command/.test(await says("Neuve")) && says("Neuve"));
		expect(/Go on with|is done with/.test(neuve)).toBe(false);
		await forget(page);
	}));

	// Why: a person who scrolls up fast comes to an agent's work before it has loaded, still reading what is under it.
	test("work that loads above what the person reads in the Work log moves none of it, though most of the view was still empty", use(async (page) => {
		ace().play([{ tool: "bash", args: { command: "git push origin export" }, id: "push" }, { text: "Done" }]);
		await openTeam(page, ace().url, "Push it");
		await page.press("button", "Open work log");
		await page.find("button", "Deny");
		await page.rest();
		await page.tab.evaluate(`window.__held = true; window.__section = (part) => document.querySelector('section[aria-label="Implementer · ' + part + '"]')`);
		const [x, y, top, height] = await page.tab.evaluate<[number, number, number, number]>(`(({ left, top, width, height }) => [left + width / 2, top + height / 2, top, height])(document.querySelector("[data-scroll-stack]").getBoundingClientRect())`);
		const tall = (part: string) => page.tab.evaluate<number>(`__section("${part}").offsetHeight`);
		/** Scrolls up until an agent's line is this far below the log's top. Its own work loads back to its start on the way. */
		const bring = async (part: string, to: number) => {
			const at = () => page.tab.evaluate<number>(`Math.round(__section("${part}").getBoundingClientRect().top - ${top})`);
			for (let turns = 0; turns < 2; turns++) {
				await page.wheel(x, y, (await at()) - to);
				await page.rest();
			}
			expect(await at()).toBe(to);
		};
		/** Where an agent's line is in each frame painted until what is waited for. An observer made in a frame gives where things are once that frame's layout is settled. */
		const painted = async (part: string, what: string, until: () => Promise<boolean>) => {
			await page.tab.evaluate(`(() => {
				const seen = window.__painted = new Set();
				const look = () => {
					const observer = new IntersectionObserver(([{ boundingClientRect }]) => {
						observer.disconnect();
						seen.add(Math.round(boundingClientRect.top - ${top}));
					});
					observer.observe(__section("${part}"));
					if (seen === window.__painted) requestAnimationFrame(look);
				};
				requestAnimationFrame(look);
			})()`);
			await page.wait(what, until);
			await page.rest();
			return page.tab.evaluate<number[]>("[...window.__painted]");
		};

		const low = Math.round(height * 0.7), high = Math.round(height * 0.3);
		await bring("export", low);
		const empty = await tall("timer");
		expect(empty).toBeGreaterThan(height);
		await page.tab.evaluate("window.__held = false");
		expect(await painted("export", "the work above", async () => (await tall("timer")) !== empty)).toEqual([low]);

		// Scrolled on until an agent's empty place is all there is in view, what was read is right below it and stays there.
		await page.tab.evaluate("window.__held = true");
		const below = Math.round(height) + 20;
		await bring("timer", below);
		expect(await tall("worker")).toBe(empty);
		await page.tab.evaluate("window.__held = false");
		expect(await painted("timer", "the work above that", async () => (await tall("worker")) !== empty)).toEqual([below]);

		await bring("timer", high);
		// An agent that starts has a place as tall as the log until its chat has come, and then a line alone.
		await page.tab.evaluate("__start()");
		expect(await painted("timer", "the new agent's line", () => page.tab.evaluate<boolean>(`document.querySelector('section[aria-label="Implementer · log"]')?.offsetHeight < 100`))).toEqual([high]);
		await page.press("button", "Deny");
		await forget(page);
	}));

	// Why: an agent can write one message for minutes, and a person goes elsewhere and comes back meanwhile. What it wrote before is stored only once it ends.
	test("the Work log shows all an agent has written so far after its tab was behind or its section out of view", use(async (page) => {
		const of = await openTeam(page, ace().url);
		await page.press("tab", "Work log New");
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "team")?.id);
		ace().play([{ tool: "bash", args: { command: "true" }, id: "again" }]);
		await outside.channel(id, { op: "ask", chat: of.queue!, author: "owner", text: "Go on", attended: true });
		outside.close();
		const section = `document.querySelector('section[aria-label="Implementer · queue"]')`;
		const go = (part: string) => page.tab.evaluate(`document.querySelector('section[aria-label="Implementer · ${part}"]').scrollIntoView({ block: "end" })`);
		/** Waits for the newest part, and gives each part its section shows. */
		const shown = (part: string) =>
			page.wait(part, async () => {
				await go("queue");
				const parts = await page.tab.evaluate<string[]>(`${section}.textContent.match(/Part \\d/g) ?? []`);
				return parts.includes(part) && parts;
			});
		await page.wait("the agent to write", async () => {
			ace().reply("It starts. ");
			await go("queue");
			return page.tab.evaluate<boolean>(`${section}.textContent.includes("It starts.")`);
		});
		ace().reply("\n\nPart 1\n\n");
		await shown("Part 1");
		await page.press("tab", "team");
		ace().reply("Part 2\n\n");
		await page.rest();
		await page.press("tab", "Work log");
		ace().reply("Part 3\n\n");
		expect(await shown("Part 3")).toEqual(["Part 1", "Part 2", "Part 3"]);
		await go(PARTS[4]!);
		await page.rest();
		ace().reply("Part 4\n\n");
		await page.rest();
		ace().reply("Part 5\n\n");
		await page.rest();
		await go("queue");
		await page.rest();
		ace().reply("Part 6\n\n");
		expect(await shown("Part 6")).toEqual(["Part 1", "Part 2", "Part 3", "Part 4", "Part 5", "Part 6"]);
		ace().reply(null);
		await page.rest();
		expect(await shown("Part 6")).toHaveLength(6);
		await forget(page);
	}));

	// Why: Ace once counted the agents' messages as work too, so a channel it kept from then has seen more than there is now.
	test("a new agent marks the Work log's tab also in a channel that had seen more work than it holds", use(async (page) => {
		await openTeam(page, ace().url);
		await page.press("tab", "Work log New");
		await page.press("tab", "team");
		await page.find("tab", "Work log");
		await page.rest();
		expect(await page.tab.evaluate<number>(`Object.keys(localStorage).filter((key) => {
			const kept = localStorage.getItem(key);
			if (!/"work":6\\b/.test(kept)) return false;
			localStorage.setItem(key, kept.replace(/"work":6\\b/, '"work":40'));
			return true;
		}).length`)).toBe(1);
		// As in a window opened later, which has no copy of its own.
		await page.tab.evaluate("sessionStorage.clear()");
		await page.tab.send("Page.reload");
		await page.find("tab", "Work log");
		await page.rest();
		await page.tab.evaluate("window.__start()");
		await page.find("tab", "Work log New");
		await forget(page);
	}));

	/** How often the page asked for older turns of a chat, and where the log is. */
	const loaded = (page: Page, chat?: number) =>
		page.tab.evaluate<[pages: number, top: number]>(`[window.__asked.filter((each) => each === "history ${chat}").length, document.querySelector("[data-scroll-stack]").scrollTop]`);

	// Why: the first row of a long chat asks for the page before it. Were it still in view then, the log would load all of them and replace what is read each time.
	test("the Work log opens in a long planning chat at the steps it has, and loads one page before them", use(async (page) => {
		const of = await openTeam(page, ace().url, undefined, "long-plan");
		await page.press("tab", "Work log New");
		await page.wait("the page before", async () => (await loaded(page, of.main))[1] > 0);
		await page.rest();
		expect((await loaded(page, of.main))[0]).toBe(1);
		expect(await page.tab.evaluate<boolean>(`((log, first) => first.getBoundingClientRect().bottom > log.getBoundingClientRect().top + 100)(document.querySelector("[data-scroll-stack]"), document.querySelector("[data-scroll-stack] section"))`)).toBe(true);
		await forget(page);
	}));

	// Why: below a short first section a long chat's first row is in view from the start, and its older turns would push that section away or replace the rows in view.
	test("the Work log loads older turns of an agent below its first section only once the person scrolls to it", use(async (page) => {
		const of = await openTeam(page, ace().url);
		await page.press("tab", "Work log New");
		await page.find("heading", "Implementer · queue");
		await page.rest();
		expect(await loaded(page, of.queue)).toEqual([0, 0]);
		const row = `[...document.querySelectorAll('section[aria-label="Implementer · queue"] [style*="content-visibility"]')].find((each) => each.getBoundingClientRect().top > 250)`;
		const { x, y } = await page.tab.evaluate<{ x: number; y: number }>(`(({ left, top, width, height }) => ({ x: left + width / 2, y: top + height / 2 }))(document.querySelector("[data-scroll-stack]").getBoundingClientRect())`);
		await page.tab.evaluate(`window.__row = ${row}`);
		const top = () => page.tab.evaluate<number>("window.__row.isConnected && window.__row.getBoundingClientRect().top");
		const from = await top();
		await page.wheel(x, y, 40);
		await page.wait("the older turns", async () => (await loaded(page, of.queue))[1] > 100);
		await page.rest();
		expect([(await loaded(page, of.queue))[0], await top()]).toEqual([1, from - 40]);
		await forget(page);
	}));

	// Why: an agent still loading was passed over, so the one above was still taken for what is read. As that one wrote, it pushed the agent the person had gone to out of view.
	test.each([[800, 1280], [420, 320]])("an agent scrolled down to before it has loaded stays in view as the one above it writes, and loads its older turns, %d by %d", (height, width) => use(async (page) => {
		const of = await openTeam(page, ace().url, undefined, "long-plan");
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "long-plan")?.id);
		await page.tab.evaluate(`void (window.__slow = [${of.timer}], window.__held = true)`);
		await page.press("tab", "Work log New");
		await page.size(height, width);
		await page.rest();
		const log = `document.querySelector("[data-scroll-stack]")`, section = (part: string) => `document.querySelector('section[aria-label="Implementer · ${part}"]')`;
		const loading = (part: string) => page.tab.evaluate<boolean>(`!!${section(part)}.querySelector("[data-placeholder]")`);
		/** How far an agent's section, or its line, which stays in view, is below the log's top. */
		const top = (part: string, line = "") => page.tab.evaluate<number>(`${section(part)}${line && ".querySelector('header')"}.getBoundingClientRect().top - ${log}.getBoundingClientRect().top`);
		expect([await loading("worker"), await loading("timer")]).toEqual([true, true]);
		// As the scrollbar does, in one move.
		await page.tab.evaluate(`void ${log}.scrollBy(0, ${await top("timer")} + 10)`);
		await page.wait("the agent above", async () => !await loading("worker"));
		await page.rest();
		const tall = () => page.tab.evaluate<number>(`${section("worker")}.offsetHeight`);
		const before = await tall();
		ace().play([{ text: Array.from({ length: 20 }, (_, part) => `- Part ${part}`).join("\n") }]);
		const { submission } = await outside.channel<{ submission: number }>(id, { op: "ask", chat: of.worker!, author: "owner", text: "Sum up", attended: true });
		await outside.channel(id, { op: "wait", submission });
		await page.wait("the words above", async () => await tall() > before + 300);
		await page.rest();
		expect([await loading("timer"), Math.round(await top("timer"))]).toEqual([true, -10]);
		await page.tab.evaluate("void (window.__held = false)");
		await page.wait("the agent itself", async () => !await loading("timer"));
		await page.rest();
		expect([await top("timer", "line"), (await loaded(page, of.timer))[0]]).toEqual([0, 1]);
		outside.close();
		await forget(page);
	})());

	// Why: a section that is short beside its neighbours never takes up most of the view, and its older steps are shown nowhere else in the log.
	test("every step of a planning chat that is short beside its agents can be reached by scrolling up the Work log", use(async (page) => {
		await openTeam(page, ace().url, undefined, "short-plan");
		await page.press("button", "Open work log");
		await page.rest();
		const { x, y } = await page.tab.evaluate<{ x: number; y: number }>(`(({ left, top, width, height }) => ({ x: left + width / 2, y: top + height / 2 }))(document.querySelector("[data-scroll-stack]").getBoundingClientRect())`);
		let parts: string[] = [];
		for (let turns = 0; turns < 10 && parts.length < 7; turns++) {
			await page.wheel(x, y, -3000);
			await page.rest();
			parts = await page.tab.evaluate<string[]>(`document.querySelector("[data-scroll-stack] section").textContent.match(/part \\d+/g) ?? []`);
		}
		expect(parts).toEqual([0, 5, 10, 15, 20, 25, 30].map((turn) => `part ${turn}`));
		await forget(page);
	}));

	// Why: each section knows only its own rows. Where one ends the keyboard would fall to the page, and the next Tab would throw the log to its top.
	test("the keyboard reads on from one section of the Work log into the next, and Tab goes on from there", use(async (page) => {
		await openTeam(page, ace().url);
		await page.press("tab", "Work log New");
		await page.rest();
		const log = `document.querySelector("[data-scroll-stack]")`;
		const scrolled = () => page.tab.evaluate<number>(`${log}.scrollTop`);
		await tabTo(page, `section[aria-label=Neuve] ${CHAT}`);
		await page.key("PageDown");
		await page.rest();
		expect(await page.tab.evaluate<boolean>(`document.activeElement === ${log}`)).toBe(true);
		let top = await scrolled();
		await page.key("PageDown");
		await page.rest();
		expect(await scrolled()).toBeGreaterThan(top + 300);

		top = await scrolled();
		await page.key("Tab");
		await page.rest();
		expect(await scrolled()).toBe(top);
		await tabTo(page, `${CHAT} [data-row]`);
		await page.rest();
		const row = await page.tab.evaluate<{ x: number; y: number; height: number }>(`(window.__row = document.activeElement, (({ x, y, height }) => ({ x: x + 40, y, height }))(__row.getBoundingClientRect()))`);
		// Already in view, it was brought up by no more than what was cut off.
		expect(Math.abs((await scrolled()) - top)).toBeLessThan(row.height);

		const onRow = () => page.tab.evaluate<boolean>("document.activeElement === __row");
		await page.tab.evaluate(`${log}.scrollBy(0, __row.getBoundingClientRect().bottom - ${log}.getBoundingClientRect().bottom - 30)`);
		await page.rest();
		await page.key("ArrowDown");
		await page.rest();
		expect(await onRow()).toBe(true);
		await page.key("ArrowDown");
		await page.rest();
		expect(await onRow()).toBe(false);

		// Once it is out of the log, no section takes it back.
		await page.tab.evaluate(`(document.activeElement.blur(), ${log}.scrollBy(0, 30))`);
		await page.rest();
		expect(await page.tab.evaluate<boolean>(`document.activeElement === ${log}`)).toBe(false);
		await forget(page);
	}));

	// Why: the log keeps what fills most of the view in place, and what a person opens in a shorter section went out from under the pointer.
	test("what a person opens in the Work log stays where they pressed it, also in a section that fills less of the view than another", use(async (page) => {
		await openTeam(page, ace().url, undefined, "short-plan");
		await page.press("tab", "Work log New");
		await page.rest();
		const { x, y } = await page.tab.evaluate<{ x: number; y: number }>(`(({ left, top, width, height }) => ({ x: left + width / 2, y: top + height / 2 }))(document.querySelector("[data-scroll-stack]").getBoundingClientRect())`);
		await page.wheel(x, y, 600);
		await page.rest();
		const group = () =>
			page.tab.evaluate<[open: string, top: number, left: number]>(`((group) => [group.ariaExpanded, group.getBoundingClientRect().top, group.getBoundingClientRect().left])(document.querySelector("section[aria-label=Neuve] ${CHAT} button[aria-expanded]"))`);
		await page.wait("the top of the log", async () => {
			await page.wheel(x, y, -3000);
			await page.rest();
			return page.tab.evaluate<boolean>(`document.querySelector("[data-scroll-stack]").scrollTop === 0 && document.querySelector("section[aria-label=Neuve]").textContent.includes("part 0")`);
		});
		const [, top, left] = await group();
		await page.pressAt(left + 40, top + 10);
		await page.rest();
		expect(await group()).toEqual(["true", top, left]);
		for (const open of ["false", "true"]) {
			await page.key("Space");
			await page.rest();
			expect(await group()).toEqual([open, top, left]);
		}

		// The rest of an output is opened by a button that goes as it does so.
		const newest = `document.querySelector("section[aria-label=Neuve] [data-step=main-0]")`, more = "Show full output for read queue.ts";
		await page.tab.evaluate(`[...document.querySelectorAll("section[aria-label=Neuve] ${CHAT} button[aria-expanded]")].at(-1).click()`);
		await page.rest();
		await page.tab.evaluate(`${newest}.querySelector("[aria-expanded]").click()`);
		await page.find("button", more);
		await page.tab.evaluate(`((log, button) => log.scrollBy(0, button.getBoundingClientRect().top - log.getBoundingClientRect().top - 120))(document.querySelector("[data-scroll-stack]"), ${newest}.querySelector("[aria-label='${more}']"))`);
		await page.rest();
		const step = () => page.tab.evaluate<[top: number, tall: boolean]>(`(({ top, height }) => [top, height > 1000])(${newest}.getBoundingClientRect())`);
		const [from] = await step();
		await page.press("button", more);
		await page.gone("button", more);
		await page.rest();
		expect(await step()).toEqual([from, true]);
		await forget(page);
	}));

	// Why: a request's card goes as it is answered, and with it in place the log jumped to other agents.
	test("an answer to a request in the Work log leaves the log where it is", use(async (page) => {
		const of = await openTeam(page, ace().url);
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "team")?.id);
		await page.press("tab", "Work log New");
		const log = `document.querySelector("[data-scroll-stack]")`, section = `document.querySelector('section[aria-label="Implementer · export"]')`;
		const scrolled = () => page.tab.evaluate<number>(`${log}.scrollTop`);
		const question = { tool: "question", args: { questions: [{ header: "Way", question: "Which way?", options: [{ label: "One", description: "" }, { label: "Two", description: "" }], multiple: false }] } };
		const command = { tool: "bash", args: { command: "git push origin export" } };
		const answers = [["Deny", command], ["Deny", command, "Space"], ["Allow", command], ["Submit answer", question]] as const;
		// In the lower of the two views the card is most of what shows.
		for (const [height, width] of [[800, 1280], [420, 320]] as const) {
			await page.size(height, width);
			for (const [index, [answer, step, key]] of answers.entries()) {
				const done = `Went on from ${index} at ${width}`;
				ace().play([{ ...step, id: `${index}-${width}` }]);
				await outside.channel(id, { op: "ask", chat: of.export!, author: "owner", text: "Go on", attended: true });
				await page.wait("the request's end in view", async () => {
					await page.tab.evaluate(`${log}.scrollBy(0, ${section}.getBoundingClientRect().bottom - ${log}.getBoundingClientRect().bottom)`);
					await page.rest();
					return page.tab.evaluate<boolean>(`[...${section}.querySelectorAll("[data-slot=request-card]")].some((card) => card.checkVisibility()) && Math.abs(${section}.getBoundingClientRect().bottom - ${log}.getBoundingClientRect().bottom) < 2`);
				});
				if (step === question) await page.press("radio", "One");
				if (key) await page.focus("button", answer);
				await page.rest();
				const top = await scrolled();
				if (key) await page.key(key);
				else await page.press("button", answer);
				await page.gone("button", answer);
				await page.rest();
				expect([answer, width, await scrolled()]).toEqual([answer, width, top]);
				ace().reply(done);
				ace().reply(null);
				await page.wait("the run to go on", () => page.tab.evaluate<boolean>(`${section}.textContent.includes(${JSON.stringify(done)})`));
				// A step that was denied is a row by itself, whose icon stands under those of the other rows and beside its own time.
				expect(await page.tab.evaluate<string[]>(`[...new Set([...${section}.querySelectorAll("[style*='content-visibility']")].map((row) => {
					const time = document.createRange(), { left, width, top, height } = [...row.querySelectorAll("svg")].find((each) => !each.closest("time")).getBoundingClientRect();
					time.selectNodeContents(row.querySelector("time"));
					const line = time.getClientRects()[0];
					return [left, width, Math.abs(top + height / 2 - line.top - line.height / 2) < 1].join();
				}))]`)).toEqual([expect.stringMatching(/,16,true$/)]);
			}
		}
		outside.close();
		await forget(page);
	}));

	// Why: a request that went left the next agent's rows as most of the view, or the end of the log in it. Either loaded that agent's older turns, and threw the log into them.
	test.each([
		["below more of its agent's rows", "long-plan", "worker", "timer", 1100, [1280, 320]],
		["as most of the view", "long-plan", "worker", "timer", 480, [1280, 320]],
		["by the end of the log", "short-plan", "export", PARTS[4]!, 800, [1280]],
	] as const)("a request answered %s loads no older turns of the agent after it, and the log stays where it is", (where, name, part, after, height, widths) => use(async (page) => {
		const of = await openTeam(page, ace().url, undefined, name);
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === name)?.id);
		await page.press("tab", "Work log New");
		const log = `document.querySelector("[data-scroll-stack]")`, section = (name: string) => `document.querySelector('section[aria-label="Implementer · ${name}"]')`;
		const card = `${section(part)}.querySelector("[data-slot=request-card]")?.closest("section > *")`;
		/** How much of the view the agent's own rows, its request and the next agent's rows take up. */
		const seen = () =>
			page.tab.evaluate<[rows: number, request: number, next: number]>(`(({ top, bottom }) => [${section(part)}.children[1], ${card}, ${section(after)}.children[1]].map((block) => {
				const box = block.getBoundingClientRect();
				return Math.min(box.bottom, bottom) - Math.max(box.top, top);
			}))(${log}.getBoundingClientRect())`);
		for (const width of widths) {
			await page.size(height, width);
			ace().play([{ tool: "bash", args: { command: "git push origin part" }, id: `went-${height}-${width}` }]);
			await outside.channel(id, { op: "ask", chat: of[part]!, author: "owner", text: "Go on", attended: true });
			await page.wait("the request above the next agent", async () => {
				const off = await page.tab.evaluate<number | null>(`((area, card, next) => {
					if (!card?.checkVisibility()) return void next.previousElementSibling.scrollIntoView();
					// The next agent loads what it holds once it is near the view.
					if (next.querySelector("[data-placeholder]")) return void card.scrollIntoView({ block: "end" });
					const tall = card.getBoundingClientRect().height, free = area.clientHeight - next.querySelector("header").offsetHeight - 16;
					// More of the agent's rows than of the next one's, until the request between them is gone.
					const rows = ${where === "as most of the view"} ? (free - tall) / 3 : free / 2 - tall / 4;
					const off = ${where === "by the end of the log"}
						? area.scrollHeight - area.clientHeight - 30 - area.scrollTop
						: card.getBoundingClientRect().top - area.getBoundingClientRect().top - rows;
					area.scrollBy(0, off);
					return Math.abs(off);
				})(${log}, ${card}, ${section(after)})`);
				await page.rest();
				return off !== null && off < 2;
			});
			const [rows, request, next] = await seen();
			expect([width, where === "as most of the view" ? request > rows : rows > request, Math.max(rows, request) > next, next > 0]).toEqual([width, true, true, true]);
			const [pages, top] = await loaded(page, of[after]);
			await page.press("button", "Deny");
			await page.gone("button", "Deny");
			await page.rest();
			const end = await page.tab.evaluate<number>(`${log}.scrollHeight - ${log}.clientHeight`);
			expect(end < top).toBe(where === "by the end of the log");
			expect([width, ...await loaded(page, of[after])]).toEqual([width, pages, Math.min(top, end)]);
			ace().reply(`Went on from ${height} at ${width}`);
			ace().reply(null);
			await page.wait("the run to go on", () => page.tab.evaluate<boolean>(`${section(part)}.textContent.includes("Went on from ${height} at ${width}")`));
			await page.rest();
			expect([width, (await loaded(page, of[after]))[0]]).toEqual([width, pages]);
		}
		outside.close();
		await forget(page);
	})());

	// Why: what a person reads moved as the agent above it wrote, once they had pressed on its words.
	test("a press in the Work log that opens nothing leaves what is read in place", use(async (page) => {
		const of = await openTeam(page, ace().url);
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "team")?.id);
		await page.press("tab", "Work log New");
		await page.rest();
		const log = `document.querySelector("[data-scroll-stack]")`;
		const at = (part: string) => `document.querySelector('section[aria-label="Implementer · ${part}"]').getBoundingClientRect()`;
		ace().play([]);
		await outside.channel(id, { op: "ask", chat: of.worker!, author: "owner", text: "Go on", attended: true });
		await page.rest();
		await page.wait("the end of the section above", async () => {
			await page.tab.evaluate(`${log}.scrollBy(0, ${at("worker")}.bottom - ${log}.getBoundingClientRect().top - 200)`);
			await page.rest();
			return page.tab.evaluate<boolean>(`Math.abs(${at("worker")}.bottom - ${log}.getBoundingClientRect().top - 200) < 2`);
		});
		const { x, top } = await page.tab.evaluate<{ x: number; top: number }>(`(({ left, width, top }) => ({ x: left + width / 2, top }))(${at("timer")})`);
		await page.pressAt(x, top - 60);
		await page.rest();
		for (let part = 0; part < 3; part++) {
			ace().reply(`Part ${part}\n\n`);
			await page.wait("the words", () => page.tab.evaluate<boolean>(`document.querySelector('section[aria-label="Implementer · worker"]').textContent.includes("Part ${part}")`));
			await page.rest();
			expect(await page.tab.evaluate<number>(`${at("timer")}.top`)).toBe(top);
		}
		ace().reply(null);
		outside.close();
		await forget(page);
	}));

	// Why: each section Tab passed still held the keyboard, and the last one took it back from what comes after the log.
	test("Tab goes out of the Work log after its last section, and back in onto a row", use(async (page) => {
		await openTeam(page, ace().url);
		await page.press("tab", "Work log New");
		await page.rest();
		const log = `document.querySelector("[data-scroll-stack]")`;
		const stop = () =>
			page.tab.evaluate<[section: string | undefined, seen: boolean]>(`((on, log) => {
				const { top, bottom } = on.getBoundingClientRect(), box = log.getBoundingClientRect();
				return [on.closest("[data-scroll-stack] section")?.ariaLabel, on.matches("button, [data-row]") && top >= box.top - 1 && bottom <= box.bottom + 1];
			})(document.activeElement, ${log})`);
		await tabTo(page, `section[aria-label=Neuve] ${CHAT}`);
		const passed = new Set<string>();
		const walk = async (shift: 0 | 8) => {
			for (let presses = 0; presses < 20; presses++) {
				await page.key("Tab", shift);
				await page.rest();
				const [section, seen] = await stop();
				if (!section) return;
				expect([section, seen]).toEqual([section, true]);
				passed.add(section);
			}
		};
		await walk(0);
		expect(passed.size).toBeGreaterThan(3);
		expect(await page.tab.evaluate<boolean>(`${log}.contains(document.activeElement)`)).toBe(false);
		passed.clear();
		await walk(8);
		expect(passed.size).toBeGreaterThan(3);
		await forget(page);
	}));

	// Why: the rows before a tall message go before its own is drawn, and the keyboard stayed on the chat, where arrows only scroll.
	test("the keyboard goes from the newest message to a tall one that takes its place", use(async (page) => {
		await page.press("button", "Channel tall");
		await page.rest();
		await tabTo(page, `${CHAT} [data-row]`);
		for (let presses = 0; presses < 8; presses++) {
			await page.key("ArrowDown");
			await page.rest();
		}
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "tall")?.id);
		ace().play([{ text: "Fine" }]);
		await outside.channel(id, { op: "ask", chat: 1, author: "ines", text: Array.from({ length: 150 }, (_, part) => `Paragraph ${part}`).join("\n\n"), attended: true });
		await page.wait("the keyboard on the new message", () => page.tab.evaluate<boolean>(`document.activeElement.matches("[data-row]") && /Paragraph \\d|Fine/.test(document.activeElement.textContent)`));
		outside.close();
		await forget(page);
	}));

	// Why: in the Work log too, the rows go before the tall message is drawn, and the keyboard stopped on the log.
	test("the keyboard goes from an agent's newest row in the Work log to a tall one that takes its place", use(async (page) => {
		const of = await openTeam(page, ace().url);
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "team")?.id);
		await page.press("tab", "Work log New");
		await page.rest();
		const log = `document.querySelector("[data-scroll-stack]")`, last = "use-chat-keys-and-edges.ts";
		await page.wait("the end of the log", async () => {
			await page.tab.evaluate(`${log}.scrollTop = ${log}.scrollHeight`);
			await page.rest();
			return page.tab.evaluate<boolean>(`${log}.scrollHeight - ${log}.clientHeight - ${log}.scrollTop < 2`);
		});
		await page.tab.evaluate(`${log}.focus()`);
		await tabTo(page, `section[aria-label$="${last}"] ${CHAT} [data-row]`);
		await page.wait("the newest row", async () => {
			await page.key("ArrowDown");
			await page.rest();
			return page.tab.evaluate<boolean>(`[...${log}.querySelectorAll("[data-row]")].at(-1) === document.activeElement`);
		});
		ace().play([]);
		await outside.channel(id, { op: "ask", chat: of[last]!, author: "owner", text: "Go on", attended: true });
		// Its newest row turns a ring while the agent writes it, which ends with the answer.
		const newest = (writes: boolean) =>
			page.tab.evaluate<boolean>(`((row) => row.textContent.includes("Paragraph 1") && !!row.querySelector(".animate-spin, [class*=spin]") === ${writes})([...${log}.querySelectorAll("[data-row]")].at(-1))`);
		const onNewest = () => page.tab.evaluate<boolean>(`[...${log}.querySelectorAll("[data-row]")].at(-1) === document.activeElement`);
		await page.rest();
		ace().reply(Array.from({ length: 150 }, (_, part) => `Paragraph ${part}`).join("\n\n"));
		await page.wait("the row being written", () => newest(true));
		await page.wait("the keyboard on it", onNewest);
		ace().reply(null);
		await page.wait("the finished row", () => newest(false));
		await page.rest();
		expect(await onNewest()).toBe(true);
		outside.close();
		await forget(page);
	}));

	// Why: a provider's error is often tried again, and an agent that only waits would read as one whose run failed.
	test("an agent that waits to try again after its provider's error shows no failed run", use(async (page) => {
		const of = await openTeam(page, ace().url);
		await page.press("tab", "Work log New");
		const section = `document.querySelector('section[aria-label="Implementer · worker"]')`;
		await page.tab.evaluate(`${section}.scrollIntoView({ block: "end" })`);
		await page.rest();
		await page.tab.evaluate(`(() => {
			window.__failed = 0;
			new MutationObserver(() => { if (${section}.textContent.includes("Run failed")) __failed++; }).observe(${section}, { subtree: true, childList: true, characterData: true });
		})()`);
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "team")?.id);
		ace().play([{ error: "Overloaded." }, { text: "It went well." }]);
		await outside.channel(id, { op: "ask", chat: of.worker!, author: "owner", text: "Go on", attended: true });
		outside.close();
		await page.wait("the answer", () => page.tab.evaluate<boolean>(`(${section}.scrollIntoView({ block: "end" }), ${section}.textContent.includes("It went well."))`));
		await page.rest();
		expect(await page.tab.evaluate<number>("__failed")).toBe(0);
		await forget(page);
	}));

	// Why: a person watches agents work at the end of the log, and reads up it while they go on.
	test("the Work log follows its end while an agent writes, until the person scrolls up and again once they are back", use(async (page) => {
		const of = await openTeam(page, ace().url);
		// What loads and what the agent writes comes at once.
		await page.tab.evaluate("__host.hold = true");
		await page.press("tab", "Work log New");
		await page.rest();
		const { x, y } = await page.tab.evaluate<{ x: number; y: number }>(`(() => { const { left, top, width, height } = document.querySelector("[data-scroll-stack]").getBoundingClientRect(); return { x: left + width / 2, y: top + height / 2 }; })()`);
		/** How far the log's end is below the view, and how much it holds. */
		const at = () => page.tab.evaluate<[off: number, tall: number]>(`(({ scrollHeight, clientHeight, scrollTop }) => [Math.round(scrollHeight - clientHeight - scrollTop), scrollHeight])(document.querySelector("[data-scroll-stack]"))`);
		const toEnd = async () => {
			for (let turns = 0; turns < 30; turns++) {
				const [, tall] = await at();
				await page.wheel(x, y, 3000);
				await page.rest();
				const [off, now] = await at();
				if (!off && now === tall) return;
			}
			throw new Error("The log has no end.");
		};
		/** Has the agent write until the log is taller, and gives how far its end is below the view then. */
		const grow = async () => {
			const [, tall] = await at();
			for (let part = 0; part < 3; part++) ace().reply(`${"It goes on with the next part of the work. ".repeat(8)}\n\n`);
			await page.wait("the log to grow", async () => (await at())[1] > tall + 60);
			await page.rest();
			return (await at())[0];
		};
		// Opening it shows its first section, not its end.
		expect(await page.tab.evaluate<number>("document.querySelector('[data-scroll-stack]').scrollTop")).toBe(0);
		expect((await at())[0]).toBeGreaterThan(1000);
		await toEnd();
		const outside = await connect(ace().url);
		const id = await page.wait("the channel", async () => outside.channels.find((each) => each.name === "team")?.id);
		ace().play([{ tool: "bash", args: { command: "true" }, id: "again" }]);
		await outside.channel(id, { op: "ask", chat: of[PARTS[4]!]!, author: "owner", text: "Go on", attended: true });
		outside.close();
		expect([await grow(), await grow()]).toEqual([0, 0]);
		// A narrower window makes every agent's work taller and a wider one shorter.
		for (const width of [640, 1280]) {
			await page.size(800, width);
			await page.rest();
			expect([width, (await at())[0]]).toEqual([width, 0]);
		}
		expect(await grow()).toBe(0);

		await page.wheel(x, y, -400);
		await page.rest();
		const [off, tall] = await at();
		const after = await grow();
		expect([off, after - off]).toEqual([400, (await at())[1] - tall]);

		await toEnd();
		expect(await grow()).toBe(0);
		ace().reply(null);
		await page.rest();
		expect((await at())[0]).toBe(0);
		await forget(page);
	}));

	// The log works out each row's height before it is drawn, and a row given too little would cut off what an agent wrote.
	test("each row of the Work log has the height of what it says and takes a finger, wide and narrow, also with larger text", use(async (page) => {
		await openTeam(page, ace().url, undefined, undefined, "running");
		await page.press("tab", "Work log New");
		const log = "[data-scroll-stack]", section = `${log} section[aria-label="Implementer · queue"]`;
		for (const [width, text, finger] of [[1280, 16], [320, 16], [320, 20], [320, 20, true]] as const) {
			await page.size(2400, width);
			if (finger) await page.touch();
			await page.tab.evaluate(`document.documentElement.style.fontSize = "${text}px"`);
			await page.wait("the reason the run failed", () => page.tab.evaluate<boolean>(`((section) => (section.scrollIntoView({ block: "end" }), section.textContent.includes("Rate limited")))(document.querySelector('${section}'))`));
			for (const closed of ["[aria-controls$=-tools]", "[data-step] "]) {
				await page.tab.evaluate(`document.querySelector('${section} ${closed}[aria-expanded=false]')?.click()`);
				await page.rest();
			}
			const rows = await page.tab.evaluate<string[]>(`[...document.querySelectorAll('${section} [style*="content-visibility"]')].map((row) => {
				const given = row.getBoundingClientRect().height, inner = row.firstElementChild;
				Object.assign(row.style, { height: "auto", contain: "none", contentVisibility: "visible" });
				inner.style.height = "auto";
				const taken = row.getBoundingClientRect().height;
				row.style.height = given + "px";
				inner.style.height = "";
				const counts = row.querySelector("button[aria-controls$=-tools] > :nth-child(2)");
				if (counts && counts.getBoundingClientRect().bottom > counts.parentElement.getBoundingClientRect().bottom) return "cuts " + counts.textContent;
				const group = row.querySelector("button[aria-controls$=-tools]");
				if (group?.textContent.includes("Checking how the queue ends") && !(group.textContent + group.title).includes("ran 1 command")) return "keeps its counts from the reader";
				return !inner.querySelector("time") ? "no time: " + row.textContent : Math.abs(taken - given) < 1 ? "" : row.textContent.slice(0, 40) + ": " + given + " given, " + taken + " taken";
			})`);
			expect([rows.length > 8, rows.filter(Boolean)]).toEqual([true, []]);
			// Stop and the agent's state stand on the first line of its head, however little of the name fits beside them.
			if (text === 16) expect(await page.tab.evaluate<string[]>(`((header) => {
				const words = (name) => [...header.querySelectorAll("button, span")].findLast((each) => each.textContent.toLowerCase() === name).getBoundingClientRect(), { bottom } = header.firstElementChild.getBoundingClientRect();
				return ["stop", "running"].filter((name) => words(name).top > bottom || words(name).right > header.getBoundingClientRect().right);
			})(document.querySelector('${log} section[aria-label="Implementer · export"] header'))`)).toEqual([]);
			// A name may take more lines, and no word of it breaks.
			expect(await page.tab.evaluate(`[...document.querySelectorAll("${log} section h2 bdi")].filter((each) => {
				const word = document.createRange();
				word.setStart(each.firstChild, 0);
				word.setEnd(each.firstChild, each.textContent.split(" ")[0].length);
				return new Set([...word.getClientRects()].map(({ top }) => top)).size > 1;
			}).map((each) => each.textContent)`)).toEqual([]);
			expect(await page.tab.evaluate(`document.querySelector('${section} [data-step] [aria-expanded=true]')?.textContent.includes("bun test")`)).toBe(true);
		}
		// From its first row on, where none is under the agent's line that stays at the top.
		await page.wait("its first row", () => page.tab.evaluate<boolean>(`((section) => (section.scrollIntoView(), section.textContent.includes("Started")))(document.querySelector('${section}'))`));
		await page.rest();
		expect(await page.missed(section)).toEqual([]);
		await page.size(800);
		await forget(page);
	}));

	// Why: each tab beside the chat watches a chat of the channel, and what a caption cost is totalled in the Chat tab alone.
	test("the tabs behind the chat read no chat's state again for what a run's captions cost", use(async (page) => {
		const of = await openTeam(page, ace().url);
		await page.press("tab", "Agent thread New");
		await page.press("tab", "team");
		await page.rest();
		ace().play([{ tool: "bash", args: { command: "true" }, id: "look" }, { text: "Looked" }]);
		const before = await page.tab.evaluate<number>("window.__asked.length");
		await send(page, "look");
		await page.text("Looked");
		await Bun.sleep(3000);
		await page.rest();
		const asked = await page.tab.evaluate<string[]>(`window.__asked.slice(${before})`);
		// A run's start and end, and each caption that settles after it, which on a busy computer are more.
		const told = asked.filter((each) => each === `told ${of.main}`).length;
		expect(told).toBeGreaterThan(2);
		expect(asked.filter((each) => each.startsWith("info"))).toHaveLength(told);
		await forget(page);
	}));

	test("a step cut short says Stopped and one that never began Not run, as it happens and after a reload", use(async (page) => {
		await page.size(4000);
		await open(page, "ended", "End missing");
		for (const [code, [word, turn]] of Object.entries(ENDS)) {
			const head = await unfold(page, code);
			expect(head).toEndWith(`Worked for 2 seconds${turn}`);
			expect([code, ...(await step(page, code))]).toEqual([code, word, code === "failed"]);
			const told = await page.tab.evaluate<boolean>(`[...document.querySelectorAll("[data-slot=scroll-view] [style*='content-visibility']")].find((each) => each.textContent.includes("End ${code}")).textContent.includes("Stopped")`);
			expect([code, told]).toEqual([code, word === "Stopped"]);
		}
		const unfoldLast = () => page.wait("the stopped turn, unfolded", () => page.tab.evaluate<boolean>(`(() => {
			const folded = [...document.querySelectorAll("button[aria-controls$='-working']")].at(-1);
			if (folded?.ariaExpanded === "false") folded.click();
			else [...document.querySelectorAll("button[aria-controls$='-tools'][aria-expanded=false]")].at(-1)?.click();
			return !!document.querySelector("[data-step=slow]");
		})()`));
		ace().play([{ tool: "bash", id: "slow", args: { command: "sleep 60" } }]);
		await send(page, "wait");
		await page.wait("the command to run", () => page.tab.evaluate<boolean>(`document.querySelector("[data-step=slow]")?.textContent.includes("sleep 60") ?? false`));
		await page.rest();
		await page.press("button", "Stop response");
		await page.gone("button", "Stop response");
		await page.focuses("textbox", "Message");
		await page.rest();
		await unfoldLast();
		expect(await step(page, "slow")).toEqual(["Stopped", false]);
		await page.tab.send("Page.reload");
		await unfoldLast();
		await page.rest();
		expect(await step(page, "slow")).toEqual(["Stopped", false]);
	}));

	test("the details sidebar says of a sub-agent what its step in the chat says", use(async (page) => {
		await page.size(4000);
		await open(page, "helped", "End missing");
		const beside = (code: string) => page.wait(`${code} in the sidebar`, () => page.tab.evaluate<string>(`document.querySelector("[aria-label$=': Look into ${code}']")?.ariaLabel.split(":")[0]`));
		for (const [code, [word]] of Object.entries(HELPERS)) {
			await unfold(page, code);
			const [said] = await step(page, code);
			expect([code, said, await beside(code)]).toEqual([code, word, word.toLowerCase() || "stopped"]);
		}
		// A later turn never brings it back, and has its own running before the page hears of the run from the host's own state.
		await page.tab.evaluate(`(() => {
			const { send } = WebSocket.prototype, held = [];
			WebSocket.prototype.send = function (data) {
				if (JSON.parse(data).request?.op !== "info") return send.call(this, data);
				held.push(() => send.call(this, data));
			};
			globalThis.release = () => {
				WebSocket.prototype.send = send;
				for (const each of held) each();
				return held.length;
			};
		})()`);
		ace().play([{ tool: "subagent", id: "live", args: { task: "Look into live" } }]);
		await send(page, "go on");
		expect(await beside("live")).toBe("running");
		expect([await step(page, "missing"), await beside("missing")]).toEqual([["", false], "stopped"]);
		expect(await page.tab.evaluate<number>("release()")).toBeGreaterThan(0);
		await page.press("button", "Stop response");
		await page.gone("button", "Stop response");
	}));

	test("the keyboard reaches a step's Details, and stays in the chat when what it is on folds or scrolls away", use(async (page) => {
		await page.size(4000);
		await open(page, "ended", "End missing");
		ace().play([{ tool: "bash", id: "refused", args: { command: "git push origin main" } }]);
		await send(page, "push");
		await page.press("button", "Deny");
		await stream(page, "going");
		await page.press("textbox", "Message");
		await page.key("Tab", 8);
		for (let presses = 0; presses < 40 && !(await inRow(page)); presses++) await page.key("Tab", 8);
		for (let presses = 0; presses < 10 && !(await at(page)).startsWith("bash git push"); presses++) await page.key("ArrowDown");
		expect(await at(page)).toStartWith("bash git push origin main, Denied");
		await page.key("Space");
		await page.find("DisclosureTriangle", "Details");
		await page.key("ArrowDown");
		expect(await at(page)).toBe("Details");
		ace().reply(null);
		await page.gone("button", "Stop response");
		await page.wait("the turn to fold", () => page.tab.evaluate<boolean>("!document.querySelector('[data-step=refused], [aria-controls$=-tools]')"));
		expect(await inRow(page)).toBe(true);
		await page.key("ArrowUp");
		expect(await page.tab.evaluate<boolean>("document.activeElement.matches('button[aria-controls$=\"-working\"]')")).toBe(true);

		// A long scroll that ends inside one tall message draws nothing at its end, so only its end puts the keyboard back.
		await page.size(600);
		ace().play([{ text: Array.from({ length: 200 }, (_, line) => `- line ${line}`).join("\n") }]);
		await send(page, "tall");
		await page.text("line 199");
		ace().play([]);
		await send(page, "after it");
		await page.find("button", "Stop response");
		ace().reply(null);
		await page.gone("button", "Stop response");
		await page.rest();
		await page.press("textbox", "Message");
		await page.key("Tab", 8);
		for (let presses = 0; presses < 40 && !(await inRow(page)); presses++) await page.key("Tab", 8);
		await page.tab.evaluate("void (window.__from = document.activeElement)");
		await page.tab.send("Input.synthesizeScrollGesture", { x: 760, y: 200, yDistance: 2000, speed: 1000, gestureSourceType: "mouse" });
		await page.rest();
		expect(await page.tab.evaluate<boolean>("__from.isConnected")).toBe(false);
		expect(await inRow(page)).toBe(true);
	}));

	// Only what the browser draws shows whether the picture fades or turns.
	test("while Neuve works its picture stays solid in a ring that turns, or stands whole and still under reduced motion", use(async (page) => {
		await page.press("button", "Channel blank");
		await page.find("tab", "blank");
		await page.rest();
		ace().play([]);
		await send(page, "work");
		await page.find("button", "Stop response");
		const drawn = () =>
			page.tab.evaluate<{ solid: boolean; moves: string; sides: number }[]>(`[...document.querySelectorAll("div:has(> [data-message-lane]) img[alt='']:not([data-message-lane] *)")].map((picture) => {
				const ring = getComputedStyle(picture.parentElement, "::after"), { opacity, animationName } = getComputedStyle(picture);
				const sides = ["Top", "Right", "Bottom", "Left"].filter((side) => ring["border" + side + "Style"] === "solid" && parseFloat(ring["border" + side + "Width"]) > 0 && !/, 0\\)$|\\/ 0\\)$|transparent/.test(ring["border" + side + "Color"]));
				return { solid: opacity === "1" && animationName === "none", moves: ring.content === "none" ? "no ring" : ring.animationName, sides: ring.content === "none" ? 0 : sides.length };
			}).filter(({ moves }, index, all) => moves !== "no ring" || index === all.length - 1)`);
		// Before its first words, and with them.
		expect(await drawn()).toEqual([{ solid: true, moves: "spin", sides: 2 }]);
		await stream(page, "going");
		expect(await drawn()).toEqual([{ solid: true, moves: "spin", sides: 2 }]);
		await page.motion("reduce");
		expect(await drawn()).toEqual([{ solid: true, moves: "none", sides: 4 }]);
		ace().reply(null);
		await page.gone("button", "Stop response");
		await page.rest();
		expect(await drawn()).toEqual([{ solid: true, moves: "no ring", sides: 0 }]);
	}));

	test("a message on its way says Sending and moves nothing, and one the host refuses stays in the box", use(async (page) => {
		await open(page, "short", "Answer 2");
		ace().play([]);
		const box = "[aria-label=Message]";
		const places = () => page.tab.evaluate<string>(`JSON.stringify([${JSON.stringify(box)}, "[aria-label=Send], [aria-label=Sending]", "[aria-label='Chat usage'], [aria-label^='Context ']"].map((each) => document.querySelector(each).getBoundingClientRect()))`);
		await page.press("textbox", "Message");
		await page.type("Look at the worker");
		for (const [width, answer] of [[1280, "refuse"], [320, "pass"]] as const) {
			await page.size(800, width);
			await page.rest();
			await page.tab.evaluate(`(() => {
				const { send } = WebSocket.prototype;
				WebSocket.prototype.send = function (data) {
					const { id, request } = JSON.parse(data);
					if (request?.op !== "ask") return send.call(this, data);
					WebSocket.prototype.send = send;
					globalThis.settle = {
						pass: () => send.call(this, data),
						refuse: () => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ok: false, error: "The lane is gone" }) })),
					};
				};
			})()`);
			const before = await places();
			await page.press("button", "Send");
			await page.find("button", "Sending");
			expect(await page.all("button", "Sending")).toHaveLength(1);
			// The round button's own look, not that of a main button that is off.
			expect(await page.tab.evaluate(`(() => {
				const button = document.querySelector("button[aria-label=Sending]");
				for (const each of button.getAnimations()) each.finish();
				const { backgroundColor, color, boxShadow } = getComputedStyle(button);
				return { backgroundColor, color, line: boxShadow.split(/, (?=rgb)/).at(-1) };
			})()`)).toEqual({ backgroundColor: "rgb(243, 239, 230)", color: "rgb(69, 65, 58)", line: "rgb(214, 206, 189) 0px 0px 0px 1px inset" });
			expect(await places()).toBe(before);
			expect(await page.all("StaticText", "Sending")).toEqual([]);
			await page.tab.evaluate(`settle.${answer}()`);
			await page.wait("the word to go", async () => (await page.count("Sending")) === 0);
			await page.wait("the box", () => page.tab.evaluate<boolean>(`document.querySelector(${JSON.stringify(box)}).textContent.includes("Look at the worker") === ${answer === "refuse"}`));
		}
		ace().reply(null);
		await page.rest();
		await forget(page);
	}));

	test("a reply being written and a step's output leave the message box alone", use(async (page) => {
		await open(page, "short", "Answer 2");
		ace().play([]);
		await send(page, "stream");
		await stream(page, "piece");
		const cost = await page.cost(async () => {
			ace().reply("last ");
			await page.wait("the piece", () => page.tab.evaluate<boolean>(`document.body.textContent.includes("piece last")`));
		});
		ace().reply(null);
		console.log(`[counts] piece ${JSON.stringify(cost)}`);
		expect(cost.parts).toBeLessThan(400);
		await page.gone("button", "Stop response");
		// Every test starts at the last answer of the channel above, which more messages would scroll away.
		await open(page, "helped", "End missing");
		await page.tab.evaluate(`(() => {
			globalThis.outputs = 0;
			const { dispatchEvent } = WebSocket.prototype;
			WebSocket.prototype.dispatchEvent = function (event) {
				if (event.data?.includes('"kind":"progress"')) outputs++;
				return dispatchEvent.call(this, event);
			};
		})()`);
		const outputs = (least: number) => page.wait(`${least} pieces of output`, () => page.tab.evaluate<boolean>(`outputs >= ${least}`));
		ace().play([{ tool: "bash", id: "count", args: { command: "for each in 1 2 3 4 5 6 7 8 9; do echo $each; sleep 0.4; done" } }]);
		await send(page, "count");
		await outputs(2);
		expect(await redrawn(page)).toBe(true);
		await outputs(5);
		expect(await redrawn(page)).toBe(false);
		ace().reply(null);
		await page.gone("button", "Stop response");
	}));

	// Chrome hears nobody here, so the test stands in for its microphone and its recognizer.
	test("a recording draws the box once, and another channel ends it and keeps what was said", use(async (page) => {
		await open(page, "short", "Answer 2");
		await page.tab.evaluate(`(() => {
			const { prototype } = webkitSpeechRecognition, audio = new AudioContext();
			prototype.start = function () { globalThis.recognizer = this; };
			prototype.abort = () => void (globalThis.recognizer = undefined);
			navigator.mediaDevices.getUserMedia = async () => globalThis.microphone = audio.createMediaStreamDestination().stream;
		})()`);
		await page.press("textbox", "Message");
		await page.type("Look");
		await page.press("button", "Record");
		await page.focuses("button", "Stop recording");
		await page.wait("the box to follow the microphone", () => page.tab.evaluate<boolean>(`!!document.querySelector("[class*='composer:body']").style.getPropertyValue("--level")`));
		expect(await redrawn(page)).toBe(true);
		await Bun.sleep(1500);
		expect(await redrawn(page)).toBe(false);
		await page.tab.evaluate(`recognizer.onresult({ results: [[{ transcript: "at the worker" }]] })`);
		await page.text(" Look at the worker");
		await open(page, "wrapped", "quoted");
		expect(await page.tab.evaluate<unknown[]>("[globalThis.recognizer === undefined, ...microphone.getTracks().map((track) => track.readyState)]")).toEqual([true, "ended"]);
		await open(page, "short", " Look at the worker");
		// Held, Enter does what its first press did: Record leads to Stop recording, and that to Send.
		await page.focus("button", "Record");
		await page.hold("Enter");
		await page.focuses("button", "Stop recording");
		await page.hold("Enter");
		await page.focuses("button", "Send");
		await page.text(" Look at the worker");
		await page.find("button", "Record");
		await forget(page);
		// A person can stop a microphone that has heard nothing yet, while a retry is on its way and with no connection too.
		await page.tab.evaluate(`(() => {
			const { send } = WebSocket.prototype;
			WebSocket.prototype.send = function (data) {
				globalThis.socket = this;
				if (JSON.parse(data).request?.op !== "ask") return send.call(this, data);
			};
		})()`);
		await open(page, "refused", "The last run failed.");
		await page.press("button", "Record");
		await page.focuses("button", "Stop recording");
		await page.press("button", "Retry");
		await page.wait("the retry on its way", () => page.tab.evaluate<boolean>("[...document.querySelectorAll('button')].some((each) => each.textContent === 'Retry' && each.disabled)"));
		await page.find("button", "Stop recording");
		await page.tab.evaluate("WebSocket = class extends WebSocket { constructor() { super('ws://127.0.0.1:9') } }, socket.close()");
		await page.wait("the lost connection", () => page.tab.evaluate<boolean>("document.body.textContent.includes('Disconnected from')"));
		await page.press("button", "Stop recording");
		await page.gone("button", "Stop recording");
		expect(await page.tab.evaluate<string[]>("microphone.getTracks().map((track) => track.readyState)")).toEqual(["ended"]);
	}));

	test("a card's button keeps the keyboard as the card narrows, and a question its height while its answer is on its way", use(async (page) => {
		await drawAlone(page, "cards.tsx");
		await page.wait("the cards", () => page.tab.evaluate<boolean>("!!document.querySelector('[data-card]')"));
		await page.tab.evaluate("for (const last of document.querySelectorAll('[role=tab]:last-child')) last.click()");
		await page.rest();
		const height = (card: string) => page.tab.evaluate<number>(`document.querySelector("[data-card='question, ${card}, at 345']").getBoundingClientRect().height`);
		expect(await height("on its way")).toBe(await height("one of several"));
		const rows = () => page.tab.evaluate<number>(`new Set([...document.activeElement.closest("footer").querySelectorAll("a, button")].map((each) => each.getBoundingClientRect().top)).size`);
		await page.tab.evaluate(`document.querySelector("[data-card='build, paused, at 600'] footer button:last-child").focus()`);
		expect(await rows()).toBe(1);
		const focused = await at(page);
		await page.tab.evaluate(`dispatchEvent(new Event("narrow"))`);
		await page.rest();
		expect(await at(page)).toBe(focused);
		expect(await rows()).toBeGreaterThan(1);
	}));

	/** Whether a card in the chat is open, and where its top is. */
	const card = (page: Page, title: string) =>
		page.tab.evaluate<{ open: boolean; top: number } | undefined>(`(() => {
			const card = document.querySelector("section[aria-label='${title}']:has(> header > div > [aria-expanded])");
			return card ? { open: card.querySelector("[aria-expanded]").ariaExpanded === "true", top: card.getBoundingClientRect().top } : undefined;
		})()`);
	const folded = (page: Page, title: string) => page.wait(`${title}, folded`, async () => (await card(page, title))?.open === false);
	/** The chat's scrolled element. */
	const SHOWN = `[...document.querySelectorAll("${CHAT}")].find((each) => each.clientHeight)`;

	test("a new card folds the one before it, and moves nothing that is being read further up", use(async (reader) => {
		await reader.press("button", "Channel older");
		await reader.rest();
		await makeCanvas(reader, ace(), undefined, "Shelf");
		expect((await card(reader, "Shelf"))!.open).toBe(true);
		ace().play([{ text: Array.from({ length: 80 }, (_, line) => `- read ${line}`).join("\n") }]);
		await send(reader, "list");
		await reader.text("read 79");
		await reader.rest();
		// Puts the card's first line above the view, and its last one in it.
		await reader.wait("the card, cut off", async () => {
			const shelf = await card(reader, "Shelf"), edge = await reader.tab.evaluate<number>(`${SHOWN}.getBoundingClientRect().top`);
			if (shelf && Math.round(edge - shelf.top) === 20) return true;
			await reader.wheel(300, 300, shelf ? shelf.top - edge + 20 : -400);
			await reader.rest();
		});
		const line = () => reader.tab.evaluate<number>(`[...document.querySelectorAll("li")].find((line) => line.textContent === "read 3").getBoundingClientRect().top`);
		const before = await line();
		await use(async (writer) => {
			await writer.press("button", "Channel older");
			await writer.rest();
			await makeCanvas(writer, ace(), undefined, "Vault");
			expect((await card(writer, "Vault"))!.open).toBe(true);
			expect(await writer.tab.evaluate<number>(`${SHOWN}.scrollHeight - ${SHOWN}.clientHeight - ${SHOWN}.scrollTop`)).toBeLessThan(1);
		})();
		await folded(reader, "Shelf");
		await reader.rest();
		expect(await line()).toBeCloseTo(before, 0);
	}));

	test("a card stays as the person left it, keeps the keyboard, and opens what it is about while folded", use(async (page) => {
		await page.press("button", "Channel chosen");
		await page.rest();
		await makeCanvas(page, ace(), undefined, "Attic");
		await makeCanvas(page, ace(), undefined, "Cellar");
		await folded(page, "Attic");
		const head = () => page.tab.evaluate<string>(`document.activeElement.closest("section")?.ariaLabel + " " + document.activeElement.ariaExpanded`);
		await page.tab.evaluate(`document.querySelector("section[aria-label=Attic] [aria-expanded]").focus()`);
		const { top } = (await card(page, "Attic"))!;
		for (const open of [true, false, true]) {
			await page.key("Space");
			await page.wait("the card to turn", async () => (await head()) === `Attic ${open}`);
			await page.rest();
			if (open) expect((await card(page, "Attic"))!.top).toBe(top);
		}
		// A press on the arrow, or anywhere beside the title, folds it too.
		const { x, y } = await page.tab.evaluate<{ x: number; y: number }>(`(() => {
			const cellar = document.querySelector("section[aria-label=Cellar]");
			cellar.scrollIntoView({ block: "nearest" });
			const { right, top } = cellar.getBoundingClientRect();
			return { x: right - 20, y: top + 20 };
		})()`);
		await page.pressAt(x, y);
		await folded(page, "Cellar");
		await makeCanvas(page, ace(), undefined, "Loft");
		expect([(await card(page, "Attic"))!.open, (await card(page, "Cellar"))!.open, (await card(page, "Loft"))!.open]).toEqual([true, false, true]);
		await page.press("button", "Channel other");
		await page.rest();
		await page.press("button", "Channel chosen");
		await page.rest();
		expect([(await card(page, "Attic"))!.open, (await card(page, "Cellar"))!.open]).toEqual([true, false]);
		await page.press("button", "Open panel Cellar");
		await page.focuses("tab", "Cellar");
	}));

	// Why: a long name that keeps its width pushes the time out of the line, and nothing else says when the message came.
	test("a long name leaves the message's time in view in a narrow window", use(async (page) => {
		await open(page, "refused", "The copy is ready");
		await page.size(800, 320);
		await page.rest();
		expect(await page.tab.evaluate<boolean>(`(() => {
			const name = [...document.querySelectorAll("bdi")].find((each) => each.textContent.startsWith("#onboarding") && each.checkVisibility());
			return name.parentElement.lastElementChild.getBoundingClientRect().right <= name.parentElement.getBoundingClientRect().right;
		})()`)).toBe(true);
		await forget(page);
	}));

	test("a message's reactions fit under it for a finger when the browser's text is twice as large", use(async (page) => {
		await page.touch();
		await page.tab.send("Page.setFontSizes", { fontSizes: { standard: 32, fixed: 26 } });
		// Tall enough for every channel's row, in whatever order the list has them.
		await page.size(4000);
		await open(page, "wrapped", "quoted");
		await page.size(4000, 320);
		await page.rest();
		const [last, end] = await page.tab.evaluate<[number, number]>(`(() => {
			const chips = [...document.querySelectorAll("[data-message-id] button[aria-pressed]")];
			const row = chips[0].closest("[style*='content-visibility']");
			return [chips.at(-1).getBoundingClientRect().bottom, row.getBoundingClientRect().bottom];
		})()`);
		await page.tab.send("Page.setFontSizes", { fontSizes: { standard: 16, fixed: 13 } });
		await forget(page);
		expect(last).toBeLessThanOrEqual(end);
	}));

	test("everything to press in the chat is large enough for a finger and covers nothing else", use(async (page) => {
		await page.touch();
		// Tall enough for every channel's row, in whatever order the list has them.
		await page.size(4000);
		await page.rest();
		await open(page, "wrapped", "quoted");
		// A pointer left over a reaction would open what it says.
		await page.moveTo(0, 0);
		for (const width of [1280, 320]) {
			await page.size(4000, width);
			await page.rest();
			// What is scrolled out of view is not judged, so none of the chat may be.
			expect(await page.tab.evaluate<boolean>("(({ scrollHeight, clientHeight, scrollWidth, clientWidth }) => scrollHeight === clientHeight && scrollWidth === clientWidth)(document.querySelector('[data-slot=scroll-view]'))")).toBe(true);
			expect(await page.missed("[data-slot=scroll-view]")).toEqual([]);
		}
		await forget(page);
	}));

	// Why: the outline says which message an edit changes, and the mention in the box that it still asks Neuve.
	test("a message being edited has its whole outline, and the box marks whom it mentions", use(async (page) => {
		await page.press("button", "Channel chosen");
		await page.find("tab", "chosen");
		await page.rest();
		ace().play([{ text: "Done" }]);
		await send(page, "Look here");
		await page.text("Done");
		await page.rest();
		await page.hover("StaticText", " Look here");
		await page.press("button", "More");
		await page.press("menuitem", "Edit");
		await page.find("button", "Save edit");
		await page.rest();
		expect(await page.tab.evaluate(`(() => {
			const said = document.getElementById([...document.querySelectorAll("[data-message-id]")].find((each) => each.textContent.includes("Look here")).getAttribute("aria-describedby")), { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(said);
			const reach = parseFloat(outlineWidth) + parseFloat(outlineOffset), { bottom } = said.getBoundingClientRect(), row = said.closest("[style*='content-visibility']").getBoundingClientRect();
			const box = [...document.querySelectorAll("[aria-label=Message]")].find((each) => each.checkVisibility());
			return { outline: outlineStyle, whole: bottom + reach <= row.bottom, mentions: [...box.querySelectorAll("[data-mention-name]")].map((each) => each.dataset.mentionName), text: box.textContent };
		})()`)).toEqual({ outline: "solid", whole: true, mentions: ["neuve"], text: "neuve Look here" });
		// Saved as it was, it stays the message it was.
		await page.press("button", "Save edit");
		await page.gone("button", "Save edit");
		await page.rest();
		expect(await page.count("edited")).toBe(0);
		await forget(page);
	}));

	// Why: what a person wrote while Neuve answers is read back there. A list that keeps a height it once had hides messages or cuts one through its words.
	test("the queue grows with its messages and ends on a whole one, as they come, go and wrap", use(async (page) => {
		await page.press("button", "Channel chosen");
		await page.find("tab", "chosen");
		await page.rest();
		ace().play([]);
		await send(page, "Look at the worker");
		await page.find("button", "Stop response");
		/** How much of the list shows and how much it holds, once it has `count` messages, and whether it ends inside one. */
		const queue = async (count: number) => {
			await page.wait(`${count} queued`, () => page.tab.evaluate<boolean>(`document.querySelector("[aria-label='Queued messages'] ol")?.children.length === ${count}`));
			await page.rest();
			return page.tab.evaluate<{ shown: number; held: number; cut: boolean }>(`((list) => {
				const { top } = list.getBoundingClientRect(), end = top + list.clientHeight;
				return { shown: list.clientHeight, held: list.scrollHeight, cut: [...list.children].some((row) => row.getBoundingClientRect().top < end - 1 && row.getBoundingClientRect().bottom > end + 1) };
			})(document.querySelector("[aria-label='Queued messages'] ol"))`);
		};
		const add = async (count: number) => {
			await send(page, `message ${count}, in words enough for two lines of a narrow window`);
			return queue(count);
		};
		// One message too tall for the list scrolls in it, until the agent takes it.
		await send(page, "tall ".repeat(700));
		const tall = await queue(1);
		expect([tall.held > tall.shown, (await add(2)).shown]).toEqual([true, tall.shown]);
		ace().play([{ tool: "bash", args: { command: "sleep 60" }, id: "held" }]);
		ace().reply(null);
		const one = await queue(1), two = await add(2);
		expect([one.held, two.shown > one.shown, two.held]).toEqual([one.shown, true, two.shown]);
		for (const count of [3, 4, 5]) await add(count);
		const wide = await add(6);
		expect([wide.shown > two.shown, wide.held > wide.shown, wide.cut]).toEqual([true, true, false]);
		await page.size(800, 320);
		const narrow = await queue(6);
		expect([narrow.held > wide.held, narrow.shown === wide.shown, narrow.cut]).toEqual([true, false, false]);
		await page.size(800);
		expect(await queue(6)).toEqual(wide);
		await page.press("button", "Stop response");
		await page.gone("button", "Stop response");
		await forget(page);
	}));
}, [wrapped, ended, refused, helped, team, longPlan, shortPlan, { ...wrapped, name: "tall" }, ...["blank", "planned", "older", "chosen"].map((name) => ({ ...wrapped, name, chats: [{ ...wrapped.chats[0]!, items: [], captions: undefined }] }))]);
