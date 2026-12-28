import { afterAll, beforeAll, describe } from "bun:test";

import { type Browser, findChrome, launchChrome } from "../../neuve-web/apps/web/browser/chrome";
import type { Seed } from "../../../packages/channel/src/seed";
import { type Ace, startAce } from "./ace";
import { Page } from "./page";

const chrome = findChrome();
if (chrome === undefined) {
	const message = "No Chrome found: install Google Chrome or set CHROME_BIN to run the browser tests";
	if (process.env.CI || process.env.NEUVE_MODE === "check") throw new Error(message);
	console.warn(`[browser] ${message}; skipping them`);
}

/** Tabs left open on Ace behind the one a test uses, as a person leaves them. */
const OTHERS = 5;

/**
 * Describes tests over one Ace and one Chrome that already has several tabs open on it. `use`
 * runs its body in a new tab, in front, and leaves it open behind the next one. `added` are channels
 * beside Ace's own.
 */
export function describeAce(name: string, tests: (use: (body: (page: Page) => Promise<void>) => () => Promise<void>, ace: () => Ace) => void, added?: Seed[]) {
	describe.skipIf(chrome === undefined)(name, () => {
		let ace: Ace | undefined;
		let browser: Browser | undefined;
		beforeAll(async () => {
			// Both settle first, so that `afterAll` stops the one that started when the other fails.
			const started = await Promise.allSettled([
				startAce(added).then((value) => (ace = value)),
				launchChrome(chrome!).then((value) => (browser = value)),
			]);
			for (const start of started) if (start.status === "rejected") throw start.reason;
			for (let tab = 0; tab < OTHERS; tab++) await Page.open(browser!, ace!.url);
		});
		afterAll(async () => {
			await browser?.close();
			await ace?.stop();
		});
		tests((body) => async () => body(await Page.open(browser!, ace!.url)), () => ace!);
	});
}
