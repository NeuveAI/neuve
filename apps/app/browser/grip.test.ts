// Why: the sidebar's edge and a pane's edge are one grip, so what the keyboard and a drag do to one
// they must do to the other. Only a browser lays the regions out and sends a drag and its Escape.
import { expect, test } from "bun:test";

import type { Page } from "./page";
import { describeAce } from "./setup";

const SHIFT = 8;

const mouse = (page: Page, type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number, clickCount = 1) =>
	page.tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });

const edge = async (page: Page, name: string) => (await page.find("separator", name)).x;

describeAce("Ace's grips", (use) => {
	// The pane first: the sidebar is left wide, which leaves no room for a second pane.
	test.each(["Resize columns", "Resize sidebar"])("%s: arrows, Shift, Home and End move it, and a reload keeps its place", (name) => use(async (page) => {
		if (name === "Resize columns") {
			await page.press("button", "Channel other");
			await page.press("button", "Split right");
			await page.find("tab", "Blank");
		}
		await page.focus("separator", name);
		await page.key("Home");
		const least = await edge(page, name);
		await page.key("ArrowLeft");
		expect(await edge(page, name)).toBeCloseTo(least, 0);
		await page.key("ArrowRight");
		expect(await edge(page, name)).toBeCloseTo(least + 16, 0);
		await page.key("ArrowRight", SHIFT);
		expect(await edge(page, name)).toBeCloseTo(least + 80, 0);
		await page.key("End");
		const most = await edge(page, name);
		expect(most).toBeGreaterThan(least + 80);
		await page.key("ArrowRight");
		expect(await edge(page, name)).toBeCloseTo(most, 0);
		await page.key("ArrowLeft");
		await page.rest();
		await page.tab.send("Page.reload");
		await page.wait("the grip after a reload", async () => Math.abs((await edge(page, name)) - (most - 16)) < 1);
	})());

	test("a drag of the sidebar's edge stops at its limits, Escape puts it back and a double click resets it", use(async (page) => {
		const width = () => page.tab.evaluate<number>("Math.round(document.querySelector('.layout\\\\:left').getBoundingClientRect().width)");
		await page.drag("separator", "Resize sidebar", 50, 10);
		await page.rest();
		expect(await width()).toBe(480);

		const { x, y } = await page.find("separator", "Resize sidebar");
		await mouse(page, "mousePressed", x, y);
		await mouse(page, "mouseMoved", x - 100, y);
		await page.wait("the sidebar under the pointer", async () => (await width()) === 380);
		await page.key("Escape");
		await page.wait("the sidebar put back", async () => (await width()) === 480);
		await mouse(page, "mouseReleased", x - 100, y);

		for (const count of [1, 2]) for (const type of ["mousePressed", "mouseReleased"] as const) await mouse(page, type, x, y, count);
		await page.rest();
		expect(await width()).toBe(200);
	}));
});
