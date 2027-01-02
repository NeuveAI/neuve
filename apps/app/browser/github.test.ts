// Why: where the keyboard is after its button changes or goes, and what can be pressed in a narrow pane,
// are settled by the browser's focus, layout and hit testing.
import { expect, test } from "bun:test";

import type { Changes, ChannelInfo, GithubItem } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";

import { connect } from "./ace";
import { FAILED, onGithub, pull, sent, tell } from "./github";
import type { Page } from "./page";
import { describeAce } from "./setup";

/** What the keyboard is on, as a person reads it. */
const focused = (page: Page) => page.tab.evaluate<string>("document.activeElement === document.body ? 'the page' : document.activeElement.ariaLabel || document.activeElement.textContent.trim()");
/** A branch with changes of each group, one of them a folder too large to list. */
const GROUPS: Partial<Changes> = {
	behind: 12,
	ahead: 3,
	files: (["uncommitted", "untracked", "committed"] as const).map((state) => ({ file: `${state}.ts`, version: "1", adds: 11, dels: 6, binary: false, state })),
	dirs: [{ dir: "shots", files: 1204 }],
};

/** Leaves the next case the layout Ace starts with. */
const forget = (page: Page) => page.tab.evaluate("localStorage.clear()");

describeAce("Ace on GitHub", (use, ace) => {
	// A button that is replaced, or goes when its work is done, would leave the keyboard on the page.
	test("a Git action keeps the keyboard while it is asked, refused, underway and done, in the details and the Diff", use(async (page) => {
		await onGithub(page, { pull: pull() });
		await page.press("button", "Channel short");
		await page.press("button", "New tab");
		await page.press("menuitem", "Diff");
		await page.find("link", "Pull request #407, open: Stop the retries");
		for (const [place, rest] of [["the Diff", "Stacked"], ["the details", "Committed: 1 file, 1 addition, 0 deletions"]] as const) {
			if (place === "the details") {
				await page.press("button", "Toggle details sidebar");
				await page.find("button", "Close details sidebar");
				await page.gone("button", "Merging");
			}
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
			const before = await sent(page, "ask");
			await go("Merge PR options");
			await page.key("Space");
			await page.focuses("menuitem", "Close PR");
			await page.key("Space");
			await on("Closing PR");
			expect(await page.tab.evaluate<boolean>("getComputedStyle(document.activeElement.lastElementChild).color === getComputedStyle(document.body).color")).toBe(true);
			await page.key("Space");
			expect(await sent(page, "ask")).toBe(before + 1);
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

			// The Diff draws its header again for each list of files, and keeps it once there are no files.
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
				await page.text("No file changes");
				await on("Merging");
				ace().reply(null);
				await on("Pull request #407, merged: Stop the retries");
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
		await tell(page, { pull: pull({ checks: [FAILED] }) });
		await page.size(700, 1280);
		await page.rest();
		await page.tap(await page.find("tab", "other"));
		for (const [width, height] of [[844, 220], [360, 320], [320, 700]] as const) {
			await page.size(height, width);
			await page.find("button", "Fix");
			await page.rest();
			expect({ width, cut: await cut(notice), missed: await page.missed(notice) }).toEqual({ width, cut: [], missed: [] });
		}
		await forget(page);
	}));

	// A total that wraps reads as two, and one under a button can't be read at all.
	test("on a phone the Diff keeps each total on one line clear of its buttons, and every action but the next one in More actions", use(async (page) => {
		await onGithub(page, { pull: pull({ state: "draft" }), changes: GROUPS });
		await page.press("button", "Channel other");
		await page.press("button", "New tab");
		await page.press("menuitem", "Diff");
		await page.size(700, 320);
		await page.press("button", "More actions");
		await page.find("menuitem", "Close PR");
		expect(await page.tab.evaluate<string[]>("[...document.querySelectorAll('[role=menu]:not([inert]) [role=menuitem]')].map((each) => each.textContent)")).toEqual(["Rebase +12", "Ready for review", "Close PR"]);
		await page.key("Escape");
		await page.gone("menuitem", "Close PR");
		await page.rest();
		/** How many totals there are, and each that a button covers or that is more than one line of text high. */
		const totals = () => page.tab.evaluate<{ count: number; broken: string[] }>(`(() => {
			const header = document.querySelector("section > header > div"), buttons = [...header.querySelectorAll("button, a")].map((each) => each.getBoundingClientRect());
			const totals = [...header.querySelectorAll(".tabular-nums")].filter((each) => each.checkVisibility() && /^(Uncommitted|Untracked|Committed)/.test(each.textContent));
			return { count: totals.length, broken: totals.filter((each) => {
				const { right, top, bottom } = each.getBoundingClientRect();
				return bottom - top > parseFloat(getComputedStyle(each).lineHeight) + 1 || buttons.some((button) => button.left < right && button.top < bottom && button.bottom > top);
			}).map((each) => each.textContent) };
		})()`);
		expect(await totals()).toEqual({ count: 3, broken: [] });
		await page.touch();
		for (const size of ["1rem", "20px"]) {
			await page.tab.evaluate(`document.documentElement.style.setProperty("--font-size", "${size}")`);
			await page.rest();
			expect({ size, ...await totals() }).toEqual({ size, count: 3, broken: [] });
		}
		await forget(page);
	}));

	// Enter goes on where the keyboard went: in the message box, it would send what is written there.
	test("a failed checks notice that goes gives the keyboard to the chat, where Enter sends nothing and Tab goes on to the message box", use(async (page) => {
		await onGithub(page, { pull: pull({ checks: [FAILED] }) });
		await page.press("button", "Channel short");
		await page.press("textbox", "Message");
		await page.type("not yet");
		const chat = () => page.wait("the keyboard on the chat", () => page.tab.evaluate<boolean>("document.activeElement.matches('[data-slot=scroll-view]')"));
		const focus = (name: string) => page.wait(name, () => page.tab.evaluate<boolean>(`(() => { const found = [...document.querySelectorAll("[role=status]:has([data-git-action]) :is(a, button)")].find((each) => (each.ariaLabel || each.textContent) === "${name}"); found?.focus(); return !!found; })()`));
		for (const go of [() => tell(page, { pull: pull() }), () => page.hold("Enter", 0, 3000)]) {
			await tell(page, { pull: pull({ checks: [FAILED] }) });
			await focus("Dismiss failed checks");
			await go();
			await chat();
			await page.hold("Enter", 0, 1);
			await page.key("ArrowDown");
			await page.rest();
			await chat();
			expect(await sent(page, "ask")).toBe(0);
			// WebKit types at a caret left in the message box, wherever the keyboard is.
			expect(await page.tab.evaluate<boolean>("!!getSelection().anchorNode?.parentElement?.closest('[contenteditable]')")).toBe(false);
			await page.key("Tab");
			await page.focuses("button", "Bold");
			// Kept, it would let a press on the chat take the keyboard.
			expect(await page.tab.evaluate<number>("document.querySelectorAll('[data-slot=scroll-view][tabindex]').length")).toBe(0);
			await page.key("Tab", 8);
			await page.wait("the keyboard on a message", () => page.tab.evaluate<boolean>("document.activeElement.matches('[data-row]')"));
			expect(await page.tab.evaluate<string>(`document.querySelector("[contenteditable]").textContent`)).toEndWith("not yet");
		}
		await forget(page);
	}));

	// The keyboard stays on a button that asked, so a key held there presses it again each time it is offered again.
	test("an Enter that is held asks once, whether it is refused or its run ends at once, and chooses nothing in the menu it opens", use(async (page) => {
		await onGithub(page, { pull: pull(), items: [item(407, "CI")] });
		const focus = (name: string, within = "section") => page.wait(name, () => page.tab.evaluate<boolean>(`(() => { const found = [...document.querySelectorAll("${within} button")].find((each) => (each.ariaLabel || each.textContent.trim()) === "${name}"); found?.focus(); return !!found && document.activeElement === found && found.ariaDisabled !== "true"; })()`));
		const once = async (name: string, op: string, within?: string) => {
			await focus(name, within);
			const before = await sent(page, op);
			await page.hold("Enter", 0, 1500);
			await page.rest();
			expect({ name, sent: await sent(page, op) - before }).toEqual({ name, sent: 1 });
		};
		await page.press("link", "PRs");
		await page.find("button", "Open in a channel");
		await once("Refresh from GitHub", "github-list");
		await page.tab.evaluate("window.__refuse = true");
		for (const name of ["Review with Neuve", "Open in a channel"]) await once(name, "create");

		await page.press("link", "Channels");
		await page.press("button", "Channel short");
		await page.press("button", "Toggle details sidebar");
		await page.find("button", "Close details sidebar");
		const details = "[aria-label='Channel details']";
		await once("Merge PR", "ask", details);
		await page.tab.evaluate("window.__refuse = false");

		const before = await sent(page, "ask");
		await focus("Merge PR options", details);
		await page.hold("Enter", 0, 1500);
		await page.focuses("menuitem", "Close PR");
		expect(await sent(page, "ask")).toBe(before);
		ace().play([]);
		await page.key("Enter");
		await page.find("button", "Closing PR");
		expect(await sent(page, "ask")).toBe(before + 1);
		ace().reply(null);
		await tell(page, { pull: pull({ state: "closed" }) });
		await page.gone("button", "Closing PR");

		ace().play(Array.from({ length: 60 }, () => ({ text: "Done" })));
		await tell(page, { pull: pull({ sha: "b".repeat(40) }) });
		await once("Update PR", "ask", details);
		ace().play([]);
		await forget(page);
	}));

	const item = (number: number, title: string, labels: string[] = []): GithubItem => {
		const { checks: _, sha: __, ...item } = pull({ number, title, url: `https://github.com/made-up/project/pull/${number}` });
		return { ...item, labels: labels.map((name) => ({ name, color: "0f5a37" })) };
	};
	const reviews = [{ reference: "01KDP5Z0000000000000000000", url: "http://127.0.0.1:1/review/1", head: "a".repeat(40) }];
	/** Opens the pull requests as a review's link back to #407 does. */
	const back = async (page: Page) => {
		await page.tab.navigate(`${new URL(ace().url).origin}/?project=${encodeURIComponent(ace().project)}&repo=made-up/project&pull=407#prs`);
		await page.find("button", "Clear the filter and show all pull requests");
	};

	// The sidebar takes its width from the list, so the window's width says nothing about the row's room.
	test("a pull request's row fits its list, by mouse beside the sidebar and by finger on a phone", use(async (page) => {
		await onGithub(page, { pull: null, items: [item(407, "CI"), item(399, "Match Windows drive letters in every rule for a folder", ["a label", "another label", "a label with a name too long for the row of a phone"])], reviews });
		await page.press("link", "PRs");
		await page.find("button", "Neuve review history");
		/** The words the first row's buttons show, and whether they are on a line under its text. */
		const row = async () => {
			await page.rest();
			return page.tab.evaluate(`(() => {
				const buttons = ["Review with Neuve", "Open in a channel"].map((name) => document.querySelector(\`section li [aria-label="\${name}"]\`));
				const title = document.querySelector("section li a").getBoundingClientRect();
				return { words: buttons.map((each) => each.innerText.replace(/\\s+/g, " ").trim()), under: buttons[0].getBoundingClientRect().top >= title.bottom };
			})()`);
		};
		const all = ["Review with Neuve", "Open in a channel"];
		await page.size(700, 700);
		expect(await row()).toEqual({ words: ["Review", ""], under: true });
		await page.size(700, 1000);
		expect(await row()).toEqual({ words: all, under: true });
		await page.size(700, 1280);
		expect(await row()).toEqual({ words: all, under: false });
		/** Whether the first row's buttons are seen, once they have faded in or out. */
		const seen = async (yes: boolean) => page.wait(`the row's buttons ${yes ? "seen" : "gone"}`, () => page.tab.evaluate<boolean>(`getComputedStyle(document.querySelector("section li [aria-label='Open in a channel']").parentElement).opacity === "${yes ? 1 : 0}"`));
		await page.tab.evaluate("document.activeElement.blur()");
		await page.moveTo(1, 1);
		await seen(false);
		await page.hover("button", "Neuve review history");
		await seen(true);
		await page.moveTo(1, 1);
		await seen(false);
		await page.tab.evaluate("document.querySelector('section li a').focus()");
		await page.key("Tab");
		await page.focuses("button", "Review with Neuve");
		await seen(true);

		await page.touch();
		for (const chip of [false, true]) {
			if (chip) await back(page);
			for (const [width, text] of [[1280, 16], [320, 16], [320, 20]] as const) {
				await page.size(700, width);
				await page.tab.evaluate(`(document.documentElement.style.fontSize = "${text}px", 1)`);
				expect(await row()).toEqual({ words: width === 320 ? ["Review", ""] : all, under: true });
				const sideways = await page.tab.evaluate<number>("(() => { const list = document.querySelector('section ul').closest('[aria-busy]'); return list.scrollWidth - list.clientWidth; })()");
				expect({ chip, width, text, sideways, missed: await page.missed("section") }).toEqual({ chip, width, text, sideways: 0, missed: [] });
			}
		}
		await forget(page);
	}));

	/** The channel "short" as one whose lane pushed #407 and "other" as one started on issue #12. */
	const working = {
		short: { prefix: "made-up/short", plans: { drafts: [{ chat: 1, id: "pushed", title: "Already pushed" }] } },
		other: {
			items: [{ provider: "github", repo: "Made-Up/project", kind: "issue", number: 12, url: "https://github.com/Made-Up/project/issues/12" }],
		},
	} satisfies Record<string, Partial<Listing>>;
	const issue = (number: number, title: string): GithubItem => ({ ...item(number, title), kind: "issues", url: `https://github.com/made-up/project/issues/${number}` });
	const pushed = { ...item(407, "Match drive letters"), head: "made-up/short/fix" };
	/** Each row as its text's lines and the names of its buttons. */
	const listed = (page: Page, list: string) => page.tab.evaluate<string[][]>(`[...document.querySelectorAll("${list} > li")].map((row) => [...row.innerText.split("\\n").map((line) => line.replace(/\\s+/g, " ").trim()).filter(Boolean).slice(0, 2), ...[...row.querySelectorAll("button")].map((each) => each.ariaLabel)])`);

	// Someone who starts a second channel on the same item has two agents pushing to one piece of work.
	test("an issue or a pull request that a channel works on continues there, and another still opens in a channel", use(async (page) => {
		await onGithub(page, { pull: null, items: [pushed, item(399, "CI"), issue(12, "Retries never stop"), issue(9, "CI")], channels: working });
		const actions = (rows: string[][]) => rows.map((row) => [/ · in #\w+/.exec(row[1]!)?.[0], row.at(-1)]);
		await page.press("link", "PRs");
		await page.find("button", "Continue in #short");
		expect(actions(await listed(page, "section ul"))).toEqual([[" · in #short", "Continue in #short"], [undefined, "Open in a channel"]]);
		await page.press("button", "Continue in #short");
		await page.wait("the channel that pushed it", () => page.tab.evaluate<boolean>("document.title === 'short · Neuve'"));
		await page.press("link", "Issues");
		await page.find("button", "Continue in #other");
		expect(actions(await listed(page, "section ul"))).toEqual([[" · in #other", "Continue in #other"], [undefined, "Open in a channel"]]);
		const before = await sent(page, "create");
		await page.press("button", "Continue in #other");
		await page.wait("the channel started on it", () => page.tab.evaluate<boolean>("document.title === 'other · Neuve'"));
		expect(await sent(page, "create")).toBe(before);
		await forget(page);
	}));

	// A channel opens on its first chat, so a plan another chat wrote would be out of sight.
	test("plans that wait for approval stand first on the Dashboard, and Continue opens the chat that wrote one", use(async (page) => {
		const client = await connect(ace().url);
		const { id } = (await client.request<Listing[]>({ op: "channels" })).find(({ name }) => name === "planned")!;
		const { chats } = await client.request<ChannelInfo>({ op: "channel", channel: id, request: { op: "info" } }).finally(() => client.close());
		const planned = { plans: { drafts: [{ chat: chats[1]!.id, id: "plan", title: "Stop the retries" }] } };
		await onGithub(page, { pull: null, items: [pushed, issue(9, "CI"), issue(12, "Retries never stop")], channels: { ...working, planned } });
		await page.press("link", "Dashboard");
		await page.find("button", "Continue in #short");
		const list = "main section:has(button[aria-label='Refresh from GitHub']) ul";
		expect(await listed(page, list)).toEqual([
			["Stop the retries", "Plan · in #planned", "Continue in #planned"],
			["Match drive letters", "#407 · Your pull request · in #short", "Continue in #short"],
			["Retries never stop", "#12 · Assigned to you · in #other", "Continue in #other"],
			["CI", "#9 · Assigned to you", "Open #9 in a channel"],
		]);
		const front = (tab: string) => page.wait(`${tab} in front`, () => page.tab.evaluate<boolean>(`document.querySelector("main [role=tab][aria-selected=true]")?.textContent.trim() === "${tab}"`));
		for (const width of [320, 1280]) {
			await page.size(800, width);
			await page.press("button", "Continue in #planned");
			// The channel's second chat wrote the plan.
			await page.text("Plan the retries");
			await front("planned");
			// Left on another tab, the channel comes back to that one, except to go on with the plan.
			await page.press("tab", "Diff");
			await front("Diff");
			await page.press("link", "Dashboard");
			await page.press("link", "Channels");
			await front("Diff");
			await page.press("link", "Dashboard");
		}
		await page.press("button", "Continue in #planned");
		await front("planned");
		await forget(page);
	}));

	// Without the channel it was asked from, a past review would start a second channel on the same pull request.
	test("a past review that names no channel opens in the one already on the pull request", use(async (page) => {
		const review = { reference: "01KE0000000000000000000000", url: `/review/${"a".repeat(64)}/cycles/01KE0000000000000000000000` };
		await onGithub(page, { pull: null, items: [pushed], reviews: [review], channels: working });
		await page.press("link", "PRs");
		const before = await sent(page, "create");
		await page.press("button", "Neuve review history");
		const { x, y } = await page.find("menuitem");
		await page.pressAt(x, y);
		await page.wait("the channel that pushed it", () => page.tab.evaluate<boolean>("document.title === 'short · Neuve'"));
		await page.find("tab", "Review");
		expect(await sent(page, "create")).toBe(before);
		await forget(page);
	}));

	// The bar names the page that is open wherever that fits, and no other: names that give way to each other, are cut
	// short or push the account button out of the window would leave a person without the page they are on.
	test("at every phone width the navigation names the open page where it fits, beside the search and account buttons", use(async (page) => {
		/** What is wrong with the bar across a phone's widths, and the narrowest where it names the page. */
		const walk = async (label: string) => {
			await page.size(800, 320);
			await page.press("link", label);
			await page.wait(`the ${label} page`, () => page.tab.evaluate<boolean>(`document.querySelector("nav a[aria-current=page]")?.hash === "#${label.toLowerCase()}"`));
			// Off the link, whose tooltip opens over the buttons beside it.
			await page.moveTo(160, 20);
			await page.gone("tooltip");
			await page.rest();
			const wrong: string[] = [];
			let from: number | undefined;
			for (let width = 320; width < 640; width += 11) {
				await page.size(800, width);
				const seen = await page.wait(`a window ${width}px wide`, () => page.tab.evaluate<{ bar: string; room: boolean } | false>(`innerWidth === ${width} && (() => {
					const nav = document.querySelector("nav"), links = [...nav.querySelectorAll("a")];
					const over = () => nav.scrollWidth > nav.clientWidth || links.at(-1).getBoundingClientRect().right > links[0].closest("[role=toolbar]").getBoundingClientRect().right + 0.5;
					const look = (link) => {
						const text = [...link.querySelectorAll("span")].findLast((each) => each.textContent.trim() && !each.matches("[data-badge]")), range = document.createRange();
						range.selectNodeContents(text);
						const [box, name] = [link, range].map((each) => each.getBoundingClientRect());
						if (getComputedStyle(text).position === "absolute" || name.top + 1 > box.top + link.clientTop + link.clientHeight) return "no name";
						return name.left >= box.left && name.right <= box.right && name.bottom <= box.bottom ? "the name" : "a cut name";
					};
					const open = nav.querySelector("a[aria-current=page]"), others = links.filter((link) => link !== open && look(link) !== "no name");
					const bar = over() ? "too wide" : look(open) + (others.length ? " among others" : "");
					// There is room when the bar holds the whole link beside the others.
					const line = open.querySelector("span"), style = line.getAttribute("style");
					line.style.cssText = "flex-wrap: nowrap; flex-shrink: 0";
					open.style.flexShrink = 0;
					const room = !over();
					style === null ? line.removeAttribute("style") : line.setAttribute("style", style);
					open.style.flexShrink = "";
					return { bar, room };
				})()`));
				if (seen.bar !== (seen.room ? "the name" : "no name")) wrong.push(`${width}: ${seen.bar}, ${seen.room ? "with" : "without"} room`);
				if (seen.bar === "the name") from ??= width;
			}
			return { wrong, from };
		};
		const text = (size: string) => page.tab.evaluate(`document.documentElement.style.setProperty("--font-size", "${size}")`);
		const all = async (labels: string[]) => {
			const from: Record<string, (number | undefined)[]> = {};
			for (const pointer of ["mouse", "finger"]) {
				if (pointer === "finger") await page.touch();
				for (const size of ["16px", "20px"]) {
					await text(size);
					const seen = [];
					for (const label of labels) seen.push({ label, ...await walk(label) });
					expect({ pointer, size, wrong: seen.flatMap(({ label, wrong }) => wrong.map((what) => `${label} ${what}`)) }).toEqual({ pointer, size, wrong: [] });
					from[`${pointer} ${size}`] = seen.map((each) => each.from);
				}
			}
			await page.tab.evaluate(`document.documentElement.style.removeProperty("--font-size")`);
			await page.tab.send("Emulation.setTouchEmulationEnabled", { enabled: false });
			await page.size(800, 320);
			return from;
		};
		// Without Issues and Pull requests there is room in the narrowest window.
		expect(await all(["Dashboard", "Channels"])).toEqual({ "mouse 16px": [320, 320], "mouse 20px": [320, 320], "finger 16px": [320, 320], "finger 20px": [320, 320] });
		await page.size(800);
		await onGithub(page, { pull: null, channels: { long: { plans: { ready: true } } } });
		// A finger's buttons are wider, and still leave the usual phones, 375px and up, every name.
		expect(await all(["Dashboard", "Issues", "PRs", "Channels"])).toMatchObject({ "mouse 16px": [320, 320, 320, 320], "finger 16px": [364, 342, 320, 364] });
		// What names the search button must not cover the links beside it.
		await page.press("button", "Search channels, tabs, and actions");
		await page.focuses("combobox", "Command Palette");
		await page.key("Escape");
		await page.focuses("button", "Search channels, tabs, and actions");
		await Bun.sleep(1000);
		await page.press("link", "Issues");
		await page.wait("the Issues page", () => page.tab.evaluate<boolean>("document.querySelector(\"nav a[aria-current='page']\")?.hash === '#issues'"));
		await forget(page);
	}));

	// A control that waits, or goes once it is pressed, would leave the keyboard on the page.
	test("the keyboard stays on what waits, and moves to the page's heading from what goes", use(async (page) => {
		await onGithub(page, { pull: null, items: Array.from({ length: 101 }, (_, index) => item(407 - index, `Change ${index}`)) });
		await back(page);
		const ask = async (name: string) => {
			await page.find("button", name);
			await page.tab.evaluate(`[...document.querySelectorAll("section button")].find((each) => (each.ariaLabel || each.textContent.trim()) === ${JSON.stringify(name)}).focus()`);
			await page.key("Space");
		};
		const go = async (name: string) => {
			await ask(name);
			await page.gone("button", name);
			await page.rest();
			expect({ name, on: await focused(page) }).toEqual({ name, on: "Pull requests" });
		};
		const waits = async (name: string) => {
			await ask(name);
			const waiting = () => page.tab.evaluate<boolean>(`[...document.querySelectorAll("section button:is(:disabled, [aria-disabled=true])")].some((each) => (each.ariaLabel || each.textContent.trim()) === ${JSON.stringify(name)})`);
			await page.wait(`${name} to wait`, waiting);
			await page.wait(`${name} again`, async () => !await waiting());
			expect({ name, on: await focused(page) }).toEqual({ name, on: name });
		};
		await go("Clear the filter and show all pull requests");
		await page.tab.evaluate("window.__late = 500");
		await waits("Refresh from GitHub");
		await go("Load more");
		await page.text("Change 50");
		// Saved from then on, the longer list shows at once, and the button for the rest waits under it.
		await page.press("button", "Closed");
		await page.press("button", "Open");
		await page.wait("the list as it starts", async () => await page.count("Change 50") === 0);
		await page.tab.send("Page.reload");
		await go("Clear the filter and show all pull requests");
		await page.text("Change 49");
		await page.tab.evaluate("window.__late = 500");
		await waits("Load more");
		await page.tab.evaluate("document.querySelector('section input').scrollIntoView()");
		await page.tab.evaluate("window.__refuse = true");
		await page.press("textbox", "Search pull requests");
		await page.tab.send("Input.insertText", { text: "away" });
		await page.press("button", "Search GitHub");
		await page.text("GitHub is away");
		await page.tab.evaluate("window.__refuse = false");
		await go("Try again");
		await page.find("button", "Open in a channel");
		await page.tab.evaluate("window.__refuse = true");
		await waits("Open in a channel");
		await forget(page);
	}));
}, [{
	format: "ace-seed", version: 1, name: "planned",
	chats: ["Start here", "Plan the retries"].map((text) => ({ items: [{ author: "owner", text, at: "2026-01-01T00:00:00Z" }] })),
}]);
