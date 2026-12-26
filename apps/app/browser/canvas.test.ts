// Why: a canvas runs a module its agent wrote, in a React root of its own, and shows one window's
// changes and pointer in another. Loading a module from a blob address, real pointers and a crash
// that stays in its tab exist only in a browser.
import { test } from "bun:test";

import { makeCanvas } from "./canvas";
import { describeAce } from "./setup";

describeAce("A live canvas", (use, ace) => {
	test("a change and a pointer in one window show in another", use(async (first) => {
		await first.press("button", "Channel other");
		await first.text("Answer 2");
		await makeCanvas(first, ace());
		await first.text("50 GB kept free");
		await use(async (second) => {
			await second.press("button", "Channel other");
			await second.text("50 GB kept free");
			await second.drag("slider", "Kept free", 5, 4);
			const moved = await second.wait("a moved floor", () => second.tab.evaluate<string | undefined>(
				`[...document.querySelectorAll("output")].map((value) => value.textContent).find((text) => text !== "50 GB kept free")`,
			));
			await first.text(moved);
			await first.wait("the other window's pointer", () => first.tab.evaluate<boolean>(
				`[...document.querySelectorAll("section[aria-label=Floor] [aria-hidden] > div")].some((pointer) => !pointer.hidden)`,
			));
		})();
	}));

	test("a canvas that throws says so in its tab, and the chat goes on", use(async (page) => {
		await makeCanvas(page, ace(), `export default () => function Broken() { throw new Error("No floor"); }`);
		await page.text("No floor");
		ace().play([{ text: "Still here" }]);
		await page.press("generic", "Message");
		await page.type("go");
		await page.press("button", "Send");
		await page.text("Still here");
	}));
});
