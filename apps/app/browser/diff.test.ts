// Why: a change can be thousands of lines long, and what keeps the Diff tab usable is that only the
// lines near the screen are on the page. That is worked out from real layout and real scrolling,
// which tests without a browser do not have.
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { LONG_FILE_LINES, LONG_FILE_PATH, longNew } from "../../neuve-web/packages/ui/src/fixtures/long-file";
import type { Page } from "./page";
import { describeAce } from "./setup";

/** Files changed beside the long one, listed before it. */
const SMALL = Array.from({ length: 12 }, (_, index) => `src/small-${index + 1}.ts`);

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
	await page.wait("the long file", () => page.tab.evaluate<boolean>(inDiff(`rows.some((row) => row.textContent.includes("auditEvent0("))`)));
	await page.rest();
};

describeAce("Ace's Diff tab", (use, ace) => {
	const write = (file: string, text: string) => {
		const path = join(ace().project, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};

	beforeAll(async () => {
		for (const file of SMALL) write(file, "export const one = 1;\n");
		const git = Bun.$.cwd(ace().project);
		await git`git add . && git -c user.name=Test -c user.email=test@example.invalid commit --quiet -m small`;
		for (const file of SMALL) write(file, "export const one = 2;\n");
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
		await page.press("treeitem", "audit-log.ts");
		await page.rest();
		const { top } = await page.find("button", `Collapse ${LONG_FILE_PATH}`);
		const start = await page.tab.evaluate<number>(inDiff("top"));
		expect(top - start).toBeWithin(0, 32);
	}));

	test("drawing every file again lays the page out fewer times than there are files", use(async (page) => {
		await openDiff(page);
		const { layouts } = await page.cost(() => page.press("button", "Switch to split diff"));
		expect(layouts).toBeLessThan(SMALL.length);
	}));

	test("a tall change to a file above keeps the reader's lines in place in every painted frame", use(async (page) => {
		const tall = (value: number, lines: number) => Array.from({ length: lines }, (_, line) => `export const line${line} = ${value};\n`).join("");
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
		await page.wait("the new total", () => page.tab.evaluate<boolean>(`document.body.textContent.includes("+${SMALL.length - 1 + 121}-12")`));
		await page.rest();
		expect(await page.tab.evaluate(first)).toEqual(before);
		expect(await page.tab.evaluate<number>("Math.min(...__shown)")).toBeGreaterThan(10);
	}));
});
