// Why: whether a box and its buttons fit a short pane, where the keyboard is once a control goes, and what a
// finger can press are settled by the browser's layout, focus and hit testing.
import { expect, test } from "bun:test";

import { FAILED_SEND, onPlan, PLAN, revise } from "./plan";
import type { Page } from "./page";
import { describeAce } from "./setup";

const TEXT = `# Stop the retries

The worker sends a mail five times, and it should stop at the first answer.

## Steps

${Array.from({ length: 30 }, (_, step) => `${step + 1}. Read answer ${step + 1}.`).join("\n")}
`;
const PANE = `document.querySelector("section[aria-label=Plan] [role=group]")`;

const open = async (page: Page, wide = 1280) => {
	await page.size(800, wide);
	await onPlan(page, { text: TEXT, comments: [FAILED_SEND] });
	await page.press("button", "Channel other");
	await page.press("button", "Open plan");
	await page.find("group", PLAN.title);
};
/** Waits until the keyboard is on the plan's own words, or on what `selector` finds in its tab. */
const holds = async (page: Page, selector = "[role=group]") => {
	await page.wait(`the keyboard on the plan's ${selector}`, () => page.tab.evaluate<boolean>(`${PANE}.parentElement.contains(document.activeElement) && document.activeElement.matches(${JSON.stringify(selector)})`));
};
/** Where words of the plan are, once they are in the middle of its pane. */
const place = (page: Page, words: string) =>
	page.tab.evaluate<{ from: { x: number; y: number }; to: { x: number; y: number } }>(`(() => {
		const walker = document.createTreeWalker(${PANE}, NodeFilter.SHOW_TEXT), range = document.createRange();
		let node = walker.nextNode();
		while (!node.data.includes(${JSON.stringify(words)})) node = walker.nextNode();
		range.setStart(node, node.data.indexOf(${JSON.stringify(words)}));
		range.setEnd(node, range.startOffset + ${words.length});
		node.parentElement.scrollIntoView({ block: "center" });
		const { left, right, y, height } = range.getBoundingClientRect();
		return { from: { x: left + 1, y: y + height / 2 }, to: { x: right - 1, y: y + height / 2 } };
	})()`);
/** Selects words of the plan and presses Comment. */
const comment = async (page: Page, words: string) => {
	const { from, to } = await place(page, words);
	expect(await page.select(from, to)).toBe(words);
	await page.press("button", "Comment");
	await page.focuses("textbox", "Comment");
};

describeAce("The Plan tab", (ace) => {
	// A window as narrow as a phone closes the sidebar for the next one too.
	const use = (body: (page: Page) => Promise<void>) => ace((page) => body(page).finally(() => page.tab.evaluate("localStorage.clear()")));

	test("a comment box grows with its words, and stops with its buttons in the pane however short that is", use(async (page) => {
		// A split that a smaller window closes draws its tabs again.
		await open(page, 700);
		await comment(page, "five times");
		const box = () => page.tab.evaluate<{ height: number; scrolls: boolean; outside: string[] }>(`(() => {
			const field = document.querySelector("textarea[aria-label=Comment]"), panes = [${PANE}, ${PANE}.parentElement].map((each) => each.getBoundingClientRect());
			return { height: field.offsetHeight, scrolls: field.scrollHeight > field.clientHeight, outside: [field, ...field.parentElement.querySelectorAll("button")].filter((each) => {
				const { top, bottom } = each.getBoundingClientRect();
				return panes.some((pane) => top < pane.top || bottom > pane.bottom);
			}).map((each) => each.ariaLabel || each.textContent) };
		})()`);
		const { height } = await box();
		await page.tab.send("Input.insertText", { text: Array.from({ length: 6 }, (_, line) => `line ${line}`).join("\n") });
		await page.wait("the box to grow", async () => (await box()).height > height + 60);
		expect(await box()).toMatchObject({ scrolls: false, outside: [] });
		for (const touch of [false, true]) {
			if (touch) await page.touch();
			for (const [high, wide] of [[320, 360], [260, 844], [220, 844]] as const) {
				await page.size(high, wide);
				await page.rest();
				expect({ touch, high, ...await box() }).toMatchObject({ touch, high, scrolls: true, outside: [] });
			}
			await page.size(700, 700);
			await page.rest();
		}
	}));

	test("the channel's details say which plan nobody has approved yet, and each fact whole", use(async (page) => {
		await open(page);
		await page.press("button", "Toggle details sidebar");
		await page.text("Not approved yet");
		// A finger has no tooltip to read the rest of a fact in.
		expect(await page.tab.evaluate(`[...document.querySelectorAll("[aria-label='Channel details'] dd")].filter((fact) => {
			fact.textContent = "a long name, ".repeat(9);
			return fact.scrollWidth > fact.clientWidth;
		}).length`)).toBe(0);
	}));

	test("what the plan's comments close or remove leaves the keyboard with the plan or the comment", use(async (page) => {
		await open(page);
		const write = (text: string) => page.tab.send("Input.insertText", { text });
		const go = (name: string, within = "article") => page.wait(`${name}`, () => page.tab.evaluate<boolean>(`(() => { const found = [...document.querySelectorAll("section[aria-label=Plan] ${within} button")].filter((each) => each.textContent === ${JSON.stringify(name)}).at(-1); found?.focus(); return !!found && document.activeElement === found; })()`));
		const plan = () => holds(page);
		const card = (quote: string) => holds(page, `[aria-label="Comment on “${quote}”"]`);

		await comment(page, "five times");
		// While a word is composed, Escape is for that word alone.
		await page.tab.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
		await page.key("Escape");
		await page.rest();
		await page.focuses("textbox", "Comment");
		await write("に");
		await page.key("Escape");
		await plan();

		await comment(page, "five times");
		await write("Why five?");
		await go("Comment", "textarea ~ *");
		await page.key("Space");
		await plan();
		for (const [name, action, text] of [["Edit", "Save", "Why not three?"], ["Reply", "Reply", "Or two."]] as const) {
			await go(name);
			await page.key("Space");
			await page.focuses("textbox", action);
			await write(text);
			await page.key("Escape");
			await card("five times");
			await go(name);
			await page.key("Space");
			await page.focuses("textbox", action);
			await write(text);
			await go(action);
			await page.key("Space");
			await card("five times");
		}
		// A newer plan replaces this one, on which nothing more is said.
		for (const name of ["Edit", "Reply", "Remove"]) {
			await go(name);
			await revise(page, { plan: { ...PLAN, state: "replaced" } });
			await card("five times");
			await revise(page, { plan: PLAN });
		}
		await go("Reply");
		await page.key("Space");
		await write("Or one.");
		await go("Reply");
		await page.key("Space");
		await card("five times");
		await go("Remove");
		// The message before then has its Remove in the same place, where a key would remove that one too.
		await page.hold("Enter", 0, 500);
		await card("five times");
		await page.hold("Enter", 0, 1);
		await page.rest();
		await card("five times");
		expect([await page.count("Or two."), await page.count("Or one."), await page.count("Unknown reply in this plan comment.")]).toEqual([1, 0, 0]);
		await go("Send 2 comments", "footer");
		await page.key("Space");
		await plan();

		await comment(page, "first answer");
		await write("Which one?");
		await go("Comment", "textarea ~ *");
		await page.key("Space");
		await plan();
		await go("Remove");
		await page.key("Space");
		await plan();
	}));

	// A refusal offers the button again under the key that pressed it.
	test("an Enter held on what the channel refuses asks once", use(async (page) => {
		await open(page);
		await revise(page, { comments: [{ ...FAILED_SEND, author: "owner", sent: undefined, state: undefined }] });
		for (const name of ["Remove", "Send 1 comment", "Approve and implement"]) {
			await page.wait(name, () => page.tab.evaluate<boolean>(`(() => { const found = [...document.querySelectorAll("[aria-label=Plan] [role=group] button, [aria-label=Plan] [role=group] ~ footer button")].find((each) => each.textContent === "${name}"); found?.focus(); return !!found; })()`));
			await page.tab.evaluate("window.__refuse = true, window.__refused = 0");
			await page.hold("Enter", 0, 1000);
			await page.rest();
			expect({ name, asked: await page.tab.evaluate<number>("__refused"), on: await page.tab.evaluate<string>("document.activeElement.textContent") }).toEqual({ name, asked: 1, on: name });
		}
	}));

	test("why the plan can't be approved is read by keyboard and by finger, on the button that keeps the keyboard as it comes and goes", use(async (page) => {
		await open(page);
		const NEWER = "The plan changed; its new version is loading";
		// The plan's card in the chat has this button too.
		const APPROVE = "footer button";
		const tap = async () => page.tap(await page.tab.evaluate<{ x: number; y: number }>(`(() => { const { x, y, width, height } = ${PANE}.parentElement.querySelector("${APPROVE}").getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 }; })()`));
		const version = (hash: string) => revise(page, { plan: { ...PLAN, hash: hash.repeat(64) } });
		await page.press("tab", "Plan");
		for (let tabs = 0; tabs < 60 && !await page.tab.evaluate<boolean>("document.activeElement === document.querySelector('[aria-label=Plan] [role=group] ~ footer button')"); tabs++) await page.key("Tab");
		await holds(page, APPROVE);
		await page.tab.evaluate("window.__hold = true");
		await version("b");
		await holds(page, `${APPROVE}[aria-disabled=true]`);
		await page.key("Space");
		await page.text(NEWER);
		await holds(page, APPROVE);
		await page.tab.evaluate("window.__hold = false");
		await version("c");
		await page.wait("the reason to go", async () => await page.count(NEWER) === 0);
		await holds(page, APPROVE);
		await page.tab.evaluate("window.__hold = true");
		await version("d");
		await page.press("group", PLAN.title);
		await tap();
		await page.text(NEWER);
		await page.tab.evaluate("window.__hold = false");
		await version("e");
		await page.wait("the reason to go", async () => await page.count(NEWER) === 0);
		await tap();
		await page.text("Approved");
		await holds(page);
	}));

	test("everything on the plan can be pressed by finger, and nothing under the title is cut or scrolls sideways", use(async (page) => {
		await open(page);
		await revise(page, { comments: [FAILED_SEND, { ...FAILED_SEND, id: "kept", author: "owner", sent: undefined, state: undefined }], plan: { ...PLAN, title: "Stop the retries of every worker that sends mail, and say why" } });
		await page.touch();
		for (const [high, wide, text] of [[700, 320, 16], [320, 360, 16], [220, 844, 16], [700, 320, 20]] as const) {
			await page.size(high, wide);
			await page.tab.evaluate(`document.documentElement.style.setProperty("--font-size", "${text}px")`);
			await page.rest();
			const missed: string[] = [];
			for (const name of ["Reply", "Edit", "Approve and implement"]) {
				await page.tab.evaluate(`[...document.querySelectorAll("section[aria-label=Plan] button")].findLast((each) => each.textContent === "${name}").scrollIntoView({ block: "center" })`);
				missed.push(...await page.missed("section[aria-label=Plan]"));
			}
			const cut = await page.tab.evaluate<string[]>(`[...document.querySelectorAll("section[aria-label=Plan], section[aria-label=Plan] :is(p, div, footer)")].filter((each) => each.checkVisibility() && each.scrollWidth > each.clientWidth + 1 && getComputedStyle(each).display !== "inline").map((each) => each.tagName + " " + each.textContent.slice(0, 20))`);
			expect({ high, wide, text, missed, cut }).toEqual({ high, wide, text, missed: [], cut: [] });
		}
	}));
});
