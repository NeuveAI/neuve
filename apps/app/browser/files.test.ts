// Why: a file is dropped on the page but belongs to one message box, and which one takes it is settled
// by listeners on the page. Only a browser sends a real drop through them.
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { twoComposers } from "./composers";
import type { Page } from "./page";
import { describeAce } from "./setup";

/** A picture of the screen, as a Mac names it: the time at its end tells it from the next one. */
const LONG = "Screenshot 2026-12-29 at 11.27.15 PM.png";
/** One point of colour: the only picture here that is one, whatever the others are called. */
const PICTURE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

describeAce("Files in the message box", (use, ace) => {
	/** Drops these from the project, where `notes` is a folder that holds a file. */
	const drop = async (page: Page, x: number, y: number, names = ["note.txt"]) => {
		mkdirSync(join(ace().project, "notes"), { recursive: true });
		for (const file of ["note.txt", LONG, "notes/inside.txt"]) writeFileSync(join(ace().project, file), "hello");
		writeFileSync(join(ace().project, "picture.png"), PICTURE);
		const files = names.map((name) => join(ace().project, name));
		for (const type of ["dragEnter", "dragOver", "drop"])
			await page.tab.send("Input.dispatchDragEvent", { type, x, y, data: { items: [], files, dragOperationsMask: 1 } });
		await Bun.sleep(200);
	};
	/** How many files each message box holds. */
	const held = (page: Page, box = "section") =>
		page.tab.evaluate<number[]>(`[...document.querySelectorAll(${JSON.stringify(box)})].map((box) => box.querySelectorAll('[aria-label^="Remove "]').length)`);
	/** Pastes into the box in this section, and answers its text. */
	const paste = (page: Page, box: string, data: Record<string, string>, picture: boolean) =>
		page.tab.evaluate<string>(`(async () => {
			const clipboardData = new DataTransfer(), editor = document.querySelector('[aria-label=${box}] [contenteditable=true]');
			for (const [type, value] of Object.entries(${JSON.stringify(data)})) clipboardData.setData(type, value);
			if (${picture}) clipboardData.items.add(new File(["x"], "picture.png", { type: "image/png" }));
			editor.focus();
			editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
			await new Promise((done) => setTimeout(done, 200));
			return editor.innerText.trim();
		})()`);

	test("with two message boxes, a file goes once to the one it was dropped on or pasted into", use(async (page) => {
		const [first, second] = await twoComposers(page);
		await drop(page, second!.x, second!.y);
		expect(await held(page)).toEqual([0, 1]);
		await drop(page, first!.x, first!.y);
		expect(await held(page)).toEqual([1, 1]);
		await drop(page, second!.x, second!.y, ["notes", "note.txt"]);
		expect(await held(page)).toEqual([1, 2]);
		await drop(page, 5, 5);
		const [one, two] = await held(page);
		expect(one! + two!).toBe(4);
		await paste(page, "Second", {}, true);
		expect(await held(page)).toEqual([one!, two! + 1]);
	}));

	// Spreadsheets and documents copy a picture of the text beside it, with or without its formatting.
	test("text copied with a picture of itself pastes as text", use(async (page) => {
		await twoComposers(page);
		expect(await paste(page, "First", { "text/plain": "4,100" }, true)).toBe("4,100");
		expect(await paste(page, "Second", { "text/plain": "4,100", "text/html": "<b>4,100</b>" }, true)).toBe("4,100");
		expect(await held(page)).toEqual([0, 0]);
	}));

	// Which file is which is only in its name, and removing one leaves the keyboard with nothing under it: a Space typed on another's button removes that too.
	test("on a phone's width each waiting file tells its whole name, a press that removes one leads to the text, and the keyboard removes one after another and ends there, and many under a long draft leave Send in reach", use(async (page) => {
		await page.size(800, 320);
		const { x, y } = await page.find("textbox", "Message");
		await drop(page, x, y, ["note.txt", LONG, "picture.png"]);
		for (const name of ["note.txt", LONG]) {
			const remove = await page.find("button", `Remove ${name}`);
			await page.moveTo(remove.x - 20, remove.y + 20);
			await page.wait(`the whole name ${name}`, () => page.tab.evaluate<boolean>(`[...document.querySelectorAll("[role=tooltip]")].some((hint) => {
				const { left, right, top } = hint.getBoundingClientRect();
				return hint.textContent === ${JSON.stringify(name)} && hint.scrollWidth <= hint.clientWidth && left >= 0 && right <= innerWidth && top >= 0;
			})`));
		}
		await page.moveTo(0, 0);
		await page.rest();
		// A picture the browser can't show has its file's kind.
		await page.wait("a kind, a kind and a picture", () => page.tab.evaluate<boolean>(`[...document.querySelectorAll("[aria-label=Attachments] li")]
			.map((tile) => tile.querySelector("img")?.clientWidth > 20 ? "picture" : tile.textContent).join() === "txt,png,picture"`));
		// Held, Enter removes one file: the last in the row, which leads to the one before it.
		await page.focus("button", "Remove picture.png");
		await page.hold("Enter");
		await page.focuses("button", `Remove ${LONG}`);
		expect(await held(page, "body")).toEqual([2]);
		await drop(page, x, y, ["picture.png"]);
		await page.press("button", "Remove picture.png");
		await page.focuses("textbox", "Message");
		await page.focus("button", "Remove note.txt");
		await page.key("Space");
		await page.focuses("button", `Remove ${LONG}`);
		await page.key("Space");
		await page.focuses("textbox", "Message");
		expect(await held(page, "body")).toEqual([0]);
		await page.touch();
		await drop(page, x, y, [LONG, ...Array.from({ length: 5 }, () => "note.txt")]);
		await page.rest();
		const remove = await page.find("button", `Remove ${LONG}`);
		await page.tap({ x: remove.x - 24, y: remove.y + 24 });
		await page.wait("the whole name under a finger", () => page.tab.evaluate<boolean>(`[...document.querySelectorAll("[role=tooltip]")].some((hint) => hint.textContent === ${JSON.stringify(LONG)})`));
		await page.tap(remove);
		await page.gone("button", `Remove ${LONG}`);
		// A phone's keyboard leaves about this much of the window.
		await page.size(360, 320);
		await page.type("some words that wrap ".repeat(24));
		await page.rest();
		expect(await held(page, "body")).toEqual([5]);
		expect(await page.missed("[class*='composer:footer']")).toEqual([]);
		// A window as narrow as a phone closes the sidebar for the next one too.
		await page.tab.evaluate("localStorage.clear()");
	}));

	test("a dropped folder is refused by name, and only a file dropped beside it is attached", use(async (page) => {
		const { x, y } = await page.find("textbox", "Message");
		await drop(page, x, y, ["notes"]);
		await page.text("notes wasn't attached");
		expect(await held(page, "body")).toEqual([0]);
		await drop(page, 700, 200, ["notes", "note.txt"]);
		expect(await held(page, "body")).toEqual([1]);
	}));

	test("a file dropped while a message is edited is refused, and the draft behind it stays as it was", use(async (page) => {
		await page.hover("StaticText", " Question 2");
		await page.press("button", "More");
		await page.press("menuitem", "Edit");
		await page.find("button", "Cancel edit");
		const { x, y } = await page.find("textbox", "Message");
		await drop(page, x, y);
		await drop(page, 700, 200, ["notes", "note.txt"]);
		await page.press("button", "Cancel edit");
		await page.gone("button", "Cancel edit");
		await page.focuses("textbox", "Message");
		expect(await held(page, "body")).toEqual([0]);
		await page.type("waiting");
		await page.hover("StaticText", " Question 2");
		await page.press("button", "More");
		await page.press("menuitem", "Edit");
		await page.find("button", "Save edit");
		await page.type("!");
		await page.press("button", "Save edit");
		await page.find("StaticText", " Question 2!");
		await page.gone("button", "Save edit");
		await page.focuses("textbox", "Message");
		// Held, Enter saves the edit and goes on repeating in the box behind it.
		await page.hover("StaticText", " Question 2!");
		await page.press("button", "More");
		await page.press("menuitem", "Edit");
		await page.find("button", "Save edit");
		await page.type("!");
		await page.hold("Enter", 0, 0, () => page.focuses("textbox", "Message").then(() => page.gone("button", "Save edit")));
		await page.find("StaticText", " Question 2!!");
		await page.rest();
		expect(await page.tab.evaluate<string>("document.activeElement.innerText.trim()")).toEndWith("waiting");
	}));

	test("a link dropped on the page is refused, and Ace stays in front", use(async (page) => {
		const data = { items: [{ mimeType: "text/uri-list", data: new URL("/elsewhere", ace().url).href }], dragOperationsMask: 1 };
		for (const type of ["dragEnter", "dragOver", "drop"])
			await page.tab.send("Input.dispatchDragEvent", { type, x: 700, y: 200, data });
		await Bun.sleep(1000);
		expect(await page.tab.evaluate("document.visibilityState")).toBe("visible");
	}));
});
