// Why: a file is dropped on the page but belongs to one message box, and which one takes it is settled
// by listeners on the page. Only a browser sends a real drop through them.
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "vite";

import type { Page } from "./page";
import { describeAce } from "./setup";

/** A page of Ace's origin and stylesheet that holds two shared message boxes and not Ace. Answers the middle of each. */
async function twoComposers(page: Page) {
	const built = await build({
		configFile: false,
		root: join(import.meta.dir, ".."),
		logLevel: "error",
		build: { write: false, minify: false, rollupOptions: { input: join(import.meta.dir, "two-composers.tsx"), output: { format: "iife", inlineDynamicImports: true } } },
	});
	const { output } = built as Extract<typeof built, { output: unknown }>;
	const styles = await page.tab.evaluate<string>("document.querySelector('link[rel=stylesheet]').href");
	await page.tab.navigate(styles);
	await page.tab.evaluate(`document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href: ${JSON.stringify(styles)} }))`);
	await page.tab.evaluate(output[0].code);
	return page.wait("two message boxes", async () => {
		const boxes = await page.tab.evaluate<{ x: number; y: number }[]>(`[...document.querySelectorAll("section [contenteditable=true]")].map((box) => {
			const { x, y, width, height } = box.getBoundingClientRect();
			return { x: x + width / 2, y: y + height / 2 };
		})`);
		return boxes.length === 2 && boxes;
	});
}

describeAce("Files in the message box", (use, ace) => {
	/** Drops these from the project, where `notes` is a folder that holds a file. */
	const drop = async (page: Page, x: number, y: number, names = ["note.txt"]) => {
		mkdirSync(join(ace().project, "notes"), { recursive: true });
		for (const file of ["note.txt", "notes/inside.txt"]) writeFileSync(join(ace().project, file), "hello");
		const files = names.map((name) => join(ace().project, name));
		for (const type of ["dragEnter", "dragOver", "drop"])
			await page.tab.send("Input.dispatchDragEvent", { type, x, y, data: { items: [], files, dragOperationsMask: 1 } });
		await Bun.sleep(200);
	};
	/** How many files each message box holds. */
	const held = (page: Page, box = "section") =>
		page.tab.evaluate<number[]>(`[...document.querySelectorAll(${JSON.stringify(box)})].map((box) => box.querySelectorAll('[aria-label="Remove attachment"]').length)`);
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
		expect(await held(page, "body")).toEqual([0]);
	}));

	test("a link dropped on the page is refused, and Ace stays in front", use(async (page) => {
		const data = { items: [{ mimeType: "text/uri-list", data: new URL("/elsewhere", ace().url).href }], dragOperationsMask: 1 };
		for (const type of ["dragEnter", "dragOver", "drop"])
			await page.tab.send("Input.dispatchDragEvent", { type, x: 700, y: 200, data });
		await Bun.sleep(1000);
		expect(await page.tab.evaluate("document.visibilityState")).toBe("visible");
	}));
});
