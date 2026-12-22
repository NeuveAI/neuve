// Why: the folder a team directory is kept in must be settable without typing, by its host alone.
// Cancelling must change nothing, and moving it must never stop serving it, which deletes its shares.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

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
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	IS_REACT_ACT_ENVIRONMENT: true,
});
Object.assign(window, { matchMedia: globalThis.matchMedia, ResizeObserver: globalThis.ResizeObserver });
for (const name of ["customElements", "HTMLElement", "HTMLInputElement", "Element", "Node", "NodeFilter", "Text", "Event", "CustomEvent", "KeyboardEvent", "MutationObserver"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}

const DRIVE = "/Volumes/LaCie Blu";
const URL_HERE = "http://mini:4141/directory";
type Sent = { op: string; [key: string]: unknown };
const sent: Sent[] = [];
/** The host's directory, as diagnostics report it. */
let directory: Record<string, unknown>;
let refusal: string | undefined;
/** Holds the host's answer to a move until released. */
let held: Promise<void> | undefined;
/** Holds diagnostics until released. */
let checking: Promise<void> | undefined;

mock.module("../src/host", () => ({
	nativeToken: undefined,
	onOpen: () => () => {},
	refused: async () => undefined,
	host: {
		status: "open",
		settingsVersion: 0,
		channels: [],
		subscribe: () => () => {},
		request: async (request: Sent) => {
			sent.push(request);
			switch (request.op) {
				case "diagnostics":
					await checking;
					return {
						tools: [],
						tailscale: { state: "running", name: "mini" },
						shell: { state: "adopted" },
						directory: { secret: { source: "missing" }, services: {}, shares: [], hosts: [], ...directory },
					};
				case "team-roster":
				case "team-peers":
					return [];
				case "folders":
					return { path: DRIVE, parent: "/Volumes", folders: [] };
				case "directory-serve":
					if (refusal) throw new Error(refusal);
					return URL_HERE;
				case "directory-storage":
					await held;
					if (refusal) throw new Error(refusal);
					directory = { ...directory, storageFolder: request.folder };
			}
		},
	},
}));
/** What the native folder dialog answers; null is Cancel. */
let picked: string | null;
const useDesktop = (native: boolean) =>
	mock.module("../src/desktop", () => ({
		desktop: native ? { project: async () => picked } : undefined,
		here: "this Mac",
		titlebar() {},
	}));
useDesktop(true);

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CreateDirectory } = await import("../src/onboarding");
const { TeamSettings } = await import("../src/directory-settings");

let root: ReturnType<typeof createRoot> | undefined;
beforeEach(() => {
	directory = { serving: false, storageFolder: null };
	picked = DRIVE;
	refusal = undefined;
	held = undefined;
	checking = undefined;
	sent.length = 0;
	useDesktop(true);
});
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 30)));
async function show(element: React.ReactNode) {
	root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => root!.render(element));
	await settle();
}
const find = (name: string) =>
	[...document.querySelectorAll<HTMLElement>("button, [role=radio]")].findLast((value) =>
		value.getAttribute("aria-label") === name || value.textContent?.trim() === name
	);
async function click(name: string) {
	const target = find(name);
	if (!target) throw new Error(`No control ${name}`);
	await act(async () => target.click());
	await settle();
}
const text = () => document.body.textContent!;
const alerts = () => [...document.querySelectorAll("[role=alert]")].map((value) => value.textContent);
const dialogs = () => [...document.querySelectorAll("[role=dialog]")].filter((value) => !value.hasAttribute("data-closed")).length;
/** Everything asked of the host that changes its directory. */
const changes = () => sent.filter(({ op }) => op.startsWith("directory-"));
const reads = () => sent.filter(({ op }) => op === "diagnostics").length;

const CHOOSE = "Choose storage folder…";
const MOVE = "Choose directory storage folder…";
const field = () => document.querySelector<HTMLInputElement>("input[aria-label='Directory storage folder']");
const create = (onClose = () => {}) => show(<CreateDirectory onAdd={() => {}} onClose={onClose} />);
const settings = (state: Record<string, unknown>) => {
	directory = state;
	return show(<TeamSettings active />);
};

test("creating without choosing a folder asks for none", async () => {
	await create();
	await click("Create");
	expect(changes()).toStrictEqual([{ op: "directory-serve", serve: true }]);
	expect(text()).toContain("Your team's directory is running");
});

test("a chosen folder is used once Create is pressed, and not before", async () => {
	await create();
	await click(CHOOSE);
	expect(text()).toContain(DRIVE);
	expect(changes()).toEqual([]);
	await click("Create");
	expect(changes()).toStrictEqual([{ op: "directory-serve", serve: true, folder: DRIVE }]);
});

test("Use default drops the chosen folder", async () => {
	await create();
	await click(CHOOSE);
	await click("Use default");
	expect(text()).not.toContain(DRIVE);
	expect(find("Use default")).toBeUndefined();
	await click("Create");
	expect(changes()).toStrictEqual([{ op: "directory-serve", serve: true }]);
});

test("cancelling the folder dialog keeps the last choice, and cancelling Create changes nothing", async () => {
	let closed = 0;
	await create(() => closed++);
	await click(CHOOSE);
	picked = null;
	await click(CHOOSE);
	expect(text()).toContain(DRIVE);
	await click("Cancel");
	expect(closed).toBe(1);
	expect(changes()).toEqual([]);
});

test("the in-app chooser opens over Create, and its Cancel and Escape close only itself", async () => {
	useDesktop(false);
	let closed = 0;
	await create(() => closed++);
	await click(CHOOSE);
	expect(dialogs()).toBe(2);
	await click("Cancel");
	expect(dialogs()).toBe(1);
	await click(CHOOSE);
	const search = document.querySelector("input[aria-label='Filter folders or paste a path']")!;
	await act(async () => void search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
	await settle();
	expect(dialogs()).toBe(1);
	expect(closed).toBe(0);
	expect(text()).not.toContain(DRIVE);
	await click(CHOOSE);
	await click("Choose LaCie Blu");
	expect(text()).toContain(DRIVE);
	expect(changes()).toEqual([]);
});

test("a folder the host refuses is explained, and another can be used", async () => {
	refusal = "That folder is read-only";
	await create();
	await click(CHOOSE);
	await click("Create");
	expect(alerts()).toEqual([refusal]);
	refusal = undefined;
	picked = "/Volumes/Other";
	await click(CHOOSE);
	expect(alerts()).toEqual([]);
	await click("Create");
	expect(changes().at(-1)).toStrictEqual({ op: "directory-serve", serve: true, folder: "/Volumes/Other" });
});

test("only a directory created here offers a folder", async () => {
	await create();
	expect(find(CHOOSE)).toBeDefined();
	const machine = [...document.querySelectorAll<HTMLElement>("[role=radio]")].find((value) => value.textContent!.includes("A machine that stays on"))!;
	await act(async () => machine.click());
	expect(find(CHOOSE)).toBeUndefined();
});

test("a directory this host already serves isn't given a folder by joining it again", async () => {
	directory = { serving: true, storageFolder: DRIVE };
	await create();
	expect(find(CHOOSE)).toBeUndefined();
	await click("Create");
	expect(changes()).toStrictEqual([{ op: "directory-serve", serve: true }]);
});

test("the served directory moves to a chosen folder, then back to the default", async () => {
	await settings({ serving: true, url: URL_HERE, synced: 1, storageFolder: null });
	expect(field()!.value).toBe("");
	expect(field()!.placeholder).toBe("Default");
	expect(find("Use default")).toBeUndefined();
	const before = reads();
	await click(MOVE);
	expect(field()!.value).toBe(DRIVE);
	expect(reads()).toBeGreaterThan(before);
	await click("Use default");
	expect(field()!.value).toBe("");
	expect(changes()).toStrictEqual([
		{ op: "directory-storage", folder: DRIVE },
		{ op: "directory-storage", folder: null },
	]);
});

test("a moved directory shows its new folder at once, then whatever the host reports", async () => {
	await settings({ serving: true, url: URL_HERE, synced: 1, storageFolder: null });
	let release!: () => void;
	checking = new Promise((resolve) => release = resolve);
	await click(MOVE);
	expect(field()!.value).toBe(DRIVE);
	directory = { ...directory, storageFolder: "/Volumes/Other" };
	await act(async () => release());
	await settle();
	expect(field()!.value).toBe("/Volumes/Other");
});

test("cancelling a move sends nothing", async () => {
	await settings({ serving: true, url: URL_HERE, synced: 1, storageFolder: DRIVE });
	picked = null;
	await click(MOVE);
	expect(field()!.value).toBe(DRIVE);
	expect(changes()).toEqual([]);
});

test("the directory can't be stopped or moved again while it moves", async () => {
	let release!: () => void;
	held = new Promise((resolve) => release = resolve);
	await settings({ serving: true, url: URL_HERE, synced: 1, storageFolder: null });
	await click(MOVE);
	expect(text()).toContain("Moving the directory…");
	expect(find("Stop serving…")!.matches(":disabled")).toBe(true);
	expect(find(MOVE)!.matches(":disabled")).toBe(true);
	await act(async () => release());
	await settle();
	expect(text()).not.toContain("Moving the directory…");
	expect(find("Stop serving…")!.matches(":disabled")).toBe(false);
});

test("a refused move says why and keeps the folder it had", async () => {
	refusal = "Not enough space";
	await settings({ serving: true, url: URL_HERE, synced: 1, storageFolder: DRIVE });
	await click("Use default");
	expect(alerts()).toEqual([refusal]);
	expect(field()!.value).toBe(DRIVE);
	expect(find(MOVE)!.matches(":disabled")).toBe(false);
});

test.each([
	["on this host", true],
	["that this host can't open", false],
])("a missing drive for a directory %s is reported once", async (_, serving) => {
	const storageError = `${DRIVE} isn't connected`;
	await settings({ serving, storageFolder: DRIVE, storageError });
	expect(alerts()).toEqual([storageError]);
});

test.each([
	["a teammate's host serves", { serving: false, url: "http://studio:4141/directory", server: "studio", synced: 1 }],
	["is deployed", { serving: false, url: "https://directory.example.com", synced: 1 }],
	["is served by a host that offers no choice", { serving: true, url: URL_HERE, synced: 1 }],
])("a directory that %s has no folder control", async (_, state) => {
	await settings(state);
	expect(text()).toContain(String(state.url));
	expect(field()).toBeNull();
	expect(find(MOVE)).toBeUndefined();
});
