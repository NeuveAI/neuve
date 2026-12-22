// Why: Providers sends people to Usage & routing's Servers view to connect a model server by URL.
// The shortcut must land on Servers whichever view was open, keep a half-filled server form, leave
// the Usage default alone otherwise, and ask the host for nothing beyond the routing view itself.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import type { RoutingView } from "@ace/host/protocol";

const dom = new JSDOM("<!doctype html><body></body>");
const { window } = dom;
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	IS_REACT_ACT_ENVIRONMENT: true,
});
for (const name of ["customElements", "HTMLElement", "Element", "Node", "Text", "Event", "MutationObserver"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}

const routing: RoutingView = {
	config: {
		version: 1,
		endpoints: [{
			id: "studio",
			baseUrl: "http://127.0.0.1:8080/v1",
			modelId: "llama",
			location: "local",
			auth: "none",
			contextWindow: 32768,
			maxOutputTokens: 4096,
		}],
		policy: { enabled: false, localOnly: false, allowedModels: [], automatic: [], reviews: false, rules: [] },
	},
	models: [],
	managed: false,
	warnings: [],
	version: "v1",
};

const sent: string[] = [];
mock.module("../src/host", () => ({
	host: {
		status: "open",
		accounts: [],
		settingsVersion: 0,
		subscribe: () => () => {},
		request: async (request: { op: string }) => {
			sent.push(request.op);
			if (request.op === "routing") return routing;
			if (request.op === "routing-usage") return { rows: [], gaps: [] };
		},
	},
	onOpen: () => () => {},
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { RoutingSettings } = await import("../src/routing-settings");

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	sent.length = 0;
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 50)));
async function render(servers?: number) {
	if (!root) root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => root!.render(<RoutingSettings active servers={servers} />));
	await settle();
}
const view = (label: string) =>
	[...document.querySelectorAll("[role=radio]")].find((radio) => radio.textContent === label)!;
const shown = () => (document.querySelector("[role=radio][aria-checked=true]") as HTMLElement).textContent;
const servers = () => document.querySelector("section[aria-label='Servers']")!;
const form = () => document.querySelector("form[aria-label='Connect a server']");
const press = (element: Element) => act(async () => (element as HTMLElement).click());

test("Usage stays the first view when nobody asked for Servers", async () => {
	await render();
	expect(shown()).toBe("Usage");
	expect(sent).toEqual(["routing", "routing-usage"]);
});

test("a first visit asked for Servers opens there without reading usage", async () => {
	await render(1);
	expect(shown()).toBe("Servers");
	expect(servers().closest("[hidden]")).toBeNull();
	expect(sent).toEqual(["routing"]);
});

test("asking again returns to Servers from another view with the server form as it was", async () => {
	await render(1);
	const connect = [...servers().querySelectorAll("button")].find((button) => button.textContent === "Connect a server")!;
	await press(connect);
	const input = form()!.querySelector("input")!;
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(input, "draft");
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	await press(view("Routing"));
	expect(shown()).toBe("Routing");
	expect(servers().closest("[hidden]")).not.toBeNull();

	await render(2);
	expect(shown()).toBe("Servers");
	expect(servers().closest("[hidden]")).toBeNull();
	expect(form()!.querySelector("input")).toBe(input);
	expect(input.value).toBe("draft");

	await render(2);
	await press(view("Limits"));
	await render(2);
	expect(shown()).toBe("Limits");
});
