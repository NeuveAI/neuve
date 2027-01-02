// Why: a folder must be settable without typing, in the system's own dialog or, on a host with no
// display, from a list. Only a chosen folder may be saved: cancelling, leaving or a late answer
// changes nothing, and Escape in the list must not close the settings or clone form behind it.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

import type { FolderListing } from "@ace/host/protocol";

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
Object.assign(window.Element.prototype, { scrollTo() {}, scrollIntoView() {} });
pageGlobals(window);
Object.assign(globalThis, { customElements: window.customElements });

const HOME = "/Users/ana";
const tree: Record<string, string[]> = {
	"/": ["Users", "Volumes"],
	"/Users": ["ana"],
	"/Users/ana": [".config", "code"],
	"/Users/ana/code": ["ace", "neuve"],
	"/Users/ana/code/ace": [],
	"/Volumes": ["LaCie Blu"],
	"/Volumes/LaCie Blu": [],
};
type Sent = { op: string; path?: string; [key: string]: unknown };
const sent: Sent[] = [];
/** The system dialog's answer: a folder, null for Cancel, or false on a host with no display. */
let picked: string | null | false | Promise<string | null | false>;
let projects: string;
let refusal: string | undefined;
let unreachable: boolean;
/** Holds the listing of one path until released. */
const held = new Map<string, Promise<void>>();

mock.module("../src/host", () => ({
	nativeToken: undefined,
	onOpen: () => () => {},
	refused: async () => undefined,
	host: {
		status: "open",
		accounts: [],
		channels: [],
		settingsVersion: 0,
		subscribe: () => () => {},
		request: async (request: Sent) => {
			sent.push(request);
			if (request.op === "folder") return projects;
			if (request.op === "folder-pick") return picked;
			if (request.op === "settings") {
				return { providers: [], models: [], plugins: [], model: null, lanesFolder: "/Volumes/LaCie Blu", branchPrefix: "neuve" };
			}
			if (request.op === "preferences" && refusal) throw new Error(refusal);
			if (request.op !== "folders") return;
			if (unreachable) throw new Error("Not connected to the host");
			const path = (request.path ?? "~").replace(/^~/, HOME);
			await held.get(path);
			const folders = tree[path];
			if (!folders) throw new Error(`No folder at ${path}`);
			const parent = path === "/" ? null : path.replace(/\/[^/]*$/, "") || "/";
			return { path, parent, folders } satisfies FolderListing;
		},
	},
}));
const useDesktop = (project?: () => Promise<string | null>) =>
	mock.module("../src/desktop", () => ({ desktop: project && { project }, here: "this host", titlebar() {} }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ThemeProvider } = await import("@ace/ui");
const { FolderRow } = await import("../src/folder-chooser");
const { Settings } = await import("../src/settings");
const { useSettingsSection } = await import("../src/settings-address");
const Opened = () => <Settings section={useSettingsSection() ?? "general"} onClose={() => {}} />;
const { SetupProject } = await import("../src/setup-project");

let root: ReturnType<typeof createRoot> | undefined;
function reset() {
	document.body.replaceChildren();
	sent.length = 0;
	held.clear();
	picked = false;
	projects = "~/code";
	refusal = undefined;
	unreachable = false;
	useDesktop();
	window.location.hash = "";
}
reset();
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	reset();
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 30)));
async function show(element: React.ReactNode) {
	root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => root!.render(element));
	await settle();
}
const find = (name: string) =>
	[...document.querySelectorAll<HTMLButtonElement>("button, [role=option]")].find((value) =>
		value.getAttribute("aria-label") === name || value.textContent?.trim() === name
	);
async function click(name: string) {
	const target = find(name);
	if (!target) throw new Error(`No button ${name}`);
	await act(async () => {
		target.focus();
		target.click();
	});
	await settle();
}
async function type(field: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(field, value);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}
async function press(key: string, repeat = false) {
	await act(async () =>
		void document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }))
	);
	await settle();
}
function later<T>() {
	let release!: (value: T) => void;
	const promise = new Promise<T>((resolve) => release = resolve);
	return { promise, release: async (value: T) => (await act(async () => release(value)), settle()) };
}
const search = () => document.querySelector<HTMLInputElement>("[role=dialog] input[role=combobox]")!;
/** The folder the list is in, or nothing when no list is open. */
const at = () => search()?.closest("[data-closed]") ? undefined : search()?.placeholder;
const options = () => [...document.querySelectorAll("[role=option]")].map((value) => value.textContent);
const saves = () => sent.filter(({ op }) => op === "preferences");
const asked = (op: string) => sent.filter((request) => request.op === op);
const alert = () => document.querySelector("[role=alert]")?.textContent;
const dialogs = () => [...document.querySelectorAll("[role=dialog]")].filter((value) => !value.hasAttribute("data-closed")).length;
const settings = () => show(<ThemeProvider><Opened /></ThemeProvider>);

const PROJECTS = "Choose projects folder…";
const LANES = "Choose lanes folder…";
const USE = "Current: Use this folder";

test("a browser asks the host for its system dialog, and only a chosen folder is saved", async () => {
	picked = null;
	await settings();
	await click(PROJECTS);
	expect(asked("folder-pick")).toEqual([{ op: "folder-pick", path: "~/code" }]);
	expect(saves()).toEqual([]);
	picked = "/Volumes/LaCie Blu";
	await click(PROJECTS);
	expect(saves()).toEqual([{ op: "preferences", folder: "/Volumes/LaCie Blu" }]);
	refusal = "Not a folder";
	await click(PROJECTS);
	expect(alert()).toBe("Not a folder");
	expect(asked("folders")).toEqual([]);
	expect(dialogs()).toBe(0);
});

test("the desktop's own dialog is used where there is one", async () => {
	let answer: string | null = null;
	useDesktop(async () => answer);
	await settings();
	await click(PROJECTS);
	expect(saves()).toEqual([]);
	answer = "/Users/ana/code/ace";
	await click(PROJECTS);
	expect(saves()).toEqual([{ op: "preferences", folder: "/Users/ana/code/ace" }]);
	expect([...asked("folder-pick"), ...asked("folders")]).toEqual([]);
});

test("one system dialog is asked for at a time, whichever setting asks", async () => {
	const answer = later<string | null>();
	picked = answer.promise;
	await settings();
	await click(PROJECTS);
	expect(find(LANES)!.hasAttribute("data-disabled")).toBe(true);
	await click(LANES);
	expect(asked("folder-pick")).toHaveLength(1);
	await answer.release("/Volumes");
	expect(find(LANES)!.hasAttribute("data-disabled")).toBe(false);
	expect(saves()).toEqual([{ op: "preferences", folder: "/Volumes" }]);
	picked = null;
	await click(LANES);
	expect(asked("folder-pick")).toHaveLength(2);
});

test("an answer that comes after leaving opens no list over another section and saves nothing once closed", async () => {
	const display = later<false>();
	picked = display.promise;
	await settings();
	await click(PROJECTS);
	await click("Team");
	await display.release(false);
	expect(at()).toBeUndefined();
	expect(asked("folders")).toEqual([]);
	await click("General");
	const listing = later<void>();
	held.set("/Users/ana/code", listing.promise);
	picked = false;
	await click(PROJECTS);
	expect(asked("folders")).toHaveLength(1);
	await click("Team");
	await listing.release();
	expect(at()).toBeUndefined();
	await click("General");
	const answer = later<string>();
	picked = answer.promise;
	await click(PROJECTS);
	await act(async () => root!.render(null));
	await answer.release("/Volumes");
	expect(saves()).toEqual([]);
});

test("a host with no display lists its folders, saves the one used and never needs a path typed", async () => {
	await settings();
	await click(PROJECTS);
	expect(at()).toBe("/Users/ana/code");
	expect(options()).toEqual([USE, "Enclosing folder: ana", "Folder: ace", "Folder: neuve"]);
	await click("Enclosing folder: ana");
	expect(options()).toEqual([USE, "Enclosing folder: Users", "Folder: code"]);
	expect(document.activeElement).toBe(search());
	await type(search(), "config");
	expect(options()).toEqual(["Folder: .config"]);
	await type(search(), "");
	await click("Enclosing folder: Users");
	await click("Enclosing folder: /");
	expect(options()).toEqual([USE, "Folder: Users", "Folder: Volumes"]);
	await type(search(), "volumes");
	await press("Enter");
	expect(search().value).toBe("");
	// The first item is now "Use this folder", which the same press must not reach.
	await press("Enter", true);
	expect(saves()).toEqual([]);
	await click("Folder: LaCie Blu");
	expect(saves()).toEqual([]);
	await press("Enter");
	expect(saves()).toEqual([{ op: "preferences", folder: "/Volumes/LaCie Blu" }]);
	expect(dialogs()).toBe(0);
});

test("Escape closes only the list, and a folder still loading can't be mistaken for the last one", async () => {
	await settings();
	await click(PROJECTS);
	const ace = later<void>();
	held.set("/Users/ana/code/ace", ace.promise);
	await type(search(), "ace");
	await press("Enter");
	await press("Enter");
	expect(saves()).toEqual([]);
	await press("Escape");
	await ace.release();
	expect(at()).toBeUndefined();
	expect(dialogs()).toBe(0);
	expect(find(PROJECTS)).toBeDefined();
	expect(saves()).toEqual([]);
});

test("a missing folder starts from home, and a host that can't list says why", async () => {
	projects = "/Volumes/Gone/code";
	await settings();
	await click(PROJECTS);
	expect(at()).toBe(HOME);
	expect(alert()).toBeUndefined();
	unreachable = true;
	await click("Folder: code");
	expect(at()).toBeUndefined();
	expect(alert()).toBe("Not connected to the host");
	expect(saves()).toEqual([]);
});

test("clearing Lanes folder still returns it to the default", async () => {
	await settings();
	await type(document.querySelector<HTMLInputElement>("input[aria-label='Lanes folder']")!, "");
	await click("Save");
	expect(saves()).toEqual([{ op: "preferences", lanesFolder: "" }]);
});

test("Choose shows that it waits for the system dialog, keeps the focus and asks only once", async () => {
	const answer = later<null>();
	picked = answer.promise;
	await settings();
	const choose = () => find(PROJECTS)!;
	await click(PROJECTS);
	await click(PROJECTS);
	expect(asked("folder-pick")).toHaveLength(1);
	expect(choose().getAttribute("aria-busy")).toBe("true");
	expect(choose().hasAttribute("data-disabled")).toBe(true);
	expect(document.activeElement).toBe(choose());
	await answer.release(null);
	expect(choose().hasAttribute("aria-busy")).toBe(false);
	expect(choose().hasAttribute("data-disabled")).toBe(false);
	expect(document.activeElement).toBe(choose());
	expect(saves()).toEqual([]);
});

test("a folder being saved locks its whole row, and a refused save keeps the draft and can be tried again", async () => {
	const saved: string[] = [];
	let saving = later<void>();
	await show(
		<FolderRow
			label="Storage folder"
			reset
			saved="/Volumes/Work"
			onSave={async (value) => {
				saved.push(value);
				await saving.promise;
				if (refusal) throw new Error(refusal);
			}}
		/>,
	);
	const field = () => document.querySelector<HTMLInputElement>("input[aria-label='Storage folder']")!;
	const locked = () => [field(), find("Choose storage folder…")!, find("Use default")!].map(({ disabled }) => disabled);
	await type(field(), "/Volumes/Draft");
	picked = "/Volumes/LaCie Blu";
	await click("Choose storage folder…");
	expect(saved).toEqual(["/Volumes/LaCie Blu"]);
	expect(locked()).toEqual([true, true, true]);
	refusal = "Not a folder";
	await saving.release();
	expect([...document.querySelectorAll("[role=alert]")].map((value) => value.textContent)).toEqual(["Not a folder"]);
	expect(field().value).toBe("/Volumes/Draft");
	expect(locked()).toEqual([false, false, false]);
	refusal = undefined;
	saving = later<void>();
	await click("Use default");
	expect(saved).toEqual(["/Volumes/LaCie Blu", ""]);
	expect(locked()).toEqual([true, true, true]);
	await saving.release();
	expect(alert()).toBeUndefined();
	expect(field().value).toBe("/Volumes/Work");
	expect(locked()).toEqual([false, false, false]);
});

test.each([["a folder", "/Volumes/LaCie Blu"], ["no display", false]] as const)(
	"a reset made while the system dialog is open stands when the dialog later answers with %s",
	async (_, late) => {
		const answer = later<string | false>();
		picked = answer.promise;
		const saved: string[] = [];
		const saving = later<void>();
		await show(
			<FolderRow
				label="Storage folder"
				reset
				saved="/Volumes/Work"
				onSave={async (value) => {
					saved.push(value);
					await saving.promise;
				}}
			/>,
		);
		await click("Choose storage folder…");
		await click("Use default");
		await answer.release(late);
		await saving.release();
		expect(saved).toEqual([""]);
		expect(at()).toBeUndefined();
		expect(asked("folders")).toEqual([]);
	},
);

test.each([["the system dialog", "/"], ["the list", false]] as const)(
	"a clone's folder chosen in %s keeps the repository's name and waits for Clone",
	async (_, answer) => {
		const cloned: string[][] = [];
		picked = answer;
		projects = "/";
		await show(
			<SetupProject opened={[]} starting={false} onClose={() => {}} onSetup={async (...value) => void cloned.push(value)} />,
		);
		await type(document.querySelector<HTMLInputElement>("input[placeholder='https://github.com/owner/name']")!, "https://github.com/owner/name");
		await click("Choose another folder…");
		if (answer === false) {
			await click("Folder: Volumes");
			await press("Enter");
		}
		expect(cloned).toEqual([]);
		const path = answer === false ? "/Volumes/name" : "/name";
		await click(`Clone to ${path}`);
		expect(cloned).toEqual([["https://github.com/owner/name", path]]);
	},
);
