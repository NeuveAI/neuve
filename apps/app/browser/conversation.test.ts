// Why: the chat places each row at a height worked out before it is drawn, moves the keyboard by what
// is on screen and tells a screen reader what changed. Fonts, layout, focus and a live run settle
// all three, and tests without a browser have none of them.
import { expect, test } from "bun:test";

import type { Seed, SeedItem } from "../../../packages/channel/src/seed";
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
	failed: ["Failed", ", ran 1 step", "ok\n", ["tool_error", "Command exited with code 1"]],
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
		items: [{ author: "owner", text: "Go", at: new Date(AT).toISOString(), invoke: true }, say(AT + 1000, [], { stopReason: "error", errorMessage: "Overloaded" })],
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

/** Unfolds the turn that ends in `End <code>` and gives what its head said. */
const unfold = (page: Page, code: string) =>
	page.wait(`the turn ${code}`, () => page.tab.evaluate<string>(`(() => {
		const row = [...document.querySelectorAll("[data-slot=scroll-view] [style*='content-visibility']")].find((each) => each.textContent.includes("End ${code}"));
		const head = row?.querySelector("button[aria-controls$='-working']");
		if (head?.ariaExpanded === "false") head.click();
		return head?.textContent;
	})()`));

/** What a step's line tells a screen reader after its command, and whether it is marked as a failure. */
const step = (page: Page, id: string) =>
	page.wait(`the step ${id}`, () => page.tab.evaluate<[string, boolean] | false>(`(() => {
		const line = document.querySelector('[data-step="${id}"]')?.firstElementChild;
		return !!line && [(line.ariaLabel ?? line.textContent).split(", ").slice(1).join(", "), !!line.querySelector(".text-destructive")];
	})()`));

/** The space the chat leaves under each row. */
const GAP = 4;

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
			return Math.abs(taken + ${GAP} - given) < 1 ? [] : [row.textContent.slice(0, 40) + ": " + given + " given, " + taken + " taken"];
		});
	})()`);

/** Whether the counts of the steps under a group's name can be read whole. */
const counted = (page: Page) =>
	page.tab.evaluate<boolean>(`(() => {
		const words = [...document.querySelectorAll("button[aria-expanded] span")].find((each) => !each.children.length && each.textContent === "Ran 1 command");
		return !!words && words.scrollWidth <= words.clientWidth && words.getBoundingClientRect().right <= words.closest("button").getBoundingClientRect().right;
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

/** Each card whose state is cut short, that runs past its edge, whose button touches its top, whose footer squeezes its words beside its buttons, or that needs another height than the one counted for it. */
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
			if (state.scrollWidth > state.clientWidth) wrong.push(card + ", cuts " + state.textContent);
		const section = each.querySelector("section");
		if (section.scrollWidth > section.clientWidth) wrong.push(card + ", runs past its edge");
		const edge = section.getBoundingClientRect(), said = each.querySelector("footer > p"), words = said?.getBoundingClientRect();
		for (const button of each.querySelectorAll("footer :is(a, button), header :is(a, button):not([aria-expanded])")) {
			const { left, right, top, bottom } = button.getBoundingClientRect();
			if (left < edge.left + 8 || right > edge.right - 8) wrong.push(card + ", pushes out " + button.textContent);
			if (top < edge.top + 4) wrong.push(card + ", crowds its top edge with " + button.textContent);
			// Words that need more than one line have the footer's whole width.
			if (words && words.top < bottom && words.bottom > top && words.height > 1.5 * parseFloat(getComputedStyle(said).lineHeight)) wrong.push(card + ", squeezes its words beside " + button.textContent);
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
			if (!(await counted(page))) wrong.push(`${name} ${width}: a group's counts are cut off`);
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
		for (const [key, name] of [["ArrowDown", "Worked for"], ["Space", "Worked for"], ["ArrowDown", "bun test"], ["Space", "bun test"], ["ArrowDown", "wide wide"]] as const) {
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

	test("each card in each state is as tall as counted and shows its whole state, its footer's words and its buttons, at a phone's width and at the widest", use(async (page) => {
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
		expect(await told(page)).toEqual(["Neuve replied", "Neuve needs your input", "Neuve needs your input", "Neuve replied", "Neuve needs your input", "Neuve needs permission: Asked to run a command", "Neuve stopped"]);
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
		ace().play([{ tool: "bash", id: "slow", args: { command: "sleep 60" } }]);
		await send(page, "wait");
		await page.wait("the command to run", () => page.tab.evaluate<boolean>(`document.querySelector("[data-step=slow]")?.textContent.startsWith("Running") ?? false`));
		await page.rest();
		await page.press("button", "Stop response");
		await page.gone("button", "Stop response");
		await page.focuses("textbox", "Message");
		await page.rest();
		expect(await step(page, "slow")).toEqual(["Stopped", false]);
		await page.tab.send("Page.reload");
		await step(page, "slow");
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
		for (let presses = 0; presses < 10 && !(await at(page)).startsWith("git push"); presses++) await page.key("ArrowDown");
		expect(await at(page)).toStartWith("git push origin main, Denied");
		await page.key("Space");
		await page.find("DisclosureTriangle", "Details");
		await page.key("ArrowDown");
		expect(await at(page)).toBe("Details");
		ace().reply(null);
		await page.gone("button", "Stop response");
		await page.wait("the turn to fold", () => page.tab.evaluate<boolean>("!document.querySelector('[data-step=refused]')"));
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
			await page.text("Sending");
			expect(await places()).toBe(before);
			expect(await page.all("button", "Sending")).toHaveLength(1);
			// The round button's own look, not that of a main button that is off.
			expect(await page.tab.evaluate(`(() => {
				const button = document.querySelector("button[aria-label=Sending]");
				for (const each of button.getAnimations()) each.finish();
				const { backgroundColor, color, boxShadow } = getComputedStyle(button);
				return { backgroundColor, color, line: boxShadow.split(/, (?=rgb)/).at(-1) };
			})()`)).toEqual({ backgroundColor: "rgb(243, 239, 230)", color: "rgb(69, 65, 58)", line: "rgb(214, 206, 189) 0px 0px 0px 1px inset" });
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
	test("a recording says how long it has run without drawing the box again, and another channel ends it and keeps what was said", use(async (page) => {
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
		await page.find("timer");
		const time = () => page.tab.evaluate<string>(`document.querySelector("[role=timer]").textContent`);
		const later = async (than: string) => {
			await page.wait(`a time after ${than}`, async () => (await time()) !== than);
			return time();
		};
		const first = await later("0:00");
		expect(await redrawn(page)).toBe(true);
		expect([first, await later(first)]).toEqual([expect.stringMatching(/^0:0\d$/), expect.stringMatching(/^0:0\d$/)]);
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
		expect(await page.all("timer")).toEqual([]);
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
		await page.press("button", "Open Cellar");
		await page.focuses("tab", "Cellar");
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
}, [wrapped, ended, refused, helped, ...["blank", "older", "chosen"].map((name) => ({ ...wrapped, name, chats: [{ ...wrapped.chats[0]!, items: [], captions: undefined }] }))]);
