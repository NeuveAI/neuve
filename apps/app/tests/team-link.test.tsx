// Why: a team link takes a person from their own host to another origin, so it must open only an
// HTTPS origin and a channel, refuse anywhere a credential could sit, and tell this host nothing.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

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
for (const name of ["customElements", "HTMLElement", "HTMLInputElement", "Element", "Node", "Text", "Event", "MutationObserver"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}

const asked: unknown[] = [];
mock.module("../src/host", () => ({
	host: {
		status: "open",
		settingsVersion: 0,
		channels: [],
		subscribe: () => () => {},
		request: (request: unknown) => {
			asked.push(request);
			return new Promise(() => {});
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

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
	await act(async () => root?.unmount());
	document.body.replaceChildren();
	asked.length = 0;
});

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
