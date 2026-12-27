// Why: a change can be thousands of lines long, and what keeps the Diff tab usable is that only the
// lines near the screen are on the page. That is worked out from real layout and real scrolling,
// which tests without a browser do not have.
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { LONG_FILE_LINES, LONG_FILE_PATH, longNew } from "../../neuve-web/packages/ui/src/fixtures/long-file";
import { ATTACHED, EDITED } from "./ace";
import type { Page } from "./page";
import { describeAce } from "./setup";

/** Files changed beside the long one, listed before it. */
const SMALL = EDITED;

/** Lines in each of them, all changed: stacked they take twice the rows that they take side by side. */
const SMALL_LINES = 40;

/** The most lines the page may hold: several screens of them, and far fewer than the long file has. */
const ROWS = 400;

/** An expression over the open Diff tab: `scroller`, and `rows`, the diff lines on the page. */
const inDiff = (expression: string) => `(() => {
	const hosts = [...document.querySelectorAll("diffs-container")].filter((host) => host.getClientRects().length);
	let scroller = hosts[0];
	while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
	const rows = hosts.flatMap((host) => [...host.shadowRoot.querySelectorAll("[data-content] [data-line]")]);
	const { top, bottom } = scroller.getBoundingClientRect();
	const shown = rows.filter((row) => row.getBoundingClientRect().bottom > top && row.getBoundingClientRect().top < bottom);
	return ${expression};
})()`;

const openDiff = async (page: Page) => {
	await page.press("tab", "Diff");
	await page.wait("every file's lines", () => page.tab.evaluate<boolean>(inDiff(`rows.length > 0 && !document.body.textContent.includes("Loading diff for")`)));
	await page.rest();
};

/** The first line whole under the pane's file header. */
const place = (page: Page) => page.tab.evaluate<string>(inDiff("shown.find((row) => row.getBoundingClientRect().top >= top + 32).textContent"));

/** How far a file's header is below the top of the pane. */
const below = async (page: Page, file: string) => (await page.find("button", `Collapse ${file}`)).top - (await page.tab.evaluate<number>(inDiff("top")));

/** Opens the attached text file, and answers the point in the middle of its text. */
const openAttachment = async (page: Page) => {
	await page.press("button", "Channel other");
	await page.press("tab", "other");
	await page.press("button", `Open ${ATTACHED.name}`);
	const { x, y } = await page.find("dialog", ATTACHED.name);
	await page.rest();
	return { x, y };
};

/** How far the element that scrolls at a point has scrolled. */
const scrolled = (page: Page, { x, y }: { x: number; y: number }) =>
	page.tab.evaluate<number>(`(() => {
		let element = document.elementFromPoint(${x}, ${y});
		while (element.scrollHeight <= element.clientHeight || !/auto|scroll/.test(getComputedStyle(element).overflowY)) element = element.parentElement;
		return element.scrollTop;
	})()`);

describeAce("Ace's Diff tab", (use, ace) => {
	const write = (file: string, text: string) => {
		const path = join(ace().project, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};

	/** Lines that name their file, so that a reader's place in one can be told from the others. One is wider than the pane. */
	const small = (file: string, value: number) =>
		Array.from({ length: SMALL_LINES }, (_, line) => `export const ${file.replace(/\W/g, "_")}_${line} = ${value};${line === 3 ? ` // ${"wide ".repeat(80)}` : ""}\n`).join("");

	const tall = (value: number, lines: number) => Array.from({ length: lines }, (_, line) => `export const line${line} = ${value};\n`).join("");

	beforeAll(async () => {
		for (const file of SMALL) write(file, small(file, 1));
		const git = Bun.$.cwd(ace().project);
		await git`git add . && git -c user.name=Test -c user.email=test@example.invalid commit --quiet -m small`;
		for (const file of SMALL) write(file, small(file, 2));
		write(LONG_FILE_PATH, `${longNew.join("\n")}\n`);
	});

	test("a long file scrolls to its last line with few lines on the page", use(async (page) => {
		await openDiff(page);
		const counts: number[] = [];
		for (let at = 0; at <= 10; at++) {
			await page.tab.evaluate(inDiff(`void (scroller.scrollTop = scroller.scrollHeight * ${at / 10})`));
			await page.rest();
			// A blank screen would hold few lines too.
			expect(await page.tab.evaluate<number>(inDiff("shown.length"))).toBeGreaterThan(10);
			counts.push(await page.tab.evaluate<number>(inDiff("rows.length")));
		}
		expect(Math.max(...counts)).toBeLessThan(ROWS);
		const last = await page.tab.evaluate<string>(inDiff(`shown.at(-1).dataset.line`));
		expect(Number(last)).toBe(LONG_FILE_LINES);
	}));

	test("choosing a file in the tree brings its header to the top", use(async (page) => {
		await openDiff(page);
		await page.press("button", "Show file tree");
		await page.press("treeitem", "small-20.ts");
		await page.rest();
		expect(await below(page, EDITED[19]!)).toBeWithin(0, 32);
	}));

	// The tree is outside the diff, so nothing pressed there tells the diff to let go of the file.
	test.each([["as soon as the page reaches it", false], ["once the page is still", true]])("after choosing a far file, Shift+Tab %s brings the code it focuses into view", (_, still) => use(async (page) => {
		await openDiff(page);
		await page.press("button", "Show file tree");
		await page.press("treeitem", "small-20.ts");
		await page.wait("the page reaches the file", () => page.tab.evaluate<boolean>(inDiff("scroller.scrollTop > 0")));
		if (still) await page.rest();
		const focused = "(document.activeElement.shadowRoot?.activeElement ?? document.activeElement)";
		do await page.key("Tab", 8);
		while (!(await page.tab.evaluate<boolean>(inDiff("scroller.contains(document.activeElement)"))));
		await page.rest();
		const { above, below } = await page.tab.evaluate<{ above: number; below: number }>(inDiff(`(({ y, bottom: end }) => ({ above: end - top, below: bottom - y }))(${focused}.getBoundingClientRect())`));
		expect(above, "The focused code isn't above the pane").toBeGreaterThan(0);
		expect(below, "The focused code isn't below the pane").toBeGreaterThan(0);
	})());

	test("drawing every file again lays the page out fewer times than there are files", use(async (page) => {
		await openDiff(page);
		const { layouts } = await page.cost(() => page.press("button", "Switch to split diff"));
		expect(layouts).toBeLessThan(SMALL.length);
	}));

	test("a tall change to a file above keeps the reader's lines in place in every painted frame", use(async (page) => {
		write(SMALL[0]!, tall(1, 120));
		await openDiff(page);
		await page.tab.evaluate(inDiff("void (scroller.scrollTop = scroller.scrollHeight / 2)"));
		await page.rest();
		const first = inDiff("[shown[0].textContent, shown[0].getBoundingClientRect().top]");
		const before = await page.tab.evaluate(first);
		// A message posted while a frame is made arrives once that frame is painted.
		await page.tab.evaluate(`(() => {
			const { port1, port2 } = new MessageChannel();
			window.__shown = [];
			port1.onmessage = () => __shown.push(${inDiff("shown.length")});
			requestAnimationFrame(function each() {
				port2.postMessage(0);
				requestAnimationFrame(each);
			});
		})()`);
		write(SMALL[0]!, tall(2, 121));
		await page.wait("the new total", () => page.tab.evaluate<boolean>(`document.body.textContent.includes("+${(SMALL.length - 1) * SMALL_LINES + 121}-${SMALL.length * SMALL_LINES}")`));
		await page.rest();
		expect(await page.tab.evaluate(first)).toEqual(before);
		expect(await page.tab.evaluate<number>("Math.min(...__shown)")).toBeGreaterThan(10);
	}));

	test("pressing a file an agent edited opens the Diff tab at that file", use(async (page) => {
		await page.press("button", "Channel other");
		await page.press("button", `Show ${EDITED.length - 5} more files`);
		await page.press("button", EDITED[19]!);
		await page.find("button", `Collapse ${EDITED[19]}`);
		await page.rest();
		expect(await below(page, EDITED[19]!)).toBeWithin(0, 32);
	}));

	test("switching to split and back keeps the reader's line", use(async (page) => {
		await openDiff(page);
		await page.press("button", "Show file tree");
		await page.press("treeitem", "small-20.ts");
		await page.rest();
		// Turning the wheel takes the page over from the jump.
		const { x, y } = await page.find("button", `Collapse ${EDITED[19]}`);
		await page.wheel(x, y, 200);
		await page.rest();
		const before = await place(page);
		expect(before).toContain("small_20_ts");
		for (const style of ["split", "unified"]) {
			await page.press("button", `Switch to ${style} diff`);
			await page.rest();
			expect(await place(page)).toEqual(before);
		}
	}));

	test("closing a file from inside it leaves its header at the top", use(async (page) => {
		write(SMALL[0]!, tall(1, 120));
		await openDiff(page);
		await page.tab.evaluate(inDiff("void (scroller.scrollTop = 1500)"));
		await page.rest();
		await page.press("button", `Collapse ${SMALL[0]}`);
		await page.rest();
		const { top } = await page.find("button", `Expand ${SMALL[0]}`);
		expect(top - (await page.tab.evaluate<number>(inDiff("top")))).toBeWithin(0, 32);
	}));

	test("after a click in the code, Page Down scrolls it, End reaches the end and Home the top", use(async (page) => {
		await openDiff(page);
		const { x, y } = await page.tab.evaluate<{ x: number; y: number }>(inDiff("(({ x, y }) => ({ x: x + 60, y: y + 5 }))(shown[5].getBoundingClientRect())"));
		await page.pressAt(x, y);
		await page.key("End");
		await page.rest();
		expect(await page.tab.evaluate<number>(inDiff("scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop"))).toBeLessThan(1);
		await page.key("Home");
		await page.rest();
		expect(await scrolled(page, { x, y })).toBe(0);
		await page.key("PageDown");
		await page.rest();
		expect(await scrolled(page, { x, y })).toBeGreaterThan(0);
	}));

	test("with the keyboard alone, Tab reaches a file's wide code, Page Down reads on past the file, and Tab goes on from there", use(async (page) => {
		await openDiff(page);
		const focused = () => page.tab.evaluate<string>("(document.activeElement.shadowRoot?.activeElement ?? document.activeElement).outerHTML");
		while (!(await focused()).startsWith("<code")) await page.key("Tab");
		for (let press = 1; press <= 12; press++) {
			const before = await page.tab.evaluate<number>(inDiff("scroller.scrollTop"));
			await page.key("PageDown");
			await page.rest();
			expect(await page.tab.evaluate<number>(inDiff("scroller.scrollTop"))).toBeGreaterThan(before);
		}
		const before = await page.tab.evaluate<number>(inDiff("scroller.scrollTop"));
		do await page.key("Tab");
		while (!(await focused()).startsWith("<button"));
		await page.rest();
		expect(Math.abs((await page.tab.evaluate<number>(inDiff("scroller.scrollTop"))) - before)).toBeLessThan(await page.tab.evaluate<number>(inDiff("scroller.clientHeight * 2")));
	}));

	test("dragging over an attachment selects its text", use(async (page) => {
		const { x, y } = await openAttachment(page);
		expect(await page.select({ x: x - 300, y }, { x: x - 300, y: y + 60 })).toMatch(/link\d+[^]*link\d+/);
	}));

	test("select all takes an attachment's text and nothing else", use(async (page) => {
		const { x, y } = await openAttachment(page);
		await page.pressAt(x, y);
		const lines = (await page.selectAll()).trim().split("\n");
		expect([lines.length, lines[0]]).toEqual([ATTACHED.lines, 'export const link1 = "1";']);
	}));

	test("Page Down and End scroll an attachment, once open and after a press in it", use(async (page) => {
		const { x, y } = await openAttachment(page);
		await page.key("PageDown");
		await page.rest();
		expect(await scrolled(page, { x, y })).toBeGreaterThan(0);
		await page.pressAt(x, y);
		for (const key of ["PageDown", "End"]) {
			const before = await scrolled(page, { x, y });
			await page.key(key);
			await page.rest();
			expect(await scrolled(page, { x, y })).toBeGreaterThan(before);
		}
	}));
});
