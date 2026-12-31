// Why: the sidebar's edge and a pane's edge are one grip, so what the keyboard and a drag do to one
// they must do to the other. Only a browser lays the regions out and sends a drag and its Escape.
import { expect, test } from "bun:test";

import type { Page } from "./page";
import { describeAce } from "./setup";

const CTRL = 2;
const SHIFT = 8;

const mouse = (page: Page, type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number, clickCount = 1) =>
	page.tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });

const edge = async (page: Page, name: string) => (await page.find("separator", name)).x;

describeAce("Ace's grips", (use, ace) => {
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

	// The narrowest window that keeps the list beside a channel has room for neither at its widest.
	test("in a narrow window the sidebar's edge stops where the channel keeps its own least width, and the width kept comes back with the room", use(async (page) => {
		const widths = () => page.tab.evaluate<number[]>("['left', 'main'].map((side) => Math.round(document.querySelector('.layout\\\\:' + side).getBoundingClientRect().width))");
		await page.focus("separator", "Resize sidebar");
		await page.key("End");
		await page.rest();
		const [widest, beside] = await widths();
		expect(widest).toBe(480);
		await page.size(800, 700);
		await page.rest();
		const [narrow, main] = await widths();
		expect(main).toBe(350);
		const said = () => page.tab.evaluate<string[]>("(({ ariaValueNow, ariaValueMax }) => [ariaValueNow, ariaValueMax])(document.querySelector('[aria-label=\"Resize sidebar\"]'))");
		expect(await said()).toEqual([`${narrow}`, `${narrow}`]);
		// A key that moves nothing keeps nothing.
		await page.key("ArrowRight");
		await page.rest();
		await page.size(800);
		await page.rest();
		expect(await widths()).toEqual([widest!, beside!]);
		await page.size(800, 700);
		await page.rest();
		await page.drag("separator", "Resize sidebar", 50, 10);
		await page.key("ArrowLeft");
		await page.rest();
		expect(await widths()).toEqual([narrow! - 16, 366]);
		expect(await said()).toEqual([`${narrow! - 16}`, `${narrow}`]);
		// Behind open details the channel is drawn smaller than it is, and nothing tells the edge when it is drawn whole again.
		await page.size(800, 760);
		await page.press("button", "Toggle details sidebar");
		await page.rest();
		await page.size(800, 700);
		await page.rest();
		await page.press("button", "Close details sidebar");
		await page.gone("button", "Close details sidebar");
		await page.rest();
		expect(await widths()).toEqual([narrow! - 16, 366]);
		expect(await said()).toEqual([`${narrow! - 16}`, `${narrow}`]);
		// Larger text must not make what the list holds wider than the list, which would cut off the end of every row.
		await page.size(800);
		await page.focus("separator", "Resize sidebar");
		await page.key("Home");
		await page.tab.evaluate("document.documentElement.style.fontSize = '20px'");
		await page.rest();
		expect(await page.tab.evaluate("['left', 'left-inner'].map((part) => Math.round(document.querySelector('.layout\\\\:' + part).getBoundingClientRect().width))")).toEqual([200, 200]);
	}));

	// The desktop app reads a double click near the window's top as one on its title bar.
	test("in the desktop app, a double click at the top of the sidebar's edge resets it and leaves the window alone", use(async (page) => {
		const token = new URLSearchParams(new URL(ace().url).hash.slice(1)).get("token");
		await page.tab.send("Page.addScriptToEvaluateOnNewDocument", {
			source: `localStorage.setItem("panel:left:width", "333"); __ACE_DESKTOP__ = true; __ACE_TOKEN__ = ${JSON.stringify(token)}; __asked = []; __electrobun = {}; __electrobunBunBridge = { postMessage: (message) => __asked.push(message) }`,
		});
		await page.tab.send("Page.reload");
		const width = (value: string) =>
			page.wait(`a sidebar ${value} wide`, () => page.tab.evaluate<boolean>(`document.querySelector("[aria-label='Resize sidebar']")?.ariaValueNow === "${value}"`));
		await width("333");
		await page.rest();
		const { x } = await page.find("separator", "Resize sidebar");
		for (const count of [1, 2]) for (const type of ["mousePressed", "mouseReleased"] as const) await mouse(page, type, x, 20, count);
		await width("200");
		expect(await page.tab.evaluate<string[]>("__asked.filter((message) => message.includes('zoom'))")).toEqual([]);
	}));

	// The window's own buttons lie over that corner, one of them also while the navigation is narrow, and a mark would show through them.
	test("in the desktop app, the Neuve mark leaves the window's corner to its buttons, however wide the navigation is, and keeps its place", use(async (page) => {
		const token = new URLSearchParams(new URL(ace().url).hash.slice(1)).get("token");
		await page.tab.send("Page.addScriptToEvaluateOnNewDocument", {
			source: `__ACE_DESKTOP__ = true; __ACE_TOKEN__ = ${JSON.stringify(token)}; __asked = []; __electrobun = {}; __electrobunBunBridge = { postMessage: (message) => __asked.push(message) }`,
		});
		await page.tab.send("Page.reload");
		await page.find("separator", "Resize sidebar");
		const mark = () => page.tab.evaluate<{ seen: boolean; height: number }>(`(() => {
			const header = document.querySelector("nav > header");
			return { seen: header.querySelector("svg").checkVisibility({ visibilityProperty: true }), height: header.offsetHeight };
		})()`);
		const toggle = async (wide: boolean) => {
			// The desktop app's own menu holds the key, and tells the page so.
			await page.tab.evaluate(`dispatchEvent(new Event("ace:nav-toggle"))`);
			await page.wait(`a navigation that is ${wide ? "wide" : "narrow"}`, () => page.tab.evaluate<boolean>(`document.querySelector("[data-nav]").dataset.nav === "${wide ? "expanded" : "collapsed"}"`));
			await page.rest();
		};
		const { height } = await mark();
		expect(height).toBeGreaterThan(0);
		for (const wide of [true, false]) {
			await toggle(wide);
			expect({ wide, ...await mark() }).toEqual({ wide, seen: false, height });
		}
		// Too narrow for a wide navigation.
		await page.size(800, 760);
		await page.rest();
		expect(await mark()).toEqual({ seen: false, height });
	}));

	// Last, as it leaves the sidebar closed.
	test("a key on the sidebar's edge moves it at once, and the navigation and the sidebar still slide from there", use(async (page) => {
		await page.focus("separator", "Resize sidebar");
		await page.tab.evaluate(`slides = 0; document.querySelector(".layout\\\\:shell").addEventListener("transitionrun", (event) => {
			if (event.propertyName === "grid-template-columns") slides++;
		})`);
		const slides = () => page.tab.evaluate<number>("slides");
		await page.key("ArrowRight");
		await page.rest();
		expect(await slides()).toBe(0);
		for (const [slid, modifiers] of [[1, CTRL], [2, CTRL | SHIFT]] as const) {
			await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers, code: "KeyB", key: "b", windowsVirtualKeyCode: 66 });
			await page.wait(`slide ${slid}`, async () => (await slides()) === slid);
			await page.rest();
		}
	}));
});
