// Why: a menu, dialog, tooltip or toast is a layer over the page, and which layer takes a key or a
// press, where the keyboard goes afterwards and whether the layer fits the window are settled
// between the interface library, Ace's own code and the browser. Tests without a browser have no
// layout, no real focus and no touch, so only these notice when a change of library breaks one.
import { expect, test } from "bun:test";

import type { Found, Page } from "./page";
import { describeAce } from "./setup";

const HEIGHT = 800;

/** The element is wholly inside a window this high. */
const inside = ({ top, bottom }: Found, height = HEIGHT) => top >= 0 && bottom <= height;

const openPermissions = async (page: Page) => {
	await page.press("button", "Permissions: Default");
	await page.find("dialog", "Permissions");
};

describeAce("Ace's layers", (use) => {
	// The confirmation is a dialog inside a dialog: one Escape reaching both would drop the edit.
	test("Escape closes the top dialog only, and focus goes back a step each time", use(async (page) => {
		await openPermissions(page);
		const [, , full] = await page.all("radio");
		await page.pressAt(full!.x, full!.y);
		await page.press("button", "Save");
		await page.find("dialog", "Turn on Full access?");
		await page.key("Escape");
		await page.gone("dialog", "Turn on Full access?");
		await page.focuses("button", "Save");
		expect(await page.all("dialog", "Permissions")).toHaveLength(1);
		await page.key("Escape");
		await page.gone("dialog", "Permissions");
		await page.focuses("button", "Permissions: Default");
	}));

	test("a menu closed by Escape or by a press outside gives focus back to its button", use(async (page) => {
		await page.press("button", "New tab");
		await page.find("menu");
		await page.key("Escape");
		await page.gone("menu");
		await page.focuses("button", "New tab");
		await page.press("button", "New tab");
		await page.find("menu");
		// The press lands on another channel's row: it closes the menu and does nothing else.
		await page.press("button", "Channel other");
		await page.gone("menu");
		await page.focuses("button", "New tab");
		await page.rest();
		expect(await page.all("tab", "short")).toHaveLength(1);
	}));

	test("a press outside a dialog closes it and a press inside does not", use(async (page) => {
		const row = await page.find("button", "Channel other");
		await openPermissions(page);
		const { x, top } = await page.find("dialog", "Permissions");
		await page.pressAt(x, top + 8);
		await page.rest();
		expect(await page.all("dialog", "Permissions")).toHaveLength(1);
		// Another channel's row is under this press, which closes the dialog and does nothing else.
		await page.pressAt(row.x, row.y);
		await page.gone("dialog", "Permissions");
		await page.rest();
		expect(await page.all("tab", "short")).toHaveLength(1);
	}));

	// The palette has no button of its own to return to, only what had focus before.
	test("the command palette gives focus back to where it was", use(async (page) => {
		await page.palette();
		await page.focuses("textbox", "Command Palette");
		await page.key("Escape");
		await page.gone("dialog", "Command Palette");
		await page.focuses("button", "Channel short");
	}));

	test("a menu taller than the space below it scrolls inside the window", use(async (page) => {
		const height = 160;
		await page.size(height);
		await page.press("button", "New tab");
		const menu = await page.find("menu");
		expect(inside(menu, height)).toBe(true);
		// The last item starts past the edge, and the wheel and the keyboard each bring it into view.
		const last = async (seen: boolean) => inside(await page.find("menuitem", "Review"), height) === seen;
		expect(await last(false)).toBe(true);
		await page.wheel(menu.x, menu.y, 1_000);
		await page.wait("the last item in view by the wheel", () => last(true));
		await page.wheel(menu.x, menu.y, -1_000);
		await page.wait("the last item out of view again", () => last(false));
		await page.key("End");
		await page.wait("the last item in view by the keyboard", () => last(true));
	}));

	test("a menu at the window's bottom edge opens upward and stays inside it", use(async (page) => {
		const button = await page.find("combobox");
		await page.pressAt(button.x, button.y);
		const list = await page.find("listbox");
		expect(inside(list)).toBe(true);
		expect(list.bottom).toBeLessThanOrEqual(button.top);
	}));

	// Toasts live outside the dialog, which treats a press anywhere outside itself as a dismissal.
	test("a toast shows over a dialog, and closing it leaves the dialog open", use(async (page) => {
		// A message shows its buttons while the pointer is over it.
		await page.moveTo(700, 450);
		await page.press("button", "Copy");
		await page.find("button", "Close toast");
		await openPermissions(page);
		await page.press("button", "Close toast");
		await page.gone("button", "Close toast");
		await page.rest();
		expect(await page.all("dialog", "Permissions")).toHaveLength(1);
	}));

	test("a long press on touch opens a row's menu and lifting the finger leaves it open", use(async (page) => {
		await page.longPress("button", "Channel other");
		await page.find("menuitem", "Rename channel");
		await page.rest();
		expect(await page.all("menuitem", "Rename channel")).toHaveLength(1);
		// Lifting also must not open the channel under the finger.
		await page.key("Escape");
		await page.find("tab", "short");
	}));

	test("a tooltip names its button under the pointer and goes when the pointer leaves", use(async (page) => {
		const before = await page.count("Agent access");
		await page.hover("button", "Agent access");
		await page.wait("the tooltip", async () => (await page.count("Agent access")) > before);
		await page.moveTo(700, 400);
		await page.wait("the tooltip gone", async () => (await page.count("Agent access")) === before);
	}));

	// The list is a layer that never takes focus, so Escape is the message box's to share out.
	test("Escape in the message box closes the mention list and keeps the draft", use(async (page) => {
		await page.press("generic", "Message");
		await page.type("draft @");
		await page.find("dialog");
		await page.key("Escape");
		await page.gone("dialog");
		await page.focuses("generic", "Message");
		await page.text(" draft ");
		await page.text("@");
	}));
});
