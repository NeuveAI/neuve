// Why: a folder setting must be settable without typing, and only a confirmed choice may be saved.
// A missing folder, a slow or failed reply and a refused choice must each leave the person able to
// go on, and Escape in the chooser must not close the settings or clone form behind it. Making a
// folder must never choose it or submit the form behind the chooser.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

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
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	IS_REACT_ACT_ENVIRONMENT: true,
});
Object.assign(window, { matchMedia: globalThis.matchMedia, ResizeObserver: globalThis.ResizeObserver });
for (const name of ["customElements", "HTMLElement", "HTMLInputElement", "Element", "Node", "NodeFilter", "Text", "Event", "KeyboardEvent", "MutationObserver"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}

const folders: Record<string, string[]> = {
	"/": ["Users", "Volumes"],
	"/Users": ["ana"],
	"/Users/ana": [".config", "code", "empty"],
	"/Users/ana/code": ["ace", "neuve"],
	"/Users/ana/code/ace": [],
	"/Users/ana/empty": [],
	"/Volumes": ["LaCie Blu"],
	"/Volumes/LaCie Blu": [],
};
let tree = structuredClone(folders);
const HOME = "/Users/ana";
type Sent = { op: string; path?: string; [key: string]: unknown };
const sent: Sent[] = [];
let projects = "~/code";
let refusal: string | undefined;
let unreachable = false;
/** Holds the reply for one path until released. */
const held = new Map<string, Promise<void>>();

mock.module("../src/host", () => ({
	nativeToken: undefined,
	onOpen: () => () => {},
	refused: async () => undefined,
	host: {
		status: "open",
		accounts: [],
		settingsVersion: 0,
		subscribe: () => () => {},
		request: async (request: Sent) => {
			sent.push(request);
			if (request.op === "folder") return projects;
			if (request.op === "settings") {
				return { providers: [], models: [], plugins: [], model: null, lanesFolder: "/Volumes/LaCie Blu", branchPrefix: "neuve" };
			}
			if (request.op === "preferences" && refusal) throw new Error(refusal);
			if (request.op === "folder-create") {
				const { parent, name } = request as unknown as { parent: string; name: string };
				const path = `${parent === "/" ? "" : parent}/${name}`;
				await held.get(path);
				if (tree[path]) throw new Error("That name is already in use. Choose another name.");
				tree[parent]!.push(name);
				tree[path] = [];
				return { path };
			}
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
useDesktop();

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ThemeProvider } = await import("@ace/ui");
const { Settings } = await import("../src/settings");
const { SetupProject } = await import("../src/setup-project");
const { FolderChooser } = await import("../src/folder-chooser");

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	sent.length = 0;
	tree = structuredClone(folders);
	held.clear();
	projects = "~/code";
	refusal = undefined;
	unreachable = false;
	useDesktop();
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 30)));
async function show(element: React.ReactNode) {
	root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => root!.render(element));
	await settle();
}
const button = (name: string) => {
	const found = [...document.querySelectorAll("button")].find((value) =>
		value.getAttribute("aria-label") === name || value.textContent?.trim() === name
	);
	if (!found) throw new Error(`No button ${name}`);
	return found;
};
async function click(name: string) {
	await act(async () => {
		button(name).focus();
		button(name).click();
	});
	await settle();
}
const input = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label='${label}']`)!;
const FILTER = "Filter folders or paste a path";
async function type(field: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(field, value);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}
async function press(target: Element, key: string) {
	await act(async () => void target.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
	await settle();
}
const at = () => document.querySelector("[role=group][aria-label^='Folders in ']")?.getAttribute("aria-label")?.slice("Folders in ".length);
const saves = () => sent.filter((request) => request.op === "preferences");
const dialogs = () => [...document.querySelectorAll("[role=dialog]")].filter((value) => !value.hasAttribute("data-closed")).length;
const settings = () =>
	show(
		<ThemeProvider>
			<Settings initialSection="general" onClose={() => root!.render(null)} />
		</ThemeProvider>,
	);

test("Projects folder is chosen by browsing, on another volume, and saved only once confirmed", async () => {
	await settings();
	await click("Choose projects folder…");
	expect(at()).toBe("/Users/ana/code");
	await click("Parent folder");
	await click("Parent folder");
	await click("Parent folder");
	expect(at()).toBe("/");
	expect(button("Parent folder").disabled).toBe(true);
	expect(document.activeElement?.getAttribute("aria-label")).toBe("Folders in /");
	await click("Volumes");
	await click("LaCie Blu");
	expect(saves()).toEqual([]);
	await click("Choose LaCie Blu");
	expect(saves()).toEqual([{ op: "preferences", folder: "/Volumes/LaCie Blu" }]);
	expect(dialogs()).toBe(1);
});

test("Escape and Cancel close only the chooser and save nothing", async () => {
	await settings();
	await click("Choose lanes folder…");
	expect(dialogs()).toBe(2);
	await press(input(FILTER), "Escape");
	expect(dialogs()).toBe(1);
	expect(document.activeElement).toBe(button("Choose lanes folder…"));
	await click("Choose lanes folder…");
	await click("Home folder");
	await click("Cancel");
	expect(dialogs()).toBe(1);
	expect(saves()).toEqual([]);
});

test("a refused folder keeps the chooser open to pick another", async () => {
	refusal = "Choose a lanes folder outside Git checkouts";
	await settings();
	await click("Choose lanes folder…");
	await click("Choose LaCie Blu");
	expect(document.querySelector("[role=alert]")?.textContent).toBe(refusal);
	refusal = undefined;
	await click("Home folder");
	await click("Choose ana");
	expect(saves().at(-1)).toEqual({ op: "preferences", lanesFolder: HOME });
	expect(dialogs()).toBe(1);
});

test("clearing Lanes folder still returns it to the default", async () => {
	await settings();
	await type(input("Lanes folder"), "");
	await click("Save");
	expect(saves()).toEqual([{ op: "preferences", lanesFolder: "" }]);
});

test("a missing folder opens at the nearest one above it", async () => {
	projects = "/Volumes/Gone/code";
	await settings();
	await click("Choose projects folder…");
	expect(at()).toBe("/Volumes");
	expect(document.querySelector("[role=alert]")).toBeNull();
});

test("a host that can't list any folder says so and can be tried again", async () => {
	unreachable = true;
	await settings();
	await click("Choose projects folder…");
	expect(document.querySelector("[role=alert]")?.textContent).toBe("Not connected to the host");
	expect(button("Choose folder").disabled).toBe(true);
	await click("Cancel");
	expect(dialogs()).toBe(1);
	await click("Choose projects folder…");
	unreachable = false;
	await click("Try again");
	expect(at()).toBe("/Users/ana/code");
	expect(document.querySelector("[role=alert]")).toBeNull();
	expect(saves()).toEqual([]);
});

test("only the latest request moves the chooser, and choosing waits for it", async () => {
	let release!: () => void;
	held.set("/Users/ana/code", new Promise<void>((resolve) => release = resolve));
	await show(<FolderChooser title="Open a folder" action="Open" onChoose={() => {}} onClose={() => {}} />);
	await click("code");
	expect(button("Open ana").disabled).toBe(true);
	await click("Parent folder");
	expect(at()).toBe("/Users");
	await act(async () => release());
	await settle();
	expect(at()).toBe("/Users");
});

test("filtering, hidden folders, a pasted path, an empty folder and the arrow keys", async () => {
	const chosen: string[] = [];
	await show(<FolderChooser title="Open a folder" action="Open" onChoose={(path) => void chosen.push(path)} onClose={() => {}} />);
	expect(document.activeElement).toBe(input(FILTER));
	expect(() => button(".config")).toThrow();
	await click("Show 1 hidden folder");
	button(".config");
	await press(input(FILTER), "ArrowDown");
	expect(document.activeElement).toBe(button("code"));
	await press(button("code"), "ArrowDown");
	expect(document.activeElement).toBe(button("empty"));
	await type(input(FILTER), "EMP");
	await press(input(FILTER), "Enter");
	expect(at()).toBe("/Users/ana/empty");
	expect(document.body.textContent).toContain("No folders in here");
	await type(input(FILTER), "~/nowhere");
	await press(input(FILTER), "Enter");
	expect(at()).toBe("/Users/ana/empty");
	expect(document.querySelector("[role=alert]")?.textContent).toBe("No folder at /Users/ana/nowhere");
	await type(input(FILTER), "~/code/ace");
	await press(input(FILTER), "Enter");
	expect(chosen).toEqual([]);
	await click("Open ace");
	expect(chosen).toEqual(["/Users/ana/code/ace"]);
});

test("a clone's destination is chosen in a browser and keeps the repository's name", async () => {
	const cloned: string[][] = [];
	await show(
		<SetupProject opened={[]} starting={false} onClose={() => {}} onSetup={async (...value) => void cloned.push(value)} />,
	);
	await type(document.querySelector<HTMLInputElement>("input[placeholder='https://github.com/owner/name']")!, "https://github.com/owner/name");
	await click("Choose another folder…");
	await click("Root");
	await click("Choose Root");
	expect(cloned).toEqual([]);
	button("Clone to /name");
	await click("Choose another folder…");
	await click("Volumes");
	await press(document.activeElement!, "Escape");
	expect(dialogs()).toBe(1);
	await click("Clone to /name");
	expect(cloned).toEqual([["https://github.com/owner/name", "/name"]]);
});

const NAME = "New folder name";
const created = () => sent.filter((request) => request.op === "folder-create");
/** Enter in a field submits its form, which jsdom leaves to the caller. */
const enter = async (field: HTMLInputElement) => {
	await act(async () => field.form!.requestSubmit());
	await settle();
};

test("a new folder needs only a name, opens once made and is saved only when chosen", async () => {
	await settings();
	await click("Choose lanes folder…");
	await click("New folder");
	expect(document.activeElement).toBe(input(NAME));
	expect(button("Create").disabled).toBe(true);
	await type(input(NAME), " lanes ");
	expect(button("Choose LaCie Blu").disabled).toBe(true);
	let release!: () => void;
	held.set("/Volumes/LaCie Blu/lanes", new Promise<void>((resolve) => release = resolve));
	await enter(input(NAME));
	expect(button("Creating…").disabled).toBe(true);
	await enter(input(NAME));
	await press(input(NAME), "Escape");
	expect(dialogs()).toBe(2);
	await act(async () => release());
	await settle();
	expect(created()).toEqual([{ op: "folder-create", parent: "/Volumes/LaCie Blu", name: "lanes" }]);
	expect(at()).toBe("/Volumes/LaCie Blu/lanes");
	expect(document.activeElement?.getAttribute("aria-label")).toBe("Folders in /Volumes/LaCie Blu/lanes");
	expect(saves()).toEqual([]);
	await click("Choose lanes");
	expect(saves()).toEqual([{ op: "preferences", lanesFolder: "/Volumes/LaCie Blu/lanes" }]);
});

test("a new folder can be cancelled, and a refused name can be corrected", async () => {
	await settings();
	await click("Choose projects folder…");
	await click("New folder");
	await type(input(NAME), "ace");
	await press(input(NAME), "Escape");
	expect(dialogs()).toBe(2);
	expect(document.activeElement).toBe(button("New folder"));
	await click("New folder");
	expect(input(NAME).value).toBe("");
	await type(input(NAME), "other");
	await click("Cancel new folder");
	expect(document.activeElement).toBe(button("New folder"));
	expect(created()).toEqual([]);
	await click("New folder");
	await type(input(NAME), "ace");
	await click("Create");
	expect(document.querySelector("[role=alert]")?.textContent).toBe("That name is already in use. Choose another name.");
	expect(input(NAME).value).toBe("ace");
	expect(document.activeElement).toBe(input(NAME));
	await type(input(NAME), "ace-2");
	expect(document.querySelector("[role=alert]")).toBeNull();
	await enter(input(NAME));
	expect(at()).toBe("/Users/ana/code/ace-2");
	await click("Cancel");
	expect(saves()).toEqual([]);
});

test("making a folder for a clone doesn't start the clone", async () => {
	const cloned: string[][] = [];
	await show(
		<SetupProject opened={[]} starting={false} onClose={() => {}} onSetup={async (...value) => void cloned.push(value)} />,
	);
	await type(document.querySelector<HTMLInputElement>("input[placeholder='https://github.com/owner/name']")!, "https://github.com/owner/name");
	await click("Choose another folder…");
	await click("New folder");
	await type(input(NAME), "clones");
	await enter(input(NAME));
	expect(cloned).toEqual([]);
	await click("Choose clones");
	await click("Clone to /Users/ana/code/clones/name");
	expect(cloned).toEqual([["https://github.com/owner/name", "/Users/ana/code/clones/name"]]);
});

test("the desktop's own dialog is used where there is one", async () => {
	let answer: string | null = null;
	useDesktop(async () => answer);
	await settings();
	await click("Choose projects folder…");
	expect(saves()).toEqual([]);
	answer = "/Users/ana/empty";
	await click("Choose projects folder…");
	expect(saves()).toEqual([{ op: "preferences", folder: "/Users/ana/empty" }]);
	refusal = "Not a folder";
	await click("Choose projects folder…");
	expect(document.querySelector("[role=alert]")?.textContent).toBe("Not a folder");
	expect(sent.some((request) => request.op === "folders")).toBe(false);
});
