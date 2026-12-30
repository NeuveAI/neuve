// Why: a team link takes a person from their own host to another origin, so it must open only an
// HTTPS origin and a channel, refuse anywhere a credential could sit, and tell this host nothing. A
// person who has one must find it, and be able to use it, with nothing of their own set up.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://127.0.0.1:4141/", pretendToBeVisual: true });
const { window } = dom;
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	location: window.location,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	IS_REACT_ACT_ENVIRONMENT: true,
});
pageGlobals(window);
Object.assign(globalThis, { customElements: window.customElements, localStorage: window.localStorage, sessionStorage: window.sessionStorage, history: window.history });
class Observer {
	observe() {}
	unobserve() {}
	disconnect() {}
}
Object.assign(globalThis, { IntersectionObserver: Observer, DOMRect: class {}, CSS: { escape: (value: string) => value, supports: () => false } });
Object.assign(window, { matchMedia: globalThis.matchMedia, IntersectionObserver: Observer });
Object.assign(window.Element.prototype, { scrollIntoView() {}, scrollTo() {}, getAnimations: () => [] });

const asked: { op: string }[] = [];
/** What this host answers; it never answers anything else. */
let answers: Record<string, unknown> = {};
const NOTHING: never[] = [];
/** The projects this host lists, which another tab or window can change. */
let listed: { path: string; name: string }[] = NOTHING;
const listeners = new Set<() => void>();
const NOBODY = {};
mock.module("../src/host", () => ({
	host: {
		status: "open",
		settingsVersion: 0,
		channels: NOTHING,
		get projects() {
			return listed;
		},
		people: NOBODY,
		presence: NOBODY,
		asks: NOTHING,
		url: "ws://127.0.0.1:4141/ws",
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		request: (request: { op: string }) => {
			asked.push(request);
			return request.op in answers ? Promise.resolve(answers[request.op]) : new Promise(() => {});
		},
		deployTeam: async (waiting: (text: string) => void) => {
			waiting("Deploying the directory");
			throw new Error("Cloudflare didn't accept the deploy.");
		},
	},
	onOpen: () => () => {},
	refused: async () => undefined,
	nativeToken: undefined,
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { parseTeamLink, teamLink } = await import("../src/team-link");
const { OpenTeamLink, TeamSetup } = await import("../src/team-setup");
const { TeamSettings } = await import("../src/directory-settings");
const { Welcome } = await import("../src/onboarding");
const { App } = await import("../src/app");

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
	await act(async () => root?.unmount());
	document.body.replaceChildren();
	window.localStorage.clear();
	window.sessionStorage.clear();
	asked.length = 0;
	answers = {};
	listed = NOTHING;
});

const settle = () => act(async () => void await new Promise((resolve) => setTimeout(resolve, 30)));
async function show(page: React.ReactNode) {
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(page));
	await settle();
}
const field = () => document.querySelector<HTMLInputElement>("input[placeholder='https://team.example.com']")!;
const named = (element: Element, by: string) =>
	element.getAttribute(by)!.split(" ").map((id) => document.getElementById(id)!.textContent).join(" ");
const enter = (input: HTMLInputElement, value: string) =>
	act(async () => {
		Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
const press = (target: EventTarget, key: string, init: KeyboardEventInit = {}) =>
	act(async () => void target.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
/** Runs the command palette's best match for `search`. */
async function command(search: string) {
	await press(window, "k", { metaKey: true });
	const input = document.querySelector<HTMLInputElement>("input[aria-label='Command Palette']")!;
	await enter(input, search);
	await press(input, "Enter");
}

test("a channel's link holds the origin and the channel's ID, and reads back the same", () => {
	const link = teamLink("https://team.example.com", "0123456789abcdef");
	expect(link).toBe("https://team.example.com/?channel=0123456789abcdef");
	expect(parseTeamLink(` ${link}\n`)).toBe(link);
	expect(parseTeamLink("https://team.example.com")).toBe("https://team.example.com/");
	expect(parseTeamLink("https://team.example.com:8443/")).toBe("https://team.example.com:8443/");
});

test.each([
	["an insecure host", "http://team.example.com/"],
	["another scheme", "javascript:alert(1)"],
	["a bare name", "team.example.com"],
	["a user name", "https://me@team.example.com/"],
	["a password", "https://me:secret@team.example.com/"],
	["a token in the fragment", "https://team.example.com/#token=secret"],
	["a token in the query", "https://team.example.com/?channel=0123456789abcdef&token=secret"],
	["two channels", "https://team.example.com/?channel=0123456789abcdef&channel=fedcba9876543210"],
	["the same channel twice", "https://team.example.com/?channel=0123456789abcdef&channel=0123456789abcdef"],
	["an empty channel", "https://team.example.com/?channel="],
	["a channel without a value", "https://team.example.com/?channel"],
	["an empty channel after a real one", "https://team.example.com/?channel=0123456789abcdef&channel="],
	["another parameter alone", "https://team.example.com/?token=secret"],
	["a channel's name", "https://team.example.com/?channel=exports"],
	["a short channel ID", "https://team.example.com/?channel=0123456789abcde"],
	["a long channel ID", "https://team.example.com/?channel=0123456789abcdef0"],
	["an uppercase channel ID", "https://team.example.com/?channel=0123456789ABCDEF"],
	["a channel that isn't an ID", "https://team.example.com/?channel=../auth/logout"],
	["a path", "https://team.example.com/auth/login"],
	["a directory invite", "https://ace.githubnext.com/join#directory=https%3A%2F%2Fd.example&secret=s"],
])("a link with %s is refused", (_, text) => {
	expect(parseTeamLink(text)).toBeUndefined();
});

test.each([
	["Settings › Team", () => <TeamSettings active />],
	["Team setup", () => <TeamSetup onClose={() => {}} />],
	["a first run", () => <Welcome onClose={() => {}} />],
])("%s offers the hosted team's link first, before this host has answered anything", async (_, page) => {
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(page()));
	const links = document.querySelectorAll("input[placeholder='https://team.example.com']");
	expect(links.length).toBe(1);
	expect(document.querySelector(`label[for="${links[0]!.id}"]`)!.textContent).toBe("Open your hosted team");
	expect(document.body.textContent).toContain("the account your team added, from GitHub or your company");
	expect(document.body.textContent).toContain("your own sign-ins stay on this host");
	expect(document.body.textContent).not.toContain("is your team");
});

test("Team opens only a valid link, with no opener or referrer, and asks this host nothing", async () => {
	const open = mock((..._: unknown[]) => null);
	Object.assign(window, { open });
	const element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	await act(async () => root!.render(<OpenTeamLink />));
	const input = document.querySelector("input")!;
	const button = document.querySelector("button")!;
	const type = (value: string) =>
		act(async () => {
			Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
			input.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
	const submit = () =>
		act(async () => {
			document.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
		});

	await type("https://team.example.com/#token=secret");
	expect(button.disabled).toBe(true);
	await submit();
	expect(open).not.toHaveBeenCalled();

	await type("https://team.example.com/?channel=0123456789abcdef");
	expect(document.querySelector("[role=status]")!.textContent).toContain("Opens team.example.com in your browser");
	await submit();
	expect(open.mock.calls).toEqual([
		["https://team.example.com/?channel=0123456789abcdef", "_blank", "noopener,noreferrer"],
	]);
	expect(asked).toEqual([]);
});

test("a first run names its dialog, starts at the team link and keeps this host's own setup after it", async () => {
	await show(<Welcome onClose={() => {}} />);
	const dialog = document.querySelector("[role=dialog]")!;
	expect(named(dialog, "aria-labelledby")).toBe("Welcome to Neuve");
	expect(named(dialog, "aria-describedby")).toStartWith("Open your hosted team from its link");
	expect(document.activeElement).toBe(field());
	const setup = [...dialog.querySelectorAll("form")].find((form) => form.hasAttribute("aria-labelledby"))!;
	expect(named(setup, "aria-labelledby")).toBe("Run agents on this host");
	expect(setup.contains(field())).toBe(false);
	expect(field().compareDocumentPosition(setup) & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	// What a person's own agents need reads as part of that setup, never as a condition of the link.
	expect(setup.querySelector("input[type=password]")).not.toBeNull();
	expect(setup.textContent).toContain("Tailscale");
	expect(setup.textContent).toContain("gh auth login");
	expect(dialog.textContent!.replace(setup.textContent!, "")).not.toMatch(/Tailscale|gh auth login/);
});

test("a first run opens a team link with no key, no tailnet and no GitHub sign-in", async () => {
	const open = mock((..._: unknown[]) => null);
	Object.assign(window, { open });
	answers = {
		hello: { user: "ana", host: "laptop" },
		settings: { providers: [{ id: "anthropic", source: "missing" }, { id: "openai", source: "missing" }] },
		diagnostics: { tailscale: { state: "missing" }, tools: [{ name: "GitHub CLI" }], directory: { secret: {} }, shell: { state: "ready" } },
	};
	await show(<App />);
	expect(document.body.textContent).toContain("Welcome to Neuve");
	const button = (name: string) => [...document.querySelectorAll("button")].find((element) => element.textContent === name)!;
	expect(button("Continue").disabled).toBe(true);
	await enter(field(), "https://team.example.com/?channel=0123456789abcdef");
	expect(button("Open").disabled).toBe(false);
	await act(async () => button("Open").click());
	expect(open.mock.calls).toEqual([
		["https://team.example.com/?channel=0123456789abcdef", "_blank", "noopener,noreferrer"],
	]);
	const changes = ["key-set", "directory-set", "directory-serve", "team-ask", "team-deploy"];
	expect(asked.map(({ op }) => op).filter((op) => changes.includes(op))).toEqual([]);
	expect(JSON.stringify(asked)).not.toContain("team.example.com");
});

test("the command palette takes a person's own session to the team link in Settings", async () => {
	window.localStorage.setItem("ace:team-setup", "true");
	answers = { hello: { user: "ana", host: "laptop" } };
	await show(<App />);
	expect(field()).toBeNull();
	await press(window, "k", { metaKey: true });
	const search = document.querySelector<HTMLInputElement>("input[aria-label='Command Palette']")!;
	const options = () => [...document.querySelectorAll("[role=option]")].map((element) => element.textContent);
	expect(options().filter((option) => option!.includes("Team"))).toEqual(["Neuve: Team settings"]);
	await enter(search, "settings");
	expect(options()[0]).toStartWith("Neuve: Settings");
	await enter(search, "hosted team");
	expect(options()).toEqual(["Neuve: Team settings"]);
	await press(search, "Enter");
	await settle();
	expect(document.querySelector("input[aria-label='Command Palette']")).toBeNull();
	expect(document.querySelector("nav[aria-label='Settings sections'] [aria-current]")!.textContent).toBe("Team");
	expect(document.querySelectorAll("[role=dialog]").length).toBe(1);
	expect(field().closest("[hidden]")).toBeNull();
});

test.each([
	["Team settings itself", async () => await command("hosted team")],
	["the Settings command", async () => await act(async () => void window.dispatchEvent(new window.Event("ace:settings")))],
])("Team settings leads back to Team from another section, after %s opened Settings", async (_, begin) => {
	window.localStorage.setItem("ace:team-setup", "true");
	answers = { hello: { user: "ana", host: "laptop" } };
	await show(<App />);
	await begin();
	await settle();
	const settings = document.querySelector("[role=dialog]")!;
	const section = () => settings.querySelector<HTMLElement>("nav[aria-label='Settings sections'] [aria-current]")!;
	const providers = [...settings.querySelectorAll("button")].find((element) => element.textContent === "Providers")!;
	await act(async () => providers.click());
	expect(section().textContent).toBe("Providers");
	await command("hosted team");
	await settle();
	// The same dialog, since opening another would drop a key half typed in Providers.
	expect(document.querySelectorAll("[role=dialog]").length).toBe(1);
	expect(settings.isConnected).toBe(true);
	expect(section().textContent).toBe("Team");
	expect(field().closest("[hidden]")).toBeNull();
	expect(document.activeElement?.textContent).toBe("Team");
});

const layers = () => [...document.querySelectorAll("[role=dialog]")].map((dialog) => named(dialog, "aria-labelledby"));
const click = (name: string) =>
	act(async () => [...document.querySelectorAll<HTMLElement>("[role=dialog] button")].findLast((element) => element.textContent === name)!.click());

/** Another tab forgets the last project. */
async function forget() {
	await act(async () => {
		listed = NOTHING;
		for (const listener of listeners) listener();
	});
	await settle();
}

test("a first run waits for Settings already in front, and comes once it closes", async () => {
	answers = { hello: { user: "ana", host: "laptop" } };
	listed = [{ path: "/projects/shop", name: "shop" }];
	await show(<App />);
	expect(layers()).toEqual([]);
	await command("hosted team");
	await settle();
	await enter(field(), "https://team.exam");
	await forget();
	expect(layers()).toEqual(["Settings"]);
	await command("hosted team");
	await settle();
	expect(document.activeElement?.textContent).toBe("Team");
	expect(document.activeElement?.closest("[aria-hidden=true]")).toBeNull();
	expect(field().value).toBe("https://team.exam");
	await click("Close");
	await settle();
	expect(layers()).toEqual(["Welcome to Neuve"]);
	expect(document.activeElement).toBe(field());
	expect(window.localStorage.getItem("ace:team-setup")).not.toBe("true");
	await click("Close");
	await settle();
	expect(layers()).toEqual([]);
	expect(window.localStorage.getItem("ace:team-setup")).toBe("true");
});

test("a first run keeps what it holds while Settings opens over it", async () => {
	answers = { hello: { user: "ana", host: "laptop" } };
	await show(<App />);
	const key = () => document.querySelector<HTMLInputElement>("input[aria-label='Anthropic API key']")!;
	await enter(key(), "sk-ant-half");
	await enter(field(), "https://team.exam");
	await command("hosted team");
	await settle();
	expect(layers()).toEqual(["Welcome to Neuve", "Settings"]);
	expect(document.activeElement?.closest("[aria-hidden=true]")).toBeNull();
	// Settings shows the same row, which holds its own words.
	expect([...document.querySelectorAll<HTMLInputElement>("input[placeholder='https://team.example.com']")].map(({ value }) => value).sort())
		.toEqual(["", "https://team.exam"]);
	await click("Close");
	await settle();
	expect(layers()).toEqual(["Welcome to Neuve"]);
	expect(key().value).toBe("sk-ant-half");
	expect(field().value).toBe("https://team.exam");
});

test.each([
	["Team setup", "ace:team-setup", "Set up Neuve for your team"],
	["Create directory", "ace:create-directory", "Create your team's directory"],
	["the team's invite", "ace:team-invite", "Invite your team"],
])("a waiting first run stays out of the way when Settings leads to %s", async (_, event, title) => {
	answers = { hello: { user: "ana", host: "laptop" } };
	listed = [{ path: "/projects/shop", name: "shop" }];
	await show(<App />);
	await command("hosted team");
	await settle();
	await forget();
	await act(async () => void window.dispatchEvent(new window.Event(event)));
	await settle();
	expect(layers()).toEqual([title]);
	expect(document.activeElement?.closest("[role=dialog]")).not.toBeNull();
	expect(document.activeElement?.closest("[aria-hidden=true]")).toBeNull();
});

// A mark alone would leave the stage that stopped to its colour and shape.
test("a deploy that fails says so beside the stage that stopped, and nowhere else", async () => {
	answers = { hello: { user: "ana", host: "laptop" }, diagnostics: { tailscale: { state: "running", name: "laptop" }, tools: [], directory: { secret: {} }, shell: { state: "ready" } } };
	await show(<TeamSetup onClose={() => {}} />);
	const click = async (name: string) => {
		const button = [...document.querySelectorAll("button")].find(({ textContent }) => textContent === name)!;
		await act(async () => button.click());
		await settle();
	};
	await click("Continue");
	await click("Continue");
	const stages = () => [...document.querySelectorAll("[role=dialog] ol")].at(-1)!.querySelectorAll("li");
	expect([...stages()].map(({ textContent }) => textContent)).toEqual(["Sign in to Cloudflare", "Deploy the directory", "Join this Mac"]);
	await click("Deploy");
	expect([...stages()].map(({ textContent }) => textContent)).toEqual(["Sign in to Cloudflare", "Deploy the directory Failed", "Join this Mac"]);
	expect(document.querySelector("[role=alert]")!.textContent).toBe("Cloudflare didn't accept the deploy.");
});
