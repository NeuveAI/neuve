// Why: a person makes a single choice by one Tab stop and the arrows, and only a browser decides
// which group an arrow moves in, whether Enter reaches the form around it, and whether the chosen
// option's mark moves the options beside it. Only a browser selects text, so what a person may need
// to take elsewhere is dragged over and copied here, and a secret looked for in the page. A question asked before an action must not be
// dismissed once that action runs, whatever is pressed. Only a browser lays text out, so what runs past the edge of a narrow
// phone, or is hidden under a bar that stays in view, is looked for here.
import { expect, test } from "bun:test";

import type { Page } from "./page";
import { describeAce } from "./setup";

/** What answers these requests in the page, in place of the host, and never those without an answer. `asked()` lists the requests kept from the host, and `refuse(error)` answers the last one left waiting by `null`. */
const answering = (answers: Record<string, unknown>) =>
	`(() => {
		const answers = ${JSON.stringify(answers)}, send = WebSocket.prototype.send, kept = [];
		globalThis.asked = () => kept;
		WebSocket.prototype.send = function (data) {
			const { id, op: outer, request } = JSON.parse(data), op = request?.op ?? outer;
			if (!(op in answers)) return send.call(this, data);
			kept.push(op);
			const answer = (reply) => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ...reply }) }));
			if (answers[op] === null) globalThis.refuse = (error) => void answer({ ok: false, error });
			else setTimeout(() => answer({ ok: true, value: answers[op] }));
		};
	})()`;
const intercept = (page: Page, answers: Record<string, unknown>) => page.tab.evaluate(answering(answers));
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

/** Presses a section's name, which a narrow window's row of them may have scrolled out of view. */
const choose = async (page: Page, section: string) => {
	await page.tab.evaluate(`[...document.querySelectorAll("nav[aria-label='Settings sections'] button")].find(({ textContent }) => textContent === ${JSON.stringify(section)}).scrollIntoView({ inline: "nearest" })`);
	await page.press("button", section);
	await page.rest();
};

const openSettings = async (page: Page, section?: string) => {
	await page.press("button", "Open account menu");
	await page.press("menuitem", "Settings");
	await page.find("main", "Settings");
	if (section) await choose(page, section);
};

/** Runs a case in a narrow window, then clears what Ace kept of it, such as a closed sidebar, also when the case fails. */
const narrow = (body: (page: Page) => Promise<void>) => async (page: Page) => {
	try {
		await body(page);
	} finally {
		await page.tab.evaluate("localStorage.clear()");
	}
};

/** What holds the screen in front: a dialog, or Settings where none is open. */
const FRONT = ":is([role=dialog], body:not(:has([role=dialog])) main[aria-label=Settings])";

/** What in it holds more than its width shows, apart from text cut on purpose, and fields and the list of sections, which scroll. */
const wide = (page: Page) =>
	page.tab.evaluate<string[]>(`[...document.querySelectorAll("${FRONT}, ${FRONT} *")].filter((each) => {
		const { overflowX, textOverflow, display } = getComputedStyle(each);
		return each.checkVisibility() && each.scrollWidth > each.clientWidth + 1 && display !== "inline" && overflowX !== "visible" && textOverflow !== "ellipsis" && !each.matches("input, select, textarea, .sr-only");
	}).filter((each) => !each.matches("nav[aria-label='Settings sections'], nav[aria-label='Settings sections'] *")).map((each) => (each.className || each.tagName) + " holds " + each.scrollWidth + " in " + each.clientWidth)`);

const sectionNames = (page: Page) => page.tab.evaluate<string[]>(`[...document.querySelectorAll("nav[aria-label='Settings sections'] button")].map(({ textContent }) => textContent)`);
const largeText = (page: Page) => page.tab.evaluate(`document.documentElement.style.setProperty("--font-size", "20px")`);

/** One server, and one rule that sends work to it. */
const served = { provider: "endpoint:studio:0a1b2c3d4e5f60718293", modelId: "llama" };
const ROUTING = {
	config: {
		version: 1,
		endpoints: [{ id: "studio", baseUrl: "http://127.0.0.1:9/v1", modelId: "llama", location: "local", auth: "none", contextWindow: 32768, maxOutputTokens: 4096, verified: { at: "2026-12-01T10:00:00Z", tools: true, usage: true, structured: true, modelId: "llama", reasoningEffort: "none" } }],
		policy: { enabled: true, localOnly: false, automatic: [served], reviews: true, rules: [{ name: "Local recaps", purpose: "recap", prefer: [served], fallback: "hold" }] },
	},
	models: [{ ...served, name: "studio · llama", local: true, available: true, review: false }],
	managed: false,
	warnings: [],
	version: "v1",
};

/** Thirty days of use, of five models each. */
const usage = () => Array.from({ length: 150 }, (_, at) => {
	const model = { provider: "claude-code", modelId: `made-up-${at % 5}` };
	return { at: new Date(Date.now() - Math.floor(at / 5) * 86_400_000).toISOString(), calls: 1, workspace: "made-up", work: "chat", label: "made-up", model, input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, costUsd: null, pricing: "unknown", decision: { model, reason: "Made up.", task: { purpose: "chat", complexity: "unknown" }, source: "default", excluded: [], policyVersion: "v1" } };
});

describeAce("Ace's choices and questions", (use) => {
	test("an arrow changes the theme, whose chosen option stands out without moving its neighbours", use(async (page) => {
		const options = () => page.tab.evaluate<{ chosen: string; boxes: string; dark: boolean }>(`(() => {
			const all = [...document.querySelector('[role=radiogroup][aria-labelledby=theme-label]').querySelectorAll("[role=radio]")];
			return {
				chosen: all.filter((option) => option.ariaChecked === "true").map(({ textContent }) => textContent).join(),
				boxes: all.map((option) => { const { x, y, width, height } = option.getBoundingClientRect(); return [x, y, width, height].join(); }).join(" "),
				dark: document.documentElement.classList.contains("dark"),
			};
		})()`);
		/** The options raised off the ground the rest stand on. */
		const raised = () => page.tab.evaluate<string>(`[...document.querySelectorAll('[role=radiogroup][aria-labelledby=theme-label] [role=radio]')].filter((option) => getComputedStyle(option).backgroundColor !== "rgba(0, 0, 0, 0)").map(({ textContent }) => textContent).join()`);
		/** The options that draw an outline where the system replaces every colour, as with high contrast. */
		const outlined = () => page.tab.evaluate<string>(`[...document.querySelectorAll('[role=radiogroup][aria-labelledby=theme-label] [role=radio]')].filter((option) => getComputedStyle(option).outlineStyle !== "none").map(({ textContent }) => textContent).join()`);
		await openSettings(page);
		await page.press("radio", "Light");
		await page.rest();
		const light = await options();
		expect(light).toMatchObject({ chosen: "Light", dark: false });
		expect(await raised()).toBe("Light");
		await page.key("ArrowRight");
		await page.rest();
		expect(await held(page)).toBe("Theme: Dark");
		expect(await options()).toEqual({ ...light, chosen: "Dark", dark: true });
		expect(await raised()).toBe("Dark");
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
		expect(await page.tab.evaluate<string[]>(`[...document.querySelectorAll("${FRONT} input[id]:disabled")].filter((field) => field.checkVisibility()).map((field) => getComputedStyle(field).opacity)`)).toEqual(["1", "1", "1", "1", "1"]);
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
		const directory = "Where should your team’s channels be listed?";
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
		// Where the system replaces every colour, as with high contrast, each provider has an outline, so the chosen one needs a ground the dialog doesn't have.
		await page.tab.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
		await page.rest();
		const [dialog, fly] = await page.tab.evaluate<string[]>(`["[role=dialog]", "[role=dialog] [role=radio][aria-checked=true]"].map((each) => getComputedStyle(document.querySelector(each)).backgroundColor)`);
		expect(fly).not.toBe(dialog);
		expect(await page.tab.evaluate<boolean>(`[...document.querySelectorAll("fieldset label > [type=radio]")].every((radio) => radio.getBoundingClientRect().right <= radio.nextElementSibling.getBoundingClientRect().left)`)).toBe(true);
		await page.motion("no-preference");
		await focusCards();
		expect(await held(page)).toBe(`${directory}: hosted`);
	}));

	test("a value is selected by a drag, and left selected where the browser won't copy it", use(async (page) => {
		const web = "https://studio.example.test/ace";
		await intercept(page, {
			diagnostics: { tools: [], web, tailscale: { state: "running", name: "studio" }, directory: { url: "https://directory.example.test", secret: { source: "missing" }, services: {}, serving: false, shares: [] }, shell: { state: "adopted" } },
		});
		await openSettings(page, "Host");
		await page.hover("button", "Copy address");
		await page.find("tooltip", "Copy address");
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
		await page.text("Your browser didn’t allow copying. Copy the selected link yourself.");
		expect(await page.tab.evaluate<string>("String(getSelection())")).toBe(web);
	}));

	test("a team's secret never reaches the page, and nothing is selected where the browser won't copy it", use(async (page) => {
		await intercept(page, { "team-invite": { url: "https://directory.example.test", secret: "made-up-secret" } });
		await page.tab.evaluate(`navigator.clipboard.writeText = (text) => ((globalThis.tried ??= []).push(text), Promise.reject(new DOMException("", "NotAllowedError")))`);
		await page.tab.evaluate(`dispatchEvent(new Event("ace:team-invite"))`);
		await page.press("button", "Copy the URL and secret separately");
		await page.press("button", "Copy invite link");
		await page.press("button", "Copy team secret");
		await page.wait("both refusals", async () => (await page.count("Your browser didn’t allow copying.")) === 2);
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

	test("the keyboard returns from Share project's question to what asked it, and then to what opened Share project", use(narrow(async (page) => {
		const name = "made-up-name-as-long-as-github-lets-be";
		await page.tab.send("Page.addScriptToEvaluateOnNewDocument", {
			source: answering({
				diagnostics: { tools: [], tailscale: { state: "running", name: "made-up" }, directory: { url: "https://directory.example.test", secret: { source: "missing" }, services: {}, serving: false, shares: [] }, shell: { state: "adopted" } },
				"project-access": { direct: true, shares: [], people: [{ person: "made-up", github: name }] },
				"project-share": {},
			}),
		});
		await page.tab.send("Page.reload");
		await page.press("button", "More options");
		await page.press("menuitem", "Share project…");
		for (const end of ["Escape", "Cancel", "Share"]) {
			await page.focus("button", "Share");
			await enter(page);
			await page.find("dialog", `Share project with ${name}?`);
			await page.rest();
			if (end === "Escape") await page.key("Escape");
			else await page.press("button", end);
			await page.gone("dialog", `Share project with ${name}?`);
			await page.focuses("button", "Share");
		}
		expect(await asked(page)).toContain("project-share");
		await page.key("Escape");
		await page.gone("dialog", "Share project");
		await page.focuses("button", "More options");
		await enter(page);
		await page.press("menuitem", "Share project…");
		await page.find("button", "Share");
		await page.size(568, 320);
		await page.rest();
		expect(await page.tab.evaluate<number>(`(({ scrollWidth, clientWidth }) => scrollWidth - clientWidth)(document.querySelector("[role=dialog]"))`)).toBe(0);
	})));

	test("Settings has an address: a reload and a link open its section, and Back leaves through the pages it was reached by", use(async (page) => {
		const shown = () => page.tab.evaluate<string | undefined>(`document.querySelector("main[aria-label=Settings]:not([hidden]) header h2")?.textContent`);
		const section = (name?: string) => page.wait(`${name ?? "no"} section`, async () => (await shown()) === name);
		const hash = () => page.tab.evaluate<string>("location.hash");
		await page.press("button", "Channel other");
		await page.rest();
		const before = await hash();
		await openSettings(page, "Providers");
		await section("Providers");
		expect(await hash()).toBe("#settings/providers");
		await page.tab.evaluate("history.back()");
		await section("General");
		await page.tab.evaluate("history.back()");
		await section();
		expect(await hash()).toBe(before);
		await page.find("textbox", "Message");
		await page.tab.evaluate("history.forward()");
		await section("General");
		await page.tab.send("Page.reload");
		await section("General");
		await page.tab.evaluate(`location.hash = "#settings/routing"`);
		await section("Usage & routing");
		await page.press("button", "Close");
		await section();
		await page.find("textbox", "Message");

		// What was typed waits while the person is elsewhere, and only Close drops it.
		const prefix = () => page.tab.evaluate<string | undefined>(`document.querySelector("main[aria-label=Settings] [aria-label='Branch prefix']")?.value`);
		await openSettings(page);
		await page.focus("textbox", "Branch prefix");
		const kept = (await prefix())!;
		await page.key("End");
		await page.type("-typed");
		await page.press("link", "Channels");
		await section();
		await openSettings(page);
		await page.find("textbox", "Branch prefix");
		expect(await prefix()).toBe(`${kept}-typed`);
		await page.press("button", "Close");
		await section();
		await openSettings(page);
		await page.find("textbox", "Branch prefix");
		expect(await prefix()).toBe(kept);
		await page.press("button", "Close");
	}));

	// Why: these dialogs stand outside the page, so leaving the section that opened one doesn't take it away by itself.
	test("Back from a section of Settings closes the dialog open over it", use(async (page) => {
		await intercept(page, { "folder-pick": false, folders: { path: "/made-up", parent: "/", folders: [] } });
		await openSettings(page);
		for (const [section, opens, dialog] of [["General", "Manage storage…", "Manage storage"], ["General", "Choose projects folder…", "Projects folder"], ["Team", "Add a teammate", "Add a teammate"]] as const) {
			await choose(page, "Beta");
			await choose(page, section);
			await page.press("button", opens);
			await page.find("dialog", dialog);
			await page.rest();
			await page.tab.evaluate("history.back()");
			await page.gone("dialog", dialog);
			await page.find("heading", "Beta");
			await page.focuses("button", "Beta");
		}
		await page.press("button", "Close");
	}));

	// Why: what a dialog has still to say is lost with it, and so is what was typed in one that Settings didn't open.
	test("leaving Settings doesn't close a dialog that is working, nor does opening Settings close one opened before it", use(async (page) => {
		await intercept(page, { "directory-serve": null });
		await openSettings(page, "Team");
		await page.tab.evaluate(`dispatchEvent(new Event("ace:create-directory"))`);
		await page.press("button", "Create");
		await page.wait("the request", async () => (await asked(page)).includes("directory-serve"));
		await page.tab.evaluate("history.back()");
		await page.wait("another section", () => page.tab.evaluate<boolean>(`location.hash === "#settings/general"`));
		await page.tab.evaluate(`refuse("The made-up drive is full")`);
		await page.text("The made-up drive is full");
		await page.find("dialog", "Create your team’s directory");
		await page.key("Escape");
		await page.gone("dialog", "Create your team’s directory");
		await page.press("button", "Close");

		await page.tab.evaluate(`dispatchEvent(new Event("ace:team-setup"))`);
		await page.find("button", "Continue");
		await page.tab.evaluate(`document.querySelector("[type=radio][value=join]").click()`);
		await page.press("button", "Continue");
		await page.press("textbox", "Directory URL or invite link");
		await page.type("https://made-up.example.test");
		await page.tab.evaluate(`dispatchEvent(new Event("ace:settings"))`);
		await page.wait("Settings", () => page.tab.evaluate<boolean>(`location.hash.startsWith("#settings/")`));
		await page.rest();
		await page.find("dialog", "Join your team");
		expect(await page.tab.evaluate<string>(`document.querySelector("[aria-label='Directory URL or invite link']").value`)).toBe("https://made-up.example.test");
		await page.key("Escape");
		await page.press("button", "Close");
	}));

	// Why: where a row breaks is the browser's to decide, and it did so by widths the page reaches only in a wide window.
	test("a row keeps its field's size in a narrow window, and on a phone what fits stays beside it", use(narrow(async (page) => {
		const key = { id: "anthropic", name: "Anthropic", source: "keychain", stored: true };
		await intercept(page, {
			settings: { canManageSandboxes: false, providers: [key], plugins: [], models: [] },
			diagnostics: { tools: [], web: "https://studio.example.test/ace", tailscale: { state: "running", name: "studio" }, directory: { url: "https://directory.example.test", secret: { source: "missing" }, services: {}, serving: false, shares: [] }, shell: { state: "adopted" } },
		});
		await openSettings(page);
		await page.find("textbox", "Branch prefix");
		const field = async (width: number) => {
			await page.size(800, width);
			await page.rest();
			return page.tab.evaluate<number>(`document.querySelector("[aria-label='Branch prefix']").getBoundingClientRect().width`);
		};
		const wide = await field(1280);
		expect(await field(820)).toBe(wide);
		expect(await field(768)).toBe(wide);
		await choose(page, "Providers");
		await page.size(800, 375);
		await page.rest();
		const top = async (name: string) => (await page.find("button", name)).top;
		const { bottom } = await page.tab.evaluate<{ bottom: number }>(`[...document.querySelectorAll("[data-slot=value]")].find((each) => each.checkVisibility() && each.textContent === "Saved in Keychain").getBoundingClientRect().toJSON()`);
		expect(await top("Check Anthropic connection")).toBeLessThan(bottom);
		expect(await top("Replace Anthropic key")).toBeGreaterThanOrEqual(bottom);
		await choose(page, "Host");
		await page.find("button", "Copy address");
		const code = await page.tab.evaluate<{ top: number; bottom: number }>(`document.querySelector("[aria-label^='QR code']").getBoundingClientRect().toJSON()`);
		expect(await top("Copy address")).toBeGreaterThan(code.top);
		expect(await top("Copy address")).toBeLessThan(code.bottom);
		await page.press("button", "Close");
		await page.palette();
		await page.type("Clone from URL");
		await page.key("Enter");
		await page.find("dialog", "Clone from URL");
		const folder = async (width: number) => {
			await page.size(800, width);
			await page.rest();
			return page.tab.evaluate<{ width: number; bottom: number }>(`document.getElementById([...document.querySelectorAll("[role=dialog] label")].find(({ textContent }) => textContent === "Folder").htmlFor).getBoundingClientRect().toJSON()`);
		};
		const beside = await folder(360);
		expect(await top("Choose another folder…")).toBeLessThan(beside.bottom);
		// Where the button would squeeze the field, it goes under it.
		expect((await folder(320)).width).toBeGreaterThan(beside.width);
	})));

	// Why: in a narrow window the details lie over the channel, where Settings has to close them to be reached.
	test("details open over the channel are open again once Settings closes, with the keyboard where it was in them", use(narrow(async (page) => {
		const details = () => page.tab.evaluate<boolean>(`document.querySelector(".layout\\\\:right").checkVisibility({ visibilityProperty: true })`);
		await page.size(800, 900);
		await page.press("button", "Toggle details sidebar");
		await page.wait("the details", details);
		await page.focus("button", "Close details sidebar");
		await page.tab.evaluate(`void dispatchEvent(new Event("ace:settings"))`);
		await page.press("button", "Close");
		await page.wait("the details again", details);
		await page.focuses("button", "Close details sidebar");
		await page.palette();
		await page.type("Settings");
		await page.key("Enter");
		await page.find("main", "Settings");
		await page.press("button", "Close");
		await page.wait("the details again", details);
		await page.focuses("button", "Close details sidebar");
		await page.press("button", "Close details sidebar");
		await page.wait("no details", async () => !(await details()));
	})));

	test("every section of Settings fits a narrow phone with large text", use(narrow(async (page) => {
		await page.touch();
		await page.size(800, 320);
		// A team's services are named by the address each one got, which has nowhere to break.
		const services = { hosted: "https://hosted.madeupconsultingpartners.workers.dev", app: "https://app.madeupconsultingpartners.workers.dev" };
		await intercept(page, {
			routing: ROUTING,
			"routing-usage": { rows: [], gaps: [] },
			diagnostics: { tools: [{ name: "git", path: "/opt/made-up/bin/git", version: "2.52.0" }, { name: "gh", path: "/opt/made-up/bin/gh", account: "a-made-up-person-with-the-longest-name" }, { name: "docker", error: "Install Docker to use it." }], tailscale: { state: "running", name: "made-up" }, shell: { state: "adopted" }, directory: { url: "https://directory.example.test", synced: 1, secret: { source: "keychain", stored: true }, services, serving: false, shares: [] } },
		});
		await openSettings(page);
		await largeText(page);
		const sections = await sectionNames(page);
		expect(sections).toHaveLength(8);
		for (const section of sections) {
			await choose(page, section);
			const tabs = section === "Usage & routing" ? ["Usage", "Limits", "Routing", "Servers"] : [undefined];
			for (const tab of tabs) {
				if (tab) await page.press("radio", tab);
				await page.rest();
				if (tab === "Routing") await page.find("button", "Move Local recaps up");
				if (tab === "Servers") await page.find("button", "Remove studio…");
				if (section === "Team") await page.text("hosted.madeupconsultingpartners.workers.dev");
				if (section === "Host") await page.text("Signed in as a-made-up-person-with-the-longest-name");
				expect({ section, tab, wide: await wide(page) }).toEqual({ section, tab, wide: [] });
			}
		}
	})));

	test("a finger reaches every section of Settings on a short phone, upright or sideways, and the list of them stays in view", use(narrow(async (page) => {
		await page.touch();
		const worktree = { key: "made-up", project: "/made-up/shop", channel: "short", chat: 1, folder: "/made-up/work", path: "/made-up/work/shop", branch: "made-up", state: "ready", bytes: 4096 };
		await intercept(page, { routing: ROUTING, "routing-usage": { rows: usage(), gaps: [] }, "worktree-storage": { folder: "/made-up/work", worktrees: [worktree] } });
		for (const [height, width] of [[390, 844], [568, 320]] as const) {
			await page.size(height, width);
			if (width < height) await intercept(page, { settings: { providers: [], plugins: [], models: [], routingDefault: true } });
			await openSettings(page);
			if (width < height) await largeText(page);
			await page.rest();
			const { x, y, right, bottom } = await page.tab.evaluate<{ x: number; y: number; right: number; bottom: number }>(`document.querySelector("${FRONT}").getBoundingClientRect().toJSON()`);
			type Point = { x: number; y: number };
			/** Drags a finger from one point to another, and holds it there so that nothing glides on. */
			const drag = async (from: Point, to: Point) => {
				const touch = (type: string, ...touchPoints: Point[]) => page.tab.send("Input.dispatchTouchEvent", { type, touchPoints });
				await touch("touchStart", from);
				for (let move = 1; move <= 10; move++) await touch("touchMove", { x: from.x + (to.x - from.x) * move / 10, y: from.y + (to.y - from.y) * move / 10 });
				await Bun.sleep(100);
				await touch("touchMove", to);
				await touch("touchEnd");
				await page.rest();
			};
			const up = (at: number) => drag({ x: at, y: bottom - 20 }, { x: at, y: y + 20 });
			/** Scrolls to a button and taps it. */
			const reach = async (name: string) => {
				await page.wait(name, () => page.tab.evaluate<boolean>(`(() => {
					const found = [...document.querySelectorAll("${FRONT} button")].find(({ textContent }) => textContent === ${JSON.stringify(name)});
					found?.scrollIntoView({ block: "end" });
					return !!found;
				})()`));
				await page.rest();
				await page.tap(await page.find("button", name));
			};
			for (const section of await sectionNames(page)) {
				const name = await page.find("button", section);
				if (name.bottom > bottom) await up(100);
				else if (name.x > right - 20) await drag({ x: right - 40, y: name.y }, { x: right - 40 - (name.x - (x + right) / 2), y: name.y });
				await page.tap(await page.find("button", section));
				await page.wait(`${section} shown at ${width}`, () => page.tab.evaluate<boolean>(`document.querySelector("${FRONT} header h2").textContent === ${JSON.stringify(section)}`));
				await page.rest();
				for (const tab of width < height ? [] : section === "Usage & routing" ? ["Usage", "Limits", "Routing", "Servers"] : [undefined]) {
					if (tab) await page.press("radio", tab);
					await page.rest();
					expect({ section, tab, missed: await page.missed(FRONT) }).toEqual({ section, tab, missed: [] });
				}
			}
			await reach("General");
			if (width > height) {
				await reach("Manage storage…");
				await page.wait("the worktree's path", () => page.tab.evaluate<boolean>(`!!document.querySelector("[role=dialog] summary")?.checkVisibility()`));
				await page.rest();
				expect(await page.missed("[role=dialog]:has(summary)")).toEqual([]);
				await page.key("Escape");
				await page.gone("dialog", "Manage storage");
			} else {
				await up(160);
				expect((await page.find("button", "General")).top).toBeGreaterThanOrEqual(y);
				// Pressed at the end of one section, the way to another shows that one's name in the list and its start under it.
				await reach("Open Usage & routing");
				await page.focuses("button", "Usage & routing");
				await page.rest();
				const chosen = await page.find("button", "Usage & routing");
				expect(chosen.x).toBeWithin(0, width);
				expect((await page.find("heading", "Usage & routing")).top).toBeGreaterThanOrEqual(chosen.bottom);
			}
			await page.tab.evaluate(`document.querySelector("main[aria-label=Settings] header").scrollIntoView()`);
			await page.rest();
			await page.tap(await page.find("button", "Close"));
			await page.gone("main", "Settings");
		}
	})));

	test("a day's detail in the usage chart leaves the title of Settings clear on a narrow phone", use(narrow(async (page) => {
		await page.size(568, 320);
		await intercept(page, { routing: ROUTING, "routing-usage": { rows: usage(), gaps: [] } });
		await openSettings(page, "Usage & routing");
		// A bar of four on two rows reads as two choices.
		expect(new Set(await Promise.all(["Usage", "Limits", "Routing", "Servers"].map(async (name) => (await page.find("radio", name)).top))).size).toBe(1);
		const { bottom } = await page.find("heading", "Settings");
		/** Scrolls the plot to this far under the title and points at it, and answers where the detail is. */
		const point = async (room: number) => {
			const by = (await page.find("slider", "Tokens per day")).top - bottom - room;
			await page.tab.evaluate(`(() => {
				let box = document.querySelector("[role=slider]");
				while (!/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
				box.scrollTop += ${by};
			})()`);
			await page.rest();
			expect((await page.find("slider", "Tokens per day")).top - bottom).toBeCloseTo(room, 0);
			await page.hover("slider", "Tokens per day");
			await page.rest();
			return page.wait("the day's detail", () => page.tab.evaluate<{ top: number; height: number } | undefined>(`document.querySelector("[role=slider] time")?.parentElement.parentElement.getBoundingClientRect().toJSON()`));
		};
		const { height } = await point(200);
		// Above the plot the detail now has room only over the title.
		expect((await point(height - 20)).top).toBeGreaterThanOrEqual(bottom);
	})));

	test("a dialog's header leaves Close its room on a narrow phone with large text, and nothing runs past the edge", use(narrow(async (page) => {
		await page.touch();
		await page.size(800, 320);
		await largeText(page);
		await intercept(page, { "team-invite": { url: "https://directory.example.test", secret: "made-up-secret" } });
		for (const [event, name] of [["ace:create-directory", "Create your team’s directory"], ["ace:team-invite", "Invite your team"]] as const) {
			await page.tab.evaluate(`dispatchEvent(new Event(${JSON.stringify(event)}))`);
			await page.find("dialog", name);
			await page.find("button", name === "Invite your team" ? "Copy the URL and secret separately" : "Create");
			await page.rest();
			const room = await page.tab.evaluate<number>(`(() => {
				const dialog = document.querySelector("[role=dialog]"), text = document.createRange();
				text.selectNodeContents(dialog.querySelector("[data-slot=dialog-header] h2").firstChild);
				const close = [...dialog.querySelectorAll("button")].find(({ textContent }) => textContent === "Close").getBoundingClientRect();
				return close.left - Math.max(...[...text.getClientRects()].map(({ right }) => right));
			})()`);
			expect(room).toBeGreaterThanOrEqual(0);
			expect({ name, wide: await wide(page) }).toEqual({ name, wide: [] });
			await page.key("Escape");
			await page.gone("dialog", name);
		}
		// The button that clones names the folder, which is as long as the repository's name makes it.
		await page.palette();
		await page.type("Clone from URL");
		await page.key("Enter");
		await page.find("dialog", "Clone from URL");
		for (const name of ["create-react-app", "a-very-long-repository-name-for-the-queue-worker"]) {
			await page.press("textbox", "Repository URL");
			await page.tab.evaluate("document.activeElement.select()");
			await page.type(`https://github.com/made-up/${name}`);
			for (const width of [320, 1280]) {
				await page.size(800, width);
				await page.rest();
				expect(await page.tab.evaluate<string>(`document.querySelector("[role=dialog] [type=submit]").textContent`)).toEndWith(`/${name}`);
				expect({ name, width, wide: await wide(page) }).toEqual({ name, width, wide: [] });
			}
		}
		await page.key("Escape");
		await page.gone("dialog", "Clone from URL");
	})));

	test("Permissions keeps Cancel and Save in view on a phone, and the line being written above them", use(narrow(async (page) => {
		await page.touch();
		await page.size(640, 320);
		await page.press("button", "Channel access");
		await page.press("menuitem", "Permissions: Default");
		await page.find("dialog", "Permissions");
		await page.rest();
		for (const name of ["Cancel", "Save"]) {
			const { x, y } = await page.find("button", name);
			expect(await page.tab.evaluate<boolean>(`!!document.elementFromPoint(${x}, ${y})?.closest("[data-slot=dialog-footer]")`)).toBe(true);
		}
		await page.focus("textbox", "Allow");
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
	})));
});
