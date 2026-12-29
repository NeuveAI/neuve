// Why: a page can look right and do far more work than it needs to, and times taken on a shared
// runner are too noisy to show it. These count the work instead: the React parts run, the nodes
// changed, the layouts Chrome made and the nodes left on the page, for the interactions a person
// repeats most. The numbers live in limits.ts.
import { expect, test } from "bun:test";

import { LONG } from "./ace";
import { makeCanvas } from "./canvas";
import type { Counts } from "./counter";
import { type Limit, LIMITS, START_BYTES } from "./limits";
import type { Page } from "./page";
import { describeAce } from "./setup";

/** Times each interaction is repeated. */
const REPEATS = 6;
/** While an agent works its clock redraws each second, so typing repeats until some fall between. */
const TYPING_REPEATS = 15;
/** Pointer moves in one drag. */
const MOVES = 10;

/**
 * Holds each named interaction's repeats to its limit, and reports every one that is over. The
 * lowest of each count is the interaction's own: a presence update or a late page of history that
 * lands in one repeat only adds to it, and work the interaction causes is in every one. Only the
 * later half is judged, so a cost that grows with each repeat is seen grown. Nodes do not vary, so
 * their highest is held.
 */
function hold(interactions: { [name in keyof typeof LIMITS]?: Counts[] }) {
	const wrong = Object.entries(interactions).flatMap(([name, runs]) => {
		console.log(`[counts] ${name} ${runs.map((run) => JSON.stringify(run)).join(" ")}`);
		const { why: _, ...limit }: Limit = LIMITS[name as keyof typeof LIMITS];
		return (Object.keys(limit) as (keyof Counts)[]).flatMap((key) => {
			const counts = runs.map((run) => run[key]);
			const count = key === "nodes" ? Math.max(...counts) : Math.min(...counts.slice(counts.length / 2));
			// A counter that stopped counting would sit under every limit.
			return count === 0 || count > limit[key] ? `${name} ${key}: ${count}, not from 1 to ${limit[key]}` : [];
		});
	});
	expect(wrong).toEqual([]);
}

/** Repeats one interaction in a page; what `before` does each time is left out of the count. */
async function repeat(page: Page, interaction: (turn: number) => Promise<unknown>, before?: () => Promise<unknown>, times = REPEATS): Promise<Counts[]> {
	const runs: Counts[] = [];
	for (let turn = 0; turn < times; turn++) {
		await before?.();
		runs.push(await page.cost(() => interaction(turn)));
	}
	return runs;
}

describeAce("What Ace's interactions cost", (use, ace) => {
	const openLong = async (page: Page) => {
		await page.press("button", "Channel long");
		await page.text(`Answer ${LONG}`);
	};
	const openShort = async (page: Page) => {
		await page.press("button", "Channel short");
		await page.text("Answer 2");
	};

	test("starting Ace", use(async (page) => {
		console.log(`[counts] start ${page.loaded}`);
		expect(page.loaded).toBeLessThanOrEqual(START_BYTES);
	}));

	test("opening a channel with a long history", async () => {
		const runs: Counts[] = [];
		for (let turn = 0; turn < REPEATS; turn++)
			await use(async (page) => {
				runs.push(await page.cost(() => openLong(page)));
				// A new window starts in the channel used last, and the next page must not have shown the long one.
				await openShort(page);
				await page.rest();
			})();
		hold({ open: runs });
	});

	// The message list writes its height and scrolls by it at once. A transition on that height, as a
	// rule for every element gives, cuts the scroll short, so the list creeps to its end one nested
	// render at a time, and past React's limit on those, in a long enough list, the page is blank.
	test.each(["no-preference", "reduce"] as const)("switching away from a long channel and back, reduced motion: %s", (motion) => use(async (page) => {
		await page.motion(motion);
		await openLong(page);
		const away: Counts[] = [];
		const back = await repeat(page, () => openLong(page), async () => void away.push(await page.cost(() => openShort(page))));
		hold({ away, back });
	})());

	test("opening a menu", use(async (page) => {
		hold({ menu: await repeat(page, () => page.press("button", "New tab"), () => page.key("Escape")) });
	}));

	test("opening the command palette", use(async (page) => {
		hold({ palette: await repeat(page, () => page.palette(), () => page.key("Escape")) });
	}));

	// Compared with itself, since what grows with the list is small in a list as short as this one.
	test("an arrow key in the command palette runs as much for a long list as for a short one", use(async (page) => {
		const arrow = async () => {
			const { length: items } = await page.all("option");
			const runs = await repeat(page, () => page.key("ArrowDown"));
			console.log(`[counts] arrow, ${items} items ${runs.map((run) => JSON.stringify(run)).join(" ")}`);
			return { items, parts: Math.min(...runs.map(({ parts }) => parts)) };
		};
		await page.palette();
		await page.focuses("combobox", "Command Palette");
		const long = await arrow();
		await page.type("settings");
		await page.rest();
		const short = await arrow();
		expect(long.items).toBeGreaterThan(short.items);
		expect(short.parts).toBeGreaterThan(0);
		expect(long.parts).toBe(short.parts);
	}));

	test("dragging a pane's edge", use(async (page) => {
		await page.press("button", "Split right");
		await page.find("tab", "Blank");
		hold({ drag: await repeat(page, (turn) => page.drag("separator", "Resize columns", turn % 2 ? -4 : 4, MOVES)) });
	}));

	// In a channel of its own, so the pane it opens is not in the counts after it.
	test("dragging a value in a live canvas", use(async (page) => {
		await page.press("button", "Channel other");
		await page.text("Answer 2");
		await makeCanvas(page, ace());
		await page.text("50 GB kept free");
		hold({ canvas: await repeat(page, (turn) => page.drag("slider", "Kept free", turn % 2 ? -4 : 4, MOVES)) });
	}));

	// Last: the reply it starts streams until Ace stops.
	test("typing while a reply streams", use(async (page) => {
		let piece = 0;
		const stream = () => {
			const text = `w${++piece}`;
			ace().reply(`${text} `);
			return page.wait(text, () => page.tab.evaluate<boolean>(`document.body.textContent.includes("${text}")`));
		};
		await page.press("textbox", "Message");
		await page.type("go");
		await page.press("button", "Send");
		await page.press("textbox", "Message");
		// Ace shows a reply's text live only from its second commit on.
		await page.wait("the reply", async () => {
			ace().reply("start ");
			await Bun.sleep(200);
			return page.tab.evaluate<boolean>(`document.body.textContent.includes("start")`);
		});
		hold({
			type: await repeat(page, async () => {
				await stream();
				await page.type("x");
			}, undefined, TYPING_REPEATS),
		});
	}));
});
