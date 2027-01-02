// Why: a menu, dialog, tooltip or toast is a layer over the page, and which layer takes a key or a
// press, where the keyboard goes afterwards and whether the layer fits the window are settled
// between the interface library, Ace's own code and the browser. Tests without a browser have no
// layout, no real focus and no touch, so only these notice when a change of library breaks one.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

import { channelProject, type HostFrame, type Listing } from "@ace/host/protocol";

import { twoComposers } from "./composers";
import { connect } from "./ace";
import type { Found, Page } from "./page";
import { describeAce } from "./setup";

const HEIGHT = 800;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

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

/** Tells the page these things as its host does, once the page next asks its host for anything. */
const tell = (page: Page, frames: HostFrame[]) =>
	page.tab.evaluate(`(() => {
		const send = WebSocket.prototype.send;
		WebSocket.prototype.send = function (data) {
			WebSocket.prototype.send = send;
			send.call(this, data);
			for (const frame of ${JSON.stringify(frames)}) this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
		};
	})()`);

/** Gives the page these channels, also in place of the host's own whenever it lists them again. */
const give = async (page: Page, channels: Listing[]) => {
	await page.tab.evaluate(`(() => {
		const given = window.__channels;
		window.__channels = ${JSON.stringify(channels)};
		if (given) return;
		const { dispatchEvent } = WebSocket.prototype;
		WebSocket.prototype.dispatchEvent = function (event) {
			const frame = event.type === "message" ? JSON.parse(event.data) : {};
			return dispatchEvent.call(this, frame.channels ? new MessageEvent("message", { data: JSON.stringify({ ...frame, channels: window.__channels }) }) : event);
		};
	})()`);
	await tell(page, [{ channels }]);
};

/** Loads Ace again as on this platform, whichever one the tests run on. */
const loadOn = async (page: Page, platform: "MacIntel" | "Win32", url: string) => {
	await page.tab.send("Emulation.setUserAgentOverride", { userAgent: "", platform });
	await page.tab.navigate(url);
	await page.find("button", "Channel short");
};

/** The text of the item the open list has selected. */
const selected = (page: Page) => page.tab.evaluate<string>(`document.querySelector("[role=option][aria-selected=true]").textContent`);

const openPermissions = async (page: Page) => {
	await page.press("button", "Permissions: Default");
	await page.find("dialog", "Permissions");
};

/** The text in the message box, with its mode's mention. */
const written = (page: Page) => page.tab.evaluate<string>(`document.querySelector("[aria-label=Message]")?.textContent`);

/** Forgets that a narrow window closed the channels sidebar, which Ace may keep for the tabs opened after it. */
const forgetSidebar = (page: Page) => page.tab.evaluate(`localStorage.removeItem("panel:left")`);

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
		const row = await page.find("button", "Channel other");
		await page.press("button", "New tab");
		await page.find("menu");
		await page.key("Escape");
		await page.gone("menu");
		await page.focuses("button", "New tab");
		await page.press("button", "New tab");
		await page.find("menu");
		// The press lands on another channel's row: it closes the menu and does nothing else.
		await page.pressAt(row.x, row.y);
		await page.gone("menu");
		await page.focuses("button", "New tab");
		await page.rest();
		expect(await page.all("tab", "short")).toHaveLength(1);
	}));

	test("the page keeps still under an open menu, and a message's menu stays open", use(async (page) => {
		await page.press("button", "Channel long");
		const message = await page.find("StaticText", " Question 200");
		const other = await page.find("StaticText", "Answer 199");
		const tops = () => page.tab.evaluate<string>(`[...document.querySelectorAll("*")].map(({ scrollTop }) => scrollTop).filter(Boolean).join()`);
		await page.moveTo(message.x, message.y);
		await page.press("button", "More");
		await page.find("menu");
		await page.rest();
		const before = await tops();
		await page.wheel(other.x, other.y, -120);
		await page.moveTo(other.x, other.y);
		await page.rest();
		expect(await tops()).toBe(before);
		expect(await page.all("menu")).toHaveLength(1);
	}));

	// The picker goes with its message's buttons, which must not keep other messages from showing theirs.
	test("scrolling away an open reaction picker leaves other messages their buttons", use(async (page) => {
		// Tall enough for the picker to open upwards, so the message below is sure to be outside it.
		await page.size(2 * HEIGHT);
		await page.press("button", "Channel long");
		const message = await page.find("StaticText", " Question 200");
		const below = await page.find("StaticText", "Answer 200");
		await page.moveTo(message.x, message.y);
		await page.press("button", "Add reaction");
		await page.find("button", "Dark skin tone");
		await page.rest();
		await page.moveTo(below.x, below.y);
		await page.wheel(below.x, below.y, -120);
		await page.gone("button", "Dark skin tone");
		await page.rest();
		await page.hover("StaticText", " Question 199");
		await page.press("button", "Add reaction");
		await page.find("button", "Dark skin tone");
	}));

	// A dialog removed from under the pointer sends no leave, without which React reports no enter for the message below.
	test("a message shows its buttons once Escape closes a dialog over it, and keeps them under a reaction's tooltip", use(async (page) => {
		// Tall enough to show the channel from its first message.
		await page.size(2 * HEIGHT);
		await page.press("button", "Channel other");
		await page.find("StaticText", "Picture");
		await page.rest();
		/** For each message with buttons, whether it holds this text. */
		const shown = (text: string) => page.tab.evaluate<boolean[]>(`[...document.querySelectorAll("[data-message-toolbar]")].map((bar) => bar.closest("[data-message-id]").textContent.includes("${text}"))`);
		// The first and the last message of one group, and an agent's.
		for (const text of ["Picture", " Question 1", "Answer 1"]) {
			const { x, y } = await page.find("StaticText", text);
			await page.hover("StaticText", " Question 1");
			await page.press("button", "More");
			await page.press("menuitem", "Delete");
			await page.find("button", "Delete message");
			await page.moveTo(x, y);
			await page.key("Escape");
			await page.gone("dialog");
			await page.moveTo(x + 3, y + 1);
			await page.rest();
			expect(await shown(text)).toEqual([true]);
		}
		// On a tooltip, which is drawn outside the group, and beside it, the group's last message must not take the buttons.
		await page.hover("StaticText", "Picture");
		await page.press("button", "Add reaction");
		await page.press("button", "😀");
		await page.gone("button", "Dark skin tone");
		await page.hover("button", "😀 1");
		const tooltip = await page.find("tooltip");
		for (let y = tooltip.bottom; y > tooltip.y; y -= 4) await page.moveTo(tooltip.x, y);
		await page.moveTo(tooltip.x - 40, tooltip.y);
		await page.rest();
		expect(await shown("Picture")).toEqual([true]);
	}));

	test("a second right-click leaves the keyboard with the open menu, where an unavailable item reads as one at full strength", use(async (page) => {
		const row = await page.find("button", "Channel other");
		for (let press = 0; press < 2; press++) {
			await page.pressAt(row.x, row.y, "right");
			await page.find("menu");
			await page.rest();
		}
		await page.key("ArrowDown");
		await page.focuses("menuitem", "Pin channel");
		const look = (name: string) => page.tab.evaluate<{ color: string; icon: string; opacity: string }>(`(() => {
			const item = [...document.querySelectorAll("[role=menuitem]")].find((each) => each.textContent.startsWith("${name}"));
			const { color, opacity } = getComputedStyle(item);
			return { color, icon: getComputedStyle(item.querySelector("svg")).color, opacity };
		})()`);
		const resting = await look("Delete channel");
		const { color } = await look("Rename channel");
		expect(resting).toEqual({ color: resting.icon, icon: resting.icon, opacity: "1" });
		expect(resting.color).not.toBe(color);
		// Highlighted, it must not take the colour of an item that can be chosen.
		await page.key("End");
		await page.focuses("menuitem", "Delete channel Archive first");
		expect(await look("Delete channel")).toEqual(resting);
	}));

	// The menu stands at the end of the page, so from there the browser would go on from the top.
	test("Tab and Shift+Tab close a right-click menu and leave the keyboard on what was pressed", use(async (page) => {
		for (const modifiers of [0, SHIFT]) {
			await page.press("button", "Channel other", "right");
			await page.find("menu");
			await page.rest();
			await page.key("Tab", modifiers);
			await page.gone("menu");
			await page.focuses("button", "Channel other");
		}
	}));

	// Only a resting pointer shows the button, so the keyboard must not be left on it.
	test("the button at a row's end opens the row's own menu and leaves the keyboard on the row", use(async (page) => {
		await page.press("textbox", "Message");
		await page.hover("button", "Channel other");
		await page.press("button", "Options for other");
		await page.find("menuitem", "Rename channel");
		await page.rest();
		await page.key("Escape");
		await page.gone("menu");
		await page.focuses("button", "Channel other");
		// A dialog from its menu gives the keyboard to the row, however the menu was opened.
		for (const [name, button] of [["Options for other", "left"], ["Channel other", "right"]] as const) {
			await page.hover("button", "Channel other");
			await page.press("button", name, button);
			await page.press("menuitem", "Rename channel");
			await page.find("dialog");
			await page.rest();
			await page.key("Escape");
			await page.gone("dialog");
			await page.focuses("button", "Channel other");
		}
		expect(await page.all("tab", "short")).toHaveLength(1);
	}));

	test("the project menu asks before it removes the open project, by its item, its row's keys and its row's button", use(async (page) => {
		const asked = async () => {
			await page.find("dialog", "project still has channels");
			await page.key("Escape");
			await page.gone("dialog");
		};
		const open = async () => {
			await page.press("button", "Select project, currently project");
			await page.find("menu");
			await page.rest();
		};
		await open();
		await page.press("menuitem", "Remove project…");
		await asked();
		await open();
		await page.key("End");
		await page.key("ArrowUp");
		for (const key of ["Delete", "Backspace"]) {
			await page.key(key);
			await asked();
			await page.focuses("menuitem", "project Remove project");
		}
		await page.press("button", "Remove project");
		await asked();
	}));

	// Each of these channels has several states at once, of which a row once showed only the first.
	test("a channel's row shows every state it is in, the same in the list and on the Dashboard", use(async (page) => {
		// People's pictures would come from GitHub.
		await page.tab.send("Network.setBlockedURLs", { urls: ["*github.com*"] });
		const client = await connect(ace().url);
		const channels = await client.request<Listing[]>({ op: "channels" }).finally(() => client.close());
		const at = Date.now();
		const made = (name: string, patch: Partial<Listing>): Listing => ({ ...channels[0]!, id: name, name, state: "running", active: at, created: at, ...patch });
		const cloud = { hosted: "https://cloud.example.com", compute: true, stopped: true, state: "dormant" } as const;
		const failed = { chat: 1, at, author: "owner", outcome: "failed" } as const;
		const needy = { ran: failed, mentions: { owner: 2 }, plans: { waiting: true, humanRequired: 3 } };
		// Away from the window a person has not seen even the open channel, so what they missed in it still counts.
		await page.tab.evaluate("void (document.hasFocus = () => false, dispatchEvent(new Event('blur')))");
		const list = (other: Partial<Listing>) => give(page, [
			...channels.map((channel) => channel.name === "other" ? { ...channel, ...other } : channel),
			made("made-both", needy),
			made("made-while-working", { busy: true, mentions: { owner: 12 }, said: { at, author: "teammate" } }),
			made("made-failed-and-unread", { ran: failed, said: { at, author: "teammate" } }),
			made("made-offline", { state: "offline", ran: { ...failed, outcome: "question" }, said: { at, author: "teammate" } }),
			made("made-stopped-in-the-cloud", { ...cloud, mentions: { owner: 1 }, plans: { ready: true } }),
			made("made-theirs", { owner: "teammate", plans: { humanRequired: 1, ready: true } }),
			made("made-starting", { ...cloud, computing: "starting" }),
			made("made-stopping", { ...cloud, computing: "stopping" }),
		]);
		await tell(page, [{ people: { owner: "owner" } }]);
		await list(needy);
		await page.press("button", "Channel other");
		const rows = (place: "aside" | "main") => page.tab.evaluate<Record<string, unknown>>(`Object.fromEntries([...document.querySelectorAll("${place} button:is([aria-label*='hannel made-'], [aria-current][aria-label$=other])")].map((row) => [row.ariaLabel, {
			lines: [...row.querySelectorAll("[data-row-need]")].map(({ textContent }) => textContent),
			end: [...(row.querySelector("[data-row-end]")?.childNodes ?? [])].map(({ textContent }) => textContent),
			says: row.getAttribute("aria-description"),
		}]).sort())`);
		const bold = (place: "aside" | "main") => page.tab.evaluate<string[]>(`[...document.querySelectorAll("${place} button[aria-label*='hannel made-']")].filter((row) => getComputedStyle(row.querySelector("[data-row-line]").firstElementChild).fontWeight > getComputedStyle(row).fontWeight).map((row) => row.ariaLabel).sort()`);
		await page.find("button", "Channel made-both");
		const { ["Channel other"]: open, ...listed } = await rows("aside");
		// The open channel leaves out what only asks the person to open it.
		expect(open).toEqual({ lines: ["3 units need a person"], end: [], says: "3 units need a person." });
		// Windows share the count of mentions they last told of, and two that disagree on it redraw for good.
		await list({});
		await page.tab.evaluate("void (delete document.hasFocus, dispatchEvent(new Event('focus')))");
		await page.wait("the channel as its host has it", () => page.tab.evaluate<boolean>("!document.querySelector('aside [aria-label=\"Channel other\"]').ariaDescription"));
		expect(listed).toEqual({
			"Channel made-both": {
				lines: ["Waiting on you", "A run you started failed", "3 units need a person"],
				end: ["2"],
				says: "Waiting on you. A run you started failed. 3 units need a person. 2 direct mentions.",
			},
			// The spinner and the dot of an unread channel have no text.
			"Channel made-failed-and-unread": { lines: ["A run you started failed"], end: [""], says: "A run you started failed. Unread." },
			// Nobody can act in it, so its row shows only why.
			"Channel made-offline": { lines: [], end: ["Offline", ""], says: `Offline: ${channels[0]!.host} is unreachable. Waiting on you. Unread.` },
			// What is the teammate's to settle is only told.
			"Channel made-theirs": { lines: [], end: [], says: "1 unit needs a person. Pull request ready to merge. Owner: teammate." },
			"Channel made-while-working": { lines: [], end: ["", "12"], says: "Working. 12 direct mentions. Unread." },
			"Cloud channel made-stopped-in-the-cloud": {
				lines: ["Pull request ready to merge"],
				end: ["Stopped", "1"],
				says: "Stopped: its cloud workspace isn't running. Pull request ready to merge. 1 direct mention.",
			},
			"Cloud channel made-starting": { lines: [], end: ["Starting"], says: "Starting its cloud workspace." },
			"Cloud channel made-stopping": { lines: [], end: ["Stopping"], says: "Stopping its cloud workspace." },
		});
		const news = ["Channel made-both", "Channel made-failed-and-unread", "Channel made-offline", "Channel made-while-working", "Cloud channel made-stopped-in-the-cloud"];
		expect(await bold("aside")).toEqual(news);
		await page.focus("button", "Channel made-both");
		await page.key("Tab");
		await page.key("Tab", SHIFT);
		const card = () => page.tab.evaluate<string | undefined>("document.querySelector('[role=tooltip]')?.innerText");
		await page.wait("the row's card", async () => !!(await card())?.replace(/\n+/g, "\n").startsWith("made-both\nWaiting on you\nA run you started failed\n3 units need a person\n2 direct mentions"));
		// Forced colours paint every background as the page's, which would leave a dot unseen.
		await page.tab.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
		expect(await page.tab.evaluate(`(() => {
			const dot = document.querySelector("aside [aria-label='Channel made-failed-and-unread'] [data-row-end]").lastElementChild;
			return getComputedStyle(dot).backgroundColor === getComputedStyle(dot).color;
		})()`)).toBe(true);
		await page.tab.send("Emulation.setEmulatedMedia", { features: [] });
		await page.palette();
		for (const said of ["made-both Waiting on you", "made-offline Unread", "made-stopped-in-the-cloud Pull request ready to merge", "made-theirs"]) await page.find("option", `project: ${said}`);
		await page.key("Escape");
		await page.press("link", "Dashboard");
		await page.find("button", "New channel");
		const theirs = { ...listed["Channel made-theirs"] as object, lines: ["1 unit needs a person", "Pull request ready to merge"], says: "1 unit needs a person. Pull request ready to merge. Owner: teammate." };
		expect(await rows("main")).toEqual({ ...listed, "Channel made-theirs": theirs });
		// There, what waits on somebody else is in the name's own colour.
		expect(await page.tab.evaluate(`["made-both", "made-theirs"].map((name) => {
			const row = document.querySelector("main [aria-label='Channel " + name + "']");
			return [...row.querySelectorAll("[data-row-need]")].map((line) => getComputedStyle(line).color === getComputedStyle(row.querySelector("[data-row-line]")).color);
		})`)).toEqual([[false, true, true], [true, true]]);
		expect(await bold("main")).toEqual(news);
		// A row there is as wide as the page, and its card would lie over what it repeats.
		await page.hover("button", "Channel made-offline");
		await page.wait("why it is offline", async () => (await card()) === `Offline: ${channels[0]!.host} is unreachable\nWaiting on you`);
		// The card lies over the rows above it.
		await page.moveTo(640, 20);
		await page.gone("tooltip");
		await page.hover("button", "Channel made-both");
		await page.wait("no card", async () => !(await card()));
		await page.size(400);
		await page.wheel(640, 200, 5_000);
		await page.wait("the Dashboard's last channel", () => page.tab.evaluate<boolean>("[...document.querySelectorAll('main button')].at(-1).getBoundingClientRect().bottom <= innerHeight"));
	}));

	// Cut short, a line at the row's end would hide what the channel wants of a person, and a name whose channel it is.
	test("on the Dashboard a row says whose channel it is, and what needs a person beside its name, or under it in full where that would crowd the name", use(async (page) => {
		const client = await connect(ace().url);
		const channels = await client.request<Listing[]>({ op: "channels" }).finally(() => client.close());
		const at = Date.now();
		const made = (name: string, patch: Partial<Listing>): Listing => ({ ...channels[0]!, id: name, name, summary: "What this channel is for, in more words than a phone has room for on one line", state: "running", active: at, created: at, mentions: { owner: 1 }, ...patch });
		await tell(page, [{ people: { owner: "owner", jonas: "Jonas" } }, { channels: [
			...channels,
			made("made-waiting-for-an-answer", { owner: "jonas", plans: { waiting: true } }),
			made("made-ready-to-be-merged", { plans: { ready: true } }),
		] }]);
		await page.press("link", "Dashboard");
		await page.find("button", "Channel made-ready-to-be-merged");
		const rows = () => page.tab.evaluate<unknown>(`[...document.querySelectorAll("main button[aria-label*='hannel made-']")].map((row) => {
			const [name, need, count] = [row.querySelector("[data-row-line]").firstElementChild, row.querySelector("[data-row-need]"), row.querySelector("[data-row-end]")];
			const [box, first, asks, last] = [row, name, need, count].map((each) => each.getBoundingClientRect());
			return [need.textContent, {
				owner: name.nextElementSibling?.textContent,
				said: /Owner: Jonas\\./.test(row.ariaDescription),
				place: asks.left >= first.right ? "beside" : "under",
				whole: need.scrollWidth <= need.clientWidth && asks.right < last.left && last.right <= box.right && first.width >= 64,
			}];
		}).sort()`);
		const jonas = { owner: "Jonas", said: true, whole: true }, own = { said: false, whole: true };
		const expected = (ready: string) => [["Pull request ready to merge", { ...own, place: ready }], ["Waiting on you", { ...jonas, place: "beside" }]];
		expect(await rows()).toEqual(expected("beside"));
		await page.size(HEIGHT, 320);
		await page.rest();
		expect(await rows()).toEqual(expected("under"));
		await forgetSidebar(page);
	}));

	// A count by a rule of its own would send a person to look for a channel that no row marks.
	test("the navigation and a folded group count the channels whose rows ask for a person", use(async (page) => {
		const client = await connect(ace().url);
		const channels = await client.request<Listing[]>({ op: "channels" }).finally(() => client.close());
		const at = Date.now();
		const made = (name: string, patch: Partial<Listing>): Listing => ({ ...channels[0]!, id: name, name, state: "running", active: at, created: at, ...patch });
		const ran = { chat: 1, at, author: "owner", outcome: "failed" } as const;
		const elsewhere = made("made-elsewhere", { project: "/made-up", root: "/made-up", ran });
		const all = [
			...channels.map((channel) => channel.name === "other" ? { ...channel, plans: { waiting: true } } : channel),
			made("made-waiting", { ran: { ...ran, outcome: "question" }, plans: { humanRequired: 2 } }),
			made("made-failed", { ran }),
			made("made-units", { owner: "teammate", plans: { humanRequired: 1, ready: true } }),
			made("made-asked", { owner: "teammate", ran: { ...ran, outcome: "question" } }),
			made("made-stopped", { hosted: "https://cloud.example.com", compute: true, stopped: true, state: "dormant", plans: { ready: true } }),
			made("made-offline", { state: "offline", ran, plans: { humanRequired: 1 } }),
			made("made-ready", { plans: { ready: true } }),
			made("made-unread", { busy: true, said: { at, author: "teammate" }, mentions: { owner: 1 } }),
			made("made-archived", { state: "archived", plans: { waiting: true } }),
			made("made-planned", { plans: { drafts: [{ chat: 1, id: "plan", title: "Stop the retries" }] } }),
			made("made-planned-elsewhere", { owner: "teammate", plans: { drafts: [{ chat: 1, id: "plan", title: "Theirs to approve" }] } }),
			elsewhere,
		];
		const link = () => page.tab.evaluate<unknown>(`(() => {
			const link = document.querySelector("nav a[href='#channels']");
			return [link.querySelector("[data-badge]")?.textContent, link.getAttribute("aria-description")];
		})()`);
		/** How many rows of the group with this name ask for a person. */
		const marked = (group: string) => page.tab.evaluate<number>(`[...document.querySelectorAll("aside section[data-group='${group}'] button[aria-label*='hannel ']")].filter((row) => /^(Cloud c|C)hannel /.test(row.ariaLabel) && row.children.length > 1).length`);
		expect(await link()).toEqual([null, null]);
		await give(page, all);
		await page.press("button", "Channel other");
		await page.find("button", "Channel made-waiting");
		// The open channel's own wait needs no one to find it.
		await page.wait("the count beside the open channel", async () => JSON.stringify(await link()) === JSON.stringify(["7", "7 need you"]));
		expect([await marked("mine"), await marked("team")]).toEqual([5, 1]);
		await page.press("button", "Collapse Your channels");
		await page.find("button", "Expand Your channels, 5 need you");
		await page.rest();
		await page.press("button", "Collapse Teammates’ channels");
		await page.find("button", "Expand Teammates’ channels, 1 needs you");
		await page.rest();
		await page.press("button", "Expand Your channels, 5 need you");
		await page.find("button", "Collapse Your channels");
		await page.rest();
		await page.press("button", "Expand Teammates’ channels, 1 needs you");
		await page.press("link", "Dashboard");
		await page.find("button", "New channel");
		expect(await link()).toEqual(["8", "8 need you"]);
		await page.palette();
		for (const said of ["made-ready Pull request ready to merge", "made-planned Plan ready", "made-units"]) await page.find("option", `project: ${said}`);
		await page.key("Escape");
		// A wide navigation has room for the name, the key and the count in one row, and none may cover another.
		await page.press("button", "Channel other");
		await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: CTRL, code: "KeyB", key: "b", windowsVirtualKeyCode: 66 });
		await page.wait("a wide navigation", () => page.tab.evaluate<boolean>(`document.querySelector("[data-nav]").dataset.nav === "expanded"`));
		await page.rest();
		await page.hover("link", "Channels");
		for (const count of ["5", "42"]) {
			await page.tab.evaluate(`document.querySelector("nav a[href='#channels'] [data-badge]").firstChild.data = "${count}"`);
			await page.rest();
			const [row, ...parts] = await page.tab.evaluate<[number, number][]>(`(() => {
				const link = document.querySelector("nav a[href='#channels']"), key = link.querySelector("kbd");
				return [link, key.previousElementSibling.lastElementChild, key, link.querySelector("[data-badge]")].map((part) => part.getBoundingClientRect()).map(({ left, right }) => [left, right]);
			})()`);
			expect(parts.flat()).toEqual(parts.flat().toSorted((a, b) => a - b));
			expect(parts.at(-1)![1]).toBeLessThanOrEqual(row![1]);
		}
		await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: CTRL, code: "KeyB", key: "b", windowsVirtualKeyCode: 66 });
		await page.tab.evaluate("localStorage.removeItem('ace:collapsed-groups')");
	}));

	// All Projects lists a project's latest ten channels, so one counted but older could not be found.
	test("All Projects lists each channel that needs a person, however old, and keeps it there as it is opened", use(async (page) => {
		const client = await connect(ace().url);
		const channels = await client.request<Listing[]>({ op: "channels" }).finally(() => client.close());
		const at = Date.now();
		const old = channels.find(({ name }) => name === "other")!;
		const all = [
			...Array.from({ length: 10 }, (_, index): Listing => ({ ...channels[0]!, id: `made-${index}`, name: `made-${index}`, active: at, created: at })),
			{ ...old, active: 2, created: 2, ran: { chat: 1, at, author: "owner", outcome: "failed" } },
			{ ...channels.find(({ name }) => name === "long")!, active: 1, created: 1 },
		] satisfies Listing[];
		await page.press("link", "Dashboard");
		await give(page, all);
		await page.press("link", "Channels");
		await page.press("button", "Select project, currently project");
		await page.press("menuitem", "All Projects");
		await page.find("button", "Channel made-9");
		expect(await page.all("button", "Channel other")).toHaveLength(1);
		expect(await page.all("button", "Channel long")).toHaveLength(0);
		await page.press("button", "Channel other");
		// Opening it is all its failed run asks for.
		await page.wait("nothing to count", () => page.tab.evaluate<boolean>("!document.querySelector('nav [data-badge]')"));
		expect(await page.all("button", "Channel other")).toHaveLength(1);
		await page.tab.evaluate("localStorage.removeItem('ace:all-projects')");
	}));

	// A row that grew and shrank as work starts and ends would move the list under the pointer.
	test("a channel's row keeps its height as its states change, and its name stays readable when they crowd it", use(async (page) => {
		const client = await connect(ace().url);
		const channels = await client.request<Listing[]>({ op: "channels" }).finally(() => client.close());
		const at = Date.now();
		// One channel for each thing the same long name can stand beside.
		const made = (state: string, patch: Partial<Listing>): Listing => ({ ...channels[0]!, id: state, name: `made-with-a-name-too-long-for-the-list-${state}`, state: "running", active: at, created: at, ...patch });
		const said = { at, author: "teammate" };
		const cloud = { hosted: "https://cloud.example.com", compute: true, stopped: true, state: "dormant" } as const;
		await tell(page, [
			{ people: { owner: "owner" } },
			{ channels: [
				...channels,
				made("idle", {}),
				made("working", { busy: true }),
				made("unread", { said }),
				made("all", { busy: true, said, mentions: { owner: 12 } }),
				made("crowded", { ...cloud, owner: "teammate-with-a-long-name", mentions: { owner: 1 } }),
			] },
		]);
		await page.press("button", "Channel other");
		const row = (state: string) => page.tab.evaluate<{ height: number; marks: number; name: number; bold: boolean; under: boolean; seen: boolean }>(`(() => {
			const row = document.querySelector("aside button[aria-label$='-${state}']");
			const [name, end] = [row.querySelector("[data-row-line]").firstElementChild, row.querySelector("[data-row-end]")];
			const { left, top, height } = end.getBoundingClientRect();
			// A clipped mark is not met. With two or more, the first is clear of the options button, which is there to press even unseen.
			const met = document.elementFromPoint(left + 4, top + height / 2);
			return {
				height: row.offsetHeight,
				marks: end.childNodes.length,
				name: name.clientWidth,
				bold: getComputedStyle(name).fontWeight > getComputedStyle(row).fontWeight,
				under: top >= name.getBoundingClientRect().bottom,
				seen: !!met?.closest("[data-row-end]"),
			};
		})()`);
		await page.find("button", `Channel ${made("idle", {}).name}`);
		const height = await page.tab.evaluate<number>(`document.querySelector("aside button[aria-label$='-idle']").offsetHeight`);
		for (const [state, marks] of [["working", 1], ["unread", 1], ["all", 2]] as const) {
			expect({ state, ...(await row(state)) }).toMatchObject({ state, marks, height, bold: state !== "working", under: false });
		}
		const crowded = await row("crowded");
		expect(crowded).toMatchObject({ marks: 2, under: true, seen: true });
		expect(crowded.name).toBeGreaterThanOrEqual(80);

		expect((await row("all")).seen).toBe(true);
		await page.hover("button", `Channel ${made("all", {}).name}`);
		expect((await row("all")).seen).toBe(false);
		await page.hover("button", `Cloud channel ${made("crowded", {}).name}`);
		expect((await row("crowded")).seen).toBe(true);

		// By touch a row has no options button, so its open menu hides nothing of it.
		await page.press("button", `Channel ${made("working", {}).name}`, "right");
		await page.find("menu");
		const clips = () => page.tab.evaluate<string[]>("['working', 'unread'].map((state) => getComputedStyle(document.querySelector(`aside button[aria-label$=-${state}] [data-row-end]`)).clipPath)");
		const [open, closed] = await clips();
		expect(open).not.toBe(closed!);
		await page.touch();
		expect(await clips()).toEqual([closed!, closed!]);
	}));

	test("the people in a channel are named in its header and its details", use(async (page) => {
		await page.tab.send("Network.setBlockedURLs", { urls: ["*github.com*"] });
		const client = await connect(ace().url);
		const channel = (await client.request<Listing[]>({ op: "channels" }).finally(() => client.close())).find(({ name }) => name === "other")!;
		const here = { host: "theirs", channels: [channel.id] };
		await tell(page, [{ presence: { [channelProject(channel)]: [{ ...here, login: "made-up-ben", away: true }, { ...here, login: "made-up-ana", away: false }] } }]);
		await page.press("button", "Channel other");
		const people = "made-up-ana, made-up-ben (away)";
		const crowd = ["cat", "dan", "eve", "fay"].map((name) => ({ ...here, login: `made-up-${name}`, away: false }));
		// One beside the project, for everyone in it, and one in the channel's own header, after the person's own face.
		await page.wait("both headers", () => page.tab.evaluate<boolean>(`[...document.querySelectorAll("[role=img][aria-label^='Here: ']")].filter(({ ariaLabel }) => ariaLabel.endsWith(${JSON.stringify(people)})).length === 2`));
		await page.press("button", "Toggle details sidebar");
		await page.text(people);
		await tell(page, [{ presence: { [channelProject(channel)]: [...crowd, { ...here, login: "made-up-ben", away: true }, { ...here, login: "made-up-ana", away: false }] } }]);
		// The row's card names the first few, the details everyone.
		await page.wait("the row's first few", () => page.tab.evaluate<boolean>("/^Here: (made-up-\\w+( \\(away\\))?(, )?){5} and 1 more\\.$/.test(document.querySelector('aside [aria-label=\"Channel other\"]').getAttribute('aria-description'))"));
		await page.wait("everyone in the details", () => page.tab.evaluate<boolean>("['ana', 'ben', 'cat', 'dan', 'eve', 'fay'].every((name) => document.querySelector('.layout\\\\:right').innerText.includes('made-up-' + name))"));
		// The menu opens over the row, where the card would lie behind it.
		await page.hover("button", "Channel other");
		await page.find("tooltip");
		await page.press("button", "Channel other", "right");
		await page.find("menu");
		// Coming back to the row is what shows the card, once the pointer has rested there.
		const { x, top } = await page.find("button", "Channel other");
		await page.moveTo(700, 700);
		await page.moveTo(x, top + 6);
		await Bun.sleep(1000);
		expect(await page.all("menu")).toHaveLength(1);
		expect(await page.all("tooltip")).toHaveLength(0);
	}));

	test("the navigation and the window's title say which page is open", use(async (page) => {
		const said = () => page.tab.evaluate<string[]>(`[document.title, ...[...document.querySelectorAll("a[aria-current=page]")].map(({ textContent }) => textContent)]`);
		expect((await said())[0]).toBe("short · Neuve");
		await page.press("link", "Dashboard");
		await page.find("button", "New channel");
		const [title, ...current] = await said();
		expect([title, current.length]).toEqual(["Dashboard · Neuve", 1]);
		// Its shortcut follows its name.
		expect(current[0]).toStartWith("Dashboard");
		await page.find("toolbar", "Pages");
		await page.focus("link", "Dashboard");
		await page.key("ArrowDown");
		await page.focuses("link", "Channels");
	}));

	test("the window says in words that it is connecting until its host answers, but not in the first moment", use(async (page) => {
		// A socket that never opens, as while the host is slow to answer.
		await page.tab.send("Page.addScriptToEvaluateOnNewDocument", {
			source: `globalThis.WebSocket = function () { return Object.assign(new EventTarget(), { readyState: 0, send() {}, close() {} }); };
				new MutationObserver((_, observer) => {
					const line = [...document.querySelectorAll("[role=status]")].find(({ textContent }) => textContent.startsWith("Connecting"));
					if (!line) return;
					observer.disconnect();
					globalThis.__first = line.checkVisibility({ visibilityProperty: true });
				}).observe(document, { childList: true, subtree: true });`,
		});
		await page.tab.navigate(ace().url);
		await page.wait("the line", () => page.tab.evaluate<boolean>("[...document.querySelectorAll('[role=status]')].some((line) => line.textContent.startsWith('Connecting') && line.checkVisibility({ visibilityProperty: true }))"));
		expect(await page.tab.evaluate("__first")).toBe(false);
		// Settings has it too, above the page, which starts below it.
		await page.tab.evaluate(`void (location.hash = "#settings/general")`);
		await page.wait("the line above Settings", () => page.tab.evaluate<boolean>(`(() => {
			const settings = document.querySelector("main[aria-label=Settings]"), line = settings?.querySelector("[role=status]");
			return !!line?.textContent.startsWith("Connecting") && line.checkVisibility({ visibilityProperty: true }) && line.getBoundingClientRect().bottom <= settings.querySelector("h1").getBoundingClientRect().top;
		})()`));
	}));

	// The line takes its own room, so it covers neither the tabs nor the chat, and what a person is about to press stays.
	test("losing the host says so above the page, which gives it the room and covers nothing", use(async (page) => {
		await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `globalThis.WebSocket = class extends WebSocket {
			constructor(...address) {
				if (globalThis.__away) throw new Error("away");
				super(...address);
				globalThis.__socket = this;
			}
		}` });
		await page.tab.send("Page.reload");
		await page.wait("a page that can lose its host", () => page.tab.evaluate<boolean>("'__socket' in globalThis"));
		await page.press("button", "Channel other");
		await page.text("Edited them");
		await page.rest();
		const chat = () => page.tab.evaluate<{ top: number; bottom: number; ends: number[] }>(`(() => {
			const view = document.querySelector("[data-slot=scroll-view]"), { top, bottom } = view.getBoundingClientRect();
			const words = [...view.querySelectorAll("*")].filter((each) => !each.childElementCount && each.textContent.includes("Edited them"));
			return { top, bottom, ends: [...words, document.querySelector("[role=textbox][aria-label=Message]")].map((each) => each.getBoundingClientRect().bottom) };
		})()`);
		const before = await chat();
		await page.tab.evaluate("void (globalThis.__away = true, __socket.close())");
		await page.text("Disconnected from your host. Reconnecting…");
		const notice = await page.tab.evaluate<number>("[...document.querySelectorAll('[role=status]')].find(({ textContent }) => textContent.startsWith('Disconnected')).getBoundingClientRect().height");
		expect(await chat()).toEqual({ ...before, top: before.top + notice });
	}));

	// Beside the tabs of the narrowest window there is room for one button, and none for a tooltip's hover.
	test("a narrow title bar keeps every access control in one menu, says what is on, and says why one can't be used", use(async (page) => {
		await page.tab.send("Network.setBlockedURLs", { urls: ["*github.com*"] });
		const client = await connect(ace().url);
		const channels = await client.request<Listing[]>({ op: "channels" }).finally(() => client.close());
		const channel = channels.find(({ name }) => name === "other")!;
		await tell(page, [{ presence: { [channelProject(channel)]: ["ana", "ben", "cy", "dee"].map((name) => ({ host: "theirs", channels: [channel.id], login: `made-up-${name}`, away: false })) } }]);
		await page.press("button", "Channel other");
		await page.wait("both headers", () => page.tab.evaluate<boolean>(`[...document.querySelectorAll("[role=img][aria-label^='Here: ']")].filter(({ ariaLabel }) => ariaLabel.endsWith("made-up-ana, made-up-ben, made-up-cy, made-up-dee")).length === 2`));
		try {
			await page.focus("separator", "Resize sidebar");
			await page.key("End");
			// As the window narrows, first the machine and the mode lose their words, then the faces go, then the menu takes the controls. The tabs always have room for a whole one.
			const bar = () => page.tab.evaluate<{ tabs: number; over: string[]; early: boolean }>(`(() => {
				const strip = document.querySelector("[data-layout-tabs]"), boxes = [strip, ...[...strip.parentElement.querySelectorAll("button, .truncate")].filter((each) => !strip.contains(each) && each.checkVisibility())].map((each) => [each.ariaLabel ?? "Machine", each.getBoundingClientRect()]);
				const access = strip.parentElement.querySelector("[role=group][aria-label='Channel access']"), name = access?.querySelector(".truncate"), faces = access?.querySelector("[role=img]");
				return { early: !!faces && name.clientWidth > 0 && faces.getBoundingClientRect().top >= faces.parentElement.getBoundingClientRect().bottom, tabs: strip.clientWidth, over: boxes.filter(([, { right }], index) => right > (boxes[index + 1]?.[1].left ?? innerWidth) + 1).map(([name]) => name) };
			})()`);
			await page.tab.evaluate("document.querySelector('[role=group][aria-label=\"Channel access\"] .truncate').firstChild.data = 'a-machine-with-a-very-long-name'");
			for (const width of [1100, 1080, 1010, 956, 700]) {
				await page.size(HEIGHT, width);
				await page.rest();
				const { tabs, over, early } = await bar();
				expect({ width, room: tabs >= 160, over, early }).toEqual({ width, room: true, over: [], early: false });
			}
			await page.find("button", "Channel access");
			await page.size(HEIGHT, 320);
			await page.press("button", "Channel access");
			// Touch has no tooltip, so each face says who it is.
			for (const name of ["made-up-ana", "made-up-ben", "made-up-cy, made-up-dee"]) await page.find("image", name);
			await page.find("menuitem", "Permissions: Default");
			await page.find("menuitem", "Channel desktop tools: Off");
			await page.press("menuitem", "Agent access: Off");
			await page.find("dialog", "Let teammates invoke agents?");
			await page.key("Escape");
			await page.gone("dialog");
			const tint = async () => {
				await page.moveTo(160, HEIGHT / 2);
				await page.rest();
				return page.tab.evaluate<string>("getComputedStyle(document.querySelector('[aria-label^=\"Channel access\"]')).color");
			};
			const plain = await tint();
			await page.press("button", "Channel access");
			await page.press("menuitem", "Agent access: Off");
			await page.press("button", "Turn on");
			await page.find("button", "Channel access, Agent access on");
			expect(await tint()).not.toBe(plain);
			await page.press("button", "Channel access, Agent access on");
			await page.press("menuitem", "Agent access: On");
			await page.find("button", "Channel access");
			await page.press("button", "New tab");
			await page.press("menuitem", "Diff");
			await page.find("tab", "Diff");
			// Someone else's channel, whose access only they change.
			await tell(page, [{ channels: channels.map((channel) => ({ ...channel, owner: "ana@example.com" })) }]);
			await page.press("button", "Channel access");
			await page.wait("why it can't be changed", () => page.tab.evaluate<boolean>("[...document.querySelectorAll('[role=menuitem][aria-disabled=true]')].some(({ innerText }) => /^Agent access: .*Only the channel owner can change this/s.test(innerText))"));
			await page.key("Escape");
			await page.gone("menuitem");
		} finally {
			// A window as narrow as a phone closes the channel list for the cases after this one too.
			await page.tab.evaluate("localStorage.clear()");
		}
	}));

	// What folds the buttons must not be changed by folding them, or they come and go on every frame.
	test("the title bar's buttons stay as they are at every width, beside a tab with a long name", use(async (page) => {
		const client = await connect(ace().url);
		const channels = await client.request<Listing[]>({ op: "channels" }).finally(() => client.close());
		await give(page, channels.map((channel) => channel.name === "other" ? { ...channel, name: "fix-permission-rules-on-windows" } : channel));
		await page.press("button", "Channel fix-permission-rules-on-windows");
		const changed: Record<number, number> = {}, cut: number[] = [];
		for (let width = 700; width <= 840; width += 10) {
			await page.size(HEIGHT, width);
			changed[width] = await page.tab.evaluate<number>(`(async () => {
				const frames = async (count) => { while (count--) await new Promise(requestAnimationFrame); };
				await frames(5);
				let changed = 0;
				const observer = new MutationObserver(() => changed++);
				observer.observe(document.querySelector("[data-layout-tabs]").parentElement, { childList: true, subtree: true, attributes: true });
				await frames(20);
				observer.disconnect();
				return changed;
			})()`);
			// What folds for a tab's name gives the tab the room.
			if (await page.tab.evaluate<boolean>("(() => { const strip = document.querySelector('[data-layout-tabs]'), name = strip.querySelector('[role=tab] .truncate'); return name.scrollWidth > name.clientWidth && strip.clientWidth > strip.firstElementChild.offsetWidth + 1; })()")) cut.push(width);
		}
		expect(cut).toEqual([]);
		expect(Object.entries(changed).filter(([, count]) => count)).toEqual([]);
	}));

	// The tabs say what a person is looking at, so the machine and the mode lose their words before a tab loses any of its name.
	test("the title bar's buttons drop their words, then go in one menu, before a tab's name is cut", use(async (page) => {
		const client = await connect(ace().url);
		const channels = await client.request<Listing[]>({ op: "channels" }).finally(() => client.close());
		await give(page, channels.map((channel) => channel.name === "other" ? { ...channel, name: "review-lane-backfill" } : channel));
		await page.press("button", "Channel review-lane-backfill");
		for (const name of ["Diff", "Terminal"]) {
			await page.press("button", "New tab");
			await page.press("menuitem", name);
			await page.find("tab", name);
		}
		await page.find("button", "Permissions: Default");
		const bar = async (width: number) => {
			await page.size(HEIGHT, width);
			await page.tab.evaluate(`{ const machine = document.querySelector("[role=group][aria-label='Channel access'] .truncate"); if (machine) machine.firstChild.data = "studio-mac"; }`);
			await page.rest();
			return page.tab.evaluate<{ tabs: string; access: string }>(`(() => {
				const bar = document.querySelector("[data-layout-tabs]").parentElement, names = [...bar.querySelectorAll("[role=tab] .truncate")];
				const access = bar.querySelector("[role=group][aria-label='Channel access']"), words = access && [...access.querySelectorAll("span")].filter((each) => !each.childElementCount && each.textContent && each.clientWidth);
				return {
					tabs: names.some((name) => name.scrollWidth > name.clientWidth) || bar.querySelector("[aria-label^='All ']") ? "cut" : "whole",
					access: !access ? "menu" : words.length ? "words" : "icons",
				};
			})()`);
		};
		try {
			for (const width of [960, 920, 900]) expect({ width, ...await bar(width) }).toEqual({ width, tabs: "whole", access: "icons" });
			// The bar looks the same at a width however the window came to it.
			const widths = [1280, 1040, 1000, 960, 880, 840, 800];
			const narrowing: string[] = [], widening: string[] = [];
			for (const width of widths) narrowing.push(Object.values(await bar(width)).join());
			for (const width of widths.toReversed()) widening.unshift(Object.values(await bar(width)).join());
			expect(widening).toEqual(narrowing);
			expect([...new Set(narrowing)]).toEqual(["whole,words", "whole,icons", "whole,menu"]);
			// The button that lists every tab goes where they fit without it, also when it was there before.
			await page.press("button", "New tab");
			await page.press("menuitem", "Plan");
			await page.find("tab", "Plan");
			// Loading again brings back the channel's own short name.
			const reload = async () => {
				await page.tab.send("Page.reload");
				await page.find("tab", "Plan");
			};
			await reload();
			for (const width of [708, 716, 724]) {
				const ways: unknown[] = [];
				for (const from of [width + 200, 692]) {
					await bar(from);
					ways.push(await bar(width));
				}
				await reload();
				ways.push(await bar(width));
				expect({ width, ways }).toEqual({ width, ways: Array(3).fill({ tabs: "whole", access: "menu" }) });
			}
		} finally {
			// The cases after this one open the same channel, without these tabs.
			for (const name of ["Diff", "Terminal", "Plan"]) {
				await page.press("button", `Close ${name}`);
				await page.gone("tab", name);
			}
			await page.tab.evaluate("localStorage.clear()");
		}
	}));

	// Each pane has a bar of its own, and only one of them has the channel's access to fold.
	test("every pane's title bar keeps its buttons and its open tab in sight, and lists the tabs it can't show", use(async (page) => {
		await page.press("button", "Channel other");
		const opened: string[] = [], wrong: unknown[] = [];
		const open = async (choice: string, name = choice) => {
			await page.press("button", "New tab");
			await page.press("menuitem", choice);
			await page.find("tab", name);
			opened.push(name);
		};
		const look = async () => {
			for (const width of [1280, 1440, 1160, 1000, 860]) {
				await page.size(HEIGHT, width);
				await page.rest();
				wrong.push(...await page.tab.evaluate<unknown[]>(`[...document.querySelectorAll("[data-layout-tabs]")].flatMap((strip, pane) => {
					const bar = strip.parentElement, tabs = [...strip.querySelectorAll("[role=tab]")];
					const out = (element, box) => { const a = element.getBoundingClientRect(), b = box.getBoundingClientRect(); return !a.width || a.left < b.left - 1 || a.right > b.right + 1; };
					const lost = [...bar.querySelectorAll("button")].filter((each) => !strip.contains(each) && out(each, bar)).map((each) => each.ariaLabel);
					const cut = (tab) => out(tab, strip) || out(tab, bar);
					if (cut(strip.querySelector("[aria-selected=true]"))) lost.push("the open tab");
					if (tabs.some(cut) && !bar.querySelector("[aria-label^='All ']")) lost.push("the menu of tabs");
					return lost.length ? [{ width: ${width}, tabs: tabs.length, pane, lost }] : [];
				})`));
			}
			await page.size(HEIGHT, 1280);
		};
		try {
			for (const name of ["Diff", "Terminal", "Plan"]) await open(name);
			for (const more of [[], ["Terminal 2", "Review"]]) {
				for (const name of more) await open(name.replace(" 2", ""), name);
				await look();
				await page.press("button", "Split right");
				await page.find("tab", "Blank");
				await look();
				await page.press("button", "Close Blank");
				await page.gone("tab", "Blank");
			}
			expect(wrong).toEqual([]);
		} finally {
			// The cases after this one open the same channel, without these tabs.
			for (const name of opened.toReversed()) {
				await page.press("button", `Close ${name}`);
				await page.gone("tab", name);
			}
			await page.tab.evaluate("localStorage.clear()");
		}
	}));

	// Presence changes while a person works, and a title bar that folded for it would take the open menu and the keyboard away.
	test("someone arriving in half a laptop's window takes no button, menu or keyboard from the title bar", use(async (page) => {
		const client = await connect(ace().url);
		const channel = (await client.request<Listing[]>({ op: "channels" }).finally(() => client.close())).find(({ name }) => name === "other")!;
		const here = async (...names: string[]) => {
			await tell(page, [{ presence: { [channelProject(channel)]: names.map((name) => ({ host: "theirs", channels: [channel.id], login: `made-up-${name}`, away: false })) } }]);
			await page.wait("who is here", () => page.tab.evaluate<boolean>(`!!document.querySelector("[role=img][aria-label^='Here: '][aria-label*=made-up-ana]") === ${names.length > 0}`));
			await page.rest();
		};
		await page.press("button", "Channel other");
		await page.size(HEIGHT, 756);
		await page.press("button", "New tab");
		await page.find("menuitem", "Plan");
		await here("ana", "ben", "cy", "dee");
		await page.find("menuitem", "Plan");
		await page.key("Escape");
		await page.focuses("button", "New tab");
		await here();
		await page.focus("button", "Agent access");
		await here("ana", "ben", "cy", "dee");
		await page.focuses("button", "Agent access");
		// A window too narrow for two panes has no buttons to split one, so the bar keeps its own for longer.
		await page.size(HEIGHT, 680);
		await page.rest();
		await page.focuses("button", "Agent access");
	}));

	// Opening a tab moves the keyboard a frame later, once the tab is drawn.
	test("a press on the message box right after a tab opens keeps the keyboard there", use(async (page) => {
		await page.press("button", "Channel other");
		await page.find("textbox", "Message");
		await page.rest();
		await page.tab.evaluate(`(() => {
			const box = document.querySelector("[role=textbox][aria-label=Message]");
			document.querySelector("button[aria-label='Split right']").click();
			box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
			box.focus();
		})()`);
		await page.find("tab", "Blank");
		await page.rest();
		await page.focuses("textbox", "Message");
	}));

	// Both take focus from the window, and only the press is one outside the menu.
	test("a visit to another tab leaves a menu and the model picker as they were, and a press in a frame closes them", use(async (page) => {
		const frame = { x: 1000, y: 300 };
		await page.tab.evaluate(`document.body.insertAdjacentHTML("beforeend", "<iframe srcdoc='' style='position:fixed;left:900px;top:200px'></iframe>")`);
		const picker = await page.find("combobox");

		await page.press("button", "New tab");
		await page.find("menu");
		await page.key("ArrowDown");
		await page.focuses("menuitem", "Chat");
		await page.visitAnotherTab();
		await page.focuses("menuitem", "Chat");
		await page.pressAt(frame.x, frame.y);
		await page.gone("menu");

		await page.pressAt(picker.x, picker.y);
		await page.focuses("combobox", "Search models");
		await page.type("a");
		await page.visitAnotherTab();
		await page.focuses("combobox", "Search models");
		expect(await page.tab.evaluate<string>("document.activeElement.value")).toBe("a");
		await page.pressAt(frame.x, frame.y);
		await page.gone("listbox");
	}));

	// A live canvas acts on the pointer going down, for everyone it is shared with. The pointer lifting starts nothing.
	test("a press or a tap that closes a menu or the model picker starts nothing beneath", use(async (page) => {
		const beneath = { x: 1000, y: 300 };
		await page.tab.evaluate(`{
			const pad = document.body.appendChild(document.createElement("div"));
			pad.style = "position:fixed;left:900px;top:200px;width:200px;height:200px;touch-action:none";
			globalThis.reached = [];
			for (const type of ["pointerdown", "mousedown", "touchstart", "click"]) pad.addEventListener(type, () => reached.push(type));
		}`);
		const [tab, row, picker] = [await page.find("button", "New tab"), await page.find("button", "Channel other"), await page.find("combobox")];
		for (const press of ["pressAt", "tap"] as const) {
			for (const [popup, open] of [
				["menu", () => page.pressAt(tab.x, tab.y)],
				["menu", () => page.pressAt(row.x, row.y, "right")],
				["listbox", () => page.pressAt(picker.x, picker.y)],
			] as const) {
				await open();
				await page.find(popup);
				await page.rest();
				await page.tab.evaluate("void (reached.length = 0)");
				await (press === "tap" ? page.tap(beneath) : page.pressAt(beneath.x, beneath.y));
				await page.gone(popup);
				expect(await page.tab.evaluate<string[]>("reached")).toEqual([]);
			}
		}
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
	test("the command palette closes by Escape or its own key, and gives focus back to where it was", use(async (page) => {
		for (const [close, modifiers] of [["Escape", 0], ["k", CTRL], ["k", META]] as const) {
			await page.key("k", modifiers || CTRL);
			await page.focuses("combobox", "Command Palette");
			await page.type("set");
			await page.key(close, modifiers);
			await page.gone("dialog", "Command Palette");
			await page.focuses("button", "Channel short");
		}
	}));

	// A phone has no key for the palette, and a palette that kept the keyboard would leave it on nothing.
	test("the navigation's search button opens the command palette by mouse, key and finger, and takes the keyboard back", use(async (page) => {
		const name = "Search channels, tabs, and actions";
		const opened = async () => {
			await page.focuses("combobox", "Command Palette");
			await page.key("Escape");
			await page.gone("dialog");
			await page.focuses("button", name);
		};
		await page.press("button", name);
		await opened();
		// WebKit gives a pressed button no focus, as a browser does whose press is prevented.
		await page.tab.evaluate("document.activeElement.blur(); addEventListener('mousedown', (event) => event.preventDefault(), { once: true })");
		await page.press("button", name);
		await opened();
		await page.hold("Enter");
		await opened();
		await page.touch();
		for (const width of [1280, 320]) {
			await page.size(HEIGHT, width);
			await page.rest();
			const found = await page.find("button", name);
			expect(inside(found) && found.x > 0 && found.x < width).toBe(true);
			await page.tap(found);
			await opened();
		}
		await forgetSidebar(page);
	}));

	// On a Mac, Control+K is the shell's own key: it deletes to the end of the line.
	test("a focused terminal gives up the system's key for the command palette, and keeps Control+K on a Mac", use(async (page) => {
		for (const [platform, modifier] of [["Win32", CTRL], ["MacIntel", META]] as const) {
			await loadOn(page, platform, ace().url);
			await page.press("button", "New tab");
			await page.press("menuitem", "Terminal");
			try {
				await page.focuses("textbox", "Terminal input");
				await page.key("k", modifier);
				await page.focuses("combobox", "Command Palette");
				await page.key("k", modifier);
				await page.gone("dialog", "Command Palette");
				await page.focuses("textbox", "Terminal input");
				if (platform === "MacIntel") await page.key("k", CTRL);
				await page.rest();
				expect(await page.all("dialog", "Command Palette")).toHaveLength(0);
			} finally {
				// The channel keeps its tabs, and the tests after this one open the same channel. A palette left open covers them.
				await page.key("Escape");
				await page.press("button", "Close Terminal");
				await page.gone("tab", "Terminal");
			}
		}
	}));

	test("holding the command palette's key opens it once", use(async (page) => {
		await page.hold("k", CTRL);
		await page.rest();
		expect(await page.all("dialog", "Command Palette")).toHaveLength(1);
		await page.hold("k", CTRL);
		await page.rest();
		expect(await page.all("dialog", "Command Palette")).toHaveLength(0);
	}));

	// Chrome marks the key as composing; Safari ends the composition first and only the key's code tells.
	test("Enter that confirms composed text runs no command", use(async (page) => {
		await page.palette();
		await page.focuses("combobox", "Command Palette");
		await page.tab.send("Input.imeSetComposition", { text: "settings", selectionStart: 8, selectionEnd: 8 });
		await page.rest();
		await page.key("Enter");
		await page.rest();
		expect(await page.all("dialog", "Command Palette")).toHaveLength(1);
		await page.tab.send("Input.insertText", { text: "settings" });
		await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229 });
		await page.rest();
		expect(await page.all("dialog", "Command Palette")).toHaveLength(1);
		await page.key("Enter");
		await page.gone("dialog", "Command Palette");
		await page.find("main", "Settings");
	}));

	test("the rail and the command palette show the keys of the person's own system", use(async (page) => {
		for (const [platform, keys] of [["MacIntel", ["⌘1", "⇧⌘B"]], ["Win32", ["Ctrl+1", "Ctrl+Shift+B"]]] as const) {
			await loadOn(page, platform, ace().url);
			await page.palette();
			await page.focuses("combobox", "Command Palette");
			const shown = await page.tab.evaluate<string[]>(`[
				...document.querySelectorAll("nav a[href='#dashboard'] kbd"),
				...[...document.querySelectorAll("[role=option]")].filter(({ textContent }) => /Dashboard|channels sidebar/.test(textContent)).map((option) => option.lastElementChild),
			].map(({ textContent }) => textContent.replace(/[\u2066\u2069]/g, ""))`);
			expect(shown).toEqual([keys[0], ...keys]);
		}
	}));

	test("the command palette's items start under its field, and the last one scrolls into a short window", use(async (page) => {
		const height = 320;
		await page.palette();
		const field = await page.find("combobox", "Command Palette");
		await page.rest();
		const [first] = await page.all("option");
		expect(first!.top - field.bottom).toBeLessThan(16);
		await page.size(height);
		await page.rest();
		await page.key("ArrowUp");
		await page.rest();
		const last = (await page.all("option")).at(-1)!;
		expect(last.top).toBeGreaterThan(field.bottom);
		expect(inside(last, height)).toBe(true);
	}));

	// The announcement waits for typing to pause, and by then the palette and its items are gone.
	test("a command run right after its search is not announced as no results", use(async (page) => {
		await page.palette();
		await page.focuses("combobox", "Command Palette");
		await page.tab.evaluate(`{
			window.said = [];
			new MutationObserver(() => said.push(...[...document.querySelectorAll("[role=status]")].map(({ textContent }) => textContent).filter(Boolean)))
				.observe(document.body, { childList: true, characterData: true, subtree: true });
		}`);
		const heard = () => page.tab.evaluate<string[]>("new Promise((done) => setTimeout(() => done(said.splice(0)), 1000))");
		await page.type("settings");
		expect(await heard()).toContain("2 results");
		await page.type(" ");
		await page.key("Enter");
		await page.find("main", "Settings");
		expect(await heard()).not.toContain("No results");
	}));

	test("a search in the command palette selects its first match, whatever was selected before", use(async (page) => {
		await page.palette();
		await page.focuses("combobox", "Command Palette");
		for (let press = 0; press < 4; press++) await page.key("ArrowDown");
		await page.type("settings");
		await page.key("Enter");
		await page.find("main", "Settings");
		await page.press("button", "Close");
		await page.gone("main", "Settings");
		// "Toggle channels sidebar" comes first in the list, and is the weaker match.
		await page.palette();
		await page.focuses("combobox", "Command Palette");
		await page.type("toggle");
		await page.rest();
		expect(await selected(page)).toContain("Toggle navigation");
	}));

	// The channel's new name is a better match for the search than the item it had selected.
	test("a channel renamed during a search in the command palette leaves the selected item selected", use(async (page) => {
		const client = await connect(ace().url);
		try {
			const { id } = (await client.request<{ id: string; name: string }[]>({ op: "channels" })).find(({ name }) => name === "other")!;
			const rename = (name: string) => client.request({ op: "channel", channel: id, request: { op: "rename", author: "owner", name } });
			await page.palette();
			await page.focuses("combobox", "Command Palette");
			await page.type("team");
			await page.rest();
			try {
				await rename("team");
				await page.find("option", "project: team");
				await page.rest();
				expect(await selected(page)).toContain("Team settings");
				await page.key("Enter");
				await page.find("main", "Settings");
			} finally {
				await rename("other");
			}
		} finally {
			client.close();
		}
	}));

	// The project's name sorts before every other group, so each of these channels goes to the top of the list.
	test("channels that come and go before any key is pressed leave the command palette's selected item selected", use(async (page) => {
		const client = await connect(ace().url);
		const project = join(dirname(ace().project), "acme");
		const channels: Record<string, string> = {};
		const create = async (name: string) => {
			channels[name] = (await client.request<{ id: string }>({ op: "create", project, name })).id;
		};
		const remove = async (name: string) => {
			await client.request({ op: "delete", channel: channels[name]! });
			delete channels[name];
		};
		execFileSync("git", ["clone", "--quiet", ace().project, project]);
		try {
			await client.request({ op: "project-open", path: project });
			await create("beta");
			await page.tab.navigate(ace().url.replace("#", `?project=${encodeURIComponent(project)}#`));
			await page.find("button", "Channel beta");
			await page.palette();
			await page.focuses("combobox", "Command Palette");
			expect(await selected(page)).toContain("acme: beta");
			await create("alpha");
			await page.find("option", "acme: alpha");
			await page.rest();
			expect(await selected(page)).toContain("acme: beta");
			// Away for a moment, as an item also is while the connection to the host drops.
			const archive = (archived: boolean) => client.request({ op: "archive", channel: channels["beta"]!, archived });
			await archive(true);
			await page.gone("option", "acme: beta");
			await page.rest();
			expect(await selected(page)).toContain("acme: alpha");
			await archive(false);
			await page.find("option", "acme: beta");
			await page.rest();
			expect(await selected(page)).toContain("acme: beta");
			await remove("beta");
			await page.gone("option", "acme: beta");
			await page.rest();
			expect(await selected(page)).toContain("acme: alpha");
			await create("aardvark");
			await page.find("option", "acme: aardvark");
			await page.rest();
			expect(await selected(page)).toContain("acme: alpha");
			await page.key("Enter");
			await page.gone("dialog", "Command Palette");
			await page.find("tab", "alpha");
		} finally {
			for (const name of Object.keys(channels)) await remove(name);
			await client.request({ op: "project-remove", path: project });
			client.close();
		}
	}));

	// The palette goes as the dialog comes, so the dialog must return past it.
	test("the message box keeps its keys for bold and a link, and an address typed there is still there after the command palette", use(async (page) => {
		const sidebar = () => page.tab.evaluate<string>("document.querySelector('nav[data-state]').dataset.state");
		await loadOn(page, "MacIntel", ace().url);
		const before = await sidebar();
		await page.press("textbox", "Message");
		await page.key("b", META);
		await page.type("x");
		await page.rest();
		expect(await page.tab.evaluate<string>("document.activeElement.querySelector('strong')?.textContent")).toBe("x");
		// The channel keeps its draft, and the tests after this one write their own.
		await page.key("Backspace");
		expect(await sidebar()).toBe(before);
		await page.key("k", META);
		await page.focuses("textbox", "Link");
		await page.rest();
		expect(await page.all("dialog", "Command Palette")).toHaveLength(0);
		await page.key("Escape");
		await page.gone("textbox", "Link");
		await page.press("button", "Link");
		await page.focuses("textbox", "Link");
		await page.type("https://example.com");
		await page.palette();
		await page.find("dialog", "Command Palette");
		await page.key("Escape");
		await page.gone("dialog", "Command Palette");
		await page.focuses("textbox", "Link");
		expect(await page.tab.evaluate<string>("document.activeElement.value")).toBe("https://example.com");
	}));

	// Without the keyboard back in the text, what a person types next goes nowhere. An Enter that ends a composed word has key code 229.
	test("the link form gives the keyboard to the text however it closes, and only an Enter of its own applies it", use(async (page) => {
		const open = async () => {
			await page.press("button", "Link");
			await page.focuses("textbox", "Link");
		};
		// The editor reads where the press put the caret a moment later.
		await page.press("textbox", "Message");
		await page.rest();
		for (const leave of [() => page.key("Escape"), () => page.press("button", "Cancel")]) {
			await page.tab.evaluate("document.activeElement.blur()");
			await open();
			await page.find("dialog", "Link");
			expect(await page.all("button", "Remove")).toHaveLength(1);
			await leave();
			await page.focuses("textbox", "Message");
		}
		await open();
		await page.type("https://example.com");
		await page.focus("textbox", "Name");
		await page.type("docs");
		await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229 });
		await page.rest();
		await page.focuses("textbox", "Name");
		await page.type("\r");
		await page.focuses("textbox", "Message");
		await page.find("link", "docs");
		await open();
		await page.press("button", "Remove");
		await page.focuses("textbox", "Message");
		await page.gone("link", "docs");
		// The channel keeps its draft, and the tests after this one write their own.
		await page.key("End");
		for (const _ of "docs") await page.key("Backspace");
		await page.gone("StaticText", "docs");
	}));

	test("what is added to a restored draft goes after its words, and Emoji's picker gives the keyboard to the text however it closes", use(async (page) => {
		await page.press("textbox", "Message");
		await page.type("kept");
		await page.tab.send("Page.reload");
		await page.wait("the draft", async () => (await written(page))?.endsWith("kept"));
		await page.rest();
		for (const close of ["Escape", "Emoji"]) {
			await page.tab.evaluate("document.activeElement.blur()");
			await page.press("button", "Emoji");
			await page.find("dialog", "Emoji");
			await page.find("button", "Dark skin tone");
			await page.rest();
			if (close === "Emoji") await page.press("button", "Emoji");
			else for (const _ of ["the search field's", "the picker's"]) await page.key("Escape");
			await page.gone("button", "Dark skin tone");
			await page.focuses("textbox", "Message");
		}
		await page.type(" words");
		await page.wait("the words behind", async () => (await written(page)).endsWith("kept words"));
		for (const _ of "kept words") await page.key("Backspace");
	}));

	test("Settings and a dialog opened from the command palette give focus back to where the palette was opened", use(async (page) => {
		for (const command of ["Settings", "Clone from URL"]) {
			const role = command === "Settings" ? "main" : "dialog";
			await page.focus("button", "New tab");
			await page.palette();
			await page.focuses("combobox", "Command Palette");
			await page.type(command);
			await page.key("Enter");
			await page.gone("combobox", "Command Palette");
			await page.find(role, command);
			if (role === "main") await page.press("button", "Close");
			else await page.key("Escape");
			await page.gone(role, command);
			await page.focuses("button", "New tab");
		}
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
		await Bun.sleep(6_000);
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
		await page.press("textbox", "Message");
		await page.type("go");
		await page.press("button", "Send");
		await page.text("Could not invoke agent");
		expect(await page.all("button", "Providers")).toHaveLength(0);
		// Longer than a toast stays by default.
		await Bun.sleep(6_000);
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

	test("an open menu stays over a toast, whichever came first", use(async (page) => {
		/** What shows where the menu and the toast cross. */
		const over = () => page.tab.evaluate<string>(`(() => {
			const [menu, toast] = ["[role=menu]", "[data-slot=toast]"].map((at) => document.querySelector(at).getBoundingClientRect());
			const left = Math.max(menu.left, toast.left), right = Math.min(menu.right, toast.right), top = Math.max(menu.top, toast.top), bottom = Math.min(menu.bottom, toast.bottom);
			if (left >= right || top >= bottom) return "apart";
			return document.elementFromPoint((left + right) / 2, (top + bottom) / 2).closest("[role=menu]") ? "menu" : "toast";
		})()`);
		// The toast follows the copy, which this holds until `copied` is called.
		await page.tab.evaluate(`void (navigator.clipboard.writeText = () => new Promise((done) => (globalThis.copied = done)))`);
		const toast = async () => {
			await page.tab.evaluate("copied()");
			await page.find("button", "Close toast");
		};
		for (const first of [toast, undefined]) {
			await page.size(HEIGHT, 720);
			await page.rest();
			const message = await page.find("StaticText", "Answer 2");
			await page.moveTo(message.x, message.y);
			await page.press("button", "Copy");
			// In so low a window the menu of new tabs reaches the toast.
			await page.size(300, 720);
			await page.rest();
			await first?.();
			await page.press("button", "New tab");
			await page.find("menu");
			if (!first) await toast();
			await page.rest();
			expect(await over()).toBe("menu");
			await page.key("Escape");
			await page.gone("menu");
			await page.press("button", "Close toast");
			await page.gone("button", "Close toast");
		}
	}));

	test("a long press on touch opens a row's menu and lifting the finger leaves it open", use(async (page) => {
		// The rows grow for a finger, so the row is found once they have.
		await page.touch();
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
		// It can lie over the next button, which still takes the press.
		expect(await page.tab.evaluate(`(() => {
			const tip = document.evaluate('(//body//text()[.="Agent access"])[last()]', document, null, XPathResult.FIRST_ORDERED_NODE_TYPE).singleNodeValue.parentElement;
			const { x, y, width, height } = tip.getBoundingClientRect();
			return tip.contains(document.elementFromPoint(x + width / 2, y + height / 2));
		})()`)).toBe(false);
		await page.moveTo(700, 400);
		await page.wait("the tooltip gone", async () => (await page.count("Agent access")) === before);
	}));

	// The emoji library keeps the first Escape for its own search field.
	test("Escape gives focus back to the button whose popup the keyboard opened", use(async (page) => {
		await page.press("textbox", "Message");
		await page.focus("button", "Link");
		await page.key("Space");
		await page.find("textbox", "Link");
		await page.key("Escape");
		await page.gone("textbox", "Link");
		await page.focuses("button", "Link");
		// A message shows its buttons while the pointer is over it, and hides them soon after a popup closes.
		await page.moveTo(700, 450);
		await page.focus("button", "Add reaction");
		await page.key("Space");
		await page.find("button", "Dark skin tone");
		await page.rest();
		await page.key("Escape");
		await page.key("Escape");
		await page.gone("button", "Dark skin tone");
		await page.rest();
		await page.focuses("button", "Add reaction");
		// Under the pointer too, whose tooltip would take an Escape of its own.
		await page.press("button", "Add reaction");
		await page.find("button", "Dark skin tone");
		// Longer than the pointer rests before a tooltip opens.
		await Bun.sleep(600);
		await page.key("Escape");
		await page.key("Escape");
		await page.gone("button", "Dark skin tone");
	}));

	test("an opened picture's menu copies it", use(async (page) => {
		await page.press("button", "Channel other");
		const { x: across, y: down } = await page.find("textbox", "Message");
		await page.rest();
		await page.wheel(across, down - 200, -10_000);
		await page.rest();
		await page.press("button", "Open image");
		const { x, y } = await page.find("dialog", "Image");
		await page.rest();
		await page.pressAt(x, y, "right");
		await page.tab.evaluate("navigator.clipboard.write = async ([item]) => { globalThis.copied = item.types.join() }");
		await page.press("menuitem", "Copy Image");
		await page.wait("the picture copied", () => page.tab.evaluate<boolean>('globalThis.copied === "image/png"'));
		expect(await page.all("dialog", "Image")).toHaveLength(1);
	}));

	// A picked model takes effect as the list closes, and only then does the message box take focus.
	test("the model picker opens and picks by touch", use(async (page) => {
		await page.tap(await page.find("combobox"));
		await page.find("listbox");
		await page.tap(await page.find("option", "Automatic (coder)"));
		await page.gone("listbox");
		await page.focuses("textbox", "Message");
	}));

	test("a tapped model picker opens at the chosen model, wherever it was last scrolled", use(async (page) => {
		const list = `document.querySelector("[role=listbox]")`;
		// The controls above it grow for a finger, so it is found once they have.
		await page.touch();
		await page.press("link", "Dashboard");
		await page.tap(await page.find("combobox"));
		await page.find("option", "Automatic");
		await page.tab.evaluate(`void (${list}.scrollTop = 300)`);
		await page.key("Escape");
		await page.gone("listbox");
		await page.tap(await page.find("combobox"));
		await page.find("listbox");
		await page.wait("the list back at its chosen model", () => page.tab.evaluate<boolean>(`${list}.scrollTop === 0`));
	}));

	// A pick held back until the menu next opens would change the model when a person only looks.
	test("a letter typed on the closed model picker picks at once and keeps the keyboard there", use(async (page) => {
		const shows = (model: string) => page.focuses("combobox", `Model: ${model}`);
		await page.press("link", "Dashboard");
		await page.rest();
		await page.focus("combobox", "Model: Automatic");
		for (const type of ["rawKeyDown", "keyUp"]) await page.tab.send("Input.dispatchKeyEvent", { type, key: "m", code: "KeyM", windowsVirtualKeyCode: 77 });
		await shows("model-1");
		await page.press("combobox", "Model: model-1");
		await page.focuses("combobox", "Search models");
		await page.rest();
		await page.key("Escape");
		await page.gone("listbox");
		await page.rest();
		await shows("model-1");
		// The tests after this one start from the default model.
		await page.key("a");
		await shows("Automatic");
		await page.rest();
	}));

	// A choice menu that stayed open, or kept the keyboard, would take the first words of the message; the checked row says which mode it goes in.
	test("the mode menu checks the chosen mode, and a choice there or of the same model closes the list and gives the keyboard to the text where its caret was", use(async (page) => {
		const checked = () => page.tab.evaluate<string[]>(`[...document.querySelectorAll("[role=menuitemradio][aria-checked=true]")].map((each) => each.textContent)`);
		const choose = async (now: string, next: string, keys: ("ArrowUp" | "ArrowDown")[]) => {
			await page.focus("button", `Mode: ${now}`);
			await page.key("Space");
			await page.find("menuitemradio", now);
			expect(await checked()).toEqual([now]);
			await page.key("Home");
			for (const key of keys) await page.key(key);
			await page.focuses("menuitemradio", next);
			await page.key("Enter");
			await page.gone("menuitemradio", next);
			await page.focuses("textbox", "Message");
			await page.find("button", `Mode: ${next}`);
		};
		await page.press("textbox", "Message");
		await page.type("ac");
		await page.key("ArrowLeft");
		await page.rest();
		await choose("Neuve", "Plan", ["ArrowDown"]);
		await page.type("b");
		await page.wait("the letter between", async () => (await written(page)) === "abc");
		// The library says nothing of a press on the row that is already chosen, here and in the list of models.
		await choose("Plan", "Plan", ["ArrowDown"]);
		await choose("Plan", "Neuve", ["ArrowDown", "ArrowDown"]);
		await page.press("combobox", "Model: coder");
		await page.press("option", "coder");
		await page.gone("listbox");
		await page.focuses("textbox", "Message");
		// Sent while the list still closes, the message would run on the model that was there before. Nothing the page asks here reaches the host.
		await page.tab.evaluate(`(() => {
			const { send } = WebSocket.prototype;
			globalThis.asked = [];
			WebSocket.prototype.send = function (data) {
				const { request } = JSON.parse(data);
				if (request?.op === "select" || request?.op === "ask") asked.push(request.op);
				else send.call(this, data);
			};
		})()`);
		await page.press("combobox", "Model: coder");
		await page.focuses("combobox", "Search models");
		await page.type("automatic");
		await page.rest();
		for (const _ of ["the model", "the message"]) await page.key("Enter");
		await page.gone("listbox");
		expect(await page.tab.evaluate<string[]>("asked")).toEqual(["select"]);
		await page.key("End");
		for (const _ of "abc") await page.key("Backspace");
	}));

	// A key that opens a menu is often still down once the menu has the keyboard.
	test("a key held since before a menu opened chooses nothing there, while held arrows go on and a new press chooses", use(async (page) => {
		await page.focus("button", "Mode: Neuve");
		await page.hold("Enter", 0, 1000);
		await page.focuses("menuitemradio", "Chat");
		await page.key("End");
		await page.hold("ArrowUp", 0, 100);
		await page.focuses("menuitemradio", "Chat");
		await page.key("Space");
		await page.find("button", "Mode: Chat");
		await page.focus("button", "Mode: Chat");
		await page.hold("Enter", 0, 1000);
		await page.focuses("menuitemradio", "Chat");
		await page.key("End");
		await page.key("Enter");
		await page.find("button", "Mode: Neuve");
		await page.rest();
	}));

	// The library reports no press on the checked row, which may not be the row that was checked as the menu opened.
	test("a mode that moves under its open menu is not chosen in place of the row that is pressed, and a chosen effort shows and gives the keyboard to its own text, which grows as it is written", use(async (page) => {
		await twoComposers(page);
		const move = (to: string) => page.tab.evaluate(`void dispatchEvent(new Event("${to}"))`);
		await move("Plan");
		await page.press("button", "Mode: Plan");
		await page.find("menuitemradio", "Plan");
		await page.rest();
		await move("Chat");
		await page.wait("the mode to move", () => page.tab.evaluate<boolean>(`document.querySelector("[role=menuitemradio][aria-checked=true]").textContent === "Chat"`));
		await page.press("menuitemradio", "Chat");
		await page.gone("menuitemradio", "Chat");
		expect(await page.tab.evaluate<string>("chosen")).toBe("Chat");
		await move("effort");
		await page.press("button", "Reasoning effort: Off");
		await page.press("menuitemradio", "Low");
		await page.gone("menuitemradio", "Low");
		await page.find("button", "Reasoning effort: Low");
		await page.focuses("textbox", "Message");
		expect(await page.tab.evaluate<string>("document.activeElement.closest('section').ariaLabel")).toBe("First");
		await page.type("some words that wrap ".repeat(24));
		expect(await page.tab.evaluate<number>("document.activeElement.scrollHeight - document.activeElement.clientHeight")).toBe(0);
	}));

	// The list is a layer that never takes focus, so Escape reaches it from the message box.
	test("Escape in the message box closes the mention list and keeps the draft", use(async (page) => {
		await page.press("textbox", "Message");
		await page.type("draft @");
		await page.find("listbox");
		await page.key("Escape");
		await page.gone("listbox");
		await page.focuses("textbox", "Message");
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
			await page.text("Saving…");
			await page.focuses("switch", "Linear");
			expect(await page.tab.evaluate<number>("release()")).toBe(1);
			await page.wait(`the switch ${to ? "on" : "off"}`, async () => (await isOn()) === to);
			await page.rest();
			await page.focuses("switch", "Linear");
		};
		await page.press("button", "Open account menu");
		await page.press("menuitem", "Settings");
		// A tone meant for a menu's chosen row would hide which option of a control is chosen.
		expect(await page.tab.evaluate<string[]>(`(() => {
			const chosen = document.querySelector("[role=radiogroup] [aria-checked=true]"), card = document.createElement("i");
			card.style.background = "var(--card)";
			document.body.append(card);
			return [chosen, card].map((each) => getComputedStyle(each).backgroundColor);
		})()`).then(([chosen, card]) => chosen === card)).toBe(true);
		await page.press("button", "Plugins");
		await page.find("switch", "Linear");
		await page.tab.evaluate(`${linear}.focus()`);
		await change(true);
		await change(false);
	}));

	/** The rows that lead to the newest turn's step that printed the most. */
	const COUNTING = ["Worked for less than a second, ran 31 tool calls", "Ran 1 command", "bash seq 90"];

	// The chat follows its end, so what opens under a row would carry it, and the focus, out of sight.
	test("a step opened in the newest turn stays in view", use(async (page) => {
		await page.press("button", "Channel other");
		await page.text("Edited them");
		await page.size(HEIGHT);
		for (const row of COUNTING) await page.press("button", row);
		await page.text("89");
		await page.rest();
		const { top, bottom } = await page.find("button", COUNTING.at(-1)!);
		expect(top).toBeGreaterThan(48);
		expect(bottom).toBeLessThan(HEIGHT);
	}));

	// After any test that needs the scripted model: the reply it starts takes that model's one step. A message that lands out of sight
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
			await page.press("textbox", "Message");
			await page.type(text);
		};
		const lines = (word: string) => Array.from({ length: 60 }, (_, line) => `${word}${line + 1}\n\n`).join("");
		await page.press("button", "Channel other");
		await page.text("Edited them");
		for (const row of COUNTING) await page.press("button", row);
		await page.rest();

		await write("mine");
		await page.key("Enter");
		await shows("mine");
		// Ace shows a reply's text live only from its second commit on.
		ace().reply(lines("a"));
		await page.rest();
		ace().reply(lines("b"));
		await shows("b60");

		const { x, y } = await page.find("textbox", "Message");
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

	test("the wheel brings Emoji into a narrow message box's bar, and what is typed after a picked emoji lands behind it", use(async (page) => {
		// After the test that sends from this channel, since a tab opened later finds the draft again.
		await page.press("button", "Channel other");
		await page.find("tab", "other");
		await page.size(HEIGHT, 640);
		await page.rest();
		const { x, y } = await page.find("button", "Bold");
		const cut = () => page.tab.evaluate<number>(`(() => {
			const bar = document.elementFromPoint(${x}, ${y}).closest("[data-axis=x]");
			return bar.querySelector("[aria-label=Emoji]").getBoundingClientRect().right - bar.getBoundingClientRect().right;
		})()`);
		expect(await cut()).toBeGreaterThan(0);
		await page.wheel(x, y, 200);
		await page.wait("Emoji inside the bar", async () => (await cut()) <= 0);
		await page.focus("button", "Emoji");
		await page.key("Space");
		await page.find("button", "Dark skin tone");
		await page.rest();
		await page.type("rocket");
		await page.rest();
		await page.key("Enter");
		await page.gone("button", "Dark skin tone");
		await page.type("!");
		await page.text(" \u{1F680}!");
	}));

	// A refusal stays until it is closed, while the person answers a request, changes what they wrote and sends it again.
	// After the tests that need the scripted reply, which the request takes the place of.
	test("a refusal leaves Allow, Deny, Send and the line being written clear at every width", use(async (page) => {
		await page.press("button", "Channel long");
		await page.find("tab", "long");
		await page.rest();
		await page.press("textbox", "Message");
		await page.type("push");
		ace().play([{ tool: "bash", args: { command: "git push origin main" }, id: "asked" }, { text: "Done" }]);
		await page.key("Enter");
		await page.find("button", "Allow");
		await answer(page, { ask: new Error("Reconnect the lanes folder at /Volumes/Work and retry.") });
		await page.press("textbox", "Message");
		await page.type("go");
		await page.key("Enter");
		await page.find("button", "Close toast");
		const covered = () => page.tab.evaluate<string[]>(`(() => {
			const { top, bottom, left, right } = document.querySelector("[data-slot=toast]").getBoundingClientRect();
			// The channel left behind keeps its message box in the page, hidden.
			const shown = (all) => [...document.querySelectorAll(all)].filter((each) => each.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }));
			const named = Object.fromEntries(["Allow", "Deny", "Send"].map((name) => [name, shown("button").find((each) => (each.ariaLabel ?? each.textContent) === name)]));
			return Object.entries({ ...named, line: shown("[contenteditable=true]")[0].lastElementChild }).filter(([, each]) => {
				const box = each.getBoundingClientRect();
				return box.left < right && box.right > left && box.top < bottom && box.bottom > top;
			}).map(([name]) => name);
		})()`);
		for (const width of [1280, 900, 375]) {
			await page.size(HEIGHT, width);
			await page.rest();
			expect(await covered()).toEqual([]);
		}
		await page.press("button", "Deny");
		await page.gone("button", "Allow");
		await page.find("button", "Close toast");
		await page.press("button", "Close toast");
		await page.gone("button", "Close toast");
		await forgetSidebar(page);
	}));

	// A person must see what they are about to confirm, with a toast there first or brought by the dialog.
	test("a dialog that asks one thing opens clear of the longest refusal at every width", use(async (page) => {
		await answer(page, { ask: new Error("Reconnect the lanes folder. ".repeat(60)) });
		await page.press("textbox", "Message");
		await page.type("go");
		await page.press("button", "Send");
		await page.find("button", "Close toast");
		for (const open of [
			async () => {
				await page.press("button", "Channel other", "right");
				await page.press("menuitem", "Rename channel");
			},
			() => page.press("button", "Agent access"),
		]) {
			await open();
			await page.find("dialog");
			for (const width of [1280, 900, 375, 320]) {
				await page.size(HEIGHT, width);
				await page.rest();
				expect(await page.tab.evaluate<number>(`(() => {
					const [dialog, toast] = ["[role=dialog]", "[data-slot=toast]"].map((each) => document.querySelector(each).getBoundingClientRect());
					return Math.max(dialog.top - toast.bottom, toast.top - dialog.bottom);
				})()`)).toBeGreaterThan(0);
			}
			await page.key("Escape");
			await page.gone("dialog");
			await page.size(HEIGHT);
			await page.rest();
		}
		await page.press("button", "Close toast");
		await page.gone("button", "Close toast");
		await page.press("textbox", "Message");
		for (let letter = 0; letter < 2; letter++) await page.key("Backspace");
		await forgetSidebar(page);
	}));

	// Stacked, the filled button would stand where the hand expects Cancel.
	test("a dialog's two buttons share a line on the narrowest phone, the filled one last, also with larger text", use(async (page) => {
		await page.press("button", "Channel other", "right");
		await page.press("menuitem", "Rename channel");
		await page.find("dialog", "Rename channel");
		await page.size(HEIGHT, 320);
		for (const text of ["16px", "20px"]) {
			await page.tab.evaluate(`document.documentElement.style.fontSize = "${text}"`);
			await page.rest();
			const [cancel, rename] = await page.tab.evaluate<Record<"top" | "left" | "right", number>[]>(`["Cancel", "Rename"].map((name) => {
				const { top, left, right } = [...document.querySelectorAll("[role=dialog] button")].find((button) => button.textContent === name).getBoundingClientRect();
				return { top, left, right };
			})`);
			expect(rename!.top).toBe(cancel!.top);
			expect(rename!.left).toBeGreaterThan(cancel!.right);
			expect(rename!.right).toBeLessThanOrEqual(320);
		}
		await page.key("Escape");
		await page.gone("dialog", "Rename channel");
		await forgetSidebar(page);
	}));

	// The list goes with its last reaction, which must not keep other messages from showing their buttons.
	test("removing the only reaction in the overflow list leaves other messages their buttons", use(async (page) => {
		const emojis = [..."😀😃😄😁😆😅😂🤣🥲"];
		for (const emoji of emojis) {
			await page.hover("StaticText", "Answer 2");
			await page.hover("StaticText", " Question 2");
			await page.press("button", "Add reaction");
			await page.press("button", emoji);
			await page.gone("button", "Dark skin tone");
			await page.rest();
		}
		/** How far the button is from each message's text while the pointer is over that message. */
		const offsets = async () => {
			const found: number[] = [];
			for (const name of ["Answer 2", " Question 1", "Answer 2"]) {
				await page.hover("StaticText", name);
				await page.rest();
				found.push((await page.find("button", "Add reaction")).y - (await page.find("StaticText", name)).y);
			}
			return found;
		};
		const before = await offsets();
		// The reactions slide apart under the pointer, which moves the button.
		await page.hover("button", "1 more reactions");
		await page.rest();
		await page.press("button", "1 more reactions");
		await page.press("button", "🥲 You");
		await page.gone("button", "1 more reactions");
		await page.rest();
		expect(await offsets()).toEqual(before);
		// The tests after this one look for reactions of their own in this channel.
		for (const emoji of emojis.slice(0, 8)) {
			const chip = `[...document.querySelectorAll("button[aria-pressed=true]")].find((each) => each.textContent === "${emoji}1")`;
			await page.tab.evaluate(`void ${chip}.click()`);
			await page.wait(`no reaction ${emoji}`, () => page.tab.evaluate<boolean>(`!${chip}`));
		}
		await page.rest();
	}));

	/** Opens Ace on a short phone and shows the channel's first message, which has the least room above it. */
	const shortPhone = async (page: Page) => {
		await page.size(400, 375);
		await page.tab.send("Page.reload");
		await page.text("Answer 2");
		await page.rest();
		await page.wheel(150, 100, -10_000);
		await page.rest();
		return {
			message: await page.find("StaticText", " Question 1"),
			// The skin tones are the picker's last row, under the list that gives up its height.
			fits: async () => inside(await page.find("button", "Dark skin tone"), 400),
			reacted: (emoji: string) =>
				page.wait(`the reaction ${emoji}`, () =>
					page.tab.evaluate<boolean>(`[...document.querySelectorAll("button[aria-pressed=true]")].some((each) => each.textContent === "${emoji}1")`)),
		};
	};

	test("the reaction picker stays inside a short phone's window and reacts by mouse", use(async (page) => {
		const { message, fits, reacted } = await shortPhone(page);
		await page.moveTo(message.x, message.y);
		await page.press("button", "Add reaction");
		await page.wait("the picker inside the window", fits);
		await page.press("button", "\u{1F44D}");
		await page.gone("button", "Dark skin tone");
		await reacted("\u{1F44D}");
		await forgetSidebar(page);
	}));

	// The menu gives focus back to its button as the picker opens, which must not close the picker.
	test("the reaction picker stays inside a short phone's window and reacts by touch", use(async (page) => {
		// Controls grow for a finger, so the page is a touch screen's before anything is looked for.
		await page.touch();
		const { message, fits, reacted } = await shortPhone(page);
		await page.tap(message);
		await page.tap(await page.find("button", "More"));
		await page.tap(await page.find("menuitem", "Add reaction"));
		await page.wait("the picker inside the window", fits);
		await page.rest();
		await page.tap(await page.find("button", "\u{1F600}"));
		await page.gone("button", "Dark skin tone");
		await reacted("\u{1F600}");
		await forgetSidebar(page);
	}));

	// The popup goes with its message's buttons, which must not keep other messages from showing theirs.
	// Last, since it deletes messages the tests before it use.
	test("a message deleted in another tab under its open menu or picker leaves other messages their buttons", use(async (page) => {
		await use(async (reader) => {
			for (const [message, action, role, name] of [
				[" Question 2", "More", "menu", undefined],
				[" Question 1", "Add reaction", "button", "Dark skin tone"],
			] as const) {
				await page.tab.front();
				await page.rest();
				await page.hover("StaticText", message);
				await page.rest();
				await page.press("button", "More");
				await page.press("menuitem", "Delete");
				await page.find("button", "Delete message");
				await page.rest();

				await reader.tab.front();
				await reader.rest();
				await reader.hover("StaticText", message);
				await reader.rest();
				await reader.press("button", action);
				await reader.find(role, name);
				await reader.rest();
				// Confirmed by script, so that the reader's tab stays in front.
				await page.tab.evaluate(`void [...document.querySelectorAll("button")].find((each) => each.textContent === "Delete message").click()`);
				await reader.gone(role, name);
				await reader.rest();
				await reader.hover("StaticText", "Answer 2");
				await reader.find("button", "Add reaction");
			}
		})();
	}));
});
