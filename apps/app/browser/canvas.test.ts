// Why: a canvas runs a module its agent wrote, in a sandboxed frame with a React of its own, and
// shows one window's changes and pointer in another. The frame's isolation, real pointers and a
// crash that stays in its tab exist only in a browser.
import { expect, test } from "bun:test";

import { makeCanvas } from "./canvas";
import { describeAce } from "./setup";

describeAce("A live canvas", (use, ace) => {
	test("a title too long for its tab draws no scrollbar, and offers the menu of tabs again after a reload", use(async (page) => {
		const title = "Memory floor under a build burst with twelve builds";
		await page.press("button", "Channel other");
		await page.rest();
		await makeCanvas(page, ace(), undefined, title);
		// The strip shares its bar with the computer's name, so the window is sized to leave it less than a full tab.
		const room = await page.tab.evaluate<number>(`[...document.querySelectorAll("[data-layout-tabs]")].at(-1).clientWidth`);
		await page.size(800, 1280 - 2 * (room - 130));
		await page.find("button", "All 1 tabs");
		await page.tab.send("Page.reload");
		await page.find("tab", title);
		await page.find("button", "All 1 tabs");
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

	test("a canvas that stopped on a value draws again once it is undone, and an archived one offers no Undo and takes no change", use(async (page) => {
		await page.press("button", "Channel other");
		await page.rest();
		await makeCanvas(page, ace(), `export default ({ React }) => function Limit({ state, change }) {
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
		await page.press("button", "Channel other", "right");
		await page.press("menuitem", "Archive channel");
		await page.text("Archived");
		await page.press("button", "Show archived channels");
		await page.press("button", "Archived channel other");
		await page.find("tab", "Limit");
		await page.wait("no Undo", () => page.tab.evaluate<boolean>(`document.querySelector("button[aria-label=Undo]")?.disabled`));
		await page.find("button", "Raise 55");
		// Even a brief draw above the limit would replace the marked button.
		await page.inside("Limit", `document.querySelector("button").dataset.same = "yes"`);
		await page.press("button", "Raise 55");
		await page.rest();
		await page.find("button", "Raise 55");
		expect(await page.inside<string>("Limit", `document.querySelector("button")?.dataset.same`)).toBe("yes");
		expect(await page.count("Too high")).toBe(0);
	}));

	test("a second canvas opens in front of the first, beside the chat", use(async (page) => {
		const shown = () => page.tab.evaluate<string[]>(`[...document.querySelectorAll("[role=tab][aria-selected=true]")].map((tab) => tab.textContent)`);
		await makeCanvas(page, ace());
		await makeCanvas(page, ace(), undefined, "Cache");
		expect(await shown()).toEqual(["short", "Cache"]);
		await page.focuses("textbox", "Message");
		await page.press("button", "Open Floor");
		await page.focuses("tab", "Floor");
		expect(await shown()).toEqual(["short", "Floor"]);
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
});
