// Why: a terminal's code is not in the page until a terminal tab opens, so the person can act before
// it arrives and it can fail to arrive. Who gets the keys then, and what is left of the page, is
// settled between Ace, the terminal library, the bundler and the browser. The size of the start is
// held in counts.test.ts.
import { expect, test } from "bun:test";

import { makeCanvas } from "./canvas";
import type { Page } from "./page";
import { describeAce } from "./setup";

/** Where the page asks for the terminal's script and styles. */
const CODE = "*/assets/terminal-*";

/** Keeps the terminal's code from the page until it is let through. */
const hold = async (page: Page) => {
	const held: unknown[] = [];
	page.tab.on("Fetch.requestPaused", ({ requestId }) => held.push(requestId));
	await page.tab.send("Fetch.enable", { patterns: [{ urlPattern: CODE }] });
	return async () => {
		await page.wait("a request for the terminal's code", async () => held.length > 0);
		for (const requestId of held) await page.tab.send("Fetch.continueRequest", { requestId });
		await page.tab.send("Fetch.disable");
	};
};

/** Makes the host answer for the terminal's code as it does for a file an update removed, until undone. */
const remove = async (page: Page) => {
	const url = await page.tab.evaluate<string>(`new URL("/assets/removed.js", location.origin).href`);
	page.tab.on("Fetch.requestPaused", ({ requestId }) => void page.tab.send("Fetch.continueRequest", { requestId, url }));
	await page.tab.send("Fetch.enable", { patterns: [{ urlPattern: CODE }] });
	return () => page.tab.send("Fetch.disable");
};

const openTerminal = async (page: Page) => {
	await page.press("button", "New tab");
	await page.press("menuitem", "Terminal");
};

/** Waits until the terminal in front has the keyboard and its shell has started. */
const ready = (page: Page) =>
	page.wait("a terminal with the keyboard and a shell", () =>
		page.tab.evaluate<boolean>(`!!document.activeElement.closest(".xterm")?.querySelector(".xterm-rows").textContent.trim()`));

/** Types a command and waits for what only running it prints. */
const run = async (page: Page, command: string, printed: string) => {
	await page.type(command);
	await page.key("Enter");
	await page.wait(`"${printed}" from the shell`, () =>
		page.tab.evaluate<boolean>(`document.activeElement.closest(".xterm").querySelector(".xterm-rows").textContent.includes("${printed}")`));
};

const written = (page: Page) => page.tab.evaluate<string>(`document.querySelector("[contenteditable]").textContent`);

/** Ends the shells, so the next test's page does not open a tab for each. */
const closeTerminals = async (page: Page, ...names: string[]) => {
	for (const name of names) {
		await page.press("button", `Close ${name}`);
		await page.gone("tab", name);
	}
};

describeAce("A terminal's code, loaded with the first terminal tab", (use, ace) => {
	test("terminals opened before it arrives both draw, and the one in front takes the keyboard", use(async (page) => {
		const arrive = await hold(page);
		await openTerminal(page);
		await page.type("lost");
		await openTerminal(page);
		await arrive();
		await ready(page);
		await run(page, "echo second-$((40+2))", "second-42");
		await page.press("tab", "Terminal 1");
		await ready(page);
		await run(page, "echo first-$((40+2))", "first-42");
		await closeTerminals(page, "Terminal 2", "Terminal");
	}));

	// The terminal takes the keyboard when it is drawn, and here that is after the person moved on.
	test("arriving while a message is being written beside it, it leaves the keyboard there", use(async (page) => {
		const arrive = await hold(page);
		await page.press("button", "Split right");
		await page.press("button", "Terminal");
		await page.press("textbox", "Message");
		await page.type("to the ");
		await arrive();
		await page.find("textbox", "Terminal input");
		await page.rest();
		await page.type("agent");
		expect(await written(page)).toEndWith("to the agent");
		await closeTerminals(page, "Terminal");
	}));

	// While a frame has the keyboard, the page sees only the frame, not the text box in it.
	test("arriving while the person types in a canvas beside it, it leaves the keyboard there", use(async (page) => {
		await page.press("button", "Channel other");
		await page.rest();
		await makeCanvas(page, ace(), `export default ({ React }) => function Pad() { return React.createElement("input", { "aria-label": "Pad" }); }`, "Pad");
		const arrive = await hold(page);
		await page.press("tab", "other");
		await openTerminal(page);
		await page.press("textbox", "Pad");
		await page.type("in the ");
		await arrive();
		await page.find("textbox", "Terminal input");
		await page.rest();
		await page.type("canvas");
		expect(await page.inside<string>("Pad", `document.querySelector("input").value`)).toBe("in the canvas");
		await closeTerminals(page, "Terminal");
	}));

	test("missing after an update, it costs only the terminal tabs, and Reload brings them and the message back", use(async (page) => {
		await page.press("textbox", "Message");
		await page.type("keep this");
		const restore = await remove(page);
		await openTerminal(page);
		await page.find("button", "Reload");
		await openTerminal(page);
		await page.find("button", "Reload");
		expect(await page.tab.evaluate<string>(`document.querySelector("[role=tabpanel]:not([inert])").textContent`)).toBe("Terminal couldn't load. Reload");
		await page.touch();
		expect(await page.missed("[role=tabpanel]:not([inert])")).toEqual([]);
		await page.press("tab", "short");
		await page.press("textbox", "Message");
		await page.key("End");
		await page.type(" too");
		await restore();
		await page.press("tab", "Terminal 2");
		await page.press("button", "Reload");
		await ready(page);
		await run(page, "echo back-$((40+2))", "back-42");
		expect(await written(page)).toEndWith("keep this too");
		await closeTerminals(page, "Terminal 2", "Terminal");
	}));

	// The terminal waits for the font before it takes the page's list of them, and a font can fail to arrive.
	test("without the page's font it takes the next in the list, and the page has no uncaught error", use(async (page) => {
		page.tab.on("Fetch.requestPaused", ({ requestId }) => void page.tab.send("Fetch.failRequest", { requestId, errorReason: "Failed" }));
		await page.tab.send("Fetch.enable", { patterns: [{ urlPattern: "*.woff2*" }] });
		await page.tab.send("Page.reload", { ignoreCache: true });
		await page.find("button", "New tab");
		await page.tab.evaluate(`window.uncaught = []; addEventListener("unhandledrejection", ({ reason }) => uncaught.push(String(reason)))`);
		await openTerminal(page);
		await ready(page);
		await page.rest();
		expect(await page.tab.evaluate(`(() => {
			const rows = document.activeElement.closest(".xterm").querySelector(".xterm-rows"), fonts = (each) => getComputedStyle(each).fontFamily;
			return { uncaught, listed: fonts(rows) === fonts(rows.closest(".font-mono")) };
		})()`)).toEqual({ uncaught: [], listed: true });
		await page.tab.send("Fetch.disable");
		await closeTerminals(page, "Terminal");
	}));

	// The dialog gives the keyboard back to the shell, which would run the last line, and what is typed after it.
	test("Enter held on Paste pastes, and is not pressed in the shell too", use(async (page) => {
		await openTerminal(page);
		await ready(page);
		// While a command reads, the shell asks for no bracketed paste, so several lines ask first.
		await page.type("cat");
		await page.key("Enter");
		await page.rest();
		await page.tab.evaluate(`(() => {
			const clipboardData = new DataTransfer();
			clipboardData.setData("text/plain", "first\\nlast");
			document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
		})()`);
		await page.wait("Paste", () => page.tab.evaluate<boolean>(`(() => { const found = [...document.querySelectorAll("[role=dialog] button")].find((each) => each.textContent === "Paste"); found?.focus(); return !!found; })()`));
		await page.hold("Enter", 0, 500);
		await page.focuses("textbox", "Terminal input");
		await page.rest();
		const rows = () => page.tab.evaluate<string>(`[...document.querySelectorAll(".xterm-rows > *")].map((each) => each.textContent.trim()).join("\\n").trim()`);
		expect((await rows()).split("last")).toHaveLength(2);
		// A key pressed in the shell repeats there as ever, whatever else is pressed meanwhile.
		const key = (type: string, more: object) => page.tab.send("Input.dispatchKeyEvent", { type, ...more });
		const x = { code: "KeyX", key: "x", text: "x", windowsVirtualKeyCode: 88 }, shift = { code: "ShiftLeft", key: "Shift", windowsVirtualKeyCode: 16 };
		await key("keyDown", x);
		await key("rawKeyDown", shift);
		await key("keyDown", { ...x, autoRepeat: true });
		await key("keyUp", shift);
		await key("keyDown", { ...x, autoRepeat: true });
		await key("keyUp", x);
		await page.wait("each x", async () => (await rows()).endsWith("xxx"));
		await page.hold("Enter", 0, 500);
		await page.wait("the shell to have the last line", async () => (await rows()).split("last").length === 3);
		await closeTerminals(page, "Terminal");
	}));

	// Whoever can't see the terminal's corner hears it, and an error is not told by its color alone.
	test("what became of the shell is a status, whole however narrow the tab, and an exited one restarts by a tap and a key", use(async (page) => {
		const status = () => page.tab.evaluate<{ says: string; red: boolean; cut: boolean } | undefined>(`(() => {
			const [at] = [...document.querySelectorAll("[role=tabpanel]:not([inert]) [role=status]")], says = at?.firstElementChild;
			if (!says) return;
			const { left, right } = says.getBoundingClientRect();
			return { says: at.textContent, red: getComputedStyle(says).color !== getComputedStyle(says.closest("[role=tabpanel] > *")).color, cut: says.scrollWidth > says.clientWidth || left < 0 || right > innerWidth };
		})()`);
		const says = (words: string, red: boolean) =>
			page.wait(words, async () => (await status())?.says === words).then(async () => expect(await status()).toEqual({ says: words, red, cut: false }));
		const REFUSED = "The shell /made/up/fish could not be started: no such file or directory";
		await page.tab.evaluate(`(() => {
			const { send } = WebSocket.prototype;
			window.__refuse = ${JSON.stringify(REFUSED)};
			WebSocket.prototype.send = function (data) {
				const { id, op } = JSON.parse(data);
				if (op !== "terminal" || !window.__refuse) return send.call(this, data);
				setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ok: false, error: window.__refuse }) })));
			};
		})()`);
		await openTerminal(page);
		await page.size(700, 320);
		await says(REFUSED, true);
		await page.size(700, 1280);
		await page.tab.evaluate("window.__refuse = undefined");
		await openTerminal(page);
		await ready(page);
		await page.type("exit 3");
		await page.key("Enter");
		await says("Exited with code 3. Press any key to restart.", false);
		await page.touch();
		await page.tap(await page.find("textbox", "Terminal input"));
		await page.type("a");
		await page.wait("another shell", async () => !await status());
		await run(page, "echo again-$((40+2))", "again-42");
		await closeTerminals(page, "Terminal 2", "Terminal");
	}));
});
