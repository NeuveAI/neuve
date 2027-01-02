// Why: while a list is open the menu takes the keyboard before the message box does, and only a browser
// has the focus, the keys and the accessibility tree that settle which of them a key belongs to.
import { expect, test } from "bun:test";

import { twoComposers } from "./composers";
import type { Page } from "./page";
import { describeAce } from "./setup";

const ALT = 1;
/** Command on a Mac, and Control elsewhere. */
const MOD = process.platform === "darwin" ? 4 : 2;
const SHIFT = 8;
const BOX = `document.querySelector('[role=textbox][aria-label="Message"]')`;

describeAce("Lists while typing", (use) => {
	const draft = (page: Page) => page.tab.evaluate<string>(`${BOX}.textContent.replaceAll("\\u00a0", " ").trim()`);
	const becomes = (page: Page, text: string) => page.wait(`the draft "${text}"`, async () => (await draft(page)) === text);

	/** Leaves the message box empty, with the keyboard on it. */
	const empty = async (page: Page) => {
		await page.press("textbox", "Message");
		await page.rest();
		await page.tab.evaluate(`getSelection().selectAllChildren(${BOX})`);
		await page.rest();
		await page.key("Backspace");
		await becomes(page, "");
	};

	/** What the message box tells a screen reader of the open list. */
	const read = (page: Page) => page.tab.evaluate<{ list: string | null; current: string | null; said: string }>(`(() => {
		const named = (attribute) => document.getElementById(${BOX}.getAttribute(attribute));
		return {
			list: named("aria-controls")?.role ?? null,
			current: named("aria-activedescendant")?.textContent ?? null,
			said: ${BOX}.parentElement.querySelector("[role=status]").textContent,
		};
	})()`);

	/** Presses Escape and Enter, and answers which of them the message box is given and not the menu. It acts on neither. */
	const offered = (page: Page, before = "") => page.tab.evaluate<string[]>(`(async () => {
		const given = [];
		const note = (event) => {
			if (!event.defaultPrevented) given.push(event.key);
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		${BOX}.addEventListener("keydown", note, true);
		${before}
		for (const key of ["Escape", "Enter"]) ${BOX}.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
		${BOX}.removeEventListener("keydown", note, true);
		return given;
	})()`);

	// The old lists were loose buttons that no screen reader was told of.
	test("a screen reader is told of the list, how much it holds and the item the arrows reach", use(async (page) => {
		await empty(page);
		await page.type(":smi");
		await page.find("listbox");
		await page.wait("the count said", async () => (await read(page)).said.startsWith("8 suggestions"));
		expect(await read(page)).toMatchObject({ list: "listbox", current: null });
		const items = await page.tab.evaluate<string[]>(`[...document.querySelectorAll("[role=listbox] [role=option]")].map((item) => item.textContent)`);
		expect(items).toHaveLength(8);
		await page.key("ArrowDown");
		await page.wait("the second item current", async () => (await read(page)).current === items[1]);
		await page.key("Enter");
		await becomes(page, items[1]!.split(" ")[0]!);
		await page.gone("listbox");
		expect(await read(page)).toMatchObject({ list: null, current: null });
		// The menu counts its items as it reads a letter, which is before the letter's search answers.
		await page.type(":rock");
		await page.rest();
		expect((await read(page)).said).toStartWith("8 suggestions");
		await page.type("e");
		await page.wait("the new count said", async () => (await read(page)).said.startsWith("3 suggestions"));
	}));

	// The menu takes Escape and Enter from the moment it reads a match, so it must never read one it has nothing for.
	test("Escape and Enter are the message box's when nothing matches, or once a list was closed", use(async (page) => {
		for (const text of ["@zzz", "&zzz", ":zzzz"]) {
			await empty(page);
			await page.type(text);
			await page.rest();
			expect(await offered(page)).toEqual(["Escape", "Enter"]);
		}
		await empty(page);
		await page.type("@");
		await page.find("listbox");
		await page.key("Escape");
		await page.gone("listbox");
		expect(await offered(page)).toEqual(["Escape", "Enter"]);
	}));

	// The menu leaves Option+Enter to the message box, which would send the half typed name.
	test("Option+Enter picks the current item of an open list, and does not send", use(async (page) => {
		await empty(page);
		await page.type("ask @neu");
		await page.find("listbox");
		await page.key("Enter", ALT);
		await page.gone("listbox");
		await becomes(page, "ask neuve");
		await empty(page);
		await page.type(":smi");
		await page.find("listbox");
		const first = await page.tab.evaluate<string>(`document.querySelector("[role=listbox] [role=option]").textContent`);
		await page.key("ArrowDown");
		await page.wait("another item current", async () => ![null, first].includes((await read(page)).current));
		const { current } = await read(page);
		await page.key("Enter", ALT);
		await becomes(page, current!.split(" ")[0]!);
	}));

	// The menu knows a closed list by its place, so it must hear that the sent text is gone.
	test("a list closed with Escape does not keep the next message's closed", use(async (page) => {
		await empty(page);
		await page.type("@");
		await page.find("listbox");
		await page.key("Escape");
		await page.gone("listbox");
		await page.key("Enter");
		await becomes(page, "");
		await page.type("@");
		await page.find("listbox");
	}));

	// Which of two equal letters went cannot be read from the text, and the closed list moves with it.
	test("a list closed with Escape stays closed as a doubled letter before it is corrected", use(async (page) => {
		await empty(page);
		await page.type("untill @neu");
		await page.find("listbox");
		await page.key("Escape");
		await page.gone("listbox");
		for (let left = 0; left < 5; left++) await page.key("ArrowLeft");
		await page.key("Backspace");
		await page.key("End");
		await page.type("v");
		await becomes(page, "until @neuv");
		expect(await offered(page)).toEqual(["Escape", "Enter"]);
	}));

	// Blocks take up places that hold no text, so a closed list moves by more than was typed.
	test("a list closed with Escape stays closed as a new list item comes before it, and as its own is quoted", use(async (page) => {
		await empty(page);
		await page.type("- one");
		await page.key("Enter", SHIFT);
		await page.type("two @neu");
		await page.find("listbox");
		await page.key("Escape");
		await page.gone("listbox");
		for (let left = 0; left < 9; left++) await page.key("ArrowLeft");
		await page.rest();
		await page.key("Enter", SHIFT);
		await page.type("half");
		await page.key("ArrowDown");
		await page.key("End");
		await page.rest();
		await page.press("button", "Blockquote");
		await page.type("v");
		const items = () => page.tab.evaluate<string[]>(`[...${BOX}.querySelectorAll("li > *")].map((line) => line.localName + " " + line.textContent)`);
		await page.wait("the letter", async () => (await items()).at(-1)!.endsWith("v"));
		expect(await items()).toEqual(["p one", "p half", "blockquote two @neuv"]);
		expect(await offered(page)).toEqual(["Escape", "Enter"]);
	}));

	/** Opens the list of two agents in a message box with no plan yet. */
	const agents = async (page: Page) => {
		await twoComposers(page);
		await empty(page);
		await page.type("ask @rev");
		await page.find("listbox");
	};
	const current = (page: Page, name: string) => page.wait(`${name} current`, () => page.tab.evaluate(`document.querySelector("[role=option][data-highlighted]")?.textContent === "${name}"`));

	// The message box updates for reasons of its own, and a list that starts again would name another agent.
	for (const [way, told, reach] of [
		["the arrows", "reviewer-ui", (page: Page) => page.key("ArrowDown")],
		// A screen reader is told of an item the arrows reach, not of one under the pointer.
		["the pointer", null, async (page: Page) => {
			const at = await page.tab.evaluate<{ x: number; y: number }>(`(({ x, y }) => ({ x: x + 20, y: y + 9 }))(document.querySelectorAll("[role=option]")[1].getBoundingClientRect())`);
			await page.moveTo(at.x, at.y);
			await page.moveTo(at.x + 2, at.y);
		}],
	] as const) {
		test(`the agent ${way} reached stays current as the first plan arrives`, use(async (page) => {
			await agents(page);
			await reach(page);
			await current(page, "reviewer-ui");
			await page.tab.evaluate(`dispatchEvent(new Event("plan"))`);
			await page.rest();
			expect((await read(page)).current).toBe(told);
			await page.key("Enter");
			await becomes(page, "ask reviewer-ui");
		}));
	}

	// The menu picks nothing itself once the person has moved, and Enter with nothing current does nothing.
	test("the first agent is current once the one the arrows reached is no longer listed", use(async (page) => {
		await agents(page);
		await page.key("ArrowDown");
		await current(page, "reviewer-ui");
		await page.tab.evaluate(`dispatchEvent(new Event("stop"))`);
		await current(page, "reviewer-api");
		await page.key("Enter");
		await becomes(page, "ask reviewer-api");
	}));

	// An agent is named for its role and what it works on, and the menu ends a match at 50 characters by itself.
	test("an agent with a long name is listed and picked once its name is typed out", use(async (page) => {
		await twoComposers(page);
		await empty(page);
		const name = "implementer-packages-ui-src-components-rich-text-text-editor-ts";
		await page.type(`ask @${name}`);
		await current(page, name);
		await page.key("Enter");
		await becomes(page, `ask ${name}`);
	}));

	// Quoting puts a part before the line and one after it, and the menu ends a list at a change its text is not in.
	test("the agent the arrows reached stays current as its line is quoted", use(async (page) => {
		await agents(page);
		await page.key("ArrowDown");
		await current(page, "reviewer-ui");
		await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: ".", code: "Period", windowsVirtualKeyCode: 190, modifiers: MOD | SHIFT });
		await page.wait("the quote", () => page.tab.evaluate(`!!document.querySelector("[contenteditable=true] blockquote")`));
		await page.rest();
		await page.key("Enter");
		await becomes(page, "ask reviewer-ui");
	}));

	// A list stays open as the window is left, and the menu closes only a list it has text for.
	test("the next message is sent after a draft with a list open was sent from another tab", use(async (page) => {
		// The other tests open the short channel, and this one is left with an agent at work.
		await page.press("button", "Channel other");
		await empty(page);
		await page.type("hello @");
		await page.find("listbox");
		await use(async (other) => {
			await other.press("button", "Channel other");
			// A chat's mode can come before the words of its draft.
			await other.wait("the draft", async () => (await draft(other)).endsWith("hello @"));
			await other.press("button", "Send");
			await becomes(page, "");
		})();
		await page.tab.front();
		await page.gone("listbox");
		await page.type("next one");
		await page.key("Enter");
		await becomes(page, "");
		await page.text("next one");
	}));

	// The menu closes for another window and for a canvas's frame alike, and a list that opens anew would name another agent.
	test("the agent the arrows reached stays current in another window and back, and a press in a frame closes the list", use(async (page) => {
		await agents(page);
		await page.key("ArrowDown");
		await current(page, "reviewer-ui");
		await page.visitAnotherTab();
		await current(page, "reviewer-ui");
		await page.tab.evaluate(`document.body.append(Object.assign(document.createElement("iframe"), { style: "position: fixed; inset: 0 auto auto 0; width: 80px; height: 80px" }))`);
		await page.pressAt(40, 40);
		await page.gone("listbox");
		await page.tab.evaluate(`${BOX}.focus()`);
		await page.find("listbox");
		await page.key("ArrowDown");
		await page.visitAnotherTab();
		await page.key("Enter");
		await becomes(page, "ask reviewer-ui");
	}));

	test("Escape and Enter are the message box's while emoji are looked for", use(async (page) => {
		await empty(page);
		// The editor reads what was typed before the awaited step ends, and the search answers after it.
		expect(await offered(page, `document.execCommand("insertText", false, ":smi"); await null;`)).toEqual(["Escape", "Enter"]);
		await page.find("listbox");
	}));

	test("a name typed out becomes its mark with the list open, and so does an emoji at its closing colon", use(async (page) => {
		await empty(page);
		await page.type("ask @neuve");
		await page.find("listbox");
		await page.type(" ");
		await page.gone("listbox");
		expect(await page.tab.evaluate(`${BOX}.querySelector("[data-mention-name]").dataset.mentionName`)).toBe("neuve");
		await page.type(":smile");
		await page.find("listbox");
		await page.type(":");
		await page.gone("listbox");
		await becomes(page, "ask neuve 😄");
	}));

	// A pinyin keyboard shows Latin letters until a word is chosen, so they can match while still being composed.
	test("Enter that ends a composed word picks nothing from the list", use(async (page) => {
		await empty(page);
		await page.type("@");
		await page.tab.send("Input.imeSetComposition", { text: "n", selectionStart: 1, selectionEnd: 1 });
		await page.find("listbox");
		await becomes(page, "@n");
		await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229 });
		await page.rest();
		expect(await draft(page)).toBe("@n");
		await page.tab.send("Input.insertText", { text: "你" });
		await becomes(page, "@你");
	}));

	test("a press picks an item, and leaving the window keeps the list", use(async (page) => {
		await empty(page);
		await page.type("ask @");
		await page.find("listbox");
		await page.visitAnotherTab();
		await page.press("option", "neuve");
		await page.gone("listbox");
		await page.focuses("textbox", "Message");
		await page.type("now");
		await becomes(page, "ask neuve now");
	}));

	// Popups take their motion by name in the stylesheet, so one it does not name only fades.
	test("the list opens and closes with the motion of Ace's other menus", use(async (page) => {
		await page.tab.evaluate(`motions = {}; document.addEventListener("animationstart", ({ target }) => {
			const [{ effect }] = target.getAnimations();
			(motions[target.dataset.slot] ??= []).push([effect.getTiming().duration, effect.getKeyframes()]);
		})`);
		/** How a popup that is opening opens, and then closes on Escape. */
		const motion = async (slot: string) => {
			const seen = (count: number) =>
				page.wait(`${count} motions of ${slot}`, async () => {
					const all = await page.tab.evaluate<unknown[]>(`motions["${slot}"] ?? []`);
					return all.length === count && all;
				});
			await seen(1);
			await page.key("Escape");
			return seen(2);
		};
		await empty(page);
		await page.type("@");
		const list = await motion("trigger-menu-content");
		await page.press("button", "New tab");
		// The list is over its line, where the menu is under its button, so each comes from its own side.
		const sideways = (motions: unknown) => JSON.parse(JSON.stringify(motions).replaceAll("0px, -4px, 0px", "0px, 4px, 0px"));
		expect(sideways(list)).toEqual(sideways(await motion("menu-content")));
	}));
});
