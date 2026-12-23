// Why: purging loses files for good, so only stopped sandboxes a person picked may ever be sent, and
// only after a second confirmation. A refused setting, a failed read or a lost connection must leave
// the person able to try again, and each setting must be saved alone in the form the host accepts.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import type { VmCleanup, VmGuest, VmStorage } from "@ace/host/protocol";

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
for (const name of ["customElements", "HTMLElement", "HTMLInputElement", "Element", "Node", "NodeFilter", "Text", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver"]) {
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

type Sent = { op: string; [key: string]: unknown };
let sent: Sent[] = [];
let storage: VmStorage;
/** Holds the host's measure, which has already read its settings, until released. */
let measuring: Promise<void> | undefined;
let cleaned: VmCleanup | Promise<VmCleanup>;
/** What the host answers an operation with instead of doing it. */
let refusing: Record<string, string> = {};
/** What the host's folder dialog answers; null is Cancel. */
let picked: string | null = null;
let canManageSandboxes: boolean | undefined;
const listeners = new Set<() => void>();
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
			const measured = structuredClone(storage);
			await measuring;
			return measured;
		}
		if (request.op === "vm-cleanup") return cleaned;
		if (request.op === "vm-configure") {
			const { op: _, ...change } = request;
			storage = { ...storage, ...change };
			// The host tells its apps that settings changed before it answers.
			host.settingsVersion++;
			for (const listener of listeners) listener();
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
	measuring = undefined;
	canManageSandboxes = true;
	host.status = "open";
	cleaned = { removed: 0, kept: [] };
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
	host.settingsVersion++;
	await act(async () => {
		for (const listener of listeners) listener();
	});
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
async function type(label: string, value: string) {
	const field = document.querySelector<HTMLInputElement>(`input[aria-label='${label}']`)!;
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(field, value);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}
const box = (name: string) => {
	const label = [...document.querySelectorAll("label")].find((value) => value.textContent?.startsWith(name));
	if (!label) throw new Error(`No checkbox ${name}`);
	return label.querySelector("input")!;
};
const toggle = () => document.querySelector<HTMLElement>("[role=switch][aria-labelledby='sandboxes-label']")!;
const alert = () => document.querySelector("[role=alert]")?.textContent;
const text = () => document.body.textContent!;
const of = (op: string) => sent.filter((request) => request.op === op).map(({ op: _, ...rest }) => rest);
const BUDGET = "Storage budget (GiB)";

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

test("without a VM runtime sandboxes can only be turned off, the budget saved and nothing cleaned", async () => {
	storage = { ...storage, available: false };
	await open();
	expect(text()).toContain("New channels can't start until it returns or you turn this off.");
	await click(toggle());
	expect(text()).toContain("so new channels' agents run directly on this host, with your permissions.");
	expect(toggle().hasAttribute("data-disabled")).toBe(true);
	await type(BUDGET, "10");
	await click("Save");
	expect(of("vm-configure")).toEqual([{ enabled: false }, { budgetBytes: 10 * GIB }]);
	await click("Manage…");
	await click(box("#deploy"));
	expect(button("Prune").disabled).toBe(true);
	expect(button("Purge…").disabled).toBe(true);
});

test("the storage folder is picked, and returns to the default without typing", async () => {
	await open();
	expect(find("Use default")).toBeUndefined();
	await click("Choose storage folder…");
	expect(of("folder-pick")).toEqual([{}]);
	expect(of("vm-configure")).toEqual([]);
	picked = "/Volumes/Work";
	refusing = { "vm-configure": "Choose an APFS volume" };
	await click("Choose storage folder…");
	expect(alert()).toBe("Choose an APFS volume");
	refusing = {};
	await click("Choose storage folder…");
	expect(alert()).toBeUndefined();
	expect(of("vm-configure").at(-1)).toEqual({ folder: "/Volumes/Work" });
	await click("Use default");
	expect(of("vm-configure").at(-1)).toEqual({ folder: null });
	expect(find("Use default")).toBeUndefined();
});

test("the storage folder can be picked while the sandboxes are still measured, and a late measure keeps it", async () => {
	const field = () => document.querySelector<HTMLInputElement>("input[aria-label='Storage folder']")!;
	/** Holds the measures asked from now on. */
	const hold = () => {
		let release!: () => void;
		measuring = new Promise<void>((resolve) => release = resolve);
		return async () => (release(), settle());
	};
	const before = hold();
	storage = { ...storage, folder: "/Volumes/Old" };
	await open();
	expect(of("folder-pick")).toEqual([]);
	expect(field().placeholder).toBe("Loading…");
	expect(find("Use default")).toBeUndefined();
	// Enter in the read-only field, then Cancel in the dialog.
	await act(async () => field().form!.requestSubmit());
	await click("Choose storage folder…");
	expect(of("folder-pick")).toEqual([{}]);
	expect(of("vm-configure")).toEqual([]);
	const after = hold();
	picked = "/Volumes/Work";
	await click("Choose storage folder…");
	expect(of("vm-configure")).toEqual([{ folder: "/Volumes/Work" }]);
	expect(field().value).toBe("/Volumes/Work");
	await after();
	expect(text()).toContain("5 GiB · 4 sandboxes");
	// The first measure read the old folder and answers last.
	await before();
	expect(field().value).toBe("/Volumes/Work");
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

test("pruning sends only the stopped sandboxes picked, and says which were kept", async () => {
	await open();
	await click("Manage…");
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
	expect(of("vm-storage").length).toBeGreaterThan(reads);
	expect(text()).toContain("Removed 1 sandbox, kept 1.");
	expect(text()).toContain("#search, chat 1: It has an unsaved draft.");
	expect(text()).not.toContain("#deploy");
});

test("purging waits for its own confirmation and leaves out one that started running", async () => {
	await open();
	await click("Manage…");
	await click(box("#deploy"));
	await click(box("#search"));
	await click("Purge…");
	expect(text()).toContain("Purge 2 sandboxes?");
	await click("Cancel");
	await click("Purge…");
	await act(async () => void document.activeElement!.dispatchEvent(
		new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
	));
	await settle();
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

test("a starting sandbox is shown and can't be cleaned until it stops", async () => {
	storage = { ...storage, guests: [A, B, { ...RUNNING, state: "starting" }] };
	await open();
	expect(text()).toContain("5 GiB · 3 sandboxes · 1 starting");
	await click("Manage…");
	const row = (name: string) => box(name).closest("label")!.textContent;
	expect(row("#billing")).toBe("#billingStarting · 2 GiB");
	expect(box("#billing").disabled).toBe(true);
	await click(box("/Volumes/Work"));
	expect(text()).toContain("2 selected, 3 GiB");
	// One that was picked while stopped starts before the next read.
	storage = { ...storage, guests: [{ ...A, state: "starting" }, B, RUNNING] };
	await click("Refresh");
	expect(row("#deploy")).toBe("#deployStarting · 2 GiB");
	expect(box("#deploy").disabled).toBe(true);
	expect(box("#deploy").checked).toBe(false);
	expect(row("#billing")).toBe("#billingRunning · 2 GiB");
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
	const row = (name: string) => box(name).closest("label")!.textContent;
	storage = { ...storage, budgetBytes: 5 * GIB, guests: [A, B, RUNNING] };
	await open();
	await click("Manage…");
	await click(box("/Volumes/Work"));
	expect(text()).toContain("2 selected, 3 GiB");
	// The engine loses one that was already picked.
	storage = { ...storage, guests: [A, RUNNING, { ...B, state: "kept", folder: files }] };
	await click("Refresh");
	expect(text()).toContain("5 GiB of 5 GiB · 3 sandboxes · 1 running · 1 with files kept");
	expect(text()).toContain("The budget is full.");
	expect(row(files)).toBe(`${files}1 GiB`);
	expect(row("#search")).toBe("#searchContainer gone · Files kept · 1 GiB");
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

test("on another device the projects folder can be chosen, and sandboxes are neither shown nor measured", async () => {
	for (const answer of [undefined, false]) {
		canManageSandboxes = answer;
		await open();
		await changed("closed");
		await changed();
		expect(toggle()).toBeNull();
		expect(find("Choose storage folder…")).toBeUndefined();
		expect(document.querySelector(`input[aria-label='${BUDGET}']`)).toBeNull();
		expect(text()).not.toContain("Sandboxes");
		expect(alert()).toBeUndefined();
		picked = "/Volumes/Work";
		await click("Choose projects folder…");
		expect(of("preferences").at(-1)).toEqual({ folder: "/Volumes/Work" });
		await act(async () => root?.unmount());
		document.body.replaceChildren();
	}
	expect(of("preferences")).toHaveLength(2);
	expect(of("vm-storage")).toEqual([]);
});

test("a failed cleanup says why and can be tried again", async () => {
	await open();
	await click("Manage…");
	await click(box("#docs"));
	refusing = { "vm-cleanup": "Disconnected from the host" };
	await click("Prune");
	expect(alert()).toBe("Disconnected from the host");
	refusing = {};
	cleaned = { removed: 1, kept: [] };
	await click("Prune");
	expect(alert()).toBeUndefined();
	expect(of("vm-cleanup")).toEqual([
		{ action: "prune", targets: [C.key] },
		{ action: "prune", targets: [C.key] },
	]);
});

/** Closes the sandbox list, leaving Settings open behind it. */
const closeList = () =>
	click(
		[...document.querySelectorAll("[role=dialog]")]
			.find((value) => !value.hasAttribute("data-closed") && value.textContent!.startsWith("Sandboxes"))!
			.querySelector<HTMLElement>("[data-slot=dialog-close]")!,
	);

test("a cleanup that ends while the list is closed says what it kept on the next open, and only then", async () => {
	let finish!: (result: VmCleanup) => void;
	cleaned = new Promise<VmCleanup>((resolve) => finish = resolve);
	await open();
	await click("Manage…");
	await click(box("#search"));
	await click("Prune");
	await closeList();
	// Opening it early neither ends the wait nor lets the cleanup be sent again.
	await click("Manage…");
	expect(button("Pruning…").disabled).toBe(true);
	await closeList();
	finish({ removed: 0, kept: [{ channel: "search", chat: 1, reason: "It has an unsaved draft." }] });
	await settle();
	await click("Manage…");
	expect(text()).toContain("Removed 0 sandboxes, kept 1.");
	expect(text()).toContain("#search, chat 1: It has an unsaved draft.");
	await closeList();
	await click("Manage…");
	expect(text()).not.toContain("It has an unsaved draft.");
	expect(of("vm-cleanup")).toHaveLength(1);
});

test("a cleanup that empties the list while it is closed can still be read, once", async () => {
	let finish!: (result: VmCleanup) => void;
	cleaned = new Promise<VmCleanup>((resolve) => finish = resolve);
	storage = { ...storage, guests: [A] };
	await open();
	await click("Manage…");
	await click(box("#deploy"));
	await click("Prune");
	await closeList();
	storage = { ...storage, bytes: 0, guests: [] };
	finish({ removed: 1, kept: [] });
	await settle();
	await click("Manage…");
	expect(text()).toContain("Removed 1 sandbox.");
	await closeList();
	expect(find("Manage…")).toBeUndefined();
});

test("a failed read can be tried again, and a lost connection locks the settings until it returns", async () => {
	refusing = { "vm-storage": "Could not measure the sandboxes" };
	await open();
	expect(alert()).toBe("Could not measure the sandboxes");
	expect(toggle().hasAttribute("data-disabled")).toBe(true);
	// Picking a folder needs the connection, not the measure.
	expect(button("Choose storage folder…").disabled).toBe(false);
	await changed("closed");
	expect(button("Choose storage folder…").disabled).toBe(true);
	await changed("open");
	refusing = {};
	await click("Try again");
	expect(alert()).toBeUndefined();
	expect(text()).toContain("5 GiB · 4 sandboxes · 1 running");
	await click("Manage…");
	await click(box("#deploy"));
	await changed("closed");
	expect(button("Prune").disabled).toBe(true);
	expect(toggle().hasAttribute("data-disabled")).toBe(true);
	await changed("open");
	expect(button("Prune").disabled).toBe(false);
	expect(toggle().hasAttribute("data-disabled")).toBe(false);
});

test("with nothing stored there is nothing to manage, only to measure again", async () => {
	storage = { ...storage, bytes: 0, guests: [] };
	await open();
	expect(text()).toContain("0 GiB · No sandboxes");
	expect(find("Manage…")).toBeUndefined();
	storage = { ...storage, bytes: 2 * GIB, guests: [A] };
	await click("Refresh");
	button("Manage…");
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

test("one unmeasured drive leaves the other sandboxes to clean, but a failed read leaves none", async () => {
	storage = { ...storage, bytes: null, guests: [A, RUNNING], problem: "Reconnect the drive" };
	await open();
	await click("Manage…");
	await click(box("#deploy"));
	expect(alert()).toBe("Reconnect the drive");
	expect(button("Prune").disabled).toBe(false);
	storage = { ...storage, guests: [A, { ...RUNNING, state: "stopped" }] };
	await click("Refresh");
	expect(box("#billing").disabled).toBe(false);
	refusing = { "vm-storage": "Could not measure the sandboxes" };
	await click("Refresh");
	expect(button("Prune").disabled).toBe(true);
	expect(button("Purge…").disabled).toBe(true);
	refusing = {};
	await click("Refresh");
	expect(button("Prune").disabled).toBe(false);
});
