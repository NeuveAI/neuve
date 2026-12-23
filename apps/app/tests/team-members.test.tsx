// Why: adding someone opens a whole project to them, and removing them has to be believed. The owner
// must add exactly the account they confirmed, be told an outcome only once the service's own list
// shows it, and nobody else may see the action or a name. The real page code runs here against a
// stand-in for the service's side of the contract.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

const ORIGIN = "https://team.example.com";
const CHANNEL = "0123456789abcdef";
const dom = new JSDOM("<!doctype html><body></body>", { url: `${ORIGIN}/`, pretendToBeVisual: true });
const { window } = dom;
const reload = mock(() => {});
class Observer {
	observe() {}
	unobserve() {}
	disconnect() {}
}
for (const name of ["HTMLElement", "HTMLInputElement", "HTMLButtonElement", "Element", "Node", "NodeFilter", "Text", "Event", "KeyboardEvent", "MouseEvent", "FocusEvent", "MutationObserver", "DocumentFragment", "ShadowRoot", "customElements", "CSSStyleSheet", "localStorage", "sessionStorage", "history", "document", "navigator"]) {
	Object.defineProperty(globalThis, name, { value: window[name as keyof typeof window], configurable: true, writable: true });
}
Object.assign(window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), ResizeObserver: Observer, PointerEvent: window.MouseEvent });
Object.assign(window.Element.prototype, { getAnimations: () => [], scrollIntoView() {} });
Object.assign(globalThis, {
	window,
	location: { origin: ORIGIN, host: "team.example.com", protocol: "https:", href: `${ORIGIN}/`, pathname: "/", search: "", hash: "", reload },
	matchMedia: window.matchMedia,
	ResizeObserver: Observer,
	PointerEvent: window.MouseEvent,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	IS_REACT_ACT_ENVIRONMENT: true,
});
mock.module("../src/host", () => ({
	host: { status: "open", settingsVersion: 0, channels: [], subscribe: () => () => {}, request: () => new Promise(() => {}) },
	onOpen: () => () => {},
	refused: async () => undefined,
	nativeToken: undefined,
}));

type Person = { id: number; login: string };
type Ask = { op: string; id?: number; login?: string };
/** GitHub's accounts as they are now, and whom the service admits under the name it last saw. */
let github: Person[] = [];
let admitted: Person[] = [];
let asks: Ask[] = [];
/** What `/ws` says of this browser. */
let session: { status?: number; headers: Record<string, string> };
/** Stands in for the service's next answers, in turn; undefined lets the service answer. */
let faults: ((obey: () => Response) => Response | Promise<Response>)[] = [];
const refusal = (status: number, error: string) => Response.json({ error }, { status });

function obey({ op, id, login }: Ask): Response {
	const account = github.find((value) => op === "lookup" ? value.login === login : value.id === id);
	if (op === "lookup") return account ? Response.json(account) : refusal(404, "No GitHub user has that name.");
	if (op === "add") {
		if (account?.login !== login) return refusal(409, "That username belongs to a different account now.");
		admitted = [...admitted.filter((value) => value.id !== id), account!];
	}
	if (op === "remove") admitted = admitted.filter((value) => value.id !== id);
	return Response.json({ members: admitted });
}
Object.assign(globalThis, {
	fetch: async (url: string, init?: RequestInit) => {
		if (url === "/ws") return new Response(null, { status: session.status ?? 200, headers: session.headers });
		expect([url, init!.method, init!.redirect, init!.headers]).toEqual(["/auth/members", "POST", "error", { "content-type": "application/json" }]);
		const ask = JSON.parse(String(init!.body)) as Ask;
		asks.push(ask);
		const fault = faults.shift();
		return fault ? fault(() => obey(ask)) : obey(ask);
	},
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Layout } = await import("@ace/ui");
const { enter } = await import("../src/hosted");
const { Navigation } = await import("../src/navigation");
const { InviteTeammate } = await import("../src/team-members");

let root: ReturnType<typeof createRoot> | undefined;
const settle = (ms = 20) => act(async () => void await new Promise((resolve) => setTimeout(resolve, ms)));
async function until(reached: () => unknown) {
	for (let tries = 0; !reached(); tries++) {
		if (tries > 100) throw new Error(`Never reached: ${reached}\n${document.body.textContent}`);
		await settle();
	}
}
const says = (words: string) => until(() => document.body.textContent!.includes(words));
const button = (name: string) =>
	[...document.querySelectorAll<HTMLElement>("button, [role=menuitem]")].find((element) => element.getAttribute("aria-label") === name || element.textContent === name);
const press = (name: string) => act(async () => button(name)!.click());
const field = () => document.querySelector<HTMLInputElement>("input[placeholder=octocat]")!;
const names = () => [...document.querySelectorAll("li button[aria-label^='Remove ']")].map((element) => element.getAttribute("aria-label")!.slice(7).split(" ")[0]);

/** Signs in as `/ws` says and opens the account menu. */
async function arrive(channel?: string) {
	await enter(() => {});
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<Layout nav={<Navigation page="channels" user="ana" github="ana" repo={false} channel={channel} onPage={() => {}} onSettings={() => {}} onSignOut={() => {}} />}>{null}</Layout>));
	await press("Open account menu");
	await until(() => button("Sign out"));
}
async function invite(channel?: string) {
	await arrive(channel);
	await press("Invite teammate…");
	await until(() => field());
	await settle();
}
async function find(login: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field(), login);
		field().dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	await press("Find");
	await settle();
}

const OWNER = { "x-neuve-hosted": "1", "x-neuve-user": "github-42", "x-neuve-team": "owner" };
const lost = () => Promise.reject(new TypeError("Failed to fetch"));

beforeEach(() => {
	github = [{ id: 42, login: "ana" }, { id: 2, login: "ben" }, { id: 7, login: "cleo" }];
	admitted = [{ id: 7, login: "cleo" }];
	asks = [];
	faults = [];
	session = { headers: OWNER };
	reload.mockClear();
});
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
});

const { "x-neuve-team": _, ...MEMBER } = OWNER;
test.each([
	["a member", MEMBER],
	["a company's team", { ...OWNER, "x-neuve-login": "oidc" }],
	["any other mark", { ...OWNER, "x-neuve-team": "member" }],
	["a person's own host", { "x-neuve-team": "owner" }],
])("%s sees no invite and asks for nobody's name", async (_, headers) => {
	session = { headers };
	await arrive();
	expect(button("Invite teammate…")).toBeUndefined();
	expect(asks).toEqual([]);
});

test("the owner adds the account they confirmed and copies a link that names only the channel", async () => {
	const writeText = mock(async (_: string) => {});
	Object.defineProperty(window.navigator, "clipboard", { value: { writeText }, configurable: true });
	await invite(CHANNEL);
	expect(document.activeElement).toBe(field());
	await find(" @ben ");
	const card = document.querySelector("[aria-label='Add ben (GitHub ID 2)?']")!;
	expect(document.activeElement).toBe(card);
	expect(card.querySelector("img")!.src).toStartWith("https://avatars.githubusercontent.com/u/2?");
	expect(card.textContent).toContain("GitHub ID 2");
	expect(card.querySelector("a")!.getAttribute("href")).toBe("https://github.com/ben");
	expect(admitted.map(({ id }) => id)).toEqual([7]);
	await press("Add ben");
	await says("ben can sign in now");
	expect(names()).toEqual(["cleo", "ben"]);
	expect(document.activeElement).toBe(button("Copy link")!);
	await press("Copy link");
	expect(writeText.mock.calls).toEqual([[`${ORIGIN}/?channel=${CHANNEL}`]]);
	expect(asks).toEqual([{ op: "list" }, { op: "lookup", login: "ben" }, { op: "list" }, { op: "add", id: 2, login: "ben" }]);
});

test("with no channel open and a browser that won't copy, the workspace's link is left selected", async () => {
	Object.defineProperty(window.navigator, "clipboard", { value: undefined, configurable: true });
	await invite();
	await press("Copy link");
	await says("didn't allow copying");
	const link = document.querySelector<HTMLInputElement>("input[readonly]")!;
	expect(link.value).toBe(`${ORIGIN}/`);
	expect([link.selectionStart, link.selectionEnd]).toEqual([0, link.value.length]);
});

test("an email address is never sent, and the owner and people already here can't be added", async () => {
	await invite();
	for (const invalid of ["ben@example.com", "-ben", "_ben", "b".repeat(40), "@", "github.com/ben/repo"]) {
		await find(invalid);
		await says("Enter a GitHub username");
	}
	expect(asks).toEqual([{ op: "list" }]);
	await find("https://github.com/ana");
	await says("ana (GitHub ID 42) already has access");
	expect(button("Add ana")).toBeUndefined();
	await find("github.com/cleo");
	await says("cleo (GitHub ID 7) already has access");
	expect(button("Add cleo")).toBeUndefined();
	await find("nobody");
	await says("No GitHub user has that name.");
});

test("a changed username clears what was confirmed, and a username that changed hands adds nobody", async () => {
	await invite();
	await find("ben");
	await act(async () => {
		Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field(), "bend");
		field().dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	expect(button("Add ben")).toBeUndefined();
	await find("ben");
	github = [{ id: 2, login: "benjamin" }, { id: 9, login: "ben" }];
	await press("Add ben");
	await says("belongs to a different account now");
	expect(button("Add ben")).toBeUndefined();
	expect(admitted.map(({ id }) => id)).toEqual([7]);
});

test.each([
	["after the service did it", (obey: () => Response) => (obey(), lost()), "That account has access now", true],
	["before the service heard it", lost, "The request to add ben (GitHub ID 2) may still complete", false],
	["by a gateway's own page", () => new Response("<html>", { status: 502 }), "The request to add ben (GitHub ID 2) may still complete", false],
] as const)("an add cut off %s is told as the service's list has it, and can be repeated", async (_, fault, words, added) => {
	await invite();
	await find("ben");
	faults = [fault];
	await press("Add ben");
	await says(words);
	expect(names().includes("ben")).toBe(added);
	if (added) return;
	await find("ben");
	await press("Add ben");
	await says("ben can sign in now");
	expect(document.body.textContent).not.toContain(words);
	expect(admitted.map(({ id }) => id)).toEqual([7, 2]);
});

test.each([
	["add", "Add ben", "The request to add ben (GitHub ID 2) may still complete", ["cleo", "ben"]],
	["removal", "Remove from team", "The request to remove cleo (GitHub ID 7) may still complete", []],
] as const)("after an %s nobody can check, who has access stays unknown until the service says", async (op, action, words, after) => {
	await invite();
	if (op === "add") await find("ben");
	else await press("Remove cleo (GitHub ID 7)");
	faults = [(obey) => (obey(), lost()), lost, lost];
	await press(action);
	for (const refresh of [false, true]) {
		if (refresh) await press("Refresh list");
		await says(words);
		await says("Who has access isn't known");
		expect([names(), button(action)]).toEqual([[], undefined]);
		expect(document.body.textContent).not.toContain("Nobody yet.");
		expect(document.activeElement!.textContent).toBe("People you've added");
	}
	await press("Refresh list");
	await until(() => !document.body.textContent!.includes("Loading") && !document.body.textContent!.includes(words));
	expect(names()).toEqual([...after]);
});

test("an add that landed late shows its person, with Remove, though a retry is refused for their new name", async () => {
	admitted = [];
	await invite();
	await find("ben");
	faults = [lost];
	await press("Add ben");
	await says("The request to add ben (GitHub ID 2) may still complete");
	await find("ben");
	admitted = [{ id: 2, login: "ben" }];
	github = [{ id: 2, login: "benjamin" }, { id: 9, login: "ben" }];
	await press("Add ben");
	await says("belongs to a different account now");
	expect(document.body.textContent).not.toMatch(/Nobody yet|may still complete|can sign in|has access now/);
	expect(names()).toEqual(["ben"]);
});

test("a refused add stays refused when another tab added the account before its username changed hands", async () => {
	await invite();
	await find("ben");
	admitted = [...admitted, { id: 2, login: "ben" }];
	github = [{ id: 2, login: "ben-new" }, { id: 9, login: "ben" }];
	await press("Add ben");
	await says("belongs to a different account now");
	expect(document.body.textContent).not.toMatch(/can sign in|has access now|Send them/);
	expect(document.activeElement).toBe(field());
	expect(button("Remove ben (GitHub ID 2)")).toBeDefined();

	// The list has the account's old username, which is now someone else's.
	await find("ben-new");
	await says("ben-new (GitHub ID 2) already has access");
	await find("ben");
	expect(document.querySelector("[aria-label='Add ben (GitHub ID 9)?']")!.textContent).toContain("GitHub ID 9");
	const row = button("Remove ben (GitHub ID 2)")!.closest("li")!;
	expect(row.textContent).toContain("GitHub ID 2");
	expect(row.querySelector("img")!.src).toContain("/u/2?");
	await says("Usernames here update when people sign in");
});

test("a refused removal stays refused though the list no longer has the account", async () => {
	await invite();
	await press("Remove cleo (GitHub ID 7)");
	faults = [() => {
		admitted = [];
		return refusal(400, "That request wasn't accepted.");
	}];
	await press("Remove from team");
	await says("That request wasn't accepted.");
	expect(document.body.textContent).not.toContain("no longer has access");
	await says("Nobody yet.");
});

test("a change the service keeps failing can be retried from Find as well as refreshed", async () => {
	await invite();
	await find("ben");
	faults = [() => refusal(503, "Unavailable")];
	await press("Add ben");
	await says("may still complete. Refresh the list, or try again.");
	await press("Refresh list");
	await says("may still complete. Refresh the list, or try again.");
	expect(field().value).toBe("ben");
	await press("Find");
	await until(() => button("Add ben"));
	await press("Add ben");
	await says("ben can sign in now");
	expect(document.body.textContent).not.toContain("may still complete");
});

test("an add still under way at the service stays unsettled through empty lists and other searches", async () => {
	admitted = [];
	await invite();
	await find("ben");
	faults = [lost];
	await press("Add ben");
	const unsettled = () => {
		expect(document.body.textContent).toContain("The request to add ben (GitHub ID 2) may still complete");
		expect(document.body.textContent).not.toMatch(/Nobody yet|isn't added/);
		expect(button("Cancel")).toBeUndefined();
	};
	await settle();
	unsettled();
	await press("Refresh list");
	await settle();
	unsettled();
	await find("cleo");
	unsettled();
	faults = [lost];
	await press("Add cleo");
	await says("The request to add cleo (GitHub ID 7) may still complete");
	unsettled();
	admitted = [{ id: 2, login: "ben" }];
	await press("Refresh list");
	await until(() => names().length);
	expect(document.body.textContent).not.toContain("The request to add ben");
	expect(document.body.textContent).toContain("The request to add cleo (GitHub ID 7) may still complete");
});

test("someone removed unseen, here or in another tab, can be found and added again", async () => {
	await invite();
	await press("Remove cleo (GitHub ID 7)");
	faults = [(obey) => (obey(), lost()), lost];
	await press("Remove from team");
	await settle();
	await find("cleo");
	expect(document.body.textContent).not.toContain("already has access");
	await press("Add cleo");
	await says("cleo can sign in now");
	admitted = [];
	await find("cleo");
	expect(document.body.textContent).not.toContain("already has access");
	expect(button("Add cleo")).toBeDefined();
	expect(names()).toEqual([]);
});

test("someone another tab added is found as already here", async () => {
	await invite();
	admitted = [...admitted, { id: 2, login: "ben" }];
	await find("ben");
	await says("ben (GitHub ID 2) already has access");
	expect(button("Add ben")).toBeUndefined();
	expect(names()).toEqual(["cleo", "ben"]);
});

test("a search that can't read the list claims nothing about access, and works again after", async () => {
	await invite();
	faults = [(obey) => obey(), lost];
	await find("cleo");
	await says("Couldn't check whether cleo has access. Try again.");
	expect([names(), button("Add cleo")]).toEqual([[], undefined]);
	await find("cleo");
	await says("cleo (GitHub ID 7) already has access");
	expect(names()).toEqual(["cleo"]);
	faults = [(obey) => obey(), () => refusal(401, "Sign in")];
	await find("cleo");
	await says("Your session ended");
	expect(document.querySelector("[role=dialog]")!.textContent).not.toContain("cleo");
});

test.each([
	{ id: 0, login: "ben" }, { id: -2, login: "ben" }, { id: 1.5, login: "ben" }, { id: "2", login: "ben" },
	{ id: 2, login: "" }, { id: 2, login: "-ben" }, { id: 2, login: "b".repeat(40) }, { id: 2, login: "cleo" }, null,
])("an account the service answers as %j is never offered", async (account) => {
	await invite();
	faults = [() => Response.json(account)];
	await find("ben");
	await says("this page can't read");
	expect(document.querySelector("[role=dialog] a")).toBeNull();
	expect(asks.some(({ op }) => op === "add")).toBe(false);
});

test("someone renamed while an add was cut off goes by the name on the service's list", async () => {
	await invite();
	await find("ben");
	faults = [() => {
		admitted = [...admitted, { id: 2, login: "benjamin" }];
		return lost();
	}];
	await press("Add ben");
	await says("That account has access now");
	expect(document.body.textContent).not.toMatch(/ben(jamin)? can sign in/);
	expect(names()).toEqual(["cleo", "benjamin"]);
});

test("removing an account says nothing of whoever has its username now", async () => {
	await invite();
	await press("Remove cleo (GitHub ID 7)");
	faults = [() => {
		admitted = [{ id: 9, login: "cleo" }];
		return Response.json({ members: admitted });
	}];
	await press("Remove from team");
	await says("That account no longer has access.");
	expect(document.body.textContent).not.toContain("cleo no longer");
	expect(names()).toEqual(["cleo"]);
});

test("a change under way can't be closed on, or started twice", async () => {
	await invite();
	await find("ben");
	let answer!: () => void;
	faults = [(obey) => new Promise((resolve) => answer = () => resolve(obey()))];
	await press("Add ben");
	await press("Adding…");
	await press("Close");
	expect(asks.filter(({ op }) => op === "add")).toHaveLength(1);
	await act(async () => answer());
	await says("ben can sign in now");
	await press("Close");
	await settle();
	expect(field()).toBeNull();
	expect(document.activeElement).toBe(button("Open account menu")!);
});

test("removing takes a second press, goes by ID after a rename, and never claims a removal the list doesn't show", async () => {
	github = [{ id: 7, login: "cleopatra" }];
	await invite();
	await press("Remove cleo (GitHub ID 7)");
	const warning = document.querySelector("li [role=group][aria-label='Remove cleo (GitHub ID 7)?']")!.textContent;
	expect(warning).toContain("closes all of cleo's sessions in this workspace and prevents new access. Work already running continues.");
	await press("Back");
	expect(document.activeElement).toBe(button("Remove cleo (GitHub ID 7)")!);
	expect(asks).toEqual([{ op: "list" }]);
	await press("Remove cleo (GitHub ID 7)");
	faults = [lost];
	await press("Remove from team");
	await says("The request to remove cleo (GitHub ID 7) may still complete");
	await press("Remove cleo (GitHub ID 7)");
	await press("Remove from team");
	await says("That account no longer has access.");
	expect(asks.at(-1)).toEqual({ op: "remove", id: 7 });
	expect(admitted).toEqual([]);
	await says("Nobody yet.");
});

test.each([401, 403])("a page whose person may no longer manage the team (%i) drops every name", async (status) => {
	await invite();
	await find("ben");
	faults = [() => refusal(status, "Refused")];
	await press("Add ben");
	await says("you no longer manage this team");
	expect(asks.at(-1)!.op).toBe("add");
	expect(document.querySelector("[role=dialog]")!.textContent).not.toMatch(/ben|cleo/);
	await press("Reload");
	expect(reload).toHaveBeenCalled();
});

// Why: a search goes on to say how it went after the service has refused the person. Were that to
// replace the end of their session, the page would offer them the team again.
test.each([401, 403])("a search refused because the person may no longer manage the team (%i) stays ended", async (status) => {
	await invite();
	faults = [() => refusal(status, "Refused")];
	await find("ben");
	await says("you no longer manage this team");
	expect(field()).toBeNull();
	expect(asks.map(({ op }) => op)).toEqual(["list", "lookup"]);
	asks = [];
	await press("Close");
	await press("Open account menu");
	await until(() => button("Invite teammate…"));
	await press("Invite teammate…");
	await until(() => names().length);
	expect(asks).toEqual([{ op: "list" }]);
});

// Why: the username can be typed while the list loads. Were typing to end that request, a second one
// could start and the slower answer would land on top of the newer.
test("typing while the list loads starts nothing until the list is there", async () => {
	let answer!: () => void;
	faults = [(obey) => new Promise((resolve) => answer = () => resolve(obey()))];
	await invite();
	await find("ben");
	expect(field().value).toBe("ben");
	expect((button("Find") as HTMLButtonElement).disabled).toBe(true);
	expect(asks).toEqual([{ op: "list" }]);
	await act(async () => answer());
	await until(() => names().length);
	await press("Find");
	await until(() => button("Add ben"));
});

// Why: state kept once for the page, not once per dialog, would put one search's words and outcome in
// another, and could offer an account nobody looked up there.
test("two dialogs keep their own username, outcome and list", async () => {
	await enter(() => {});
	const roots = [0, 1].map(() => createRoot(document.body.appendChild(document.createElement("div"))));
	try {
		for (const made of roots) await act(async () => made.render(<InviteTeammate opener={{ current: null }} onClose={() => {}} />));
		await until(() => names().length === 2);
		await find("nobody");
		await says("No GitHub user has that name.");
		const dialogs = [...document.querySelectorAll("[role=dialog]")];
		expect(dialogs.map((dialog) => dialog.querySelector<HTMLInputElement>("input[placeholder=octocat]")!.value)).toEqual(["nobody", ""]);
		expect(dialogs.map((dialog) => dialog.textContent!.includes("No GitHub user has that name."))).toEqual([true, false]);
		admitted = [];
		await find("ben");
		expect(dialogs.map((dialog) => dialog.textContent!.includes("Nobody yet."))).toEqual([true, false]);
		expect(dialogs.map((dialog) => dialog.textContent!.includes("Add ben"))).toEqual([true, false]);
	} finally {
		await act(async () => roots.forEach((made) => made.unmount()));
	}
});

test("once someone else takes this browser, a late answer shows no name or picture and nothing more is asked", async () => {
	let answer!: () => void;
	faults = [(obey) => new Promise((resolve) => answer = () => resolve(obey()))];
	await invite();
	window.localStorage.setItem("ace:hosted-user", "github-2");
	await act(async () => answer());
	await says("Your session ended");
	expect(document.querySelector("[role=dialog] img")).toBeNull();
	expect(document.querySelector("[role=dialog]")!.textContent).not.toContain("cleo");
	await press("Close");
	await press("Open account menu");
	await until(() => button("Invite teammate…"));
	await press("Invite teammate…");
	await says("Your session ended");
	expect(asks).toEqual([{ op: "list" }]);
});

test("a list the service can't read is told as that, not as an empty team, and each opening asks again", async () => {
	faults = [() => refusal(503, "The member list can't be read.")];
	await invite();
	await says("The member list can't be read.");
	expect(document.body.textContent).not.toContain("Nobody yet.");
	faults = [() => Response.json({ members: [{ id: "7" }] })];
	await press("Refresh list");
	await says("this page can't read");
	await press("Refresh list");
	await until(() => names().length);
	await press("Close");
	await settle();
	admitted = [];
	await press("Open account menu");
	await until(() => button("Invite teammate…"));
	await press("Invite teammate…");
	await says("Nobody yet.");
	expect(names()).toEqual([]);
});
