// Why: review options decide what every new review costs and whether it can run at all, so each change
// must be sent alone in the form the host accepts, and what the page shows must be what the host saved:
// after a change, after a refusal and after opening Settings again. Hybrid search can only be turned on
// once it is set up, yet one already on must always be turnable off. Only the host's owner may read or
// change the options, and a failed read or lost connection must leave the person able to try again.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

import type { ReviewSetting, ReviewSettings } from "@ace/host/extension-protocol";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
const { window } = dom;
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	localStorage: window.localStorage,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	IS_REACT_ACT_ENVIRONMENT: true,
});
Object.assign(window, { matchMedia: globalThis.matchMedia });
Object.assign(window.Element.prototype, { scrollIntoView() {} });
pageGlobals(window);
Object.assign(globalThis, { customElements: window.customElements });
Object.assign(globalThis, { PointerEvent: window.MouseEvent });
Object.assign(window, { PointerEvent: window.MouseEvent });

type Sent = { op: string; change?: ReviewSetting; [key: string]: unknown };
let sent: Sent[] = [];
/** What the host has saved. */
let saved: ReviewSettings;
/** What the host answers an operation with instead of doing it. */
let refusing: Record<string, string> = {};
/** What a change waits for before the host answers it. */
let holding: Promise<void> | undefined;
let canManageSandboxes: boolean | undefined;
const listeners = new Set<() => void>();
function announce() {
	host.settingsVersion++;
	for (const listener of listeners) listener();
}
const fields = {
	"search.hybrid.prepare": "prepare",
	"review.hybridSearch": "hybridSearch",
	"review.deadline": "deadline",
} as const;
const host = {
	status: "open",
	accounts: [],
	settingsVersion: 0,
	subscribe: (listener: () => void) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	},
	request: async (request: Sent) => {
		sent.push(request);
		const refusal = refusing[request.op];
		if (refusal) throw new Error(refusal);
		if (request.op === "review-settings") {
			if (request.change) {
				await holding;
				saved = { ...saved, [fields[request.change.key]]: request.change.value };
			}
			return structuredClone(saved);
		}
		if (request.op === "folder") return "~/code";
		if (request.op === "settings") {
			return { providers: [], models: [], plugins: [], model: null, lanesFolder: "", branchPrefix: "neuve", canManageSandboxes };
		}
	},
};
mock.module("../src/host", () => ({ nativeToken: undefined, onOpen: () => () => {}, refused: async () => undefined, host }));
mock.module("../src/desktop", () => ({ desktop: undefined, here: "this host", titlebar() {} }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ThemeProvider } = await import("@ace/ui");
const { Settings } = await import("../src/settings");
const { openSettings, useSettingsSection } = await import("../src/settings-address");
const Opened = () => <Settings section={useSettingsSection() ?? "general"} onClose={() => {}} />;

let root: ReturnType<typeof createRoot> | undefined;
beforeEach(() => {
	sent = [];
	refusing = {};
	holding = undefined;
	canManageSandboxes = true;
	host.status = "open";
	saved = { prepare: false, hybridSearch: false, deadline: 10, hybridAvailable: true };
});
afterEach(async () => {
	await close();
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 30)));
async function open(section: "neuve" | "general" = "neuve") {
	openSettings(section);
	root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => root!.render(<ThemeProvider><Opened /></ThemeProvider>));
	await settle();
}
async function close() {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
}
async function changed(status = "open") {
	host.status = status;
	await act(async () => announce());
	await settle();
}
const find = (name: string) =>
	[...document.querySelectorAll("button")].find((value) =>
		value.getAttribute("aria-label") === name || value.textContent?.trim() === name
	);
const button = (name: string) => {
	const found = find(name);
	if (!found) throw new Error(`No button ${name}`);
	return found;
};
async function click(target: string | HTMLElement) {
	await act(async () => (typeof target === "string" ? button(target) : target).click());
	await settle();
}
async function type(label: string, value: string) {
	const field = document.querySelector<HTMLInputElement>(`input[aria-label='${label}']`)!;
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(field, value);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}
const PREPARE = "review-prepare-label";
const USE = "review-hybrid-label";
const DEADLINE = "Review deadline (minutes)";
const toggle = (id: string) => document.querySelector<HTMLElement>(`[role=switch][aria-labelledby='${id}']`)!;
const on = (id: string) => toggle(id).getAttribute("aria-checked") === "true";
const off = (id: string) => toggle(id).hasAttribute("data-disabled");
const deadline = () => document.querySelector<HTMLInputElement>(`input[aria-label='${DEADLINE}']`)!;
const alert = () => document.querySelector("[role=alert]")?.textContent;
const text = () => document.body.textContent!;
const changes = () => sent.filter((request) => request.op === "review-settings" && request.change).map((request) => request.change);
const reads = () => sent.filter((request) => request.op === "review-settings" && !request.change).length;

test("both options start off, each is saved alone, and Settings opened again shows what the host saved", async () => {
	await open();
	expect(text()).toContain("Prepare commits for hybrid search");
	expect(text()).toContain("Use prepared excerpts in new reviews");
	expect([on(PREPARE), on(USE), deadline().value]).toEqual([false, false, "10"]);
	await click(toggle(PREPARE));
	expect(changes()).toEqual([{ key: "search.hybrid.prepare", value: true }]);
	expect([on(PREPARE), on(USE)]).toEqual([true, false]);
	await click(toggle(USE));
	await type(DEADLINE, "25");
	await click("Save");
	expect(changes()).toEqual([
		{ key: "search.hybrid.prepare", value: true },
		{ key: "review.hybridSearch", value: true },
		{ key: "review.deadline", value: 25 },
	]);
	await close();
	await open();
	expect([on(PREPARE), on(USE), deadline().value]).toEqual([true, true, "25"]);
	await click(toggle(USE));
	expect(changes().at(-1)).toEqual({ key: "review.hybridSearch", value: false });
	expect([on(PREPARE), on(USE)]).toEqual([true, false]);
});

test("a refused change says why beside its own option, keeps what was saved and can be tried again", async () => {
	await open();
	refusing = { "review-settings": "Neuve's settings file can't be written. Check its permissions, then try again." };
	await click(toggle(USE));
	expect(alert()).toBe("Neuve's settings file can't be written. Check its permissions, then try again.");
	expect(toggle(USE).closest("div:has([role=alert])")!.contains(toggle(PREPARE))).toBe(false);
	expect(on(USE)).toBe(false);
	refusing = {};
	await click(toggle(USE));
	expect(alert()).toBeUndefined();
	expect(on(USE)).toBe(true);
	expect(changes()).toEqual([
		{ key: "review.hybridSearch", value: true },
		{ key: "review.hybridSearch", value: true },
	]);
});

test("a deadline that isn't a whole number of minutes from 10 to 30 is never sent", async () => {
	await open();
	for (const wrong of ["9", "31", "12.5", "1e1", "ten", "-10", ""]) {
		await type(DEADLINE, wrong);
		await click("Save");
		expect(alert()).toBe("Enter a whole number of minutes from 10 to 30.");
	}
	expect(changes()).toEqual([]);
	await type(DEADLINE, "30");
	await click("Save");
	expect(alert()).toBeUndefined();
	expect(changes()).toEqual([{ key: "review.deadline", value: 30 }]);
	expect(deadline().value).toBe("30");
});

test("while one option saves the others wait, so no answer overwrites a later change", async () => {
	await open();
	let finish = () => {};
	holding = new Promise((resolve) => {
		finish = resolve;
	});
	await click(toggle(PREPARE));
	expect(toggle(USE).hasAttribute("data-readonly")).toBe(true);
	expect(deadline().disabled).toBe(true);
	await click(toggle(USE));
	expect(changes()).toEqual([{ key: "search.hybrid.prepare", value: true }]);
	finish();
	await settle();
	expect(toggle(USE).hasAttribute("data-readonly")).toBe(false);
	expect(deadline().disabled).toBe(false);
	expect([on(PREPARE), on(USE)]).toEqual([true, false]);
});

test("until hybrid search is set up neither option can be turned on, one that is on can be turned off, and Refresh checks again", async () => {
	saved = { ...saved, hybridSearch: true, hybridAvailable: false };
	await open();
	expect(text()).toContain("Hybrid search isn’t set up");
	expect(text()).toContain("Check search.hybrid in Neuve’s settings, then refresh.");
	expect(toggle(PREPARE).getAttribute("aria-describedby")).toContain("hybrid-setup-about");
	expect([off(PREPARE), off(USE)]).toEqual([true, false]);
	await click(toggle(USE));
	expect(changes()).toEqual([{ key: "review.hybridSearch", value: false }]);
	expect([off(PREPARE), off(USE)]).toEqual([true, true]);
	// The deadline doesn't depend on hybrid search.
	expect(deadline().disabled).toBe(false);
	saved = { ...saved, hybridAvailable: true };
	const before = reads();
	await click("Refresh");
	expect(reads()).toBe(before + 1);
	expect(text()).not.toContain("Hybrid search isn’t set up");
	expect([off(PREPARE), off(USE)]).toEqual([false, false]);
});

test("someone other than the host's owner is told so, and the options are neither read nor changeable", async () => {
	for (const answer of [undefined, false]) {
		canManageSandboxes = answer;
		await open();
		await changed();
		expect(text()).toContain("Only this host’s owner can change them.");
		expect(toggle(PREPARE)).toBeNull();
		expect(toggle(USE)).toBeNull();
		expect(deadline()).toBeNull();
		await close();
	}
	expect(reads()).toBe(0);
});

test("the options are read only while Neuve is shown, and again when the host announces a change", async () => {
	await open("general");
	expect(reads()).toBe(0);
	await click("Neuve");
	expect(reads()).toBe(1);
	await click("General");
	await changed();
	expect(reads()).toBe(1);
	await click("Neuve");
	expect(reads()).toBe(2);
	saved = { ...saved, deadline: 15 };
	await changed();
	expect(reads()).toBe(3);
	expect(deadline().value).toBe("15");
});

test("a failed read says why and can be tried again, and a lost connection locks every option until it returns", async () => {
	refusing = { "review-settings": "Neuve's settings can't be read. Run neuve doctor, then try again." };
	await open();
	expect(alert()).toBe("Neuve's settings can't be read. Run neuve doctor, then try again.");
	expect([off(PREPARE), off(USE), deadline().disabled]).toEqual([true, true, true]);
	refusing = {};
	await click("Try again");
	expect(alert()).toBeUndefined();
	expect([off(PREPARE), off(USE), deadline().disabled]).toEqual([false, false, false]);
	await changed("closed");
	expect(text()).toContain("Waiting for Neuve Helper…");
	expect([off(PREPARE), off(USE), deadline().disabled]).toEqual([true, true, true]);
	// What was read stays on screen, never the defaults in its place.
	saved = { ...saved, prepare: true };
	expect(on(PREPARE)).toBe(false);
	await changed("open");
	expect([off(PREPARE), off(USE), deadline().disabled]).toEqual([false, false, false]);
	expect(on(PREPARE)).toBe(true);
	expect(changes()).toEqual([]);
});
