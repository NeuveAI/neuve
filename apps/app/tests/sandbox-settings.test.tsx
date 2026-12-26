// Why: purging loses files for good, so only stopped sandboxes and ready worktrees a person picked may
// ever be sent, and only after a second confirmation. A refused setting, a failed read or a lost
// connection must leave the person able to try again, and each setting must be saved alone in the form
// the host accepts. Measuring worktrees is slow, so they wait until they are listed, and opening the list
// measures both kinds once. Worktrees and sandboxes share one list, so a problem with one must not hide or block the other.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import type {
	StoredWorktree,
	VmCleanup,
	VmGuest,
	VmStorage,
	WorktreeCleanup,
	WorktreeStorage,
} from "@ace/host/protocol";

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
for (const name of ["customElements", "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "HTMLFieldSetElement", "Element", "Node", "NodeFilter", "Text", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}
Object.assign(globalThis, { PointerEvent: window.MouseEvent });
Object.assign(window, { PointerEvent: window.MouseEvent });

const GIB = 2 ** 30;
const guest = (digit: string, channel: string, more: Partial<VmGuest> = {}): VmGuest => ({
	key: digit.repeat(64),
	channel,
	chat: 1,
	folder: "/Volumes/Work",
	state: "stopped",
	bytes: 2 * GIB,
	...more,
});
const A = guest("a", "deploy");
const B = guest("b", "search", { bytes: GIB });
const C = guest("c", "docs", { folder: "/Users/ana/Library", bytes: null });
const RUNNING = guest("d", "billing", { state: "running" });

const LANES = "/Volumes/Work/lanes";
const worktree = (digit: string, name: string, more: Partial<StoredWorktree> = {}): StoredWorktree => ({
	key: digit.repeat(64),
	project: "/Users/ana/code/shop",
	channel: "deploy",
	chat: 1,
	folder: LANES,
	path: `${LANES}/c1/${name}`,
	branch: `neuve/deploy/${name}`,
	state: "ready",
	bytes: 2 * GIB,
	...more,
});
const MAIN = worktree("1", "main");
const FIX = worktree("2", "fix", { chat: 2, bytes: GIB });
const OLD = worktree("3", "old", {
	folder: "/Users/ana/lanes",
	path: "/Users/ana/lanes/c0/old",
	chat: null,
	branch: null,
	state: "changed",
	bytes: null,
});

type Sent = { op: string; [key: string]: unknown };
let sent: Sent[] = [];
let storage: VmStorage;
let cleaned: VmCleanup;
let lanes: WorktreeStorage;
let lanesCleaned: WorktreeCleanup;
/** Whether a cleanup is running. As on the host, another one then finds the channel busy. */
let claimed = false;
/** What a running cleanup waits for before it ends. */
let working: Promise<void> | undefined;
/** What measuring the sandboxes waits for before it answers. */
let measuring: Promise<void> | undefined;
/** What the host answers an operation with instead of doing it. */
let refusing: Record<string, string> = {};
/** What the host's folder dialog answers; null is Cancel. */
let picked: string | null = null;
let canManageSandboxes: boolean | undefined;
const listeners = new Set<() => void>();
function announce() {
	host.settingsVersion++;
	for (const listener of listeners) listener();
}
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
		if (request.op === "vm-storage") {
			// The host reads its settings before it measures, so a slow answer can hold old ones.
			const found = structuredClone(storage);
			await measuring;
			return found;
		}
		if (request.op === "worktree-storage") return structuredClone(lanes);
		if (request.op === "vm-cleanup" || request.op === "worktree-cleanup") {
			if (claimed) throw new Error("This channel is busy.");
			claimed = true;
			await (working ?? new Promise((resolve) => setTimeout(resolve, 1)));
			claimed = false;
			// The host tells every app about a finished cleanup before it answers the one that asked.
			announce();
			return request.op === "vm-cleanup" ? cleaned : lanesCleaned;
		}
		if (request.op === "vm-configure") {
			const { op: _, ...change } = request;
			storage = { ...storage, ...change };
			// The host tells every app about a saved setting before it answers the one that asked.
			announce();
		}
		if (request.op === "folder") return "~/code";
		if (request.op === "folder-pick") return picked;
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

let root: ReturnType<typeof createRoot> | undefined;
beforeEach(() => {
	sent = [];
	refusing = {};
	picked = null;
	canManageSandboxes = true;
	claimed = false;
	working = undefined;
	measuring = undefined;
	host.status = "open";
	cleaned = { removed: 0, kept: [] };
	lanesCleaned = { removed: 0, kept: [] };
	lanes = { folder: LANES, worktrees: [MAIN, FIX, OLD] };
	storage = {
		enabled: true,
		available: true,
		hosted: false,
		runtime: "apple",
		folder: null,
		budgetBytes: null,
		bytes: 5 * GIB,
		guests: [A, B, RUNNING, C],
	};
});
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 30)));
async function open() {
	root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => root!.render(<ThemeProvider><Settings initialSection="general" onClose={() => {}} /></ThemeProvider>));
	await settle();
}
/** Tells the app the host changed, as its settings broadcast and its connection do. */
async function changed(status = "open") {
	host.status = status;
	await act(async () => announce());
	await settle();
}
const find = (name: string) =>
	[...document.querySelectorAll("button")].find((value) =>
		!value.closest("[data-closed]") && (value.getAttribute("aria-label") === name || value.textContent?.trim() === name)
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
/** Presses Escape, which closes the topmost dialog, and then `next` before that dialog is gone. */
async function escape(next?: HTMLElement) {
	await act(async () => {
		document.activeElement!.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
		);
		next?.click();
	});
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
type Kind = "Worktrees" | "Sandboxes";
const listed = (kind: Kind) => document.querySelector(`section[aria-label='${kind}']`)!;
const box = (name: string, kind: Kind = "Sandboxes") => {
	const label = [...listed(kind).querySelectorAll("label")].find((value) => value.textContent?.startsWith(name));
	if (!label) throw new Error(`No checkbox ${name} in ${kind}`);
	return label.querySelector("input")!;
};
const row = (name: string, kind?: Kind) => box(name, kind).closest("label")!.textContent;
const toggle = () => document.querySelector<HTMLElement>("[role=switch][aria-labelledby='sandboxes-label']")!;
const alert = () => document.querySelector("[role=alert]")?.textContent;
const text = () => document.body.textContent!;
const of = (op: string) => sent.filter((request) => request.op === op).map(({ op: _, ...rest }) => rest);
const BUDGET = "Sandbox budget (GiB)";
const FOLDER = "Choose sandbox folder…";
const MANAGE = "Manage storage…";

test("turning sandboxes off is saved alone, and a refusal leaves them on to try again", async () => {
	await open();
	expect(toggle().getAttribute("aria-checked")).toBe("true");
	expect(text()).toContain("Off runs their agents directly on this host, with your permissions.");
	refusing = { "vm-configure": "Settings are read-only" };
	await click(toggle());
	expect(alert()).toBe("Settings are read-only");
	expect(toggle().getAttribute("aria-checked")).toBe("true");
	refusing = {};
	await click(toggle());
	expect(of("vm-configure")).toEqual([{ enabled: false }, { enabled: false }]);
	expect(toggle().getAttribute("aria-checked")).toBe("false");
	expect(alert()).toBeUndefined();
});

test("a shared workspace's operator is told that off pauses agents", async () => {
	storage = { ...storage, hosted: true, runtime: "kvm" };
	await open();
	expect(text()).toContain("Off pauses new agent starts. Running agents and chat continue.");
	await click(toggle());
	expect(text()).toContain("New agent starts are paused. Running agents and chat continue.");
	expect(text()).not.toContain("with your permissions");
});

test("without a VM runtime sandboxes can only be turned off, the budget saved and only worktrees cleaned", async () => {
	storage = { ...storage, available: false, bytes: null, guests: [], problem: "The sandbox runtime is unavailable." };
	await open();
	const warning = () => document.querySelector(".text-warning-strong")?.textContent;
	expect(warning()).toContain("so agents run directly on this host, with your permissions.");
	expect(alert()).toBeUndefined();
	expect(text()).toContain("Size unknown");
	expect(text()).not.toContain("No sandboxes");
	storage = { ...storage, guests: [A] };
	await click("Try again");
	await click(toggle());
	expect(text()).toContain("so agents run directly on this host, with your permissions.");
	expect(warning()).toBeUndefined();
	expect(toggle().hasAttribute("data-disabled")).toBe(true);
	await type(BUDGET, "10");
	await click("Save");
	expect(of("vm-configure")).toEqual([{ enabled: false }, { budgetBytes: 10 * GIB }]);
	await click(MANAGE);
	expect(box("#deploy").disabled).toBe(true);
	expect(button("Prune").disabled).toBe(true);
	expect(button("Purge…").disabled).toBe(true);
	await click(box("#deploy, chat 1", "Worktrees"));
	expect(button("Prune").disabled).toBe(false);
});

test("the sandbox folder is picked, and returns to the default without typing", async () => {
	await open();
	expect(find("Use default")).toBeUndefined();
	await click(FOLDER);
	expect(of("folder-pick")).toEqual([{}]);
	expect(of("vm-configure")).toEqual([]);
	picked = "/Volumes/Work";
	refusing = { "vm-configure": "Choose an APFS volume" };
	await click(FOLDER);
	expect(alert()).toBe("Choose an APFS volume");
	refusing = {};
	await click(FOLDER);
	expect(alert()).toBeUndefined();
	expect(of("vm-configure").at(-1)).toEqual({ folder: "/Volumes/Work" });
	await click("Use default");
	expect(of("vm-configure").at(-1)).toEqual({ folder: null });
	expect(find("Use default")).toBeUndefined();
});

test("the sandbox folder can be picked before the sandboxes are measured, and a late measure keeps the choice", async () => {
	storage = { ...storage, folder: "/Volumes/Old" };
	let measure = () => {};
	measuring = new Promise((resolve) => {
		measure = resolve;
	});
	await open();
	const field = document.querySelector<HTMLInputElement>("input[aria-label='Sandbox folder']")!;
	const shown = () => [field.value, field.placeholder, field.readOnly, !!find("Use default")];
	expect(of("vm-storage")).toHaveLength(1);
	expect(of("folder-pick")).toEqual([]);
	await click(FOLDER);
	expect(of("folder-pick")).toEqual([{}]);
	// Cancelled, so the folder is still unknown: no default is claimed and none can be restored, by Enter either.
	await act(async () => field.form!.requestSubmit());
	await settle();
	expect(of("vm-configure")).toEqual([]);
	expect(shown()).toEqual(["", "Loading…", true, false]);
	picked = "/Volumes/Work";
	await click(FOLDER);
	expect(of("vm-configure")).toEqual([{ folder: "/Volumes/Work" }]);
	const saved = ["/Volumes/Work", "Default", false, true];
	expect(shown()).toEqual(saved);
	measure();
	await settle();
	expect(text()).toContain("5 GiB · 4 sandboxes · 1 running");
	expect(shown()).toEqual(saved);
});

test("a budget is saved in bytes, cleared as no limit, and never sent when it isn't a size", async () => {
	await open();
	for (const wrong of ["0", "-1", "lots", "1e300"]) {
		await type(BUDGET, wrong);
		await click("Save");
		expect(alert()).toContain("Enter a size in GiB above 0");
	}
	expect(of("vm-configure")).toEqual([]);
	await type(BUDGET, "4.5");
	await click("Save");
	expect(of("vm-configure")).toEqual([{ budgetBytes: 4_831_838_208 }]);
	expect(text()).toContain("5 GiB of 4.5 GiB");
	expect(text()).toContain("The budget is full.");
	await type(BUDGET, "");
	await click("Save");
	expect(of("vm-configure").at(-1)).toEqual({ budgetBytes: null });
	expect(text()).not.toContain("The budget is full.");
});

test("pruning sends only the stopped sandboxes picked, says which were kept and measures once after", async () => {
	await open();
	await click(MANAGE);
	expect(button("Prune").disabled).toBe(true);
	expect(box("#billing").disabled).toBe(true);
	await click(box("/Volumes/Work"));
	expect(text()).toContain("2 selected, 3 GiB");
	// One that appears after the pick, even in the same folder, was never picked.
	storage = { ...storage, guests: [...storage.guests, guest("e", "later")] };
	await changed();
	expect(box("#later").checked).toBe(false);
	cleaned = { removed: 1, kept: [{ channel: "search", chat: 1, reason: "It has an unsaved draft." }] };
	storage = { ...storage, guests: storage.guests.filter((value) => value !== A) };
	const reads = of("vm-storage").length;
	await click("Prune");
	expect(of("vm-cleanup")).toEqual([{ action: "prune", targets: [A.key, B.key] }]);
	expect(of("vm-storage")).toHaveLength(reads + 1);
	expect(of("worktree-cleanup")).toEqual([]);
	expect(text()).toContain("Removed 1 sandbox, kept 1.");
	expect(text()).toContain("#search, chat 1: It has an unsaved draft.");
	expect(listed("Sandboxes").textContent).not.toContain("#deploy");
});

test("purging waits for its own confirmation and leaves out one that started running", async () => {
	await open();
	await click(MANAGE);
	await click(box("#deploy"));
	await click(box("#search"));
	await click("Purge…");
	expect(text()).toContain("Purge 2 sandboxes?");
	await click("Cancel");
	await click("Purge…");
	await escape();
	expect(find("Purge 2 sandboxes")).toBeUndefined();
	expect(of("vm-cleanup")).toEqual([]);
	await click("Purge…");
	storage = { ...storage, guests: [{ ...A, state: "running" }, B] };
	await changed();
	cleaned = { removed: 1, kept: [] };
	await click("Purge 1 sandbox");
	expect(of("vm-cleanup")).toEqual([{ action: "purge", targets: [B.key], confirm: true }]);
	expect(text()).toContain("Removed 1 sandbox.");
});

test("closing the list ends the selection but not a running purge, which still blocks another", async () => {
	await open();
	await click(MANAGE);
	await click(box("#deploy"));
	await click("Purge…");
	let finish = () => {};
	working = new Promise((resolve) => {
		finish = resolve;
	});
	await click("Purge 1 sandbox");
	await escape();
	expect(find("Purging…")).toBeUndefined();
	await click(MANAGE);
	expect(button("Purging…").disabled).toBe(true);
	expect(box("#deploy").checked).toBe(false);
	expect(box("#search").disabled).toBe(true);
	cleaned = { removed: 1, kept: [] };
	storage = { ...storage, guests: [B] };
	finish();
	await settle();
	expect(text()).toContain("Removed 1 sandbox.");
	expect(box("#search").disabled).toBe(false);
	expect(button("Purge…").disabled).toBe(true);
	// Pressed as the list closes, Purge… neither opens it again nor asks.
	await click(box("#search"));
	await escape(button("Purge…"));
	expect(find("Purge…")).toBeUndefined();
	expect(find("Cancel")).toBeUndefined();
	expect(of("vm-cleanup")).toEqual([{ action: "purge", targets: [A.key], confirm: true }]);
});

test("results that arrive while the list is closed show when it next opens, and only until it closes", async () => {
	await open();
	await click(MANAGE);
	await click(box("#deploy, chat 2", "Worktrees"));
	await click(box("#search"));
	let finish = () => {};
	working = new Promise((resolve) => {
		finish = resolve;
	});
	await click("Prune");
	await escape();
	expect(find("Pruning…")).toBeUndefined();
	lanesCleaned = { removed: 0, kept: [{ path: FIX.path, reason: "It has uncommitted changes." }] };
	refusing = { "vm-cleanup": "Disconnected from the host" };
	finish();
	await settle();
	await click(MANAGE);
	expect(text()).toContain("Removed 0 worktrees, kept 1.");
	expect(text()).toContain(`${FIX.path}: It has uncommitted changes.`);
	expect(alert()).toBe("Sandboxes: Disconnected from the host");
	expect(box("#deploy, chat 2", "Worktrees").checked).toBe(false);
	expect(button("Prune").disabled).toBe(true);
	await escape();
	await click(MANAGE);
	expect(text()).not.toContain("Removed 0 worktrees");
	expect(text()).not.toContain("It has uncommitted changes.");
	expect(alert()).toBeUndefined();
	expect(of("worktree-cleanup")).toHaveLength(1);
	expect(of("vm-cleanup")).toHaveLength(1);
});

test("a cleanup that empties storage while the list is closed shows its result when the list next opens", async () => {
	lanes = { ...lanes, worktrees: [] };
	storage = { ...storage, guests: [A] };
	await open();
	await click(MANAGE);
	await click(box("#deploy"));
	let finish = () => {};
	working = new Promise((resolve) => {
		finish = resolve;
	});
	await click("Prune");
	await escape();
	cleaned = { removed: 1, kept: [] };
	storage = { ...storage, bytes: 0, guests: [] };
	finish();
	await settle();
	await click(MANAGE);
	expect(listed("Sandboxes").textContent).toBe("SandboxesNo sandboxes");
	expect(text()).toContain("Removed 1 sandbox.");
	await escape();
	await click(MANAGE);
	expect(text()).not.toContain("Removed 1 sandbox.");
});

test("a starting sandbox is shown and can't be cleaned until it stops", async () => {
	storage = { ...storage, guests: [A, B, { ...RUNNING, state: "starting" }] };
	await open();
	expect(text()).toContain("5 GiB · 3 sandboxes · 1 starting");
	await click(MANAGE);
	expect(row("#billing")).toBe("#billing, chat 1Starting2 GiB");
	expect(box("#billing").disabled).toBe(true);
	await click(box("/Volumes/Work"));
	expect(text()).toContain("2 selected, 3 GiB");
	// One that was picked while stopped starts before the next read.
	storage = { ...storage, guests: [{ ...A, state: "starting" }, B, RUNNING] };
	await click("Refresh");
	expect(row("#deploy")).toBe("#deploy, chat 1Starting2 GiB");
	expect(box("#deploy").disabled).toBe(true);
	expect(box("#deploy").checked).toBe(false);
	expect(row("#billing")).toBe("#billing, chat 1Running2 GiB");
	expect(text()).toContain("5 GiB · 3 sandboxes · 1 starting · 1 running");
	expect(text()).toContain("1 selected, 1 GiB");
	await click("Prune");
	expect(of("vm-cleanup")).toEqual([{ action: "prune", targets: [B.key] }]);
	storage = { ...storage, guests: [{ ...RUNNING, state: "stopped" }] };
	await click("Refresh");
	expect(box("#billing").disabled).toBe(false);
	expect(box("#billing").checked).toBe(false);
});

test("files whose container is gone count as used, say why they are kept and are never cleaned", async () => {
	const files = "/Volumes/Work/Neuve VMs-1/search";
	storage = { ...storage, budgetBytes: 5 * GIB, guests: [A, B, RUNNING] };
	await open();
	await click(MANAGE);
	await click(box("/Volumes/Work"));
	expect(text()).toContain("2 selected, 3 GiB");
	// The engine loses one that was already picked.
	storage = { ...storage, guests: [A, RUNNING, { ...B, state: "kept", folder: files }] };
	await click("Refresh");
	expect(text()).toContain("5 GiB of 5 GiB · 3 sandboxes · 1 running · 1 with files kept");
	expect(text()).toContain("The budget is full.");
	expect(row(files)).toBe(`${files}1 GiB`);
	expect(row("#search")).toBe("#search, chat 1Container gone · Files kept1 GiB");
	for (const name of [files, "#search"]) {
		expect(box(name).disabled).toBe(true);
		expect(box(name).checked).toBe(false);
	}
	expect(text()).toContain("1 selected, 2 GiB");
	await click("Prune");
	await click("Purge…");
	await click("Purge 1 sandbox");
	expect(of("vm-cleanup")).toEqual([
		{ action: "prune", targets: [A.key] },
		{ action: "purge", targets: [A.key], confirm: true },
	]);
});

test("disks are measured on opening General, and never for another section", async () => {
	await open();
	expect(of("vm-storage")).toHaveLength(1);
	await click("Plugins");
	await changed();
	await click("Beta");
	expect(of("vm-storage")).toHaveLength(1);
	await click("General");
	expect(of("vm-storage")).toHaveLength(2);
});

test("on another device both folders can be chosen, and stored work is neither shown nor measured", async () => {
	for (const answer of [undefined, false]) {
		canManageSandboxes = answer;
		await open();
		await changed("closed");
		await changed();
		expect(toggle()).toBeNull();
		expect(find(FOLDER)).toBeUndefined();
		expect(find(MANAGE)).toBeUndefined();
		expect(document.querySelector(`input[aria-label='${BUDGET}']`)).toBeNull();
		expect(text()).not.toContain("Sandboxes");
		expect(alert()).toBeUndefined();
		picked = "/Volumes/Work";
		await click("Choose projects folder…");
		expect(of("preferences").at(-1)).toEqual({ folder: "/Volumes/Work" });
		await click("Choose lanes folder…");
		expect(of("preferences").at(-1)).toEqual({ lanesFolder: "/Volumes/Work" });
		await act(async () => root?.unmount());
		document.body.replaceChildren();
	}
	expect(of("preferences")).toHaveLength(4);
	expect([...of("vm-storage"), ...of("worktree-storage")]).toEqual([]);
});

test("a failed cleanup says why, measures again and can be tried again", async () => {
	await open();
	await click(MANAGE);
	await click(box("#docs"));
	refusing = { "vm-cleanup": "Disconnected from the host" };
	const reads = of("vm-storage").length;
	await click("Prune");
	expect(alert()).toBe("Sandboxes: Disconnected from the host");
	expect(of("vm-storage")).toHaveLength(reads + 1);
	refusing = {};
	cleaned = { removed: 1, kept: [] };
	await click("Prune");
	expect(alert()).toBeUndefined();
	expect(of("vm-cleanup")).toEqual([
		{ action: "prune", targets: [C.key] },
		{ action: "prune", targets: [C.key] },
	]);
});

test("a failed read can be tried again, and a lost connection locks the settings until it returns", async () => {
	refusing = { "vm-storage": "Could not measure the sandboxes" };
	await open();
	expect(alert()).toBe("Could not measure the sandboxes");
	expect(toggle().hasAttribute("data-disabled")).toBe(true);
	expect(button(FOLDER).disabled).toBe(false);
	refusing = {};
	await click("Try again");
	expect(alert()).toBeUndefined();
	expect(text()).toContain("5 GiB · 4 sandboxes · 1 running");
	await click(MANAGE);
	await click(box("#deploy"));
	await changed("closed");
	expect(button("Prune").disabled).toBe(true);
	expect(toggle().hasAttribute("data-disabled")).toBe(true);
	expect(button(FOLDER).disabled).toBe(true);
	await changed("open");
	expect(button("Prune").disabled).toBe(false);
	expect(toggle().hasAttribute("data-disabled")).toBe(false);
});

test("with nothing stored the list says so for each kind, and can measure again", async () => {
	storage = { ...storage, bytes: 0, guests: [] };
	lanes = { ...lanes, worktrees: [] };
	await open();
	expect(text()).toContain("0 GiB · No sandboxes");
	await click(MANAGE);
	expect(listed("Worktrees").textContent).toBe("WorktreesNo worktrees");
	expect(listed("Sandboxes").textContent).toBe("SandboxesNo sandboxes");
	storage = { ...storage, bytes: 2 * GIB, guests: [A] };
	await click("Refresh");
	expect(box("#deploy").disabled).toBe(false);
});

test("an unavailable drive is never reported as empty, and can be measured again", async () => {
	storage = { ...storage, bytes: null, guests: [], problem: "Reconnect the drive" };
	await open();
	expect(alert()).toBe("Reconnect the drive");
	expect(text()).toContain("Size unknown");
	expect(text()).not.toContain("No sandboxes");
	const { problem: _, ...found } = storage;
	storage = { ...found, bytes: 2 * GIB, guests: [A] };
	await click("Try again");
	expect(alert()).toBeUndefined();
	expect(text()).toContain("2 GiB · 1 sandbox");
});

test("one unmeasured drive leaves the other sandboxes to clean, but a failed read leaves only worktrees", async () => {
	storage = { ...storage, bytes: null, guests: [A, RUNNING], problem: "Reconnect the drive" };
	await open();
	await click(MANAGE);
	await click(box("#deploy"));
	expect(alert()).toBe("Reconnect the drive");
	expect(button("Prune").disabled).toBe(false);
	storage = { ...storage, guests: [A, { ...RUNNING, state: "stopped" }] };
	await click("Refresh");
	expect(box("#billing").disabled).toBe(false);
	refusing = { "vm-storage": "Could not measure the sandboxes" };
	await click("Refresh");
	expect(box("#deploy").disabled).toBe(true);
	expect(button("Prune").disabled).toBe(true);
	expect(button("Purge…").disabled).toBe(true);
	await click(box("#deploy, chat 2", "Worktrees"));
	expect(text()).toContain("1 selected, 1 GiB");
	expect(button("Prune").disabled).toBe(false);
	await click(box("#deploy, chat 2", "Worktrees"));
	refusing = {};
	await click("Refresh");
	expect(box("#deploy").disabled).toBe(false);
	expect(box("#deploy").checked).toBe(false);
	expect(button("Prune").disabled).toBe(true);
});

test("a pick ends with its item's eligibility and never returns by itself, while the others stand", async () => {
	await open();
	await click(MANAGE);
	await click(box(LANES, "Worktrees"));
	await click(box("#deploy"));
	expect(text()).toContain("3 selected, 5 GiB");
	lanes = { ...lanes, worktrees: [{ ...MAIN, state: "busy" }, FIX, OLD] };
	storage = { ...storage, guests: [{ ...A, state: "running" }, B, RUNNING, C] };
	await changed();
	expect(text()).toContain("1 selected, 1 GiB");
	lanes = { ...lanes, worktrees: [MAIN, FIX, OLD] };
	storage = { ...storage, guests: [A, B, RUNNING, C] };
	await changed();
	for (const returned of [box("#deploy, chat 1", "Worktrees"), box("#deploy")]) {
		expect(returned.disabled).toBe(false);
		expect(returned.checked).toBe(false);
	}
	expect(box("#deploy, chat 2", "Worktrees").checked).toBe(true);
	await click("Prune");
	expect(of("worktree-cleanup")).toEqual([{ action: "prune", targets: [FIX.key] }]);
	expect(of("vm-cleanup")).toEqual([]);
});

test("a purge question closes when its last pick ends, and a new pick doesn't open it again", async () => {
	await open();
	await click(MANAGE);
	await click(box("#deploy"));
	await click("Purge…");
	button("Purge 1 sandbox");
	storage = { ...storage, guests: [{ ...A, state: "running" }, B] };
	await changed();
	expect(find("Cancel")).toBeUndefined();
	await click(box("#search"));
	expect(find("Cancel")).toBeUndefined();
	expect(button("Purge…").disabled).toBe(false);
	expect(of("vm-cleanup")).toEqual([]);
});

test("worktrees are measured only while they are listed, and opening the list measures sandboxes again", async () => {
	const reads = () => [of("worktree-storage").length, of("vm-storage").length];
	await open();
	await changed();
	expect(reads()).toEqual([0, 2]);
	storage = { ...storage, guests: [{ ...RUNNING, state: "stopped" }] };
	await click(MANAGE);
	expect(reads()).toEqual([1, 3]);
	expect(box("#billing").disabled).toBe(false);
	await click("Refresh");
	expect(reads()).toEqual([2, 4]);
	await escape();
	expect(find("Prune")).toBeUndefined();
	await changed();
	expect(reads()).toEqual([2, 5]);
	await click(MANAGE);
	expect(reads()).toEqual([3, 6]);
});

test("both kinds are cleaned from one selection, and one that fails doesn't stop the other", async () => {
	await open();
	await click(MANAGE);
	await click(box("#deploy, chat 1", "Worktrees"));
	await click(box("#search", "Sandboxes"));
	expect(text()).toContain("2 selected, 3 GiB");
	await click("Purge…");
	expect(text()).toContain("Purge 1 worktree and 1 sandbox?");
	expect(text()).toContain("Uncommitted changes in worktrees are saved in the project first.");
	expect(text()).toContain("Drafts and commits in sandboxes are saved in the project first.");
	cleaned = { removed: 1, kept: [] };
	lanesCleaned = { removed: 1, kept: [] };
	await click("Purge 1 worktree and 1 sandbox");
	expect(of("worktree-cleanup")).toEqual([{ action: "purge", targets: [MAIN.key], confirm: true }]);
	expect(of("vm-cleanup")).toEqual([{ action: "purge", targets: [B.key], confirm: true }]);
	expect(alert()).toBeUndefined();
	expect(text()).toContain("Removed 1 worktree.");
	expect(text()).toContain("Removed 1 sandbox.");
	refusing = { "worktree-cleanup": "Storage has changed." };
	await click("Prune");
	expect(alert()).toBe("Worktrees: Storage has changed.");
	expect(text()).toContain("Removed 1 sandbox.");
	expect(text()).not.toContain("Removed 1 worktree.");
});

test("worktrees show where and whose they are, even when sandboxes can't be read", async () => {
	refusing = { "vm-storage": "Could not measure the sandboxes" };
	await open();
	await click(MANAGE);
	expect(row(LANES, "Worktrees")).toBe(`${LANES}3 GiB`);
	expect(row("#deploy, chat 2", "Worktrees")).toBe("#deploy, chat 2shop · neuve/deploy/fix1 GiB");
	expect(row(OLD.folder, "Worktrees")).toBe(`${OLD.folder}size unknown`);
	expect(row("#deployChanged", "Worktrees")).toBe(
		"#deployChanged since it was made · shop · Detached HEADsize unknown",
	);
	// Full paths wait behind one control per location, for protected worktrees too.
	expect([...listed("Worktrees").querySelectorAll("details")].map((value) => [value.open, value.textContent])).toEqual([
		[false, `Paths#deploy, chat 1: ${MAIN.path}#deploy, chat 2: ${FIX.path}`],
		[false, `Paths#deploy: ${OLD.path}`],
	]);
	await click(box("#deploy, chat 2", "Worktrees"));
	expect(button("Prune").disabled).toBe(false);
});

test("worktrees under 1 MiB show their real size in each row, folder and total", async () => {
	const KIB = 2 ** 10;
	const earlier = "/Users/ana/lanes";
	const small = (digit: string, folder: string, kib: number) =>
		worktree(digit, `w${digit}`, { channel: `c${digit}`, folder, path: `${folder}/w${digit}`, bytes: kib * KIB });
	lanes = {
		...lanes,
		worktrees: [small("4", LANES, 8), small("5", LANES, 8), small("6", LANES, 8), small("7", earlier, 12), small("8", earlier, 12)],
	};
	storage = { ...storage, guests: [{ ...A, bytes: KIB * KIB }] };
	await open();
	await click(MANAGE);
	expect(row("#c4", "Worktrees")).toBe("#c4, chat 1shop · neuve/deploy/w48 KiB");
	expect(row("#c7", "Worktrees")).toBe("#c7, chat 1shop · neuve/deploy/w712 KiB");
	expect(row(LANES, "Worktrees")).toBe(`${LANES}24 KiB`);
	expect(row(earlier, "Worktrees")).toBe(`${earlier}24 KiB`);
	expect(listed("Worktrees").textContent).toStartWith("Worktrees48 KiB");
	expect(row("#deploy")).toBe("#deploy, chat 11 MiB");
	await click(box(LANES, "Worktrees"));
	await click(box(earlier, "Worktrees"));
	expect(text()).toContain("5 selected, 48 KiB");
});

test("only ready worktrees can be picked, and one that comes into use is dropped", async () => {
	const states = ["busy", "external", "locked", "changed", "missing"] as const;
	lanes = {
		...lanes,
		worktrees: [MAIN, FIX, ...states.map((state, index) => worktree(String(index + 4), state, { channel: state, state }))],
	};
	await open();
	await click(MANAGE);
	await click(box(LANES, "Worktrees"));
	expect(text()).toContain("2 selected, 3 GiB");
	for (const state of states) {
		expect(box(`#${state}`, "Worktrees").disabled).toBe(true);
		expect(box(`#${state}`, "Worktrees").checked).toBe(false);
	}
	lanes = { ...lanes, worktrees: [{ ...MAIN, state: "busy" }, FIX] };
	await click("Refresh");
	expect(row("#deploy, chat 1", "Worktrees")).toContain("In use · shop");
	expect(text()).toContain("1 selected, 1 GiB");
	lanesCleaned = { removed: 0, kept: [{ path: FIX.path, reason: "It has uncommitted changes." }] };
	await click("Prune");
	expect(of("worktree-cleanup")).toEqual([{ action: "prune", targets: [FIX.key] }]);
	expect(of("vm-cleanup")).toEqual([]);
	expect(text()).toContain("Removed 0 worktrees, kept 1.");
	expect(text()).toContain(`${FIX.path}: It has uncommitted changes.`);
});

test("purging worktrees waits for its own confirmation, and a refusal can be tried again", async () => {
	await open();
	await click(MANAGE);
	await click(box("#deploy, chat 1", "Worktrees"));
	await click("Purge…");
	expect(text()).toContain("Purge 1 worktree?");
	await click("Cancel");
	expect(of("worktree-cleanup")).toEqual([]);
	refusing = { "worktree-cleanup": "Disconnected from the host" };
	await click("Purge…");
	await click("Purge 1 worktree");
	expect(alert()).toBe("Worktrees: Disconnected from the host");
	refusing = {};
	lanesCleaned = { removed: 1, kept: [] };
	await click("Purge…");
	await click("Purge 1 worktree");
	const purge = { action: "purge", targets: [MAIN.key], confirm: true };
	expect(of("worktree-cleanup")).toEqual([purge, purge]);
	expect(alert()).toBeUndefined();
	expect(text()).toContain("Removed 1 worktree.");
});

test("worktrees that could not be read are never reported as none, and can be read again", async () => {
	refusing = { "worktree-storage": "Reconnect the drive" };
	await open();
	await click(MANAGE);
	expect(alert()).toBe("Reconnect the drive");
	expect(text()).not.toContain("No worktrees");
	refusing = {};
	lanes = { folder: LANES, worktrees: [], problem: "Could not read the worktrees for #search." };
	await click("Refresh");
	expect(alert()).toBe("Could not read the worktrees for #search.");
	expect(text()).not.toContain("No worktrees");
	lanes = { folder: LANES, worktrees: [] };
	await click("Refresh");
	expect(alert()).toBeUndefined();
	expect(text()).toContain("No worktrees");
});
