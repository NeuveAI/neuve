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

/** Answers these requests in the page, in place of the host. An `Error` refuses one. */
const answer = (page: Page, answers: Record<string, unknown>) =>
	page.tab.evaluate(`(() => {
		const answers = ${JSON.stringify(Object.fromEntries(Object.entries(answers).map(([op, value]) => [op, value instanceof Error ? { ok: false, error: value.message } : { ok: true, value }])))}, send = WebSocket.prototype.send;
		WebSocket.prototype.send = function (data) {
			const { id, op: outer, request } = JSON.parse(data), op = request?.op ?? outer;
			if (!(op in answers)) return send.call(this, data);
			setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ...answers[op] }) })));
		};
	})()`);

const openPermissions = async (page: Page) => {
	await page.press("button", "Permissions: Default");
	await page.find("dialog", "Permissions");
};

describeAce("Ace's layers", (use, ace) => {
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

	// The last sentence of a refusal is the one that says what to do.
	test("a long reason in Manage storage shows its last line, and the keyboard reaches it in a short window", use(async (page) => {
		const path = `/Volumes/Work/${"long-folder-name/".repeat(5)}notes`;
		const reason = `The worktree holds a nested repository at ${path}/.build/checkouts/local package. Move that folder outside the worktree and retry. If it is only a download you can recreate, you can delete it instead.`;
		const worktree = { key: "1".repeat(64), project: "/Volumes/Work/shop", channel: "short", chat: 1, folder: "/Volumes/Work", path, branch: "notes", state: "ready", bytes: 4096 };
		await answer(page, { "worktree-storage": { folder: null, worktrees: [worktree] }, "worktree-cleanup": { removed: 0, kept: [{ path, reason }] } });
		/** Whether the reason's last line is inside the window and everything that scrolls it. */
		const lastLine = () => page.tab.evaluate<boolean>(`(() => {
			const item = [...document.querySelectorAll("li")].find((each) => each.textContent.endsWith("delete it instead."));
			const range = document.createRange();
			range.selectNodeContents(item);
			const { top, bottom } = [...range.getClientRects()].at(-1);
			if (top < 0 || bottom > innerHeight) return false;
			for (let box = item; box; box = box.parentElement) {
				const { top: from, bottom: to } = box.getBoundingClientRect();
				if (getComputedStyle(box).overflowY !== "visible" && (top < from || bottom > to)) return false;
			}
			return true;
		})()`);
		await page.size(873, 1440);
		await page.press("button", "Open account menu");
		await page.press("menuitem", "Settings");
		await page.press("button", "Manage storage…");
		await page.press("checkbox", "#short, chat 1 shop · notes 4 KiB");
		await page.press("button", "Prune");
		await page.wait("the last line in view", lastLine);
		await page.size(360, 1440);
		await page.rest();
		await page.tab.evaluate(`document.querySelector("section[aria-label=Worktrees] summary").focus({ preventScroll: true })`);
		await page.key("Tab");
		await page.focuses("button", "Refresh");
		await page.wait("the last line in view by the keyboard", lastLine);
		expect(inside(await page.find("button", "Prune"), 360)).toBe(true);
	}));

	test("a refused delete stays until it is closed or the channel is about to be deleted again", use(async (page) => {
		await page.press("button", "Channel other", "right");
		await page.press("menuitem", "Archive channel");
		await page.text("Archived");
		await page.rest();
		await page.press("button", "Show archived channels");
		await page.find("button", "Archived channel other");
		await page.rest();
		await answer(page, { delete: new Error("The worktree has work that isn't saved.") });
		const ask = async () => {
			await page.press("button", "Archived channel other", "right");
			await page.press("menuitem", "Delete channel");
			await page.find("dialog", "Delete #other?");
		};
		await ask();
		await page.press("button", "Delete channel");
		await page.text("Could not update channel");
		// Longer than a toast stays by default.
		await Bun.sleep(5_000);
		await page.find("button", "Close toast");
		await ask();
		await page.gone("button", "Close toast");
		await page.press("button", "Delete channel");
		await page.press("button", "Close toast");
		await page.gone("button", "Close toast");
		await page.press("button", "Archived channel other", "right");
		await page.press("menuitem", "Unarchive channel");
		await page.find("button", "Channel other");
	}));

	test("a refused first message stays until it is closed", use(async (page) => {
		await answer(page, { ask: new Error("Reconnect the lanes folder at /Volumes/Work and retry.") });
		await page.press("link", "Dashboard");
		await page.press("generic", "Message");
		await page.type("go");
		await page.press("button", "Send");
		await page.text("Could not invoke agent");
		expect(await page.all("button", "Providers")).toHaveLength(0);
		// Longer than a toast stays by default.
		await Bun.sleep(5_000);
		await page.press("button", "Close toast");
		await page.gone("button", "Close toast");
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

	test("a settings switch keeps the keyboard while its change saves, and refuses a press until then", use(async (page) => {
		const linear = `document.querySelector('[role=switch][aria-label="Linear"]')`;
		const isOn = () => page.tab.evaluate<boolean>(`${linear}.ariaChecked === "true"`);
		/** Presses Space once, and again while the first change is on its way to the host. */
		const change = async (to: boolean) => {
			await page.tab.evaluate(`(() => {
				const send = WebSocket.prototype.send, kept = [];
				WebSocket.prototype.send = function (data) {
					if (data.includes('"plugins":{')) kept.push(() => send.call(this, data));
					else send.call(this, data);
				};
				globalThis.release = () => {
					WebSocket.prototype.send = send;
					for (const each of kept) each();
					return kept.length;
				};
			})()`);
			await page.key("Space");
			await page.rest();
			await page.key("Space");
			await page.rest();
			expect(await isOn()).toBe(!to);
			await page.focuses("switch", "Linear");
			expect(await page.tab.evaluate<number>("release()")).toBe(1);
			await page.wait(`the switch ${to ? "on" : "off"}`, async () => (await isOn()) === to);
			await page.rest();
			await page.focuses("switch", "Linear");
		};
		await page.press("button", "Open account menu");
		await page.press("menuitem", "Settings");
		await page.press("button", "Plugins");
		await page.find("switch", "Linear");
		await page.tab.evaluate(`${linear}.focus()`);
		await change(true);
		await change(false);
	}));

	// The chat follows its end, so what opens under a row would carry it, and the focus, out of sight.
	test("a step opened in the newest turn stays in view", use(async (page) => {
		await page.press("button", "Channel other");
		await page.text("Edited them");
		await page.size(HEIGHT);
		for (const row of ["Worked for less than a second, ran 31 tool calls", "Ran 1 command"]) await page.press("button", row);
		await page.press("button", "bash seq 90");
		await page.text("89");
		await page.rest();
		const { top, bottom } = await page.find("button", "bash seq 90");
		expect(top).toBeGreaterThan(48);
		expect(bottom).toBeLessThan(HEIGHT);
	}));

	// Last: the reply it starts takes the scripted model's one step. A message that lands out of sight
	// looks unsent, and a reply that moves someone reading further up loses their place.
	test("a message a person sends comes into view after a long step held the chat, and a reply moves no one", use(async (page) => {
		const view = `document.querySelector("[data-slot=scroll-view]")`;
		/** Whether the chat shows this text, whole, in its window. */
		const shows = (text: string) => page.wait(`"${text}" in view`, () => page.tab.evaluate<boolean>(`(() => {
			const view = ${view}, box = view.getBoundingClientRect(), range = document.createRange();
			const texts = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
			while (texts.nextNode()) {
				if (texts.currentNode.data.trim() !== ${JSON.stringify(text)}) continue;
				range.selectNodeContents(texts.currentNode);
				const { top, bottom } = range.getBoundingClientRect();
				if (top >= box.top && bottom <= box.bottom) return true;
			}
			return false;
		})()`));
		const at = () => page.tab.evaluate<number>(`${view}.scrollTop`);
		const write = async (text: string) => {
			await page.press("generic", "Message");
			await page.type(text);
		};
		const lines = (word: string) => Array.from({ length: 60 }, (_, line) => `${word}${line + 1}\n\n`).join("");
		await page.press("button", "Channel other");
		await page.text("Edited them");
		for (const row of ["Worked for less than a second, ran 31 tool calls", "Ran 1 command", "bash seq 90"]) await page.press("button", row);
		await page.rest();

		await write("mine");
		await page.key("Enter");
		await shows("mine");
		// Ace shows a reply's text live only from its second commit on.
		ace().reply(lines("a"));
		await page.rest();
		ace().reply(lines("b"));
		await shows("b60");

		const { x, y } = await page.find("generic", "Message");
		await page.wheel(x, y - 300, -1_500);
		await page.rest();
		const reading = await at();
		ace().reply(lines("c"));
		await page.rest();
		expect(await at()).toBe(reading);

		// Sent while the agent works, it waits in the queue and joins the chat when the reply ends.
		await write("later");
		await page.press("button", "Send");
		await shows("c60");
		ace().reply(null);
		await shows("later");
	}));
});
