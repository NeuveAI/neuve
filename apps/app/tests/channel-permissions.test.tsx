// Why: a channel's permissions decide what its agents do without asking, so the header must show only
// what the watch confirmed, send exactly what the owner saved, ask before Full access, keep an edit
// when unrelated metadata arrives, and let nobody else, or an older host, change them.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

import type { ChannelPermissions } from "@ace/channel/protocol";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
const { window } = dom;
Object.assign(globalThis, {
	window,
	location: window.location,
	document: window.document,
	navigator: window.navigator,
	getSelection: () => window.getSelection(),
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});
Object.assign(window, { matchMedia: globalThis.matchMedia });
pageGlobals(window);
Object.assign(globalThis, { customElements: window.customElements, IS_REACT_ACT_ENVIRONMENT: true });

const sent: unknown[] = [];
mock.module("../src/host", () => ({
	host: {
		status: "open",
		people: {},
		presence: {},
		channels: [],
		settingsVersion: 0,
		stalled: false,
		subscribe: () => () => {},
		channel: async (_id: string, request: unknown) => void sent.push(request),
		request: () => new Promise(() => {}),
	},
	onOpen: () => () => {},
	refused: async () => undefined,
	nativeToken: undefined,
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { publish } = await import("../src/details");
const { apply } = await import("../src/transcript");
const { ChannelAccess } = await import("../src/channel-access");

const CHANNEL = "c1";
const listing = { id: CHANNEL, name: "exports", owner: "me", host: "mac", state: "open", created: 0, project: "/p" };
const DEFAULT: ChannelPermissions = { mode: "default", allow: ["git status *"], ask: [], deny: [] };

let root: ReturnType<typeof createRoot> | undefined;
async function render(user: string, id = CHANNEL, tight = false) {
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<ChannelAccess channel={{ ...listing, id } as never} user={user} tight={tight} />));
}

const button = () => document.querySelector<HTMLButtonElement>("button[aria-label^='Permissions']")!;
const field = (name: string) =>
	[...document.querySelectorAll("textarea")].find((area) =>
		document.querySelector(`label[for='${area.id}']`)?.textContent?.startsWith(name)
	)!;
// The newest match, so a confirmation's Cancel is found over the dialog's beneath it.
const named = (text: string) =>
	[...document.querySelectorAll("button")].findLast((element) => element.textContent?.trim() === text);

async function click(element: HTMLElement) {
	await act(async () => element.click());
}

async function type(area: HTMLTextAreaElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(area, value);
		area.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}

beforeEach(() => {
	sent.length = 0;
	publish(CHANNEL, { permissions: DEFAULT, permissionsLive: true, isolated: false, shared: false, sharedLive: true });
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
});

test("the watch's metadata carries permissions and an unrelated event keeps them", () => {
	const empty = { items: [] } as never;
	const first = apply(empty, { kind: "metadata", chat: 0, name: "a", permissions: DEFAULT, isolated: true } as never);
	expect(first.permissions).toEqual(DEFAULT);
	expect(first.isolated).toBe(true);
	const renamed = apply(first, { kind: "metadata", chat: 0, name: "b" } as never);
	expect(renamed.permissions).toBe(first.permissions);
	const resent = apply(renamed, { kind: "metadata", chat: 0, name: "b", permissions: { ...DEFAULT } } as never);
	expect(resent.permissions).toBe(first.permissions);
	const changed = apply(resent, {
		kind: "metadata",
		chat: 0,
		name: "b",
		permissions: { ...DEFAULT, mode: "full-access" },
	} as never);
	expect(changed.permissions?.mode).toBe("full-access");
});

const OPENED = { permissions: DEFAULT, shared: false, isolated: false };
const mode = (value: string) => document.querySelector<HTMLInputElement>(`input[value='${value}']`)!;

test("the owner's save sends the trimmed lists and the access it was opened with", async () => {
	await render("me");
	await click(button());
	await click(mode("ask"));
	await type(field("Deny"), "  curl *  \n\n rm -rf * ");
	await click(named("Save")!);
	expect(sent).toEqual([{
		op: "permissions",
		author: "me",
		permissions: { mode: "ask", allow: ["git status *"], ask: [], deny: ["curl *", "rm -rf *"] },
		previous: OPENED,
	}]);
});

test("Full access waits for its own confirmation and shows only once the watch confirms it", async () => {
	await render("me");
	await click(button());
	await click(mode("full-access"));
	await click(named("Save")!);
	expect(document.body.textContent).toContain("as you, with your files, credentials and network");
	await click(named("Cancel")!);
	expect(sent).toEqual([]);
	await click(named("Save")!);
	await click(named("Turn on Full access")!);
	expect(sent).toEqual([{
		op: "permissions",
		author: "me",
		permissions: { ...DEFAULT, mode: "full-access" },
		previous: OPENED,
	}]);
	expect(button().getAttribute("aria-label")).toBe("Permissions: Default");
	await act(async () => publish(CHANNEL, { permissions: { ...DEFAULT, mode: "full-access" } }));
	expect(button().getAttribute("aria-label")).toBe("Permissions: Full access");
});

test("a narrow title bar's lock says that Full access is on", async () => {
	await render("me", CHANNEL, true);
	const lock = () => document.querySelector("button[aria-label^='Channel access']")!;
	expect(lock().getAttribute("aria-label")).toBe("Channel access");
	await act(async () => publish(CHANNEL, { permissions: { ...DEFAULT, mode: "full-access" } }));
	expect(lock().getAttribute("aria-label")).toBe("Channel access, Full access");
	expect(lock().hasAttribute("data-on")).toBe(true);
});

test("an edit survives metadata the watch re-sends while the dialog is open", async () => {
	await render("me");
	await click(button());
	await type(field("Ask"), "git push *");
	await act(async () => publish(CHANNEL, { permissions: { ...DEFAULT } }));
	expect(field("Ask").value).toBe("git push *");
	expect(named("Save")!.disabled).toBe(false);
});

test("access changed elsewhere stops the save, keeps the edit, and reopening shows the new settings", async () => {
	await render("me");
	await click(button());
	await type(field("Ask"), "git push *");
	await act(async () => publish(CHANNEL, { shared: true, permissions: { ...DEFAULT, deny: ["curl *"] } }));
	expect(document.querySelector("[role='alert']")?.textContent).toContain("Reopen");
	expect(named("Save")).toBeUndefined();
	expect(field("Ask").value).toBe("git push *");
	await click(named("Reopen")!);
	expect(field("Ask").value).toBe("");
	expect(field("Deny").value).toBe("curl *");
	expect(sent).toEqual([]);
});

test("a Full access confirmation over changed access sends nothing", async () => {
	await render("me");
	await click(button());
	await click(mode("full-access"));
	await click(named("Save")!);
	await act(async () => publish(CHANNEL, { isolated: true }));
	expect(named("Turn on Full access")!.disabled).toBe(true);
	await click(named("Turn on Full access")!);
	expect(sent).toEqual([]);
});

test("patterns past the host's limits can't be saved", async () => {
	await render("me");
	await click(button());
	await type(field("Allow"), "x".repeat(513));
	expect(document.querySelector("[role='alert']")?.textContent).toContain("512");
	expect(named("Save")!.disabled).toBe(true);
});

test("anyone but the owner reads the permissions and can't change them", async () => {
	await render("guest");
	await click(button());
	expect(description()).toBe("Only the channel owner can change this.");
	expect(document.activeElement!.getAttribute("role")).toBe("dialog");
	expect(field("Allow").readOnly).toBe(true);
	expect(field("Allow").value).toBe("git status *");
	expect(mode("full-access").disabled).toBe(true);
	expect(named("Save")).toBeUndefined();
	expect(sent).toEqual([]);
});

test("a host that doesn't report permissions can't have them set", async () => {
	publish(CHANNEL, { permissionsLive: false });
	await render("me");
	expect(button().disabled).toBe(true);
});

const dialogs = () => [...document.querySelectorAll("[role='dialog']")];
const description = () => dialogs().at(-1)!.querySelector("[data-slot='dialog-description']")!.textContent;

test("on the host, the Full access confirmation says what reaches this machine", async () => {
	await render("me");
	await click(button());
	await click(mode("full-access"));
	await click(named("Save")!);
	expect(description()).toBe(
		"Agents in this channel will run commands and change files without asking, on this machine as you, with your files, credentials and network, except where Ask and Deny rules apply.",
	);
});

test("in a sandbox, Full access stays inside it and says nothing about the host", async () => {
	publish(CHANNEL, { isolated: true });
	await render("me");
	await click(button());
	expect(document.body.textContent).not.toContain("this machine");
	await click(mode("full-access"));
	await click(named("Save")!);
	expect(description()).toBe(
		"Agents in this channel will run commands and change files without asking, inside this channel’s sandbox, except where Ask and Deny rules apply.",
	);
});

test("an empty dialog shows the owner example patterns and anyone else none", async () => {
	publish(CHANNEL, { permissions: { mode: "default", allow: [], ask: [], deny: [] } });
	await render("me");
	await click(button());
	expect(field("Allow").placeholder).toBe("git status *\nbun test *");
	await act(async () => root?.unmount());
	document.body.replaceChildren();
	await render("guest");
	await click(button());
	expect(field("Allow").placeholder).toBe("None");
});

const agentAccess = () => document.querySelector<HTMLButtonElement>("button[aria-label='Agent access']")!;

// Why: turning access off asks for no confirmation, so the control itself must say beforehand that
// work may start, and only to the owner, whose approved plans start, while there is access to turn off.
test("before turning agent access off, the owner alone reads that work may resume or start", async () => {
	const warned = async (user: string, shared: boolean | undefined) => {
		// An undefined field keeps its last value, as an unread setting does, so it needs a channel of its own.
		const id = shared === undefined ? "unread" : CHANNEL;
		await render(user, id);
		if (shared !== undefined) await act(async () => publish(CHANNEL, { shared }));
		const text = agentAccess().getAttribute("aria-description")!;
		await act(async () => root?.unmount());
		document.body.replaceChildren();
		return text.includes("Paused work may resume, and plans you approved may start.");
	};
	expect(await warned("me", true)).toBe(true);
	expect(await warned("me", false)).toBe(false);
	expect(await warned("me", undefined)).toBe(false);
	expect(await warned("guest", true)).toBe(false);
});

test("turning on agent access under Full access names the access that was confirmed", async () => {
	const full = { ...DEFAULT, mode: "full-access" as const };
	publish(CHANNEL, { permissions: full });
	await render("me");
	await click(agentAccess());
	expect(description()).toBe(
		"Teammates can run commands as you on this machine, with Neuve’s macOS permissions such as Screen Recording. Full access is on. Commands and file changes run without asking, with your files, credentials and network, except where Ask and Deny rules apply.",
	);
	await click(named("Turn on")!);
	expect(sent).toEqual([{
		op: "share",
		author: "me",
		shared: true,
		previous: { permissions: full, shared: false, isolated: false },
	}]);
});

test("turning on agent access names the confirmed access in any mode, and turning it off names none", async () => {
	await render("me");
	await click(agentAccess());
	await click(named("Turn on")!);
	expect(sent).toEqual([{ op: "share", author: "me", shared: true, previous: OPENED }]);
	await act(async () => publish(CHANNEL, { shared: true }));
	await click(agentAccess());
	expect(sent.at(-1)).toEqual({ op: "share", author: "me", shared: false });
});

test("a host without permissions turns agent access on with no access named", async () => {
	publish(CHANNEL, { permissionsLive: false });
	await render("me");
	await click(agentAccess());
	await click(named("Turn on")!);
	expect(sent).toEqual([{ op: "share", author: "me", shared: true }]);
});

test("a mode change during the agent access confirmation stops it", async () => {
	await render("me");
	await click(agentAccess());
	await act(async () => publish(CHANNEL, { permissions: { ...DEFAULT, mode: "full-access" } }));
	expect(named("Turn on")!.disabled).toBe(true);
	await click(named("Turn on")!);
	expect(sent).toEqual([]);
});

test("a rule change in the same mode during the agent access confirmation stops it", async () => {
	await render("me");
	await click(agentAccess());
	await act(async () => publish(CHANNEL, { permissions: { ...DEFAULT, deny: ["curl *"] } }));
	expect(document.querySelector("[role='alert']")?.textContent).toContain("access changed");
	await click(named("Turn on")!);
	expect(sent).toEqual([]);
});

test("in a sandbox, the agent access confirmation says commands stay inside it", async () => {
	publish(CHANNEL, { isolated: true });
	await render("me");
	await click(agentAccess());
	const text = dialogs().at(-1)!.textContent;
	expect(text).toContain("Teammates can run commands inside this channel’s sandbox.");
	expect(text).not.toContain("as you on this machine");
	expect(text).not.toContain("Screen Recording");
});

test("on the host, the agent access confirmation says commands run as the owner", async () => {
	await render("me");
	await click(agentAccess());
	const text = dialogs().at(-1)!.textContent;
	expect(text).toContain("Teammates can run commands as you on this machine");
	expect(text).not.toContain("sandbox");
});

test("in a sandbox under Full access, the agent access confirmation names no host reach", async () => {
	publish(CHANNEL, { isolated: true, permissions: { ...DEFAULT, mode: "full-access" } });
	await render("me");
	await click(agentAccess());
	expect(description()).toBe(
		"Teammates can run commands inside this channel’s sandbox. Full access is on. Commands and file changes run without asking, except where Ask and Deny rules apply.",
	);
});
