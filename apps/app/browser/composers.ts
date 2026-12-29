import { join } from "node:path";
import { build } from "vite";

import type { Page } from "./page";

/** A page of Ace's origin and stylesheet that holds what `file` in this folder draws, and not Ace. */
export async function drawAlone(page: Page, file: string) {
	const built = await build({
		configFile: false,
		root: join(import.meta.dir, ".."),
		logLevel: "error",
		build: { write: false, minify: false, rollupOptions: { input: join(import.meta.dir, file), output: { format: "iife", inlineDynamicImports: true } } },
	});
	const { output } = built as Extract<typeof built, { output: unknown }>;
	const styles = await page.tab.evaluate<string>("document.querySelector('link[rel=stylesheet]').href");
	await page.tab.navigate(styles);
	await page.tab.evaluate(`new Promise((onload) => document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href: ${JSON.stringify(styles)}, onload })))`);
	await page.tab.evaluate(output[0].code);
}

/** Two shared message boxes on a page of their own, as `two-composers.tsx` draws them. Answers the middle of each. */
export async function twoComposers(page: Page) {
	await drawAlone(page, "two-composers.tsx");
	return page.wait("two message boxes", async () => {
		const boxes = await page.tab.evaluate<{ x: number; y: number }[]>(`[...document.querySelectorAll("section [contenteditable=true]")].map((box) => {
			const { x, y, width, height } = box.getBoundingClientRect();
			return { x: x + width / 2, y: y + height / 2 };
		})`);
		return boxes.length === 2 && boxes;
	});
}
