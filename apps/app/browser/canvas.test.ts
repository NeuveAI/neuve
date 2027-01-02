// Why: a canvas runs a module its agent wrote, in a sandboxed frame with a React of its own, and
// shows one window's changes and pointer in another. The frame's isolation, real pointers and a
// crash that stays in its tab exist only in a browser.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

import { canvasTool } from "../../../packages/channel/src/panels";
import type { Seed } from "../../../packages/channel/src/seed";
import { edit, makeCanvas, suggest } from "./canvas";
import type { Page } from "./page";
import { describeAce } from "./setup";

/** The canvas the agent's own instructions give as their example: one slider, over `{ size }`. */
const EXAMPLE = /`(export default [^`]+)`/.exec(Reflect.get(canvasTool(() => {}).tools![0]!.parameters.properties.source, "description"))![1]!;

/** Every change to the canvas shown, newest first. */
const changes = async (page: Page): Promise<string[]> => {
	await page.press("button", "Changes");
	await page.find("dialog", "Changes");
	const lines = await page.tab.evaluate<string[]>(`[...document.querySelectorAll("[role=dialog][aria-label=Changes] > button")].map((line) => line.children[1].textContent)`);
	await page.press("button", "Changes");
	await page.gone("dialog", "Changes");
	return lines;
};

/** A channel's scripted model has 64 answers, too few for every case here, so the longest has a channel of its own. */
const LIMITS: Seed = { format: "ace-seed", version: 1, name: "limits", chats: [{ model: { provider: "faux", modelId: "coder" }, items: [] }] };

/** Longer than a strip takes no press for, once it has opened. */
const settled = () => Bun.sleep(600);
/** Presses and lets go at a point, as the `count`th press of a double-click that began at `at`, in seconds. */
const click = async (page: Page, x: number, y: number, at = Date.now() / 1000, clickCount = 1) => {
	for (const type of ["mousePressed", "mouseReleased"]) await page.tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount, timestamp: at + clickCount / 10 });
};
/** Presses a button of the canvas `title` as a screen reader can, with a click that no pointer or key began. */
const activate = (page: Page, title: string, name: string) => page.inside(title, `[...document.querySelectorAll("button")].find((button) => button.textContent === ${JSON.stringify(name)}).click()`);
/** Presses Compare the same way. */
const compare = (page: Page) => page.tab.evaluate(`[...document.querySelectorAll("button")].find((button) => button.textContent === "Compare").click()`);
/** Whether Compare says it is on. */
const comparing = (page: Page) => page.tab.evaluate<boolean>(`[...document.querySelectorAll("button")].find((button) => button.textContent === "Compare").ariaPressed === "true"`);
/** Keeps the next question or Start from the host, until `refuse()` answers it. */
const HOLD = `(() => {
	const { send } = WebSocket.prototype;
	WebSocket.prototype.send = function (data) {
		const { id, request } = JSON.parse(data);
		if (request?.op !== "ask") return send.call(this, data);
		WebSocket.prototype.send = send;
		globalThis.refuse = () => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ok: false, error: "The lane is gone" }) }));
	};
})()`;

describeAce("A live canvas", (use, ace) => {
	test("a title too long for its tab draws no scrollbar, and offers the menu of tabs again after a reload", use(async (page) => {
		const title = "Memory floor under a build burst with twelve builds";
		await page.press("button", "Channel other");
		await page.rest();
		await makeCanvas(page, ace(), undefined, "Memory floor with one build");
		await makeCanvas(page, ace(), undefined, "Memory floor with two builds");
		await makeCanvas(page, ace(), undefined, title);
		// Two panes share an ordinary window: the canvases' tabs don't all fit, even with the channel's access folded to give them room.
		await page.find("button", "Channel access");
		await page.find("button", "All 3 tabs");
		await page.tab.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
		await page.tab.send("Page.reload");
		await page.find("tab", title);
		await page.find("button", "All 3 tabs");
		// The page behind Ace is lighter in dark, the colour of `--muted`, and would hide every fill of that colour.
		await page.find("slider", "Kept free");
		expect(await page.inside<string>(title, "getComputedStyle(document.body.lastElementChild).backgroundColor")).toBe(
			await page.tab.evaluate<string>(`getComputedStyle(document.querySelector("iframe[title='${title}']").closest("section")).backgroundColor`),
		);
		// Read from the style, which says so on a Mac too, where scrollbars may take no room.
		expect(await page.tab.evaluate<string>(`getComputedStyle(document.querySelector("[data-layout-tabs]")).scrollbarWidth`)).toBe("none");
	}));

	test("a change and a pointer in one window show in another, and a press that moves nothing is no change", use(async (first) => {
		await first.press("button", "Channel other");
		await first.rest();
		await makeCanvas(first, ace());
		await first.text("50 GB kept free");
		await first.press("slider", "Kept free");
		await use(async (second) => {
			// A browser has no randomUUID on a page served over plain HTTP, where Ace must still start and take changes.
			await second.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: "delete Crypto.prototype.randomUUID" });
			await second.tab.send("Page.reload");
			await second.wait("a page without randomUUID", () => second.tab.evaluate<boolean>(`!("randomUUID" in crypto)`));
			await second.press("button", "Channel other");
			await second.text("50 GB kept free");
			await second.drag("slider", "Kept free", 5, 4);
			const moved = await second.wait("a moved floor", () => second.inside<string>(
				"Floor",
				`[...document.querySelectorAll("output")].map((value) => value.textContent).find((text) => text !== "50 GB kept free")`,
			));
			await first.text(moved);
			await first.wait("the other window's pointer", () => first.tab.evaluate<boolean>(
				`[...document.querySelectorAll("section[aria-label=Floor] [aria-hidden] > div")].some((pointer) => !pointer.hidden)`,
			));
			await first.tab.front();
			await first.press("button", "Changes");
			await first.text("Built it");
			expect(await first.count("Moved the floor to 50 GB")).toBe(0);
			expect(await first.tab.evaluate(`document.querySelectorAll("[src*='github.com/.png'], [href*='github.com/.png']").length`)).toBe(0);
		})();
	}));

	test("what one person opens in a canvas opens in their window only, and stays open through a change", use(async (first) => {
		const source = `export default ({ React, atom, useAtom }) => {
			const open = atom(false);
			return function Rules({ state, change }) {
				const [shown, show] = useAtom(open);
				const h = React.createElement;
				return h("div", null,
					h("button", { onClick: () => show(!shown) }, "Order"),
					h("button", { onClick: () => change("Raised the floor to 60 GB", [{ path: ["floor"], now: 60 }]) }, "Raise"),
					h("output", null, state.floor + " GB" + (shown ? ", oldest first" : "")));
			};
		}`;
		await first.press("button", "Channel other");
		await first.rest();
		await makeCanvas(first, ace(), source, "Rules");
		await first.press("button", "Order");
		await first.text("50 GB, oldest first");
		await use(async (second) => {
			await second.press("button", "Channel other");
			await second.press("button", "Raise");
			await first.text("60 GB, oldest first");
			await second.text("60 GB");
			expect(await second.count("60 GB, oldest first")).toBe(0);
		})();
	}));

	test("a window that is behind undoes and redoes only its own changes, and agrees once it hears the rest", use(async (first) => {
		const floor = (page: typeof first) =>
			page.inside<string>("Queue", `document.querySelector("output")?.textContent`);
		const shows = (page: typeof first, value: string) => page.wait(value, async () => await floor(page) === value);
		const start = "50 GB kept free";
		await first.press("button", "Channel other");
		await first.rest();
		await makeCanvas(first, ace(), undefined, "Queue");
		await use(async (second) => {
			await second.press("button", "Channel other");
			await shows(second, start);
			const move = async (page: typeof first, step: number) => {
				await page.tab.front();
				await page.drag("slider", "Kept free", step, 4);
				return page.wait("a moved floor", async () => {
					const value = await floor(page);
					return value !== start && value;
				});
			};
			// An answer that never comes holds back everything else the second window is sent.
			const hold = () => second.tab.evaluate(`__host.hold = true, __host.asked.add("held")`);
			const release = async () => {
				await second.wait("both answers", () => second.tab.evaluate<boolean>("__host.asked.size === 1"));
				await second.tab.evaluate(`__host.hold = false, __host.asked.clear()`);
			};
			const moved = await move(second, 5);
			await shows(first, moved);
			await hold();
			await first.tab.front();
			await first.press("button", "Undo");
			await shows(first, start);
			await second.tab.front();
			await second.press("button", "Undo");
			await shows(second, start);
			await second.press("button", "Redo");
			await shows(second, moved);
			await release();
			for (const page of [first, second]) {
				await page.tab.front();
				await page.hover("slider", "Kept free");
				await shows(page, start);
				await page.press("button", "Changes");
				await page.wait("the change, undone", () => page.tab.evaluate<boolean>(`document.querySelectorAll("s").length === 1`));
				expect(await floor(page)).toBe(start);
				await page.press("button", "Changes");
			}
			await hold();
			const kept = await move(first, 5);
			expect(await move(second, 9)).not.toBe(kept);
			await second.press("button", "Undo");
			await shows(second, start);
			await release();
			await shows(second, kept);
			await first.tab.front();
			await shows(first, kept);
		})();
	}));

	// An agent copies this example, and a canvas that fails says so to people only. The slider's keyboard, drag and
	// place for a pointer are the UI SDK's, so only a real browser shows that a held key is one change.
	test("the example agents are given works by keyboard, and Escape or a drag back to the start leaves the value to others", use(async (first) => {
		await first.press("button", "Channel other");
		await first.rest();
		await makeCanvas(first, ace(), EXAMPLE, "Store", { size: 16 });
		await first.press("slider", "Cache size");
		await first.hold("ArrowRight");
		await first.text("20 GB");
		await first.rest();
		expect(await changes(first)).toEqual(["Set the cache size to 20 GB", "Built it"]);
		await use(async (second) => {
			await second.press("button", "Channel other");
			await second.text("20 GB");
			let size = 20;
			// Bringing the second window to the front would end a drag in the first, so its key is sent inside it.
			const raise = async () => {
				for (const type of ["keydown", "keyup"])
					await second.inside("Store", `document.querySelector("input[type=range]").dispatchEvent(new KeyboardEvent("${type}", { key: "ArrowRight", bubbles: true, cancelable: true }))`);
				await second.text(`${++size} GB`);
			};
			for (const giveUp of ["Escape", "back"] as const) {
				await first.tab.front();
				const { x, y } = await first.find("slider", "Cache size");
				const mouse = (type: string, to: number) => first.tab.send("Input.dispatchMouseEvent", { type, x: to, y, button: "left", buttons: 1, clickCount: 1 });
				await mouse("mousePressed", x);
				await mouse("mouseMoved", x + 60);
				await first.wait("a tried value", async () => (await first.count(`${size} GB`)) === 0);
				await raise();
				if (giveUp === "Escape") await first.key("Escape");
				else {
					// Another key's release is not the drag's end, and a hand comes back in many moves.
					for (const type of ["rawKeyDown", "keyUp"]) await first.tab.send("Input.dispatchKeyEvent", { type, key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
					for (const to of [x + 9, x, x + 9, x]) await mouse("mouseMoved", to);
				}
				await mouse("mouseReleased", giveUp === "Escape" ? x + 60 : x);
				await first.text(`${size} GB`);
				await second.tab.front();
				await second.press("slider", "Cache size");
				await second.key("ArrowRight");
				size++;
				await second.text(`${size} GB`);
				await first.text(`${size} GB`);
			}
			await first.tab.front();
			await first.press("slider", "Cache size");
			await first.key("ArrowLeft");
			await second.text(`${--size} GB`);
			// A second finger on the screen leaves the first one's drag as it is.
			const { x, y } = await first.find("slider", "Cache size");
			const touch = (type: string, ...to: number[]) => first.tab.send("Input.dispatchTouchEvent", { type, touchPoints: to.map((x, id) => ({ x, y: y + id * 200, id })) });
			await touch("touchStart", x);
			for (const by of [20, 40, 60]) await touch("touchMove", x + by);
			await first.wait("a value tried by touch", async () => (await first.count(`${size} GB`)) === 0);
			await raise();
			await touch("touchStart", x + 60, x);
			await first.tab.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ x, y: y + 200, id: 1 }] });
			await first.rest();
			expect(await first.count(`${size} GB`)).toBe(0);
			await touch("touchMove", x);
			await touch("touchEnd");
			await first.text(`${size} GB`);
			await second.tab.front();
			await second.hover("slider", "Cache size");
			await first.wait("the other window's pointer", () => first.tab.evaluate<boolean>(
				`[...document.querySelectorAll("section[aria-label=Store] [aria-hidden] > div")].some((pointer) => !pointer.hidden)`,
			));
			await first.tab.front();
			expect(await changes(first)).toEqual([24, 23, 24, 23, 22, 21, 20].map((to) => `Set the cache size to ${to} GB`).concat("Built it"));
		})();
	}));

	// Each control reports in its own way, and one that reported each key would fill everyone's Changes.
	test("every control an agent is given works by keyboard alone, with one change for each action", use(async (page) => {
		await page.press("button", "Channel other");
		await page.rest();
		await makeCanvas(page, ace(), `export default ({ React, Button, Input, Segmented, Slider, Switch }) => function Queue({ state, change, preview }) {
			const h = React.createElement;
			const set = (key, now) => [{ path: [key], now }];
			const builds = (now) => [{ path: ["lane", "builds"], now }];
			return h("div", { style: { display: "grid", width: 318 } },
				state.lane && h(Slider, { label: "Builds", value: state.lane.builds, max: 8, onValueChange: (now) => preview(builds(now)), onValueCommit: (now) => change("Allowed " + now + " builds", builds(now)) }),
				h(Segmented, { "aria-label": "Order", value: state.order, options: [{ value: "old", label: "Oldest first" }, { value: "new", label: "Newest first" }, { value: "large", label: "Largest first" }, { value: "small", label: "Smallest first" }], onValueChange: (now) => change("Put the " + now + " first", set("order", now)) }),
				h(Switch, { "aria-label": "Paused", checked: state.paused, onCheckedChange: (now) => change("Set paused to " + now, set("paused", now)) }),
				h(Input, { "aria-label": "Owner", value: state.owner, onValueChange: (now) => preview(set("owner", now)), onBlur: () => change("Made " + state.owner + " the owner", set("owner", state.owner)) }),
				h(Button, { variant: "outline", onClick: () => change("Closed the lane", set("lane")) }, "Close"),
				h("output", null, [state.lane?.builds ?? "closed", state.order, state.paused, state.owner].join(", ")));
		}`, "Lanes", { lane: { builds: 2 }, order: "old", paused: false, owner: "Ana" });
		// The canvas names no part, so Point goes by what each control is called.
		await page.find("slider", "Builds");
		expect(await page.inside<string[]>("Lanes", `[...document.querySelectorAll("[data-part]")].map((part) => part.dataset.part)`)).toEqual(["Builds", "Order", "Paused", "Owner", "Close"]);
		await page.press("slider", "Builds");
		await page.hold("ArrowRight");
		await page.text("6, old, false, Ana");
		await page.key("Tab");
		await page.focuses("radio", "Oldest first");
		await page.key("ArrowRight");
		await page.focuses("radio", "Newest first");
		await page.key("Tab");
		await page.focuses("switch", "Paused");
		await page.key("Space");
		await page.text("6, new, true, Ana");
		await page.key("Tab");
		await page.focuses("textbox", "Owner");
		// The canvas is as narrow as a phone here, and only a finger needs the larger text.
		expect(await page.inside("Lanes", `getComputedStyle(document.querySelector("input[aria-label=Owner]")).fontSize`)).toBe("12px");
		await page.type("Ines");
		await page.text("6, new, true, Ines");
		await page.key("Tab");
		await page.focuses("button", "Close");
		await page.key("Space");
		await page.text("closed, new, true, Ines");
		await page.rest();
		expect(await changes(page)).toEqual(["Closed the lane", "Made Ines the owner", "Set paused to true", "Put the new first", "Allowed 6 builds", "Built it"]);
		// Four options need two lines in the width a 350px canvas leaves, and their words stay in the box.
		expect(await page.inside<number>("Lanes", `(() => {
			const words = document.createRange();
			const group = document.querySelector("[role=radiogroup]");
			words.selectNodeContents(group.querySelector("[role=radio]:nth-last-of-type(1)"));
			return words.getBoundingClientRect().bottom - group.getBoundingClientRect().bottom;
		})()`)).toBeLessThan(0);
		// On two lines an option is as high as on one.
		expect(await page.inside<number[]>("Lanes", `[...document.querySelectorAll("[role=radiogroup] [role=radio]")].map((each) => each.getBoundingClientRect().height)`)).toEqual([28, 28, 28, 28]);
		// With room to spare it is as wide as they are, though a grid stretches what is in it.
		expect(await page.inside<number>("Lanes", `(() => {
			const group = document.querySelector("[role=radiogroup]");
			group.parentElement.style.width = "900px";
			const spare = group.getBoundingClientRect().right - group.querySelector("[role=radio]:nth-last-of-type(1)").getBoundingClientRect().right;
			group.parentElement.style.width = "318px";
			return spare;
		})()`)).toBeLessThan(4);

		// A value removed under a held key comes back as it was, without what was tried on it. A click would let go of the key.
		const redo = () => page.tab.evaluate(`document.querySelector("section[aria-label=Lanes] button[aria-label=Redo]").click()`);
		await page.press("button", "Undo");
		await page.press("slider", "Builds");
		const right = { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 };
		await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...right });
		await page.text("7, new, true, Ines");
		await redo();
		await page.text("closed, new, true, Ines");
		await page.tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...right });
		await page.press("button", "Undo");
		await page.text("6, new, true, Ines");

		// Chrome drags selected words itself after a moment, and cancels the press in place of its release.
		const owner = await page.find("textbox", "Owner");
		const word = owner.x - 145;
		const mouse = (type: string, x: number, clickCount: number) => page.tab.send("Input.dispatchMouseEvent", { type, x, y: owner.y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount });
		for (const count of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await mouse(type, word, count);
		await Bun.sleep(500);
		await mouse("mousePressed", word, 1);
		await Bun.sleep(300);
		for (const by of [10, 30, 60]) await mouse("mouseMoved", word + by, 0);
		await mouse("mouseReleased", word + 60, 1);
		await page.key("Escape");
		await page.key("End");
		await page.type("Z");
		await page.text("6, new, true, InesZ");
		// The Escape that cancels an input method's composition leaves the text.
		await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 229 });
		await page.tab.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
		await page.rest();
		await page.text("6, new, true, InesZ");
		// Escape alone gives up the text, and what comes next counts though no key brings it, as from the emoji picker.
		await page.key("Escape");
		await page.rest();
		await page.text("6, new, true, Ines");
		await page.tab.send("Input.insertText", { text: "Y" });
		await page.text("6, new, true, InesY");
		await page.key("Tab");
		await page.focuses("button", "Close");
		// With nothing on trial Escape gives up nothing. A screen reader's press brings no key or pointer either.
		await page.key("Escape");
		await page.rest();
		await page.inside("Lanes", `document.querySelector("[role=switch]").click()`);
		await page.text("6, new, false, InesY");
		// The canvas hears no release of a key once the keyboard is elsewhere.
		await page.press("slider", "Builds");
		await page.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...right });
		await page.text("7, new, false, InesY");
		await page.key("Escape");
		await page.text("6, new, false, InesY");
		await page.press("textbox", "Message");
		await page.tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...right });
		await page.rest();
		await page.inside("Lanes", `document.querySelector("[role=switch]").click()`);
		await page.text("6, new, true, InesY");
		await page.rest();
		expect((await changes(page)).slice(0, 3)).toEqual(["Set paused to true", "Set paused to false", "Made InesY the owner"]);
	}));

	// Agents record every lift of what they draw, and try a second value beside the one a slider sets.
	test("what a drag tries on a canvas ends with it, given up or not, and a link dropped there is refused, with Ace in front", use(async (page) => {
		await page.press("button", "Channel other");
		await page.rest();
		await makeCanvas(page, ace(), `export default ({ React, Slider }) => function Board({ state, change, preview }) {
			const h = React.createElement;
			const dot = (now) => [{ path: ["dots", "a"], now }];
			const to = (now) => [{ path: ["dots", "a", "x"], now }];
			const floor = (now) => [{ path: ["floor"], now }, { path: ["wave"], now: 0 }];
			const wave = (now) => [{ path: ["wave"], now }];
			const kept = React.useRef();
			return h("div", null,
				h("div", {
					role: "group", "aria-label": "Board", tabIndex: 0, style: { height: 200, touchAction: "none" },
					onKeyDown: ({ key }) => {
						const by = { ArrowRight: 1, ArrowLeft: -1 }[key];
						if (by) preview(to(kept.current = state.dots.a.x + by));
					},
					onKeyUp: () => kept.current && change("Stepped the dot to " + kept.current, to(kept.current)),
					onPointerDown: (event) => {
						event.preventDefault();
						if (!state.dots.a) change("Added a dot", dot({ x: 0 }));
					},
					onPointerMove: ({ buttons, currentTarget, nativeEvent }) => {
						const x = Math.round((nativeEvent.offsetX - currentTarget.offsetWidth / 2) / 20);
						if (buttons) preview(x > 5 ? dot() : to(x));
					},
					onPointerUp: () => state.dots.a && change("Moved the dot to " + state.dots.a.x, to(state.dots.a.x)),
				}, state.dots.a ? "Dot at " + state.dots.a.x : "No dot"),
				h(Slider, { label: "Floor", value: state.floor, max: 64, onValueChange: (now) => preview(floor(now)), onValueCommit: (now) => change("Set the floor to " + now, floor(now)) }),
				h("output", {
					tabIndex: 0,
					onKeyDown: ({ key }) => key === "ArrowRight" && preview(wave(state.wave + 1)),
					onKeyUp: ({ key }) => key === "ArrowRight" && change("Raised the wave to " + state.wave, wave(state.wave)),
				}, "Wave " + state.wave));
		}`, "Target", { dots: {}, floor: 8, wave: 1 });
		const { x, y } = await page.find("group", "Board");
		const mouse = (type: string, to: number, at = y) => page.tab.send("Input.dispatchMouseEvent", { type, x: to, y: at, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
		await mouse("mousePressed", x);
		await page.text("Dot at 0");
		await mouse("mouseMoved", x + 20);
		await page.text("Dot at 1");
		// Off the board it is taken away, as it was before the press.
		await mouse("mouseMoved", x + 200);
		await page.text("No dot");
		await mouse("mouseReleased", x + 200);
		await page.text("Dot at 0");
		// Escape gives up a drag though the keyboard was in the message box. What the hand does until it lifts is not wanted.
		await page.press("textbox", "Message");
		await mouse("mousePressed", x);
		await mouse("mouseMoved", x + 20);
		await page.text("Dot at 1");
		await page.key("Escape");
		await page.text("Dot at 0");
		await page.key("Tab");
		await page.rest();
		await mouse("mouseMoved", x + 40);
		await mouse("mouseReleased", x + 40);
		await mouse("mousePressed", x);
		await mouse("mouseMoved", x + 20);
		await mouse("mouseReleased", x + 20);
		await page.text("Dot at 1");
		// The frame does not hear a release outside it, and the pointer comes back with no button held.
		await mouse("mousePressed", x + 20);
		await mouse("mouseMoved", x + 40);
		await page.text("Dot at 2");
		await mouse("mouseReleased", 1, 1);
		await page.moveTo(x, y);
		await page.text("Dot at 1");
		// A second finger does not bring back the drag Escape gave up under the first.
		const touch = (type: string, ...to: number[]) => page.tab.send("Input.dispatchTouchEvent", { type, touchPoints: to.map((x, id) => ({ x, y: y + id * 60, id })) });
		await touch("touchStart", x + 20);
		for (const to of [x + 40, x + 60]) await touch("touchMove", to);
		await page.text("Dot at 3");
		await page.key("Escape");
		await page.text("Dot at 1");
		await touch("touchStart", x + 60, x);
		await touch("touchMove", x + 80, x);
		await page.rest();
		await touch("touchEnd");
		await page.rest();
		await page.text("Dot at 1");
		expect(await changes(page)).toEqual(["Moved the dot to 1", "Added a dot", "Built it"]);
		// Brought back to where it began, it leaves what somebody else did meanwhile. Undo and Redo stand for them.
		const step = (name: string) => page.tab.evaluate(`document.querySelector("section[aria-label=Target] button[aria-label=${name}]").click()`);
		await mouse("mousePressed", x + 20);
		await mouse("mouseMoved", x + 40);
		await page.text("Dot at 2");
		await step("Undo");
		await mouse("mouseMoved", x + 20);
		await page.text("Dot at 1");
		await mouse("mouseReleased", x + 20);
		await page.text("Dot at 0");
		// Nor does a drag on what they remove come back with it.
		await mouse("mousePressed", x);
		await mouse("mouseMoved", x + 20);
		await page.text("Dot at 1");
		await step("Undo");
		await page.text("No dot");
		await mouse("mouseReleased", x + 20);
		await step("Redo");
		await page.text("Dot at 0");
		const slider = await page.find("slider", "Floor");
		for (const giveUp of ["Escape", "back"] as const) {
			await mouse("mousePressed", slider.x, slider.y);
			await mouse("mouseMoved", slider.x + 60, slider.y);
			await page.text("Wave 0");
			if (giveUp === "Escape") await page.key("Escape");
			else await mouse("mouseMoved", slider.x, slider.y);
			await mouse("mouseReleased", giveUp === "Escape" ? slider.x + 60 : slider.x, slider.y);
			await page.text("Wave 1");
		}

		// Escape gives up a held key too, on a drawing that keeps the value itself and records it at any key's release.
		const right = { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 };
		const left = { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 };
		const escape = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
		const send = (type: string, key: object) => page.tab.send("Input.dispatchKeyEvent", { type, ...key });
		const giveUp = async (from: number) => {
			await send("rawKeyDown", right);
			await page.text(`Dot at ${from + 1}`);
			await send("rawKeyDown", escape);
			await page.text(`Dot at ${from}`);
			await send("rawKeyDown", { ...right, autoRepeat: true });
			await page.rest();
			await page.text(`Dot at ${from}`);
		};
		await page.inside("Target", `document.querySelector("[role=group]").focus()`);
		for (const [from, lifts] of [[escape, right], [right, escape]].entries()) {
			await giveUp(from);
			for (const key of lifts) {
				await send("keyUp", key);
				await page.rest();
				await page.text(`Dot at ${from}`);
			}
			await send("rawKeyDown", right);
			await send("keyUp", right);
			await page.text(`Dot at ${from + 1}`);
		}
		await page.rest();
		expect((await changes(page)).filter((line) => line.startsWith("Stepped"))).toEqual(["Stepped the dot to 2", "Stepped the dot to 1"]);
		// Another key or a press is a new edit, though the first key is still held.
		await page.inside("Target", `document.querySelector("[role=group]").focus()`);
		await giveUp(2);
		await send("rawKeyDown", left);
		await page.text("Dot at 1");
		await send("keyUp", left);
		await page.rest();
		await giveUp(1);
		await mouse("mousePressed", x);
		await mouse("mouseMoved", x + 80);
		await page.text("Dot at 4");
		await mouse("mouseReleased", x + 80);
		await page.rest();
		await page.text("Dot at 4");
		for (const key of [escape, right]) await send("keyUp", key);
		await page.rest();
		await page.text("Dot at 4");
		// A key let go after the keyboard was elsewhere records nothing.
		await send("rawKeyDown", right);
		await page.text("Dot at 5");
		await page.press("textbox", "Message");
		await page.text("Dot at 4");
		for (const type of ["mousePressed", "mouseReleased"]) await mouse(type, x + 80);
		await page.inside("Target", `document.querySelector("[role=group]").focus()`);
		await page.rest();
		await send("keyUp", right);
		await page.rest();
		await page.text("Dot at 4");

		// Shift with an arrow is a bigger step, and either may be let go first. A Mac reports no arrow's release while Command is held.
		const modifiers = Object.entries({ Shift: 16, Alt: 18, Control: 17, Meta: 91 }).map(([key, windowsVirtualKeyCode]) => ({ key, code: `${key}Left`, windowsVirtualKeyCode }));
		for (const modifier of modifiers) {
			await send("rawKeyDown", modifier);
			await giveUp(4);
			for (const key of [escape, modifier, right]) {
				await send("keyUp", key);
				await page.rest();
				await page.text("Dot at 4");
			}
		}
		await page.inside("Target", `document.querySelector("output[tabindex]").focus()`);
		for (const [at, modifier] of modifiers.entries()) {
			await send("rawKeyDown", right);
			await page.text(`Wave ${at + 2}`);
			await send("rawKeyDown", modifier);
			await send("keyUp", modifier);
			await page.rest();
			await page.text(`Wave ${modifier.key === "Meta" ? at + 1 : at + 2}`);
			await send("keyUp", right);
			await page.rest();
			await page.text(`Wave ${modifier.key === "Meta" ? at + 1 : at + 2}`);
		}

		const data = { items: [{ mimeType: "text/uri-list", data: new URL("/elsewhere", ace().url).href }], dragOperationsMask: 1 };
		for (const type of ["dragEnter", "dragOver", "drop"])
			await page.tab.send("Input.dispatchDragEvent", { type, x, y, data });
		await Bun.sleep(1000);
		expect(await page.tab.evaluate("document.visibilityState")).toBe("visible");
	}));

	// An agent's code beside the app's own could read the page and act as the person signed in.
	test("a canvas runs in a frame of its own origin, which neither it nor the app can see across", use(async (page) => {
		const apart = "about:srcdoc, null, SecurityError";
		await page.press("button", "Channel other");
		await page.rest();
		await makeCanvas(page, ace(), `export default ({ React }) => function Where() {
			return React.createElement("output", { ref: (node) => {
				if (!node) return;
				const { location, defaultView } = node.ownerDocument;
				let parent = "readable";
				try { void window.parent.document; } catch (error) { parent = error.name; }
				node.textContent = [location.href, defaultView.origin, parent].join(", ");
			} });
		}`, "Where");
		await page.text(apart);
		expect(await page.inside<string>("Where", `document.querySelector("output")?.textContent`)).toBe(apart);
		expect(await page.tab.evaluate(`document.querySelectorAll("section[aria-label=Where] output").length`)).toBe(0);
		expect(await page.tab.evaluate(`document.querySelector("section[aria-label=Where] iframe").contentDocument`)).toBe(null);
		// The frame's React reports to the counter there, so a canvas's cost holds its own work.
		expect(await page.inside<number>("Where", "__count.parts")).toBeGreaterThan(0);
	}));

	// The press takes the canvas's frame away, and Chrome then often leaves the release unanswered.
	test("a canvas that stops under a held button leaves the pointer working", use(async (page) => {
		await page.press("button", "Channel other");
		await page.rest();
		await makeCanvas(page, ace(), `export default ({ React }) => function Held({ state, change }) {
			if (state.floor > 50) throw new Error("Too high");
			return React.createElement("button", { onPointerDown: () => change("Raised the floor", [{ path: ["floor"], now: 55 }]) }, "Raise");
		}`, "Held");
		for (let turn = 0; turn < 10; turn++) {
			await page.press("button", "Raise");
			await page.text("Too high");
			await page.press("button", "Undo");
		}
		await page.find("button", "Raise");
	}));

	/** Two windows on one canvas, which writes a field alone, a record whole, and either on a condition. */
	const limits = (channel: string, body: (shared: ReturnType<typeof share>) => Promise<void>) => use(async (first) => {
		await first.press("button", `Channel ${channel}`);
		await first.rest();
		const id = await makeCanvas(first, ace(), `export default ({ React, Button }) => function Limits({ state: { lane, jobs }, change, preview }) {
			const h = React.createElement;
			const button = (text, ...ops) => h(Button, { onClick: () => change(text, ops) }, text);
			const range = (label, value, tries, writes = tries) => h("input", { "aria-label": label, type: "range", max: 64, value, style: { display: "block", width: 272 }, onPointerDown: (event) => preview([tries(Number(event.currentTarget.value))].flat()), onChange: (event) => preview([tries(Number(event.currentTarget.value))].flat()), onPointerUp: (event) => change("Set " + label + " to " + event.currentTarget.value, [writes(Number(event.currentTarget.value))].flat()) });
			const size = (now) => ({ path: ["lane", "size"], now });
			const floor = (now) => ({ path: ["lane", "floor"], now });
			const whole = (floor) => ({ path: ["lane"], now: { ...lane, floor } });
			return h("div", null,
				range("the size", lane.size, size), range("the floor", lane.floor, floor), range("the record", lane.floor, whole), range("a field, then the record", lane.floor, floor, whole), range("the floor beside the size", lane.floor, (now) => [size(lane.size), floor(now)]),
				button("Raised the floor", floor(lane.floor + 1)), button("Raised the record", whole(lane.floor + 1)),
				button("Lowered it from 64", { ...floor(8), if: { value: 64 } }), button("Lowered it as shown", { ...floor(lane.floor - 1), if: { value: lane.floor } }),
				button("Halved the size as shown", { ...size(lane.size / 2), if: { value: lane.size } }), button("Named the unit", size({ GB: lane.size })), button("Saved both", size(lane.size), floor(lane.floor + 1)),
				h("output", null, lane.size + ", " + lane.floor),
				h("input", { "aria-label": "Size on leaving", value: lane.size, readOnly: true, onBlur: () => change("Named the size", [size(lane.size)]) }),
				button("Counted nightly", { path: ["jobs", "nightly"], now: 5 }),
				h(Button, { onClick: () => {
					change("Added a weekly job", [{ path: ["jobs", "weekly"], now: { size: 1 } }]);
					change("Resized weekly", [{ path: ["jobs", "weekly", "size"], now: 2 }]);
				} }, "Add weekly"),
				Object.entries(jobs).map(([id, { size }]) => h("div", { key: id },
					["note", "owner"].map((name) => h("input", { key: name, "aria-label": name + " of " + id, value: "", onChange: (event) => preview([{ path: ["jobs", id, name], now: event.currentTarget.value }]) })),
					button("Dropped " + id, { path: ["jobs", id] }), h("output", null, id + " takes " + size), range(id, size, (now) => ({ path: ["jobs", id, "size"], now })))));
		}`, "Limits", { lane: { size: 16, floor: 4 }, jobs: {} });
		await use(async (second) => {
			await second.press("button", `Channel ${channel}`);
			await body(share(first, second, id));
		})();
	});
	const share = (first: Page, second: Page, id: string) => {
		const mouse = (type: string, x: number, y: number) => first.tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
		return {
			first, second, id, mouse,
			offer: async (text: string, ops: object[], turn: string) => {
				await first.tab.front();
				await suggest(first, ace(), id, text, ops, turn);
			},
			/** Both windows show `value` and `open` suggestions. The first is in front again after. */
			both: async (value: string, open: number) => {
				for (const page of [second, first]) {
					await page.tab.front();
					await page.text(value);
					await page.wait(`${open} suggestions`, async () => (await page.all("group", "Suggestion")).length === open);
				}
			},
			/** The first window says `reason`, once. Closing it leaves the keyboard where it is. */
			told: async (reason: string) => {
				await first.text(reason);
				expect(await first.count("Could not make the change")).toBe(1);
				await first.tab.evaluate(`document.querySelector("[aria-label='Close toast']").click()`);
				await first.wait("the toast to go", async () => await first.count("Could not make the change") === 0);
			},
			/** Presses the middle of a slider, 32, drags it `by` pixels, four to a unit, and runs `during` before it is let go. */
			drag: async (name: string, by: number, during?: (x: number, y: number) => Promise<void>) => {
				await first.drag("slider", name, by / 2, by ? 2 : 0, during);
				await first.rest();
			},
		};
	};
	const WAITS = "Keep or put back the suggestion first";

	// The strip, the pointer that leaves it over the frame, and an edit made on a suggested value cross the frame's edge in both directions.
	test("a suggestion shows everywhere without being a value, until it is kept, put back or changed", limits("limits", async ({ first, second, id, mouse, offer, both, told, drag }) => {
		const text = "Raise the cache size to 32 GB";
		const raise = [{ path: ["lane", "size"], now: 32 }];
		await offer(text, raise, "one");
		await both("32, 4", 1);
		// A canvas shows what it draws: its filled buttons stay as they are beside Keep.
		const fill = (name: string) => `getComputedStyle([...document.querySelectorAll("button")].find((button) => button.textContent === "${name}")).backgroundColor`;
		expect(await first.inside("Limits", fill("Saved both"))).toBe(await first.tab.evaluate<string>(fill("Keep")));
		const { x, y } = await first.find("button", "Compare");
		await first.focus("button", "Compare");
		await first.moveTo(x, y);
		await mouse("mousePressed", x, y);
		await first.text("16, 4");
		// WebKit takes the keyboard off a button as it is pressed.
		await first.tab.evaluate("document.activeElement.blur()");
		await first.rest();
		expect(await first.count("16, 4")).toBe(1);
		expect(await second.count("32, 4")).toBe(1);
		// Off the button and over the frame, which hears the release in its place.
		await mouse("mouseMoved", x, y - 200);
		await first.text("32, 4");
		await mouse("mouseReleased", x, y - 200);
		await first.focus("button", "Compare");
		const space = { key: " ", code: "Space", windowsVirtualKeyCode: 32 };
		await first.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...space });
		await first.text("16, 4");
		await first.tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...space });
		await first.text("32, 4");
		// A click alone turns it on, and the next one off. The click of a press that held it does not.
		await first.press("button", "Compare");
		await first.rest();
		expect(await first.count("32, 4")).toBe(1);
		for (const [on, shown] of [[true, "16, 4"], [false, "32, 4"]] as const) {
			await compare(first);
			await first.text(shown);
			// Neither VoiceOver's own keys let go nor a mouse that passes by ends it.
			for (const key of ["Control", "Alt", "Meta"]) await first.tab.send("Input.dispatchKeyEvent", { type: "keyUp", key });
			for (const by of [0, -200]) await first.moveTo(x, y + by);
			await first.rest();
			expect(await comparing(first)).toBe(on);
		}

		// What is only suggested is nobody's own answer: not in a field left as it was found, nor on a slider pressed and not moved.
		await first.press("textbox", "Size on leaving");
		await first.key("Tab");
		await drag("the size", 0);
		await both("32, 4", 1);
		expect(await first.count("Could not make the change")).toBe(0);
		// The press that leaves the field is still the button's.
		await first.press("textbox", "Size on leaving");
		await first.press("button", "Raised the floor");
		await both("32, 5", 1);

		// Anything written that could hold the suggested size waits, whatever else it changes.
		for (const name of ["Raised the record", "Saved both", "Named the unit", "Halved the size as shown"]) {
			await first.press("button", name);
			await told(WAITS);
		}
		// Nor is the size the person's own for being tried beside the floor they drag.
		await drag("the floor beside the size", -64, () => told(WAITS));
		await both("32, 5", 1);
		// A field beside it is written as ever, and so is its condition: the floor is not 64.
		await first.press("button", "Lowered it from 64");
		await told("Someone changed it first.");
		await both("32, 5", 1);
		await second.tab.front();
		await second.press("button", "Put back");
		await both("16, 5", 0);
		await first.tab.front();
		expect(await changes(first)).toEqual([`Put back “${text}”`, "Raised the floor", "Built it"]);
		// The values are still those of the change before it.
		await first.press("button", "Changes");
		await first.wait("the change in effect", () => first.tab.evaluate<boolean>(`document.querySelector("[role=dialog][aria-label=Changes] > [aria-current]")?.textContent.includes("Raised the floor")`));
		await first.press("button", "Changes");

		await offer(text, raise, "two");
		await both("32, 5", 1);
		await settled();
		await second.tab.front();
		await second.press("button", "Keep");
		await both("32, 5", 0);
		await first.tab.front();
		expect(await changes(first)).toEqual([`${text}Kept by owner`, `Put back “${text}”`, "Raised the floor", "Built it"]);
		await first.press("button", "Undo");
		await both("16, 5", 0);

		// Back at the value everyone still has, or at just what was suggested, a drag is the person's own answer.
		for (const [turn, size] of [["three", 16], ["four", 32]] as const) {
			await offer(text, raise, turn);
			await both("32, 5", 1);
			await first.tab.front();
			const slider = await first.find("slider", "the size");
			await first.moveTo(slider.x, slider.y);
			await mouse("mousePressed", slider.x, slider.y);
			await mouse("mouseMoved", slider.x - 64, slider.y);
			await first.text("16, 5");
			expect(await second.count("32, 5")).toBe(1);
			const to = size === 16 ? slider.x - 64 : slider.x;
			await mouse("mouseMoved", to, slider.y);
			await first.text(`${size}, 5`);
			await mouse("mouseReleased", to, slider.y);
			await both(`${size}, 5`, 0);
		}
		await first.tab.front();
		expect((await changes(first))[0]).toBe("Set the size to 32");

		// One that comes during a drag leaves what the drag writes alone.
		const letGo = join(ace().project, "..", "let-go");
		ace().play([
			{ tool: "bash", args: { command: `until [ -e "${letGo}" ]; do sleep 0.1; done` }, id: "wait" },
			{ tool: "live_canvas", args: { id, change: { suggest: true, text, ops: [{ path: ["lane", "size"], now: 48 }] } }, id: "during" },
			{ text: "Suggested during" },
		]);
		await first.press("textbox", "Message");
		await first.type("go");
		await first.press("button", "Send");
		await first.rest();
		const floor = await first.find("slider", "the floor");
		await first.moveTo(floor.x, floor.y);
		await mouse("mousePressed", floor.x, floor.y);
		await mouse("mouseMoved", floor.x + 140, floor.y);
		await first.text("32, 64");
		writeFileSync(letGo, "");
		await first.text("48, 64");
		await mouse("mouseReleased", floor.x + 140, floor.y);
		await both("48, 64", 1);
		await settled();
		await second.tab.front();
		await second.press("button", "Put back");
		await both("32, 64", 0);

		await offer("Raise it once more", [{ path: ["lane", "size"], now: 48 }], "once more");
		await both("48, 64", 1);
		// A record is refused though only its field was tried.
		await drag("a field, then the record", -64, () => first.text("48, 16"));
		await told(WAITS);
		await both("48, 64", 1);
		// Someone changes the floor while an edit on the condition that it is as shown is on its way.
		await first.tab.evaluate(`(() => {
			const { send } = WebSocket.prototype;
			WebSocket.prototype.send = function (data) {
				if (JSON.parse(data).request?.op !== "panel-change") return send.call(this, data);
				WebSocket.prototype.send = send;
				globalThis.release = () => send.call(this, data);
			};
		})()`);
		await first.press("button", "Lowered it as shown");
		await first.wait("the edit on its way", () => first.tab.evaluate<boolean>("!!globalThis.release"));
		await second.tab.front();
		await second.press("button", "Raised the floor");
		await second.text("48, 65");
		await first.tab.front();
		await first.tab.evaluate("release()");
		await told("Someone changed it first.");
		await both("48, 65", 1);
		// With nobody in between it is made.
		await first.press("button", "Lowered it as shown");
		await both("48, 64", 1);

		// What a drag was refused stays refused until the next press, though the suggestion goes and a key is pressed meanwhile.
		for (const name of ["the record", "the floor beside the size"]) {
			await drag(name, -32, async (x, y) => {
				await told(WAITS);
				await first.tab.evaluate(`[...document.querySelectorAll("button")].find((button) => button.textContent === "Put back").click()`);
				await first.text("32, 64");
				await first.type("a");
				await mouse("mouseMoved", x - 32, y);
				await first.rest();
			});
			await both("32, 64", 0);
			await offer(`Raise it after ${name}`, [{ path: ["lane", "size"], now: 48 }], `after ${name}`);
			await both("48, 64", 1);
		}
		// A screen reader's press is only a click, and its step of a slider only an input. Each begins again.
		const step = () => first.inside("Limits", `(() => {
			const slider = document.querySelector("[aria-label='the record']");
			slider.stepDown();
			slider.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
		for (const act of [step, () => activate(first, "Limits", "Raised the record"), step]) {
			await act();
			await told(WAITS);
		}
		// Nor does a key that repeats begin again.
		await first.focus("slider", "the record");
		const left = (type: string, autoRepeat = false) => first.tab.send("Input.dispatchKeyEvent", { type, autoRepeat, key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
		await left("rawKeyDown");
		await told(WAITS);
		await left("rawKeyDown", true);
		await first.rest();
		expect(await first.count("Could not make the change")).toBe(0);
		await first.tab.evaluate(`[...document.querySelectorAll("button")].find((button) => button.textContent === "Put back").click()`);
		await first.text("32, 64");
		await left("rawKeyDown", true);
		await first.rest();
		expect(await first.count("32, 64")).toBe(1);
		await left("keyUp");
		await activate(first, "Limits", "Lowered it from 64");
		await both("32, 8", 0);
		expect(await first.count("Could not make the change")).toBe(0);
		// An input can be one of many from the system's colour picker, so what it tries stays.
		await step();
		await first.text("32, 7");
	}));

	// What only the suggestion adds has nowhere to be stored, which only the frame can tell before the channel does.
	test("a record that only a suggestion adds takes no edit until it is kept", limits("other", async ({ first, offer, both, told, drag }) => {
		await offer("Add a nightly job", [{ path: ["jobs", "nightly"], now: { size: 32 } }], "one");
		await both("nightly takes 32", 1);
		// It says so once for each try: while the slider is still held, and at the first letter in a field.
		for (const _ of [1, 2]) await drag("nightly", 128, () => told(WAITS));
		expect(await first.count("Could not make the change")).toBe(0);
		await first.press("textbox", "note of nightly");
		await first.type("At");
		await told(WAITS);
		await first.key("Tab");
		await first.type("Jo");
		await told(WAITS);
		await first.press("button", "Dropped nightly");
		await told(WAITS);
		await both("nightly takes 32", 1);
		// One the person adds takes the next edit at once.
		await first.press("button", "Add weekly");
		await both("weekly takes 2", 1);
		await first.press("button", "Keep");
		await both("nightly takes 32", 0);
		await drag("nightly", 128);
		await both("nightly takes 64", 0);
		// Nor may a plain value take the place of a record that is only suggested to go.
		await offer("Drop the nightly job", [{ path: ["jobs", "nightly"] }], "two");
		await first.press("button", "Counted nightly");
		await told(WAITS);
		await settled();
		await first.press("button", "Put back");
		await both("nightly takes 64", 0);
	}));

	// Only a real browser shows that no press or key gets past pointing to a control, and which window hears Escape.
	test("a canvas sends nothing itself: its words wait for Start, and pointing asks about a part without using it", use(async (first) => {
		const words = "Run 20 more builds";
		const title = "Queue rules";
		await first.press("button", "Channel other");
		await first.rest();
		const source = `export default ({ React, Button }) => {
			let offered = false;
			return function Rules({ state, change, start }) {
				const h = React.createElement;
				const floor = (now) => [{ path: ["floor"], now }];
				if (!offered) start("Words from drawing");
				offered = true;
				if (state.floor > 90) return null;
				return h("div", { style: { display: "grid", gap: 120 } },
					h("div", { "data-part": "order" }, h(Button, { onClick: () => change("Raised the floor", floor(60)) }, "Raise"), h(Button, null, "floor")),
					h("input", { "aria-label": "Floor", "data-part": state.floor < 60 ? "floor" : undefined, type: "range", max: 100, value: state.floor, style: { width: 400 }, onChange: ({ target }) => change("Set the floor", floor(Number(target.value))) }),
					h(Button, { onClick: () => start(${JSON.stringify(words)}) }, "Run more"),
					h("input", { "aria-label": "Note", "data-part": "note", style: { position: "fixed", left: 12, bottom: 10 } }),
					h("div", { style: { position: "fixed", right: 12, bottom: 10 } }, h(Button, { onClick: () => start("Clean up the queue") }, "Clean up")),
					h("div", { "data-part": state.floor < 60 ? "total" : "sum" }, h("a"), h("input", { type: "hidden" }), h("p", { "data-part": "kept", "aria-label": "Space kept" }, h("output", { "data-part": "own", tabIndex: -1 }, state.floor + " GB kept"), h(Button, { disabled: true }, "Off"))));
			};
		}`;
		const id = await makeCanvas(first, ace(), source, title, { floor: 50 });
		const sent = (page: Page, text: string) => page.tab.evaluate<number>(`document.body.innerText.split(${JSON.stringify(text)}).length - 1`);
		await first.find("group", "Start");
		await first.rest();
		// Once, in the strip.
		expect(await sent(first, "Words from drawing")).toBe(1);
		// Another press offers its own words instead, and a press meant for the last ones does not start them.
		const [more, starts] = [await first.find("button", "Run more"), await first.find("button", "Start")];
		const pressed = Date.now() / 1000;
		await click(first, more.x, more.y, pressed);
		await first.text(words);
		await click(first, starts.x, starts.y, pressed + 0.1);
		await first.rest();
		expect([await sent(first, "Words from drawing"), await sent(first, words)]).toEqual([0, 1]);
		// Nor does a key. The same words leave the keyboard on Start, and others send it back to the canvas.
		await first.focus("button", "Start");
		await activate(first, title, "Run more");
		await first.rest();
		await first.focuses("button", "Start");
		await activate(first, title, "Clean up");
		await first.text("Clean up the queue");
		await first.key("Space");
		await first.rest();
		await first.find("group", "Start");
		expect(await first.tab.evaluate(`document.activeElement.title`)).toBe(title);
		await first.focus("button", "Cancel");
		await first.key("Escape");
		await first.gone("group", "Start");
		await first.rest();
		// The strip opens under the pointer, and the second press of a double-click lands on its Start.
		const offer = await first.find("button", "Clean up");
		await first.moveTo(offer.x, offer.y);
		const at = Date.now() / 1000;
		for (const clickCount of [1, 2]) {
			await click(first, offer.x, offer.y, at, clickCount);
			await first.find("group", "Start");
		}
		expect(await first.tab.evaluate(`document.elementFromPoint(${offer.x}, ${offer.y})?.textContent`)).toBe("Start");
		await first.rest();
		// Presses that go on past the strip's wait are still not meant for it: close together, though a moved pointer counts each as one, or further apart where the system still counts on.
		for (const [after, clickCount] of [[0.5, 1], [0.9, 1], [1.6, 3]] as const) await click(first, offer.x, offer.y, at + after, clickCount);
		await first.rest();
		expect(await sent(first, "Clean up the queue")).toBe(1);
		await first.find("group", "Start");
		await first.focus("button", "Cancel");
		await first.key("Escape");
		await first.gone("group", "Start");
		await use(async (second) => {
			await second.press("button", "Channel other");
			await second.find("group", "Start");
			await settled();
			await second.press("button", "Cancel");
			await second.gone("group", "Start");
			// Pressed in both windows while the first run goes on, it is still one.
			for (const page of [second, first]) {
				await page.tab.front();
				await page.press("button", "Run more");
				await page.find("group", "Start");
			}
			await settled();
			for (const page of [first, second]) {
				await page.tab.front();
				await page.press("button", "Start");
				await page.gone("group", "Start");
			}
			ace().reply("Ran them");
			ace().reply(null);
			for (const page of [first, second]) {
				await page.tab.front();
				await page.text("Ran them");
				await page.rest();
				expect(await sent(page, words)).toBe(1);
			}
		})();

		await first.tab.front();
		const asks = async (part?: string) => {
			if (part) await first.focuses("textbox", `Ask about ${part}`);
			else await first.wait("no box", async () => (await first.all("textbox", "Ask about order")).length + (await first.all("textbox", "Ask about floor")).length === 0);
		};
		const points = (on: boolean) => first.wait(`pointing ${on}`, async () => await first.inside<boolean>(title, `document.documentElement.hasAttribute("data-pointing")`) === on);
		await first.press("button", "Point");
		await points(true);
		// A control outside every part goes by its own name, and one inside a part by the part's.
		await first.press("button", "Run more");
		await asks("Run more");
		// Send takes the keyboard with nothing to send, and no press.
		await first.key("Tab");
		await first.focuses("button", "Send");
		await first.key("Space");
		await first.press("button", "Raise");
		await asks("order");
		await first.type("Why this one?");
		await first.press("slider", "Floor");
		await asks("floor");
		expect(await first.tab.evaluate(`document.activeElement.value`)).toBe("Why this one?");
		// The box, then pointing, though the keyboard is in the page for one and in the frame for the other.
		await first.key("Escape");
		await asks();
		await points(true);
		await first.key("Escape");
		await points(false);

		// Only turned on does Point send the keyboard to the canvas.
		for (const on of [true, false]) {
			await first.focus("button", "Point");
			await first.key("Space");
			await points(on);
			await first.wait("the keyboard's place", () => first.tab.evaluate<boolean>(`(document.activeElement.getAttribute("aria-label") ?? document.activeElement.title) === ${JSON.stringify(on ? title : "Point")}`));
		}

		// The pointer is on a part already when pointing begins.
		const { x, y } = await first.find("button", "Raise");
		await first.moveTo(x, y);
		await first.focus("button", "Point");
		await first.key("Space");
		await points(true);
		await first.moveTo(x + 2, y);
		await first.wait("the part under the pointer ringed", async () => await first.inside(title, `document.querySelector("[data-pointed]")?.dataset.part`) === "order");
		expect(await first.tab.evaluate(`document.activeElement.title`)).toBe(title);
		await first.inside(title, `document.querySelector("input[type=range]").focus()`);
		await first.wait("the name hung on the part", () => first.inside<boolean>(title, `(() => {
			const [name, part] = ["#pointed", "[data-pointed]"].map((each) => document.querySelector(each).getBoundingClientRect());
			return name.height > 0 && name.left === part.left && Math.min(Math.abs(part.top - name.bottom), Math.abs(name.top - part.bottom)) < 10;
		})()`));

		// An input method's keys cannot be stopped.
		const note = `document.querySelector("input[aria-label=Note]")`;
		const compose = async () => {
			await first.inside(title, `${note}.focus()`);
			await first.tab.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
			await first.tab.send("Input.insertText", { text: "日本" });
			return first.inside<string>(title, `${note}.value`);
		};
		expect(await compose()).toBe("");
		await first.inside(title, `document.querySelector("input[type=range]").focus()`);
		for (const key of ["ArrowRight", "Space"] as const) await first.key(key);
		await first.key("Enter");
		await asks("floor");
		await first.key("Escape");
		await asks();
		// Tab stops at each control as ever, and at each part it can stop at nothing in, except where the canvas says otherwise.
		const ringed = [];
		for (let tab = 0; tab < 5; tab++) {
			await first.key("Tab");
			// A stop that pointing gave has the part's name.
			if (tab === 3) await first.focuses("generic", "total");
			ringed.push(await first.inside(title, `document.querySelector("[data-pointed]")?.dataset.part ?? document.activeElement.textContent`));
		}
		expect(ringed).toEqual(["Run more", "note", "Clean up", "total", "kept"]);
		await first.focuses("paragraph", "Space kept");
		await first.key("Enter");
		await asks("kept");
		await first.key("Escape");
		await asks();
		// A label the canvas gives a part meanwhile is its own, though it puts it back whenever it goes.
		await first.inside(title, `(() => {
			const part = document.querySelector("[data-part=total]");
			const keep = () => part.ariaLabel === "All of it" || (part.ariaLabel = "All of it");
			(globalThis.keeper = new MutationObserver(keep)).observe(part, { attributes: true });
			keep();
		})()`);
		await first.find("generic", "All of it");
		await first.touch();
		await first.rest();
		const slider = await first.find("slider", "Floor");
		const touch = (type: string, ...to: number[]) => first.tab.send("Input.dispatchTouchEvent", { type, touchPoints: to.map((x) => ({ x, y: slider.y })) });
		await touch("touchStart", slider.x);
		for (const by of [20, 60]) await touch("touchMove", slider.x + by);
		await touch("touchEnd");
		await asks("floor");
		expect(await first.missed("[role=dialog]")).toEqual([]);
		// The finger has left, and what it picked is still marked.
		expect(await first.inside<string>(title, `document.querySelector("[data-pointed]")?.dataset.part`)).toBe("floor");
		await first.tab.send("Emulation.setTouchEmulationEnabled", { enabled: false });
		await first.type("Why this one?");
		// WebKit ends a composition before it reports the key that ended it, and only 229 still marks that key.
		await first.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229 });
		await first.rest();
		expect(await sent(first, "Why this one?")).toBe(0);
		ace().play([{ text: "Oldest first" }]);
		await first.key("Enter");
		await first.text("Oldest first");
		await asks();
		await points(false);
		expect(await first.inside(title, `[...document.querySelectorAll("[tabindex]")].map((stop) => stop.dataset.part + stop.tabIndex).join()`)).toBe("own-1");
		expect(await first.inside(title, `[...document.querySelectorAll("[aria-label]")].map((named) => named.ariaLabel).join()`)).toBe("Floor,Note,All of it,Space kept");
		await first.inside(title, `(keeper.disconnect(), document.querySelector("[data-part=total]").ariaLabel = null)`);
		expect(await compose()).toBe("日本");
		expect(await sent(first, "Why this one?")).toBe(1);
		await first.text(`floor in ${title}`);
		await first.text("50 GB kept");
		expect(await first.all("group", "Start")).toEqual([]);
		expect(await changes(first)).toEqual(["Built it"]);

		// A canvas drawn anew keeps the box of a part it still has. The words of one it lost wait for the next part.
		const typed = () => first.tab.evaluate<string>(`document.activeElement.value`);
		await first.press("button", "Point");
		await first.press("slider", "Floor");
		await asks("floor");
		await first.type("Why keep it?");
		await edit(first, ace(), { id, version: id, source: `${source} // Again`, change: { text: "Built it again" } }, "Drew it again");
		// Not the control of that name before it, which belongs to another part.
		await first.wait("the part marked anew", () => first.inside<boolean>(title, `document.querySelector("[data-pointed]")?.matches("input[data-part=floor]")`));
		await asks("floor");
		await first.type(" Or not?");
		expect(await typed()).toBe("Why keep it? Or not?");
		await edit(first, ace(), { id, change: { text: "Raised the floor", ops: [{ path: ["floor"], now: 60 }] } }, "Raised it");
		await first.text("60 GB kept");
		await asks();
		await points(true);
		await first.find("generic", "sum");
		await first.press("button", "Raise");
		await asks("order");
		expect(await typed()).toBe("Why keep it? Or not?");
		// One that draws nothing has lost the part too, whether it had drawn before or takes a while to.
		await edit(first, ace(), { id, change: { text: "Filled the disk", ops: [{ path: ["floor"], now: 100 }] } }, "Filled it");
		await asks();
		await points(true);
		// A question on its way stays though its part goes, and says why it was refused.
		await edit(first, ace(), { id, change: { text: "Lowered the floor", ops: [{ path: ["floor"], now: 20 }] } }, "Lowered it");
		await first.press("button", "Raise");
		await asks("order");
		// Send asks once however often it is pressed, and keeps the keyboard until the question is answered or refused.
		await first.tab.evaluate(HOLD);
		await first.key("Tab");
		for (const key of ["Space", "Space"] as const) await first.key(key);
		await first.focuses("button", "Sending");
		await first.tab.evaluate("refuse()");
		await first.text("The lane is gone");
		await first.focuses("button", "Send");
		expect(await sent(first, "Why keep it? Or not?")).toBe(0);
		await first.focus("textbox", "Ask about order");
		await first.tab.evaluate(HOLD);
		await first.key("Enter");
		await edit(first, ace(), { id, change: { text: "Filled it again", ops: [{ path: ["floor"], now: 100 }] } }, "Filled the rest");
		await first.tab.evaluate("refuse()");
		await first.text("The lane is gone");
		await first.press("button", "Point");
		await asks();
		const empty = await makeCanvas(first, ace(), `export default ({ React, Button }) => ({ start }) => (start("Sort them"), React.createElement("div", { "data-part": "order" }, React.createElement(Button, null, "Sort")))`, "Sorting");
		await first.find("group", "Start");
		await first.press("button", "Point");
		await first.press("button", "Sort");
		await asks("order");
		await edit(first, ace(), { id: empty, version: empty, source: "await new Promise((drawn) => setTimeout(drawn, 500)); export default () => () => null", change: { text: "Emptied it" } }, "Emptied it all");
		await asks();
		// What the last drawing offered went with it.
		expect(await first.all("group", "Start")).toEqual([]);
	}));

	// The box opens in the app and the name in the canvas's own frame, so neither keeps clear of the other by itself.
	test("the name of a part being asked about shows across from the box, goes where there is room for one of them only, and scrolls with its part", use(async (page) => {
		const title = "Edges";
		const source = `export default ({ React }) => () => React.createElement("div", { style: { height: "calc(100vh - 32px)", marginBottom: 200, display: "flex", flexDirection: "column", justifyContent: "space-between" } },
			...["top", "middle", "bottom"].map((part) => React.createElement("button", { key: part, "data-part": part }, "Press " + part)));`;
		await page.size(800, 1280);
		await page.press("button", "Channel other");
		await page.rest();
		await makeCanvas(page, ace(), source, title);
		await page.press("button", "Point");
		const seen: Record<string, unknown> = {};
		for (const part of ["top", "middle", "bottom"]) {
			await page.press("button", `Press ${part}`);
			await page.focuses("textbox", `Ask about ${part}`);
			await page.rest();
			// A name that is hidden for want of room keeps its box, and only a press passes through it.
			const name = await page.inside<{ x: number; y: number } | null>(title, `(() => {
				const name = document.querySelector("#pointed"), { left, top, width, height } = name.getBoundingClientRect(), at = { x: left + width / 2, y: top + height / 2 };
				name.style.pointerEvents = "auto";
				const hit = document.elementFromPoint(at.x, at.y) === name;
				name.style.pointerEvents = "";
				return hit ? at : null;
			})()`);
			seen[part] = name && await page.tab.evaluate(`(() => {
				const frame = document.querySelector("iframe[title='${title}']"), { left, top } = frame.getBoundingClientRect();
				return document.elementFromPoint(left + ${name.x}, top + ${name.y}) === frame ? "in the open" : "under the box";
			})()`);
		}
		expect(seen).toEqual({ top: null, middle: "in the open", bottom: null });
		await page.press("button", "Press middle");
		await page.focuses("textbox", "Ask about middle");
		await page.rest();
		const places = () => page.inside<{ name: number; part: number }>(title, `(() => {
			const [name, part] = ["#pointed", "[data-part=middle]"].map((each) => Math.round(document.querySelector(each).getBoundingClientRect().top));
			return { name, part };
		})()`);
		const before = (await places())!;
		const { x, top } = await page.find("button", "Press middle");
		await page.wheel(x, top - 100, 120);
		await page.wait("the canvas to scroll", async () => (await places())!.part === before.part - 120);
		await page.rest();
		expect(await places()).toEqual({ name: before.name - 120, part: before.part - 120 });
	}));

	// Each reason hides the next one, so only the whole order shows that none is lost.
	test("Start says why it cannot send, and Point is not in a canvas of an agent's own chat", use(async (page) => {
		await page.press("button", "Channel other");
		await page.rest();
		const id = await makeCanvas(page, ace(), `export default ({ React, Button, Input }) => function Clean({ state: { floor }, change, preview, start }) {
			const button = (text, ...steps) => React.createElement(Button, { onClick: () => steps.forEach((step) => step()) }, text);
			const offer = () => start("Keep " + (floor + 10));
			const from = () => change("Raised the floor", [{ path: ["floor"], now: floor + 10, if: { value: floor } }]);
			const type = (text) => preview([{ path: ["floor"], now: Number(text) }]);
			// Its conditions are on the stored value, not the one tried, and only its last write shows.
			const raise = () => (type(floor + 5), change("Raised the floor", [{ path: ["floor"], now: 0, if: { value: floor } }, { path: ["floor"], now: floor + 10, if: { value: 0 } }]));
			const unit = () => change("Set the unit", [{ path: ["floor", "unit"], now: "MB" }]);
			const enter = ({ key }) => key === "Enter" && [() => change("Left a note", [{ path: ["note"], now: "Full" }]), offer].forEach((step) => step());
			return React.createElement("div", null, button("Offer", () => start("Clean up")), button("Offer more", () => start("Clean up more")), button("Offer, then raise", offer, raise), button("Raise, then offer", raise, offer), button("Offer, then try", offer, () => type(floor + 10)), button("Offer, then raise from here", offer, from), button("Raise from here, then offer", from, offer), button("Set the unit, then offer", unit, offer), React.createElement(Input, { "aria-label": "Floor", value: String(floor), onValueChange: type, onKeyDown: enter }), React.createElement("output", null, floor + " kept"));
		}`, "Clean");
		await suggest(page, ace(), id, "Raise the floor", [{ path: ["floor"], now: 60 }], "a floor");
		await page.press("button", "Offer");
		await page.find("group", "Start");
		await settled();
		// The suggestion's strip drops under the pointer, and the second press of a double-click lands on its Put back.
		const { x, y } = await page.find("button", "Cancel");
		await page.moveTo(x, y);
		const at = Date.now() / 1000;
		for (const clickCount of [1, 2]) {
			await click(page, x, y, at, clickCount);
			await page.gone("group", "Start");
		}
		expect(await page.tab.evaluate(`document.elementFromPoint(${x}, ${y})?.textContent`)).toBe("Put back");
		await page.rest();
		await page.find("group", "Suggestion");
		// A try that no press or key began ends as it is made.
		await activate(page, "Clean", "Offer, then try");
		await page.text("60 kept");
		// Words name what the canvas shows. None wait for a try that ended with its press, or for a change given up, refused or impossible.
		await page.press("button", "Offer, then try");
		await page.drag("button", "Raise, then offer", 0, 0, () => page.key("Escape"));
		// From here by keyboard, for the refusal's toast lies over the canvas.
		const space = async (name: string) => {
			await page.focus("button", name);
			await page.key("Space");
		};
		for (const name of ["Offer, then raise from here", "Raise from here, then offer", "Set the unit, then offer"]) await space(name);
		await page.rest();
		expect([await page.count("Keep 70"), await page.count("60 kept")]).toEqual([0, 1]);
		// Nor for the values before a field was typed in.
		await space("Offer");
		await page.find("group", "Start");
		await page.focus("textbox", "Floor");
		await page.type("5");
		await page.gone("group", "Start");
		// Nor for what was typed, once a change to something else has ended it.
		await page.key("Enter");
		await page.text("60 kept");
		await page.rest();
		expect(await page.all("group", "Start")).toEqual([]);
		// Start has stood still through all of Keep, so a press on it right after is meant.
		await space("Offer");
		const starts = await page.find("button", "Start");
		await settled();
		ace().play([{ text: "Cleaned up" }]);
		await page.press("button", "Keep");
		await page.gone("group", "Suggestion");
		await click(page, starts.x, starts.y);
		await page.text("Cleaned up");
		// Words outlast the change their own press makes, before or after them, and give way to the next.
		for (const [name, floor] of [["Offer, then raise", 70], ["Raise, then offer", 80]] as const) {
			await page.press("button", name);
			await page.text(`${floor} kept`);
			await page.find("group", "Start");
			expect([await page.count(`Keep ${floor - 10}`), await page.count(`Keep ${floor}`)]).toEqual([0, 1]);
		}
		// Those being sent stay for their answer. A refusal then says why, but leaves nothing to start for values that have gone.
		await page.tab.evaluate(HOLD);
		await page.focus("button", "Start");
		await page.key("Space");
		await page.press("button", "Offer, then raise");
		await page.text("90 kept");
		expect([await page.count("Keep 80"), await page.count("Keep 90")]).toEqual([1, 0]);
		await page.tab.evaluate("refuse()");
		await page.text("The lane is gone");
		await page.gone("group", "Start");
		// Typing in the canvas is enough.
		await space("Offer");
		await page.tab.evaluate(HOLD);
		await space("Start");
		await page.focus("textbox", "Floor");
		await page.type("5");
		await page.wait("the value typed", async () => !await page.count("90 kept"));
		await page.find("group", "Start");
		await page.tab.evaluate("refuse()");
		await page.gone("group", "Start");
		await page.key("Escape");
		await suggest(page, ace(), id, "Raise it again", [{ path: ["floor"], now: 100 }], "it again");
		// Someone else's channel, that this person may not ask in until it says so.
		await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
			const dispatch = WebSocket.prototype.dispatchEvent;
			WebSocket.prototype.dispatchEvent = function (event) {
				if (event.type !== "message") return dispatch.call(this, event);
				const send = (data) => dispatch.call(this, new MessageEvent("message", { data }));
				const { id, event: { kind, chat } = {} } = JSON.parse(event.data);
				// The approvals of a channel are watched apart, and what is said to that watch goes unheard.
				if (kind === "metadata") window.__say = (event) => send(JSON.stringify({ id, event: { chat, ...event } }));
				return send(event.data.replaceAll('"owner":"owner"', '"owner":"ines"'));
			};
		})()` });
		await page.tab.send("Page.reload");
		await page.press("button", "Offer");
		const says = async (name: string, reason: string) => {
			await page.hover("button", "Changes");
			await page.hover("button", name);
			await page.find("tooltip", reason);
		};
		const say = (event: object) => page.tab.evaluate(`__say(${JSON.stringify(event)}), 1`);
		await says("Point", "Agent access is off");
		await says("Start", "Agent access is off");
		await say({ kind: "metadata", shared: true, name: "other", summary: "Work", revision: 1 });
		await says("Start", "Keep or put back the suggestion first");
		// The reason leaves what it asks for in reach.
		for (const name of ["Compare", "Put back", "Keep", "Cancel"]) {
			const { x, y } = await page.find("button", name);
			expect(await page.tab.evaluate(`document.elementFromPoint(${x}, ${y}).closest("button")?.textContent`)).toBe(name);
		}
		await page.find("button", "Point");
		const now = Date.now(), hash = "a".repeat(64);
		await say({ kind: "builds", messages: [], builds: [{ id: `9:${hash}`, chat: 9, plan: { id: "plan", hash, title: "Clean", call: "none" }, approved: { by: "owner", at: now }, state: { kind: "started" }, agents: [{ chat: 1, role: "implementer", started: at, state: "running", caption: "" }] }] });
		await says("Start", "An agent's chat is read-only");
		await page.gone("button", "Point");
		await page.hover("button", "Changes");
		await page.gone("tooltip", "An agent's chat is read-only");
		// Other words can move the suggestion's strip under a double-click.
		const [more, back] = [await page.find("button", "Offer more"), await page.find("button", "Put back")];
		const pressed = Date.now() / 1000;
		await click(page, more.x, more.y, pressed);
		await page.text("Clean up more");
		await click(page, back.x, back.y, pressed + 0.1);
		// A look at what was there keeps the words. Putting it back does not.
		const look = await page.find("button", "Compare");
		await page.moveTo(look.x, look.y);
		const hold = (type: string) => page.tab.send("Input.dispatchMouseEvent", { type, x: look.x, y: look.y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
		await hold("mousePressed");
		await page.text("90 kept");
		await hold("mouseReleased");
		await page.text("100 kept");
		// Words offered during one would name what it shows.
		await compare(page);
		await page.text("90 kept");
		await activate(page, "Clean", "Offer");
		await page.rest();
		await compare(page);
		await page.text("100 kept");
		await page.text("Clean up more");
		await page.find("group", "Start");
		await page.focus("button", "Put back");
		await page.key("Space");
		await page.gone("group", "Start");
	}));

	test("a canvas that stopped on a value draws again once it is undone, and an archived one offers no Undo and takes no change", use(async (page) => {
		await page.press("button", "Channel other");
		await page.rest();
		const id = await makeCanvas(page, ace(), `export default ({ React }) => function Limit({ state, change }) {
			if (state.floor > 55) throw new Error("Too high");
			return React.createElement("button", { onClick: () => change("Raised the floor by 5 GB", [{ path: ["floor"], now: state.floor + 5 }]) }, "Raise " + state.floor);
		}`, "Limit");
		await page.press("button", "Raise 50");
		await page.press("button", "Raise 55");
		await page.text("Too high");
		await page.press("button", "Undo");
		await page.press("button", "Raise 55");
		await page.text("Too high");
		await page.press("button", "Undo");
		await page.find("button", "Raise 55");
		await suggest(page, ace(), id, "Leave a note", [{ path: ["note"], now: "Full" }], "late");
		await page.find("group", "Suggestion");
		await compare(page);
		await page.wait("the comparison", () => comparing(page));
		await page.press("button", "Channel other", "right");
		await page.press("menuitem", "Archive channel");
		await page.text("Archived");
		await page.press("button", "Show archived channels");
		await page.press("button", "Archived channel other");
		await page.find("tab", "Limit");
		await page.wait("no Undo", () => page.tab.evaluate<boolean>(`document.querySelector("section[aria-label=Limit] button[aria-label=Undo]")?.disabled`));
		await page.find("button", "Raise 55");
		await page.gone("group", "Suggestion");
		// Even a brief draw above the limit would replace the marked button.
		await page.inside("Limit", `document.querySelector("button").dataset.same = "yes"`);
		await page.press("button", "Raise 55");
		await page.rest();
		await page.find("button", "Raise 55");
		expect(await page.inside<string>("Limit", `document.querySelector("button")?.dataset.same`)).toBe("yes");
		expect(await page.count("Too high")).toBe(0);
		// Its suggestion comes back with the channel, but not the look at what was there.
		await page.press("button", "Archived channel other", "right");
		await page.press("menuitem", "Unarchive channel");
		await page.find("group", "Suggestion");
		await page.rest();
		expect(await comparing(page)).toBe(false);
	}));

	test("a second canvas opens in front of the first, beside the chat", use(async (page) => {
		const shown = () => page.tab.evaluate<string[]>(`[...document.querySelectorAll("[role=tab][aria-selected=true]")].map((tab) => tab.textContent)`);
		await suggest(page, ace(), await makeCanvas(page, ace()), "Raise the floor", [{ path: ["floor"], now: 60 }], "a floor");
		await page.text("60 GB kept free");
		await compare(page);
		await page.text("50 GB kept free");
		await makeCanvas(page, ace(), undefined, "Cache");
		expect(await shown()).toEqual(["short", "Cache"]);
		await page.focuses("textbox", "Message");
		await page.press("button", "Open panel Floor");
		await page.focuses("tab", "Floor");
		expect(await shown()).toEqual(["short", "Floor"]);
		// A look at what was there ends as its tab is left.
		await page.text("60 GB kept free");
	}));

	test("a canvas that throws says so in its tab, and the chat goes on", use(async (page) => {
		await makeCanvas(page, ace(), `export default () => function Broken() { throw new Error("No floor"); }`, "Broken");
		await page.text("No floor");
		await makeCanvas(page, ace(), `export default ({ React }) => function Cache() {
			return React.createElement("button", { onClick: () => { throw new Error("No cache"); } }, "Empty cache");
		}`, "Cache");
		await page.press("button", "Empty cache");
		await page.text("No cache");
		ace().play([{ text: "Still here" }]);
		await page.press("textbox", "Message");
		await page.type("go");
		await page.press("button", "Send");
		await page.text("Still here");
	}));
}, [LIMITS]);
