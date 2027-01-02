// Why: a change can be thousands of lines long, and what keeps the Diff tab usable is that only the
// lines near the screen are on the page. That is worked out from real layout and real scrolling,
// which tests without a browser do not have.
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { LONG_FILE_LINES, LONG_FILE_PATH, longNew } from "../../neuve-web/packages/ui/src/fixtures/long-file";
import { ATTACHED, EDITED } from "./ace";
import type { Page } from "./page";
import { describeAce } from "./setup";

/** Files changed beside the long one, listed before it. */
const SMALL = EDITED;

/** Lines in each of them, all changed: stacked they take twice the rows that they take side by side. */
const SMALL_LINES = 40;

/** A file with one line changed, far from both its ends. */
const GAP = "src/gap.ts";
const GAP_LINES = 100;
const GAP_LINE = 61;

/** What the row after a file's last change says until the file is read whole. */
const UNKNOWN = "More unchanged context may be available";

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

/** Presses a file in the list beside the diff. */
const choose = async (page: Page, file: string) => {
	const name = `Uncommitted/${file}`;
	await page.find("button", name);
	await page.tab.evaluate(`[...document.querySelectorAll("nav button")].find((button) => button.ariaLabel === ${JSON.stringify(name)}).scrollIntoView({ block: "nearest" })`);
	await page.press("button", name);
};

/** The first line whole under the pane's file header. */
const place = (page: Page) => page.tab.evaluate<string>(inDiff("shown.find((row) => row.getBoundingClientRect().top >= top + 44).textContent"));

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
	/** Writes a file of the project whole at once, so that Ace never reads it half written. */
	const write = (file: string, text: string) => {
		const path = join(ace().project, file), whole = join(ace().project, "../written");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(whole, text);
		renameSync(whole, path);
	};

	/** Lines that name their file, so that a reader's place in one can be told from the others. One is wider than the pane. */
	const small = (file: string, value: number) =>
		Array.from({ length: SMALL_LINES }, (_, line) => `export const ${file.replace(/\W/g, "_")}_${line} = ${value};${line === 3 ? ` // ${"wide ".repeat(80)}` : ""}\n`).join("");

	/** The file above, `value` being what its changed line says. */
	const gap = (value: number, lines = GAP_LINES) => Array.from({ length: lines }, (_, line) => `export const gap${line + 1} = ${line + 1 === GAP_LINE ? value : 0};\n`).join("");

	const tall = (value: number, lines: number) => Array.from({ length: lines }, (_, line) => `export const line${line} = ${value};\n`).join("");

	beforeAll(async () => {
		for (const file of SMALL) write(file, small(file, 1));
		write(GAP, gap(1));
		const git = Bun.$.cwd(ace().project);
		await git`git add . && git -c user.name=Test -c user.email=test@example.invalid commit --quiet -m small`;
		for (const file of SMALL) write(file, small(file, 2));
		write(GAP, gap(2));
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

	test("choosing a file in the list brings its header to the top", use(async (page) => {
		await openDiff(page);
		await choose(page, EDITED[19]!);
		await page.rest();
		expect(await below(page, EDITED[19]!)).toBeWithin(0, 32);
	}));

	// The list is outside the diff, so nothing pressed there tells the diff to let go of the file.
	test.each([["as soon as the page reaches it", false], ["once the page is still", true]])("after choosing a far file, Tab %s brings the code it focuses into view", (_, still) => use(async (page) => {
		await openDiff(page);
		await choose(page, EDITED[19]!);
		await page.wait("the page reaches the file", () => page.tab.evaluate<boolean>(inDiff("scroller.scrollTop > 0")));
		if (still) await page.rest();
		const focused = "(document.activeElement.shadowRoot?.activeElement ?? document.activeElement)";
		do await page.key("Tab");
		while (!(await page.tab.evaluate<boolean>(inDiff("scroller.contains(document.activeElement)"))));
		await page.rest();
		const { above, below } = await page.tab.evaluate<{ above: number; below: number }>(inDiff(`(({ y, bottom: end }) => ({ above: end - top, below: bottom - y }))(${focused}.getBoundingClientRect())`));
		expect(above, "The focused code isn't above the pane").toBeGreaterThan(0);
		expect(below, "The focused code isn't below the pane").toBeGreaterThan(0);
	})());

	test("the list of files is one Tab stop, where the arrows, Home and End move from file to file", use(async (page) => {
		await openDiff(page);
		const at = () => page.tab.evaluate<string>("document.activeElement.ariaLabel");
		const down = () => page.tab.evaluate<number>(inDiff("scroller.scrollTop"));
		await page.focus("searchbox", "Search files");
		await page.key("Tab");
		const first = await at();
		await page.key("Tab");
		expect(await page.tab.evaluate<boolean>("!document.activeElement.closest('nav')")).toBe(true);
		await page.key("Tab", 8);
		expect(await at()).toBe(first);
		await page.key("ArrowDown");
		const second = await at();
		await page.key("End");
		const last = await at();
		expect(new Set([first, second, last]).size).toBe(3);
		await page.key("Home");
		await page.rest();
		expect([await at(), await down()]).toEqual([first, 0]);
	}));

	// Where there is less room the list is in a popover, which would give the keyboard back to its button.
	test.each([1280, 800])("at %ipx, a file chosen with the keyboard has it on its header, and Tab goes on from there", (width) => use(async (page) => {
		await page.size(800, width);
		await openDiff(page);
		const down = () => page.tab.evaluate<number>(inDiff("scroller.scrollTop"));
		if (width === 800) await page.press("button", "Files");
		await page.focus("button", `Uncommitted/${EDITED[19]}`);
		// Held, as a slow press is: the header it goes to must not take the repeats for a press of its own.
		await page.hold("Enter");
		await page.focuses("button", `Collapse ${EDITED[19]}`);
		await page.rest();
		const there = await down();
		expect(there).toBeGreaterThan(0);
		await page.key("Tab");
		await page.rest();
		const beside = `!!document.activeElement.parentElement.querySelector("button[aria-label='Collapse ${EDITED[19]}']")`;
		expect([await page.tab.evaluate<boolean>(beside), await down()]).toEqual([true, there]);
	})());

	test("drawing every file again lays the page out fewer times than there are files", use(async (page) => {
		await openDiff(page);
		const { layouts } = await page.cost(() => page.press("radio", "Split"));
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
		await page.wait("the new total", () => page.tab.evaluate<boolean>(`document.body.textContent.includes("+${(SMALL.length - 1) * SMALL_LINES + 121 + 1}−${SMALL.length * SMALL_LINES + 1}")`));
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
		await choose(page, EDITED[19]!);
		await page.rest();
		// Turning the wheel takes the page over from the jump.
		const { x, y } = await page.find("button", `Collapse ${EDITED[19]}`);
		await page.wheel(x, y, 200);
		await page.rest();
		const before = await place(page);
		expect(before).toContain("small_20_ts");
		for (const layout of ["Split", "Stacked"]) {
			await page.press("radio", layout);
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
		await page.press("button", "Wrap long lines");
		await page.rest();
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
		// The keyboard can still be in a file scrolled past, while the page counts it as near.
		expect(Math.abs((await page.tab.evaluate<number>(inDiff("scroller.scrollTop"))) - before)).toBeLessThan(await page.tab.evaluate<number>(inDiff(`scroller.clientHeight + ${SMALL_LINES * 2} * 24`)));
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

	/** Opens the Diff tab at the file with one line changed, and counts from there what the page asks of each file whole. */
	const openGap = async (page: Page) => {
		await page.tab.evaluate(`(() => {
			const { send } = WebSocket.prototype;
			window.__whole = 0;
			WebSocket.prototype.send = function (data) {
				if (data.includes('"whole":true')) {
					__whole++;
					if (window.__refuse) data = data.replace("${GAP}", "../${GAP}");
				}
				if (window.__hold && data.includes('"op":"changes"')) return;
				return send.call(this, data);
			};
		})()`);
		await openDiff(page);
		await choose(page, GAP);
		await page.rest();
	};

	/** The lines of that file on the page, by number, and what its rows of unchanged lines say. */
	const inGap = (page: Page) =>
		page.tab.evaluate<{ lines: number[]; rows: string[]; text: string }>(`(() => {
			const header = [...document.querySelectorAll("[aria-label]")].find((element) => element.ariaLabel === "Viewed ${GAP}");
			const root = header.closest("section").querySelector("diffs-container").shadowRoot;
			const lines = [...root.querySelectorAll("[data-content] [data-line]")];
			return {
				lines: [...new Set(lines.map((line) => Number(line.dataset.line)))],
				rows: [...root.querySelectorAll("[data-content] [data-unmodified-lines], [data-unmodified-lines]")].map((row) => row.textContent).filter((text, index, all) => all.indexOf(text) === index),
				text: lines.map((line) => line.textContent).join(""),
			};
		})()`);

	const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
	const whole = (page: Page) => page.tab.evaluate<number>("__whole");

	test("unchanged lines open 20 at a time or all at once under the row pressed, and the file is read whole only once one is asked for", use(async (page) => {
		// Tall enough for the rows at both ends of the lines opened.
		await page.size(1200);
		await openGap(page);
		const row = (await page.find("button", "Expand unchanged lines below")).top;
		expect(await whole(page)).toBe(0);
		expect((await inGap(page)).lines).toEqual(numbers(58, 64));
		await page.press("button", "Expand unchanged lines below");
		await page.wait("20 more lines above", async () => (await inGap(page)).lines.length === 27);
		expect(await inGap(page)).toMatchObject({ lines: numbers(38, 64), rows: ["37 unchanged lines", "36 unchanged lines"] });
		expect((await page.find("button", "Expand unchanged lines below")).top).toBe(row);
		await page.press("button", "Expand unchanged lines above");
		await page.wait("20 more lines below", async () => (await inGap(page)).lines.length === 47);
		expect(await inGap(page)).toMatchObject({ lines: numbers(38, 84), rows: ["37 unchanged lines", "16 unchanged lines"] });
		await page.press("button", "Expand all");
		await page.wait("every line above", async () => (await inGap(page)).lines.length === 84);
		expect((await inGap(page)).rows).toEqual(["16 unchanged lines"]);
		expect(await whole(page)).toBe(1);
	}));

	/** What is wrong with how the rows of unchanged lines are drawn: "Expand all" is whole and beside its count, whose number shows, and a row without a count says so, whole but where half a phone's width cuts it short. */
	const misplaced = (page: Page) =>
		page.tab.evaluate<string[]>(`(() => {
			const header = [...document.querySelectorAll("[aria-label]")].find((element) => element.ariaLabel === "Viewed ${GAP}");
			const root = header.closest("section").querySelector("diffs-container").shadowRoot;
			const box = (node, length) => { const words = document.createRange(); words.selectNodeContents(node); if (length) words.setEnd(node, length); return words.getBoundingClientRect(); };
			const at = (x, y) => root.elementFromPoint(x, y);
			const buttons = [...root.querySelectorAll("[data-expand-all-button]")].filter((button) => button.checkVisibility());
			// Split, the line numbers' column holds a copy of the count, for its buttons alone to show.
			const words = [...root.querySelectorAll("[data-unmodified-lines]")].filter((copy) => copy.checkVisibility() && box(copy).left < copy.closest("[data-separator-wrapper]").getBoundingClientRect().right);
			const counts = words.filter((count) => count.dataset.hiddenRange);
			if (counts.length !== new Set(counts.map((count) => count.getBoundingClientRect().top)).size) return ["its count drawn twice"];
			const unknown = words.filter((count) => !count.dataset.hiddenRange);
			// Its words that can be seen.
			const read = unknown.flatMap((copy) => {
				copy.scrollIntoView({ block: "center" });
				const text = copy.firstChild, found = [];
				for (const { index, 0: word } of text.data.matchAll(/\\S+/g)) {
					const range = document.createRange();
					range.setStart(text, index);
					range.setEnd(text, index + word.length);
					const { left, right, top, bottom } = range.getBoundingClientRect();
					if ([left + 1, right - 1].every((x) => [top + 3, bottom - 3].every((y) => at(x, y) === copy))) found.push(word);
				}
				return found;
			}).join(" ");
			return [
				// Its ground runs to the row's end.
				...(unknown.every((copy) => { const file = root.host.getBoundingClientRect(), { top, height } = copy.closest("[data-separator]").getBoundingClientRect(), end = at(file.right - 4, top + height / 2); return end?.closest("[data-separator-wrapper]"); }) ? [] : ["its row stops short"]),
				...(unknown.length > 1 ? ["its words drawn twice"] : []),
				...(unknown.length === 0 || read === "${UNKNOWN}" || (innerWidth < 400 && root.querySelector("[data-diff-type=split]") && read === "More") ? [] : ["only says " + read]),
				...(buttons.length === 0 ? ["none is drawn"] : []),
				...buttons.flatMap((button) => {
					button.scrollIntoView({ block: "center" });
					const row = button.closest("[data-separator]").getBoundingClientRect();
					const { left, right, top, bottom } = box(button);
					const count = counts.find((count) => { const { y, height } = count.getBoundingClientRect(); return y + height / 2 > row.top && y + height / 2 < row.bottom; });
					const number = box(count.firstChild, count.textContent.match(/^\\d+/)[0].length);
					const middle = (row.top + row.bottom) / 2;
					return [
						...(at(left + 2, middle) === button && at(right - 2, middle) === button ? [] : ["cut off"]),
						...(top >= row.top && bottom <= row.bottom ? [] : ["off its row"]),
						...(row.height >= (matchMedia("(pointer: coarse)").matches ? 44 : 32) ? [] : ["in a low row"]),
						...(count.getBoundingClientRect().right <= left ? [] : ["over the count"]),
						...(at(number.left + 1, middle) === count && at(number.right + 10, middle) === count ? [] : ["without its number"]),
					];
				}),
			];
		})()`);

	test("a row of unchanged lines says all it has to, and Expand all is whole beside its count, stacked and split, wrapped and not, at a desk and on a phone", use(async (page) => {
		// Changes at both ends of a count of four digits, so that its row has an arrow for each.
		const lines = 1500;
		const commit = () => Bun.$`git -c user.name=Test -c user.email=test@example.invalid commit --quiet -m gap ${GAP}`.cwd(ace().project);
		write(GAP, gap(1, lines));
		await commit();
		write(GAP, gap(2, lines).replace(`gap${lines - 40} = 0`, `gap${lines - 40} = 2`));
		await openGap(page);
		await page.wait("the count", async () => (await inGap(page)).rows.includes("1392 unchanged lines"));
		await page.press("button", "Files");
		for (const [device, width] of [["desk", 1280], ["phone", 320]] as const) {
			if (device === "phone") await page.touch();
			await page.size(800, width);
			for (const layout of ["Stacked", "Split"]) {
				await page.press("radio", layout);
				for (const wrap of [false, true]) {
					await page.press("button", "Wrap long lines");
					await page.rest();
					expect([device, layout, wrap, ...(await misplaced(page))]).toEqual([device, layout, wrap]);
				}
			}
		}
		// On a phone the button is on the row's other half.
		await page.tab.evaluate(inDiff(`hosts.find((host) => host.shadowRoot.querySelector("[data-separator]")).shadowRoot.querySelector("[data-separator]").scrollIntoView({ block: "center" })`));
		await page.rest();
		await page.press("button", "Expand all");
		await page.wait("the lines it hid", async () => (await inGap(page)).lines.length > 40);
		write(GAP, gap(1));
		await commit();
		write(GAP, gap(2));
		// A window as narrow as a phone closes the sidebar for the next page too.
		await page.tab.evaluate("localStorage.clear()");
	}));

	test.each(["at a desk", "side by side on a phone, near the end of the page"])("a row past which the file has no more lines goes at one press, and the code and the keyboard stay, %s", (where) => use(async (page) => {
		write(GAP, gap(1).replace(`gap${GAP_LINES - 3} = 0`, `gap${GAP_LINES - 3} = 2`));
		await openGap(page);
		await page.wait("the change", async () => (await inGap(page)).rows.join() === `93 unchanged lines,${UNKNOWN}`);
		if (where !== "at a desk") {
			await page.press("button", "Collapse all diffs");
			await choose(page, GAP);
			await page.rest();
			await page.press("button", `Expand ${GAP}`);
			await page.press("button", "Files");
			await page.press("radio", "Split");
			await page.size(1800, 320);
			await page.rest();
			// The page would be too short to stay here if the file's wrapped lines were counted as one row each.
			await page.tab.evaluate(inDiff("void (scroller.scrollTop += rows.at(-1).getBoundingClientRect().top - top - 100)"));
		}
		await page.rest();
		const last = () => page.tab.evaluate<{ top: number; after: number; focused: boolean }>(`(() => {
			const section = [...document.querySelectorAll("[aria-label]")].find((element) => element.ariaLabel === "Viewed ${GAP}").closest("section");
			const host = section.querySelector("diffs-container");
			const { top, bottom } = [...host.shadowRoot.querySelectorAll("[data-content] [data-line]")].at(-1).getBoundingClientRect();
			return { top, after: Math.round(section.getBoundingClientRect().bottom - bottom), focused: document.activeElement === host };
		})()`);
		const { top } = await last();
		await page.tab.evaluate(inDiff(`hosts.map((host) => host.shadowRoot.querySelector("[data-separator-last] [data-expand-button]")).find(Boolean).focus({ preventScroll: true })`));
		await page.key("Enter");
		await page.wait("the row to go", async () => (await inGap(page)).rows.join() === "93 unchanged lines");
		await page.rest();
		expect(await last()).toEqual({ top, after: 1, focused: true });
		expect((await inGap(page)).lines).toEqual(numbers(94, 100));
		expect(await whole(page)).toBe(1);
		write(GAP, gap(2));
		// A window as narrow as a phone closes the sidebar for the next page too.
		await page.tab.evaluate("localStorage.clear()");
	})());

	// Folding takes the lines off the page, so what was opened in them has to live past them.
	test("lines opened in a file stay open when it is folded, by its arrow, its mark or all at once, and opened again", use(async (page) => {
		// Tall enough for the rows at both ends of the lines opened.
		await page.size(1200);
		await openGap(page);
		await page.press("button", "Expand unchanged lines below");
		await page.wait("20 more lines", async () => (await inGap(page)).lines.length === 27);
		const opened = await inGap(page);
		const folded = () => page.tab.evaluate<boolean>(`![...document.querySelectorAll("[aria-label]")].find((element) => element.ariaLabel === "Viewed ${GAP}").closest("section").querySelector("diffs-container")`);
		for (const [role, fold, open] of [["button", `Collapse ${GAP}`, `Expand ${GAP}`], ["checkbox", `Viewed ${GAP}`, `Viewed ${GAP}`], ["button", "Collapse all diffs", "Expand all diffs"]] as const) {
			await page.press(role, fold);
			await page.wait("the file folded", folded);
			await page.press(role, open);
			await choose(page, GAP);
			await page.wait("its lines", async () => !(await folded()) && (await inGap(page)).lines.length > 0);
			await page.rest();
			expect([fold, await inGap(page)]).toEqual([fold, opened]);
		}
		// It still opens more, of the file already read.
		await page.press("button", "Expand unchanged lines above");
		await page.wait("20 more lines below", async () => (await inGap(page)).lines.length === 47);
		expect(await whole(page)).toBe(1);
	}));

	test("stacked, a line has its old and its new number, each where it has one, and its code starts where the others' does", use(async (page) => {
		// A line put before the changed one, so that the two numbers differ after it.
		write(GAP, gap(2).replace("gap60 = 0;", "gap60 = 0;\nexport const more = 1;"));
		await openGap(page);
		await page.wait("the new line", async () => (await inGap(page)).text.includes("more = 1"));
		await page.rest();
		const drawn = await page.tab.evaluate<{ numbers: string[]; starts: number[]; heights: number[] }>(`(() => {
			const root = [...document.querySelectorAll("[aria-label]")].find((element) => element.ariaLabel === "Viewed ${GAP}").closest("section").querySelector("diffs-container").shadowRoot;
			const cells = [...root.querySelectorAll("[data-gutter] [data-column-number]")], lines = [...root.querySelectorAll("[data-content] [data-line]")];
			const start = (line) => { const words = document.createRange(); words.selectNodeContents(line); return Math.round(words.getBoundingClientRect().left); };
			return {
				numbers: cells.map((cell) => [...cell.children].map((number) => number.textContent || "-").join(" ")),
				starts: [...new Set(lines.map(start))],
				heights: [...new Set(lines.map((line) => line.getBoundingClientRect().height))],
			};
		})()`);
		write(GAP, gap(2));
		expect(drawn).toEqual({ numbers: ["58 58", "59 59", "60 60", "61 -", "- 61", "- 62", "62 63", "63 64", "64 65"], starts: [expect.any(Number)], heights: [24] });
	}));

	test("with the keyboard, Enter opens unchanged lines again and again from the same row", use(async (page) => {
		await openGap(page);
		const focused = () => page.tab.evaluate<string>("(document.activeElement.shadowRoot?.activeElement ?? document.activeElement).ariaLabel");
		await page.focus("checkbox", `Viewed ${GAP}`);
		do await page.key("Tab");
		while ((await focused()) !== "Expand unchanged lines below");
		await page.key("Enter");
		await page.wait("20 more lines", async () => (await inGap(page)).lines.length === 27);
		expect(await focused()).toBe("Expand unchanged lines below");
		await page.key("Enter");
		await page.wait("20 more lines again", async () => (await inGap(page)).lines.length === 47);
		const all = () => page.tab.evaluate<string | undefined>("document.activeElement.shadowRoot?.activeElement?.textContent");
		while ((await all()) !== "Expand all") await page.key("Tab");
		await page.key("Enter");
		await page.wait("every line above", async () => (await inGap(page)).lines[0] === 1);
	}));

	test("a file that can't be read whole says so in its row, and the rest of its diff stays", use(async (page) => {
		await openGap(page);
		const before = await inGap(page);
		await page.tab.evaluate("void (__refuse = true)");
		await page.press("button", "Expand unchanged lines below");
		await page.wait("the row says so", async () => (await inGap(page)).rows.includes("57 unchanged lines couldn’t be shown"));
		expect(await inGap(page)).toEqual({ ...before, rows: ["57 unchanged lines couldn’t be shown", before.rows[1]!] });
		expect(await misplaced(page)).toEqual(["none is drawn"]);
		await page.tab.evaluate("void (__refuse = false)");
		await page.press("button", "Expand unchanged lines below");
		await page.wait("20 more lines", async () => (await inGap(page)).lines.length === 27);
	}));

	// Nothing else tells the page of the change here: it no longer hears what changed.
	test("a file that changed after its diff was read is read again rather than filled with other lines", use(async (page) => {
		await openGap(page);
		await page.tab.evaluate("void (__hold = true)");
		write(GAP, gap(3));
		await page.press("button", "Expand unchanged lines below");
		await page.wait("the new line", async () => (await inGap(page)).text.includes(`gap${GAP_LINE} = 3;`));
		await page.rest();
		expect(await inGap(page)).toMatchObject({ lines: numbers(58, 64), rows: ["57 unchanged lines", UNKNOWN] });
	}));

	const viewed = (page: Page) => page.tab.evaluate<string>(`document.body.textContent.match(/\\d+\\/\\d+ viewed/)[0]`);

	test("a file marked viewed folds and is counted and checked in the list until it changes, whatever else does", use(async (page) => {
		await openGap(page);
		const total = SMALL.length + 2;
		expect(await viewed(page)).toBe(`0/${total} viewed`);
		await page.press("checkbox", `Viewed ${GAP}`);
		await page.find("button", `Expand ${GAP}`);
		expect(await viewed(page)).toBe(`1/${total} viewed`);
		const marked = () => page.tab.evaluate<string>(`[...document.querySelectorAll("nav li button")].filter((file) => file.querySelector("svg")).map((file) => file.ariaLabel).join()`);
		await page.wait("its check in the list", async () => (await marked()) === `Uncommitted/${GAP}`);
		// Other files are open, so the button for all of them folds those and leaves this one folded.
		await page.press("button", "Collapse all diffs");
		await page.find("button", "Expand all diffs");
		await page.find("button", `Expand ${GAP}`);

		await page.tab.send("Page.reload");
		await openGap(page);
		await page.find("button", `Expand ${GAP}`);
		expect(await viewed(page)).toBe(`1/${total} viewed`);

		// Written again as it was, it hasn't changed. Work committed on another file moves the branch, and this one stays as it was.
		write(GAP, gap(2));
		await Bun.$`git -c user.name=Test -c user.email=test@example.invalid commit --quiet -m other ${SMALL[2]!}`.cwd(ace().project);
		await page.wait("a file fewer", async () => (await viewed(page)).endsWith(`/${total - 1} viewed`));
		expect(await viewed(page)).toBe(`1/${total - 1} viewed`);

		write(GAP, gap(4));
		await page.wait("its mark to go", async () => (await viewed(page)) === `0/${total - 1} viewed`);
		await page.find("button", `Collapse ${GAP}`);
		expect(await marked()).toBe("");
	}));

	test("a file marked viewed from inside it leaves its header at the top", use(async (page) => {
		write(SMALL[0]!, tall(1, 120));
		await openDiff(page);
		await page.wait("the file as it is now", () => page.tab.evaluate<boolean>(`document.body.textContent.includes("+120−${SMALL_LINES}")`));
		await page.rest();
		await page.tab.evaluate(inDiff("void (scroller.scrollTop = 1500)"));
		await page.rest();
		await page.press("checkbox", `Viewed ${SMALL[0]}`);
		await page.rest();
		const { top } = await page.find("button", `Expand ${SMALL[0]}`);
		expect(top - (await page.tab.evaluate<number>(inDiff("top")))).toBeWithin(0, 32);
		await page.press("checkbox", `Viewed ${SMALL[0]}`);
		await page.find("button", `Collapse ${SMALL[0]}`);
	}));

	test("long lines wrap until Wrap is turned off, and either way the reader's line stays", use(async (page) => {
		await openDiff(page);
		await choose(page, EDITED[19]!);
		await page.rest();
		const { x, y } = await page.find("button", `Collapse ${EDITED[19]}`);
		await page.wheel(x, y, 200);
		await page.rest();
		const sideways = () => page.tab.evaluate<boolean>(inDiff("hosts.some((host) => [...host.shadowRoot.querySelectorAll('[data-code]')].some((code) => code.scrollWidth > code.clientWidth))"));
		const before = await place(page);
		expect(await sideways()).toBe(false);
		for (const wide of [true, false]) {
			await page.press("button", "Wrap long lines");
			await page.rest();
			expect(await sideways()).toBe(wide);
			expect(await place(page)).toBe(before);
		}
	}));

	test("a file's path is copied, and a refusal says so", use(async (page) => {
		await openGap(page);
		await page.tab.evaluate("void (navigator.clipboard.writeText = async (text) => void (window.__copied = text))");
		await page.press("button", `Copy path ${GAP}`);
		await page.text("Copied");
		expect(await page.tab.evaluate<string>("__copied")).toBe(GAP);
		await page.tab.evaluate("void (navigator.clipboard.writeText = () => Promise.reject(new Error()))");
		await page.press("button", `Copy path ${GAP}`);
		await page.text("Could not copy the path");
	}));

	test("a file's name and counts are on one line, in a folder and at the project's top", use(async (page) => {
		write("top.ts", "export {};\n");
		await openGap(page);
		await page.find("button", "Copy path top.ts");
		expect(await page.tab.evaluate<boolean[]>(`[${JSON.stringify(GAP)}, "top.ts"].map((file) => {
			const words = document.createTreeWalker([...document.querySelectorAll("[aria-label]")].find((element) => element.ariaLabel === "Copy path " + file).previousElementSibling, NodeFilter.SHOW_TEXT);
			const middles = [];
			while (words.nextNode()) { const range = document.createRange(); range.selectNodeContents(words.currentNode); const { top, bottom } = range.getBoundingClientRect(); middles.push((top + bottom) / 2); }
			return Math.max(...middles) - Math.min(...middles) < 2;
		})`)).toEqual([true, true]);
	}));

	test("in the list of files a long name shortens beside its whole counts", use(async (page) => {
		const long = "src/a-file-whose-name-goes-on-past-the-end-of-its-row.ts";
		write(long, "export {};\n");
		await openDiff(page);
		await page.find("button", `Untracked/${long}`);
		expect(await page.tab.evaluate(`(() => {
			const [name, counts] = [...document.querySelectorAll("nav li button")].find((file) => file.ariaLabel === ${JSON.stringify(`Untracked/${long}`)}).children;
			return { counts: counts.textContent, whole: counts.clientWidth > 0 && counts.scrollWidth <= counts.clientWidth, shortened: name.scrollWidth > name.clientWidth };
		})()`)).toEqual({ counts: "+1", whole: true, shortened: true });
		rmSync(join(ace().project, long));
	}));

	test("on a phone a file's name is whole and grows with the browser's text, over code of one size, and is cut only once its folder and what it counts have given way", use(async (page) => {
		const LONG = "a-file-whose-name-is-wider-than-a-phone.ts";
		write("src/logo.png", "\0");
		write(LONG, "export {};\n");
		write("src/many.ts", tall(1, 1387));
		const PHONE = "src/pull-request-card.test.tsx";
		write(PHONE, "export {};\n");
		await openGap(page);
		await page.press("button", "Files");
		await page.touch();
		await page.size(800, 320);
		for (const text of [16, 20]) {
			await page.tab.evaluate(`void (document.documentElement.style.fontSize = "${text}px")`);
			await page.rest();
			expect(await page.tab.evaluate(`(() => {
				const mark = [...document.querySelectorAll("[aria-label]")].find((element) => element.ariaLabel === "Viewed ${GAP}");
				const section = mark.closest("section");
				const name = [...section.querySelectorAll("button span")].find((element) => element.textContent === "gap.ts");
				const size = (element) => getComputedStyle(element).fontSize;
				return { name: size(name), whole: name.scrollWidth <= name.clientWidth, code: size(section.querySelector("diffs-container").shadowRoot.querySelector("[data-line]")) };
			})()`)).toEqual({ name: `${text * 0.78125}px`, whole: true, code: "12.5px" });
		}
		for (const text of [16, 20, 24] as const) {
			await page.tab.evaluate(`void (document.documentElement.style.fontSize = "${text}px")`);
			await page.rest();
			expect(await page.tab.evaluate(`Object.fromEntries(["src/logo.png", ${JSON.stringify(LONG)}].map((file) => {
				const named = (name) => [...document.querySelectorAll("[aria-label]")].find((element) => element.ariaLabel === name + " " + file);
				const mark = named("Viewed"), copy = named("Copy path"), title = copy.previousElementSibling;
				mark.scrollIntoView({ block: "center" });
				const words = document.createTreeWalker(mark.closest("label").parentElement, NodeFilter.SHOW_TEXT), shown = [];
				while (words.nextNode()) {
					const range = document.createRange();
					range.selectNodeContents(words.currentNode);
					const { left, top, height } = range.getBoundingClientRect(), over = document.elementFromPoint(left + 2, top + height / 2);
					if (words.currentNode.parentElement === over) shown.push(words.currentNode.data);
				}
				const name = [...title.querySelectorAll("span")].find((element) => element.textContent === file.split("/").at(-1));
				const parts = [title, copy, mark.closest("label")].map((element) => element.getBoundingClientRect());
				return [file, {
					shown: shown.join(" "),
					cut: name.scrollWidth > name.clientWidth,
					title: title.title,
					apart: parts.every(({ right }, index) => !parts[index + 1] || right <= parts[index + 1].left),
					reach: parts.slice(1).every(({ width, height }) => width >= 44 && height >= 44),
				}];
			}))`)).toEqual({
				"src/logo.png": { shown: { 16: "src/ logo.png Binary", 20: "src/ logo.png", 24: "logo.png" }[text], cut: false, title: "src/logo.png (Binary)", apart: true, reach: true },
				[LONG]: { shown: LONG, cut: true, title: `${LONG} (+1 −0)`, apart: true, reach: true },
			});
			// The actions lie beside the name and the sums, and never over what is drawn of them.
			expect(await page.tab.evaluate(`(() => {
				const commit = [...document.querySelectorAll("button")].find((element) => element.textContent.trim() === "Commit").getBoundingClientRect();
				const words = document.createTreeWalker(document.querySelector("section header").firstElementChild.firstElementChild, NodeFilter.SHOW_TEXT), covered = [], broken = [];
				while (words.nextNode()) {
					const range = document.createRange();
					range.selectNodeContents(words.currentNode);
					const { left, top, right, bottom } = range.getBoundingClientRect();
					if (Math.min(right, words.currentNode.parentElement.getBoundingClientRect().right) > commit.left && left < commit.right && bottom > commit.top && top < commit.bottom) covered.push(words.currentNode.data);
					if (bottom - top > ${text} * 1.5) broken.push(words.currentNode.data);
				}
				return { covered, broken };
			})()`)).toEqual({ covered: [], broken: [] });
		}
		await page.tab.evaluate(`void (document.documentElement.style.fontSize = "")`);
		for (const width of [390, 430]) {
			await page.size(800, width);
			await page.rest();
			expect({ width, ...await page.tab.evaluate<{ whole: boolean; word: boolean }>(`(() => {
				const mark = [...document.querySelectorAll("[aria-label]")].find((element) => element.ariaLabel === "Viewed ${PHONE}");
				const name = [...mark.closest("section").querySelectorAll("button span")].find((element) => element.textContent === ${JSON.stringify(PHONE.slice(4))});
				return { whole: name.scrollWidth <= name.clientWidth, word: mark.closest("label").lastElementChild.checkVisibility() };
			})()`) }).toEqual({ width, whole: true, word: false });
		}
		for (const file of ["src/logo.png", "src/many.ts", LONG, PHONE]) rmSync(join(ace().project, file));
		// A window as narrow as a phone closes the sidebar for the next page too.
		await page.tab.evaluate("localStorage.clear()");
	}));

	// Last, as the chat works in its lane from here on.
	test("a file marked viewed stays so when it is committed as it is, and one listed twice, under each group's heading, is marked once", use(async (page) => {
		ace().play([{ tool: "lane", args: { action: "start", name: "work", base: "main" }, id: "lane" }, { text: "Lane ready" }]);
		await page.press("tab", "short");
		await page.press("textbox", "Message");
		await page.type("Work in a lane");
		await page.press("button", "Send");
		await page.text("Lane ready");
		const lane = (await Bun.$`git worktree list --porcelain`.cwd(ace().project).text()).match(/^worktree .*/gm)!.at(-1)!.slice("worktree ".length);
		const commit = () => Bun.$`git add . && git -c user.name=Test -c user.email=test@example.invalid commit --quiet -m work`.cwd(lane);
		const files = { "src/gap.ts": gap(5), "src/new.ts": gap(1), "src/picture.bin": new Uint8Array([0, 1, 2]) };
		for (const [file, contents] of Object.entries(files)) writeFileSync(join(lane, file), contents);
		await openDiff(page);
		/** Every file under the heading of its group, and whether it is viewed, once each is read. */
		const listed = async (group: string) => {
			await page.wait(`${group} files`, () => page.tab.evaluate<boolean>(`/${group}(\\d+ files?)?\\+/.test(document.body.textContent) && [...document.querySelectorAll("input[aria-label^=Viewed]")].every((box) => !box.disabled)`));
			return page.tab.evaluate<string[]>(`[...document.querySelectorAll("input[aria-label^=Viewed]")].map((box) => box.ariaLabel.slice(7) + " " + [...document.querySelectorAll("h3")].findLast((heading) => heading.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).textContent + (box.checked ? " viewed" : ""))`);
		};
		await listed("Untracked");
		for (const file of Object.keys(files)) await page.press("checkbox", `Viewed ${file}`);
		const viewed = (group: string) => Object.keys(files).map((file) => `${file} ${group} viewed`);
		expect(await listed("Untracked")).toEqual(["src/gap.ts Uncommitted viewed", ...viewed("Untracked").slice(1)]);
		await commit();
		expect((await listed("Committed")).toSorted()).toEqual(viewed("Committed"));
		writeFileSync(join(lane, "src/gap.ts"), gap(6));
		writeFileSync(join(lane, "src/other.ts"), gap(1));
		// The work nearest to hand comes first.
		expect(await listed("Uncommitted")).toEqual(["src/gap.ts Uncommitted", "src/other.ts Untracked", ...viewed("Committed")]);
		for (const group of ["Uncommitted", "Untracked", "Committed"]) await page.find("heading", group);
		expect(await page.tab.evaluate<string[]>(`[...document.querySelectorAll("nav li button")].map((file) => file.ariaLabel)`))
			.toEqual(["Uncommitted/src/gap.ts", "Untracked/src/other.ts", "Committed/src/gap.ts", "Committed/src/new.ts", "Committed/src/picture.bin"]);
		rmSync(join(lane, "src/other.ts"));
		await commit();
		await page.wait("one list", () => page.tab.evaluate<boolean>(`!document.body.textContent.includes("Uncommitted")`));
		expect((await listed("Committed")).toSorted()).toEqual(["src/gap.ts Committed", ...viewed("Committed").slice(1)]);
	}));
});
