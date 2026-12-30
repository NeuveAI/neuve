// Why: where the keyboard is after its button changes or goes, and what can be pressed in a narrow pane,
// are settled by the browser's focus, layout and hit testing.
import { expect, test } from "bun:test";

import { FAILED, onGithub, pull, tell } from "./github";
import type { Page } from "./page";
import { describeAce } from "./setup";

/** What the keyboard is on, as a person reads it. */
const focused = (page: Page) => page.tab.evaluate<string>("document.activeElement === document.body ? 'the page' : document.activeElement.ariaLabel || document.activeElement.textContent.trim()");

describeAce("Ace on GitHub", (use, ace) => {
	// A button that is replaced, or goes when its work is done, would leave the keyboard on the page.
	test("a Git action keeps the keyboard while it is asked, refused, underway and done, in the details and the Diff", use(async (page) => {
		await onGithub(page, { pull: pull() });
		await page.press("button", "Channel short");
		await page.press("button", "New tab");
		await page.press("menuitem", "Diff");
		await page.find("link", "Pull request #407, open: Stop the retries");
		for (const [place, rest] of [["the Diff", "Switch to split diff"], ["the details", "Committed: 1 file, 1 addition, 0 deletions"]] as const) {
			if (place === "the details") await page.press("button", "Toggle details sidebar");
			await tell(page, { pull: pull(), changes: {} });
			ace().play([]);
			const on = async (name: string) => {
				const what = (seen: string) => ({ place, name, seen });
				await page.wait(`${place}: the keyboard on ${name}`, async () => (await focused(page)) === name).catch(async () => expect(what(await focused(page))).toEqual(what(name)));
			};
			const go = (name: string) =>
				page.wait(`${name} in ${place}`, () => page.tab.evaluate<boolean>(`(() => { const found = [...document.querySelectorAll("${place === "the Diff" ? "header" : "[aria-label='Channel details']"} button")].find((each) => (each.ariaLabel || each.textContent.trim()) === ${JSON.stringify(name)}); found?.focus({ focusVisible: true }); return document.activeElement === found; })()`));

			// Refused: it is offered again.
			await page.tab.evaluate("window.__refuse = true");
			await go("Merge PR");
			await page.key("Space");
			await page.text("Could not invoke agent");
			await on("Merge PR");
			await page.tab.evaluate("window.__refuse = false");

			// From the menu, whose button goes, to the end of the agent's run.
			const before = await page.tab.evaluate<number>("__asked");
			await go("Merge PR options");
			await page.key("Space");
			await page.focuses("menuitem", "Close PR");
			await page.key("Space");
			await on("Closing PR");
			await page.key("Space");
			expect(await page.tab.evaluate<number>("__asked")).toBe(before + 1);
			await page.wait("the agent's reply", async () => {
				ace().reply(`${place} `);
				await Bun.sleep(200);
				return page.tab.evaluate<boolean>(`document.body.textContent.includes('${place} ${place}')`);
			});
			await tell(page, { pull: pull({ state: "closed" }) });
			ace().reply(null);
			await page.gone("button", "Closing PR");
			await on(rest);
			await page.key("Tab", 8);
			expect(await focused(page)).not.toBe("the page");

			// The Diff draws its header again for each list of files, and has none once there are no files.
			if (place === "the Diff") {
				ace().play([]);
				await tell(page, { pull: pull() });
				await go("Merge PR");
				await page.key("Space");
				await on("Merging");
				await tell(page, { changes: { files: [{ file: "other.ts", version: "1", adds: 1, dels: 0, binary: false, state: "committed" }] } });
				await page.text("other.ts");
				await on("Merging");
				await tell(page, { pull: pull({ state: "merged" }), changes: { files: [] } });
				await on("No file changes");
				ace().reply(null);
			}
		}
	}));

	// Its buttons can be wider than a narrow pane, whose edge hides what it can't hold.
	test("every Git action can be pressed in the narrowest failed checks notice, Diff and details, by mouse and by finger", use(async (page) => {
		await onGithub(page, { pull: pull({ checks: [FAILED] }) });
		await page.press("button", "Channel other");
		/** The buttons, and the notice's first link, that something covers or an edge hides at either end. */
		const cut = (within: string) =>
			page.tab.evaluate<string[]>(`[...document.querySelectorAll(${JSON.stringify(within)})].filter((each) => each.checkVisibility() && !each.closest("[inert]")).flatMap((each) =>
				[...each.querySelectorAll("button, a[href$='/checks']")].filter((control) => {
					const { left, right, top, bottom } = control.getBoundingClientRect();
					return [left + 3, right - 3].some((x) => !control.contains(document.elementFromPoint(x, (top + bottom) / 2)));
				}).map((control) => control.ariaLabel || control.textContent))`);
		await page.size(700, 320);
		ace().play([]);
		await page.press("button", "Fix");
		await page.find("button", "Fixing checks");
		const notice = "[role=status]:has([data-git-action])";
		await page.find("button", "Dismiss failed checks");
		expect(await cut(notice)).toEqual([]);
		ace().reply(null);

		await tell(page, { pull: null, changes: { behind: 12, ahead: 3, files: [{ file: "worker.ts", version: "1", adds: 1, dels: 0, binary: false, state: "uncommitted" }] } });
		await page.size(700, 1280);
		await page.press("button", "New tab");
		await page.press("menuitem", "Diff");
		await page.find("button", "Create PR options");
		const header = "section > header:has([data-git-action])";
		for (const [width, height] of [[700, 700], [360, 320], [320, 700]] as const) {
			await page.size(height, width);
			await page.rest();
			expect({ width, cut: await cut(header) }).toEqual({ width, cut: [] });
		}
		await page.touch();
		for (const [width, height] of [[844, 220], [360, 320], [320, 700]] as const) {
			await page.size(height, width);
			await page.rest();
			expect({ width, cut: await cut(header), missed: await page.missed(header) }).toEqual({ width, cut: [], missed: [] });
			await page.tap(await page.find("button", "Toggle details sidebar"));
			await page.rest();
			expect({ width, missed: await page.missed(".layout\\:right") }).toEqual({ width, missed: [] });
			await page.tap(await page.find("button", "Close details sidebar"));
			await page.rest();
		}
	}));
});
