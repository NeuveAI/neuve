// Why: a person makes a single choice by one Tab stop and the arrows, and only a browser decides
// which group an arrow moves in, whether Enter reaches the form around it, and whether the chosen
// option's mark moves the options beside it. Only a browser selects text, so what a person may need
// to take elsewhere is dragged over and copied here, and a secret looked for in the page. A question asked before an action must not be
// dismissed once that action runs, whatever is pressed. Only a browser lays text out, so what runs past the edge of a narrow
// phone, or is hidden under a bar that stays in view, is looked for here.
import { expect, test } from "bun:test";

import type { Page } from "./page";
import { describeAce } from "./setup";

/** Answers these requests in the page, in place of the host, and never those without an answer. `asked()` lists the requests kept from the host. */
const intercept = (page: Page, answers: Record<string, unknown>) =>
	page.tab.evaluate(`(() => {
		const answers = ${JSON.stringify(answers)}, send = WebSocket.prototype.send, kept = [];
		globalThis.asked = () => kept;
		WebSocket.prototype.send = function (data) {
			const { id, op: outer, request } = JSON.parse(data), op = request?.op ?? outer;
			if (!(op in answers)) return send.call(this, data);
			kept.push(op);
			if (answers[op] !== null) setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ok: true, value: answers[op] }) })));
		};
	})()`);
const asked = (page: Page) => page.tab.evaluate<string[]>("asked()");

/** Presses Enter as a keyboard does, with the character by which Chrome submits a form. */
const enter = async (page: Page) => {
	const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
	await page.tab.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...key });
	await page.tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
};

/** The group that holds the keyboard and its chosen option, or nothing where another control holds it. */
const held = (page: Page) =>
	page.tab.evaluate<string | undefined>(`(() => {
		const at = document.activeElement, group = at.closest("[role=radiogroup], fieldset");
		if (!group || !at.matches("[role=radio], [type=radio]")) return;
		const name = group.ariaLabel ?? document.getElementById(group.getAttribute("aria-labelledby"))?.textContent ?? group.querySelector("legend").textContent;
		return name + ": " + (at.matches(":checked, [aria-checked=true]") ? "" : "not chosen, ") + (at.value || at.textContent);
	})()`);
/** Moves the keyboard by Tab until a group holds it, and answers which. */
const tabToGroup = (page: Page) =>
	page.wait("a group with the keyboard", async () => {
		await page.key("Tab");
		return held(page);
	});

const openSettings = async (page: Page, section?: string) => {
	await page.press("button", "Open account menu");
	await page.press("menuitem", "Settings");
	await page.find("dialog", "Settings");
	if (section) await page.press("button", section);
};

describeAce("Ace's choices and questions", (use) => {
	test("an arrow changes the theme, whose chosen option is outlined without moving its neighbours", use(async (page) => {
		const options = () => page.tab.evaluate<{ chosen: string; boxes: string; dark: boolean }>(`(() => {
			const all = [...document.querySelector('[role=radiogroup][aria-labelledby=theme-label]').querySelectorAll("[role=radio]")];
			return {
				chosen: all.filter((option) => option.ariaChecked === "true").map(({ textContent }) => textContent).join(),
				boxes: all.map((option) => { const { x, y, width, height } = option.getBoundingClientRect(); return [x, y, width, height].join(); }).join(" "),
				dark: document.documentElement.classList.contains("dark"),
			};
		})()`);
		/** The options that draw a line inside themselves. */
		const ringed = () => page.tab.evaluate<string>(`[...document.querySelectorAll('[role=radiogroup][aria-labelledby=theme-label] [role=radio]')].filter((option) => /0px 0px 0px 1px inset/.test(getComputedStyle(option).boxShadow)).map(({ textContent }) => textContent).join()`);
		/** The options that draw an outline where the system replaces every colour, as with high contrast. */
		const outlined = () => page.tab.evaluate<string>(`[...document.querySelectorAll('[role=radiogroup][aria-labelledby=theme-label] [role=radio]')].filter((option) => getComputedStyle(option).outlineStyle !== "none").map(({ textContent }) => textContent).join()`);
		await openSettings(page);
		await page.press("radio", "Light");
		await page.rest();
		const light = await options();
		expect(light).toMatchObject({ chosen: "Light", dark: false });
		expect(await ringed()).toBe("Light");
		await page.key("ArrowRight");
		await page.rest();
		expect(await held(page)).toBe("Theme: Dark");
		expect(await options()).toEqual({ ...light, chosen: "Dark", dark: true });
		expect(await ringed()).toBe("Dark");
		await page.key("Tab");
		expect(await held(page)).toBeUndefined();
		await page.tab.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
		expect(await outlined()).toBe("Dark");
		await page.motion("no-preference");
		await page.press("radio", "System");
		await page.rest();
	}));

	test("in the form for a server each group is one Tab stop with arrows of its own, Enter saves nothing, and neither changes while the server is tested", use(async (page) => {
		await intercept(page, { "routing-endpoint": null });
		await openSettings(page, "Usage & routing");
		await page.press("radio", "Servers");
		await page.press("button", "Connect a server");
		for (const [name, value] of [["Base URL", "http://127.0.0.1:9/v1"], ["Model", "made-up"], ["Context window", "65536"], ["Output cap", "8192"]] as const) {
			await page.press("textbox", name);
			await page.type(value);
		}
		await page.press("textbox", "Base URL");
		expect(await tabToGroup(page)).toBe("Inference runs: Remote or gateway");
		await page.key("ArrowRight");
		expect(await held(page)).toBe("Inference runs: This machine");
		await enter(page);
		await page.key("Tab");
		const auth = await held(page);
		expect(auth).toStartWith("Authentication: ");
		await enter(page);
		await page.rest();
		expect(await asked(page)).toEqual([]);
		await page.press("button", "Test and save");
		await page.find("button", "Testing…");
		// A field that can't be changed keeps its text as easy to read.
		expect(await page.tab.evaluate<string[]>(`[...document.querySelectorAll("[role=dialog] input[id]:disabled")].filter((field) => field.checkVisibility()).map((field) => getComputedStyle(field).opacity)`)).toEqual(["1", "1", "1", "1", "1"]);
		await page.press("radio", "This machine");
		await page.key("ArrowLeft");
		await page.rest();
		expect(await held(page)).toStartWith("Inference runs: ");
		expect(await page.tab.evaluate<string>(`document.activeElement.closest("[role=radiogroup]").querySelector("[aria-checked=true]").textContent`)).toBe("This machine");
		expect(await asked(page)).toEqual(["routing-endpoint"]);
	}));

	test("Enter on Welcome's provider saves no key", use(async (page) => {
		// A person new to Ace has no project and no channel yet.
		await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
			const listen = WebSocket.prototype.addEventListener;
			WebSocket.prototype.addEventListener = function (type, listener, options) {
				listen.call(this, type, type !== "message" ? listener : (event) => {
					// The tests' own listener takes what the host sent and passes it on.
					if (event.isTrusted) return listener(event);
					const message = JSON.parse(event.data);
					if (message.projects) message.projects = [];
					if (message.channels) message.channels = [];
					if (message.value?.[0]?.project) message.value = [];
					listener({ data: JSON.stringify(message) });
				}, options);
			};
		})()` });
		await page.tab.send("Page.reload");
		await page.find("dialog", "Welcome to Neuve");
		await intercept(page, { "key-set": null });
		await page.press("textbox", "Anthropic API key");
		await page.type("made-up");
		await page.press("radio", "Anthropic");
		await page.key("ArrowRight");
		expect(await held(page)).toBe("Provider: OpenAI");
		await enter(page);
		await page.rest();
		expect(await asked(page)).toEqual([]);
		await page.press("textbox", "OpenAI API key");
		await enter(page);
		await page.find("button", "Checking…");
		expect(await asked(page)).toEqual(["key-set"]);
	}));

	test("Team setup's cards are one Tab stop that arrows move in, and choosing a provider chooses the hosted directory", use(async (page) => {
		await page.tab.evaluate(`dispatchEvent(new Event("ace:team-setup"))`);
		await page.press("button", "Continue");
		await page.find("radio", "Cloudflare");
		const directory = "Where should your team's channels be listed?";
		const focusCards = () => page.tab.evaluate(`document.querySelector("fieldset [type=radio]:checked").focus()`);
		await focusCards();
		expect(await held(page)).toBe(`${directory}: hosted`);
		await page.key("ArrowDown");
		expect(await held(page)).toBe(`${directory}: peers`);
		const chosen = () => page.tab.evaluate<string>(`[...document.querySelectorAll("[role=dialog] [role=radio][aria-checked=true]")].map(({ textContent }) => textContent).join()`);
		expect(await chosen()).toBe("");
		await page.press("radio", "Fly.io");
		await page.rest();
		expect(await chosen()).toBe("Fly.io");
		await focusCards();
		expect(await held(page)).toBe(`${directory}: hosted`);
	}));

	test("a value is selected by a drag, and left selected where the browser won't copy it", use(async (page) => {
		const web = "https://studio.example.test/ace";
		await intercept(page, {
			diagnostics: { tools: [], web, tailscale: { state: "running", name: "studio" }, directory: { url: "https://directory.example.test", secret: { source: "missing" }, services: {}, serving: false, shares: [] }, shell: { state: "adopted" } },
		});
		await openSettings(page, "Host");
		await page.find("button", "Copy address");
		await page.rest();
		const { x, y, right } = await page.tab.evaluate<{ x: number; y: number; right: number }>(`(() => {
			const text = document.createRange();
			text.selectNodeContents([...document.querySelectorAll("[data-slot=value]")].find(({ textContent }) => textContent === ${JSON.stringify(web)}));
			text.startContainer.parentElement.scrollIntoView({ block: "center" });
			const { x, y, right, height } = text.getBoundingClientRect();
			return { x, y: y + height / 2, right };
		})()`);
		expect(await page.select({ x: x + 1, y }, { x: right - 1, y })).toBe(web);
		await page.tab.evaluate(`getSelection().empty(), navigator.clipboard.writeText = async (text) => { globalThis.copied = text }`);
		await page.press("button", "Copy address");
		await page.wait("the address copied", () => page.tab.evaluate<boolean>(`globalThis.copied === ${JSON.stringify(web)}`));
		expect(await page.tab.evaluate<string>("String(getSelection())")).toBe("");
		await page.tab.evaluate(`navigator.clipboard.writeText = () => Promise.reject(new DOMException("", "NotAllowedError"))`);
		await page.press("button", "Copy address");
		await page.text("Your browser didn't allow copying. Copy the selected link yourself.");
		expect(await page.tab.evaluate<string>("String(getSelection())")).toBe(web);
	}));

	test("a team's secret never reaches the page, and nothing is selected where the browser won't copy it", use(async (page) => {
		await intercept(page, { "team-invite": { url: "https://directory.example.test", secret: "made-up-secret" } });
		await page.tab.evaluate(`navigator.clipboard.writeText = (text) => ((globalThis.tried ??= []).push(text), Promise.reject(new DOMException("", "NotAllowedError")))`);
		await page.tab.evaluate(`dispatchEvent(new Event("ace:team-invite"))`);
		await page.press("button", "Copy the URL and secret separately");
		await page.press("button", "Copy invite link");
		await page.press("button", "Copy team secret");
		await page.wait("both refusals", async () => (await page.count("Your browser didn't allow copying.")) === 2);
		expect(await page.tab.evaluate<boolean>("getSelection().isCollapsed")).toBe(true);
		const [link, secret] = await page.tab.evaluate<string[]>("tried");
		expect(link).toContain("made-up-secret");
		expect(secret).toBe("made-up-secret");
		expect(await page.tab.evaluate<boolean>('document.documentElement.outerHTML.includes("made-up-secret")')).toBe(false);
	}));

	test("a question closes by a press outside, but not while what it asked about runs", use(async (page) => {
		await page.press("button", "Channel other", "right");
		await page.press("menuitem", "Archive channel");
		await page.press("button", "Show archived channels");
		await page.find("button", "Archived channel other");
		await intercept(page, { delete: null });
		const ask = async () => {
			await page.rest();
			await page.press("button", "Archived channel other", "right");
			await page.press("menuitem", "Delete channel");
			await page.find("dialog", "Delete #other?");
			await page.rest();
		};
		await ask();
		await page.pressAt(5, 5);
		await page.gone("dialog", "Delete #other?");
		await ask();
		await page.press("button", "Delete channel");
		await page.find("button", "Deleting…");
		await page.pressAt(5, 5);
		await page.key("Escape");
		await page.rest();
		expect(await page.all("dialog", "Delete #other?")).toHaveLength(1);
		expect(await asked(page)).toEqual(["delete"]);
		await page.tab.send("Page.reload");
		await page.wait("the page after its reload", () => page.tab.evaluate<boolean>("!('asked' in globalThis)"));
		// The team directory's card comes late and moves the channels.
		await page.find("button", "Create directory");
		await page.press("button", "Show archived channels");
		await page.find("button", "Archived channel other");
		await page.rest();
		await page.press("button", "Archived channel other", "right");
		await page.press("menuitem", "Unarchive channel");
		await page.find("button", "Channel other");
	}));

	test("every section of Settings fits a narrow phone with large text", use(async (page) => {
		await page.touch();
		await page.size(800, 320);
		await openSettings(page);
		await page.tab.evaluate(`document.documentElement.style.setProperty("--font-size", "20px")`);
		/** What in the dialog holds more than its width shows, apart from text cut on purpose and fields, which scroll their own text. */
		const wide = () => page.tab.evaluate<string[]>(`[...document.querySelectorAll("[role=dialog], [role=dialog] *")].filter((each) => {
			const { overflowX, textOverflow, display } = getComputedStyle(each);
			return each.checkVisibility() && each.scrollWidth > each.clientWidth + 1 && display !== "inline" && overflowX !== "visible" && textOverflow !== "ellipsis" && !each.matches("input, select, textarea, .sr-only");
		}).map((each) => (each.className || each.tagName) + " holds " + each.scrollWidth + " in " + each.clientWidth)`);
		const sections = await page.tab.evaluate<string[]>(`[...document.querySelectorAll("nav[aria-label='Settings sections'] button")].map(({ textContent }) => textContent)`);
		expect(sections).toHaveLength(8);
		for (const section of sections) {
			await page.press("button", section);
			const tabs = section === "Usage & routing" ? ["Usage", "Limits", "Routing", "Servers"] : [undefined];
			for (const tab of tabs) {
				if (tab) await page.press("radio", tab);
				await page.rest();
				expect({ section, tab, wide: await wide() }).toEqual({ section, tab, wide: [] });
			}
		}
		// Ace remembers what a narrow window put away.
		await page.tab.evaluate("localStorage.clear()");
	}));

	test("a long title leaves Close its room on a narrow phone with large text", use(async (page) => {
		await page.touch();
		await page.size(800, 320);
		await page.tab.evaluate(`document.documentElement.style.setProperty("--font-size", "20px"), dispatchEvent(new Event("ace:create-directory"))`);
		await page.find("dialog", "Create your team's directory");
		await page.rest();
		const close = await page.find("button", "Close");
		expect(await page.tab.evaluate<number>(`(() => {
			const text = document.createRange();
			text.selectNodeContents(document.querySelector("[role=dialog] h2"));
			return text.getBoundingClientRect().right;
		})()`)).toBeLessThanOrEqual(close.x - 22);
		await page.tab.evaluate("localStorage.clear()");
	}));

	test("Permissions keeps Cancel and Save in view on a phone, and the line being written above them", use(async (page) => {
		await page.touch();
		await page.size(640, 320);
		await page.press("button", "Permissions: Default");
		await page.find("dialog", "Permissions");
		await page.rest();
		for (const name of ["Cancel", "Save"]) {
			const { x, y } = await page.find("button", name);
			expect(await page.tab.evaluate<boolean>(`!!document.elementFromPoint(${x}, ${y})?.closest("[data-slot=dialog-footer]")`)).toBe(true);
		}
		await page.press("textbox", "Allow");
		await page.tab.send("Input.insertText", { text: "\nbun run made-up *".repeat(5) });
		await page.rest();
		const { line, bar } = await page.tab.evaluate<{ line: number; bar: number }>(`(() => {
			const field = document.activeElement, { paddingTop, lineHeight } = getComputedStyle(field);
			return {
				line: field.getBoundingClientRect().top + parseFloat(paddingTop) + parseFloat(lineHeight) * field.value.slice(0, field.selectionStart).split("\\n").length,
				bar: document.querySelector("[role=dialog] [data-slot=dialog-footer]").getBoundingClientRect().top,
			};
		})()`);
		expect(line).toBeLessThanOrEqual(bar);
		await page.tab.evaluate("localStorage.clear()");
	}));
});
