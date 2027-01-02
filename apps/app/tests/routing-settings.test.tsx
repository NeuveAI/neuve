// Why: the page drives the host's own routing operations and must send exactly what a person
// chose. A server is listed and tested only on an explicit click, its key goes to the host and no
// further, a listed model's limits never outlive the list they came from, a new server never
// replaces a saved one, a rule reorder saves the whole policy with untouched restrictions kept, the
// preview shows the host's reasons, a managed policy cannot be edited, and usage drills into
// decisions. Limits show what a window has left precisely enough to judge a rule's remaining share against.
// A shortcut to Servers lands there from any view, keeps a half-filled form and reads no usage on the way.
import { afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

import type { DiscoveredModel, Endpoint, RouteDecision, RoutingPolicy, RoutingUsage, RoutingView } from "@ace/host/protocol";
import type { AccountStatus, LimitWindow } from "@neuve/runtime/status";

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
pageGlobals(window);
Object.assign(globalThis, { customElements: window.customElements });

const studio: Endpoint = {
	id: "studio",
	baseUrl: "http://127.0.0.1:8080/v1",
	modelId: "llama",
	location: "local",
	auth: "none",
	contextWindow: 32768,
	maxOutputTokens: 4096,
	verified: { at: new Date().toISOString(), tools: true, usage: true, structured: true, modelId: "llama", reasoningEffort: "none" },
};
const local = { provider: "endpoint:studio:0a1b2c3d4e5f60718293", modelId: "llama" };
const opus = { provider: "claude-code", modelId: "opus" };
const policy: RoutingPolicy = {
	enabled: true,
	localOnly: false,
	allowedModels: [local, opus],
	automatic: [local],
	reviews: true,
	rules: [
		{ name: "Local recaps", purpose: "recap", prefer: [local], fallback: "hold" },
		{ name: "Big plans", purpose: "plan", minInputTokens: 50000, prefer: [opus], fallback: "default" },
	],
};
// The same policy with no allowlist, so any tested server's model may run.
const { allowedModels: _allowed, ...unrestricted } = policy;
const view = (fields: Partial<RoutingView> = {}): RoutingView => ({
	config: { version: 1, endpoints: [studio], policy },
	models: [
		{ ...local, name: "studio · llama", local: true, available: true, review: false },
		{ ...opus, name: "Opus", account: "work", local: false, available: true, review: true },
	],
	managed: false,
	warnings: ["“Later” will never run because “Local recaps” matches first."],
	version: "v1",
	...fields,
});
const decision: RouteDecision = {
	model: local,
	reason: "Prefer qualified local inference for bounded work.",
	excluded: [{ model: opus, reason: "The account has reached a usage limit." }],
	task: { purpose: "implement", complexity: "bounded" },
	source: "automatic",
	policyVersion: "p1",
};

let current = view();
let usage: RoutingUsage = { rows: [], gaps: [] };
let usageFailure: string | undefined;
let preview: RouteDecision = decision;
// While set, a preview or usage reply waits for it, carrying the answer the host had when asked.
let previewHeld: Promise<void> | undefined;
let usageHeld: Promise<void> | undefined;
// What a server lists, a hold on its reply, a failure to list, and whether its test passes tools.
let discovered: DiscoveredModel[] = [{ id: "llama" }, { id: "qwen" }];
let discoverHeld: Promise<void> | undefined;
let discoverFailure: string | undefined;
let tools = true;
const sent: { op: string; [key: string]: unknown }[] = [];
const listeners = new Set<() => void>();
mock.module("../src/host", () => ({
	host: {
		status: "open",
		accounts: [],
		settingsVersion: 0,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		request: async (request: { op: string; [key: string]: unknown }) => {
			sent.push(request);
			switch (request.op) {
				case "routing":
					return current;
				case "routing-usage": {
					const answer = usage;
					await usageHeld;
					if (usageFailure) throw new Error(usageFailure);
					return answer;
				}
				case "routing-preview": {
					const answer = preview;
					await previewHeld;
					return answer;
				}
				case "routing-discover": {
					const answer = discovered;
					await discoverHeld;
					if (discoverFailure) throw new Error(discoverFailure);
					return request.details ? answer : answer.map((model) => model.id);
				}
				case "routing-endpoint": {
					const asked = request.endpoint as Endpoint;
					// The host saves what its own test found.
					const verified = { at: new Date().toISOString(), tools, usage: true, structured: true, modelId: asked.modelId };
					const endpoint = { ...asked, verified };
					const others = current.config.endpoints.filter((saved) => saved.id !== endpoint.id);
					return view({ config: { ...current.config, endpoints: [...others, endpoint] }, version: "v2" });
				}
				case "routing-remove":
					return view({
						config: { ...current.config, endpoints: current.config.endpoints.filter((e) => e.id !== request.endpointId) },
						version: "v3",
					});
				case "routing-policy":
					return view({ config: { ...current.config, policy: request.policy as RoutingPolicy }, version: "v2" });
			}
		},
	},
	onOpen: () => () => {},
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { RoutingSettings } = await import("../src/routing-settings");
const { Limits, windowFacts } = await import("../src/routing-limits");
const { serverUrl } = await import("../src/routing-servers");
const { host: fakeHost } = await import("../src/host");
/** Changes what the host publishes and tells subscribers, as a host frame does. */
const publish = (fields: { status?: "open" | "connecting"; accounts?: AccountStatus[] }) =>
	act(async () => {
		Object.assign(fakeHost, fields);
		for (const listener of listeners) listener();
	});

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	sent.length = 0;
	current = view();
	usage = { rows: [], gaps: [] };
	usageFailure = undefined;
	preview = decision;
	previewHeld = undefined;
	usageHeld = undefined;
	discovered = [{ id: "llama" }, { id: "qwen" }];
	discoverHeld = undefined;
	discoverFailure = undefined;
	tools = true;
	Object.assign(fakeHost, { status: "open", accounts: [] });
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 300)));
async function page() {
	const element = document.body.appendChild(document.createElement("div"));
	root = createRoot(element);
	await act(async () => root!.render(<RoutingSettings active />));
	await settle();
	return element;
}
const button = (name: string) => {
	const found = [...document.querySelectorAll("button")].find((value) =>
		value.getAttribute("aria-label") === name || value.textContent?.trim() === name
	);
	if (!found) throw new Error(`No button ${name}`);
	return found;
};
const click = (name: string) => act(async () => button(name).click());
const field = (label: string) => {
	const found = [...document.querySelectorAll("label")].find((value) => value.textContent === label);
	return document.getElementById(found!.htmlFor) as HTMLInputElement;
};
async function type(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(input, value);
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}
/** A listed model's choice, found by its exact served name. */
const radio = (modelId: string) =>
	[...document.querySelectorAll("[aria-label='Served models'] label")]
		.find((value) => value.querySelector("span > span")?.textContent === modelId)!
		.querySelector("input")!;
const choose = (modelId: string) => act(async () => radio(modelId).click());
const served = () =>
	[...document.querySelectorAll("[aria-label='Served models'] label span > span:first-of-type")].map((value) => value.textContent);
const limits = () => [field("Model").value, field("Context window").value, field("Output cap").value];
/** Dispatches a key on `target` and says whether the page kept its default action, such as submitting. */
async function press(target: Element, key: string) {
	const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
	await act(async () => void target.dispatchEvent(event));
	return !event.defaultPrevented;
}

test("an empty usage page offers to connect a server and lists models only on request", async () => {
	const element = await page();
	expect(element.textContent).toContain("No usage recorded yet");
	await click("Connect a server");
	expect(element.querySelector("form[aria-label='Connect a server']")).not.toBeNull();
	await type(field("Name"), "gateway");
	await type(field("Base URL"), "https://llm.example.com/v1");
	expect(sent.map((request) => request.op)).not.toContain("routing-discover");
	await click("API key");
	await type(field("API key"), "sk-secret");
	await click("List models");
	expect(sent.at(-1)).toEqual({
		op: "routing-discover",
		baseUrl: "https://llm.example.com/v1",
		auth: "key",
		key: "sk-secret",
		details: true,
	});
	await choose("qwen");
	await type(field("Context window"), "65536");
	await type(field("Output cap"), "8192");
	expect(sent.map((request) => request.op)).not.toContain("routing-endpoint");
	await click("Test and save");
	await settle();
	expect(sent.at(-1)).toEqual({
		op: "routing-endpoint",
		endpoint: {
			id: "gateway",
			baseUrl: "https://llm.example.com/v1",
			modelId: "qwen",
			location: "remote",
			auth: "key",
			contextWindow: 65536,
			maxOutputTokens: 8192,
		},
		key: "sk-secret",
		version: "v1",
		createOnly: true,
	});
	expect(element.textContent).toContain("Saved gateway. Routing policy does not allow this model.");
	expect(element.querySelector("input[type=password]")).toBeNull();
});

test("an empty server list offers one way to connect", async () => {
	current = view({ config: { version: 1, endpoints: [], policy } });
	const element = await page();
	await click("Servers");
	const servers = element.querySelector("section[aria-label='Servers']")!;
	expect([...servers.querySelectorAll("button")].filter((value) => value.textContent === "Connect a server"))
		.toHaveLength(1);
});

/** Renders the page as a shortcut does, asking `servers` times for the Servers view. */
async function visit(servers?: number) {
	if (!root) root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => root!.render(<RoutingSettings active servers={servers} />));
	await settle();
}
const viewShown = () => document.querySelector("[role=radio][aria-checked=true]")!.textContent;
const serversHidden = () => !!document.querySelector("section[aria-label='Servers']")!.closest("[hidden]");

test("Usage stays the first view when nobody asked for Servers", async () => {
	await visit();
	expect(viewShown()).toBe("Usage");
	expect(sent.map((request) => request.op)).toEqual(["routing", "routing-usage"]);
});

test("a first visit asked for Servers opens there without reading usage", async () => {
	await visit(1);
	expect(viewShown()).toBe("Servers");
	expect(serversHidden()).toBe(false);
	expect(sent.map((request) => request.op)).toEqual(["routing"]);
});

test("asking again returns to Servers from another view with the server form as it was", async () => {
	await visit(1);
	await click("Connect a server");
	const input = field("Base URL");
	await type(input, "draft");
	await click("Routing");
	expect(viewShown()).toBe("Routing");
	expect(serversHidden()).toBe(true);
	await visit(2);
	expect(viewShown()).toBe("Servers");
	expect(serversHidden()).toBe(false);
	expect(field("Base URL")).toBe(input);
	expect(input.value).toBe("draft");
	await visit(2);
	await click("Limits");
	await visit(2);
	expect(viewShown()).toBe("Limits");
});

test("a typed key is dropped when the URL or key choice changes, and kept through a rename", async () => {
	await page();
	await click("Connect a server");
	await type(field("Base URL"), "https://llm.example.com/v1");
	await click("API key");
	await type(field("API key"), "sk-secret");
	await type(field("Name"), "elsewhere");
	expect(field("API key").value).toBe("sk-secret");
	await type(field("Base URL"), "https://other.example.com/v1");
	expect(field("API key").value).toBe("");
	await type(field("API key"), "sk-secret");
	await click("No key");
	await click("API key");
	expect(field("API key").value).toBe("");
	await click("List models");
	expect(sentOps("routing-discover")).toHaveLength(0);
	expect(document.body.textContent).toContain("Enter the API key.");
});

test("a pasted host with no scheme lists as HTTPS with no name, and its one model fills the form", async () => {
	current = view({ config: { version: 1, endpoints: [studio], policy: unrestricted } });
	discovered = [{ id: "primary", contextWindow: 1048576 }];
	const element = await page();
	await click("Connect a server");
	await type(field("Base URL"), "Models.example.com/v1/");
	expect(field("Name").value).toBe("models");
	expect(sentOps("routing-discover")).toHaveLength(0);
	await click("List models");
	expect(sent.at(-1)).toEqual({ op: "routing-discover", baseUrl: "https://models.example.com/v1", auth: "none", details: true });
	expect(field("Base URL").value).toBe("https://models.example.com/v1");
	expect(limits()).toEqual(["primary", "1048576", "4096"]);
	expect(radio("primary").checked).toBe(true);
	expect(element.textContent).toContain("1M context");
	await click("Test and save");
	await settle();
	expect(sent.at(-1)).toEqual({
		op: "routing-endpoint",
		endpoint: {
			id: "models",
			baseUrl: "https://models.example.com/v1",
			modelId: "primary",
			location: "remote",
			auth: "none",
			contextWindow: 1048576,
			maxOutputTokens: 4096,
		},
		version: "v1",
		createOnly: true,
	});
	expect(element.textContent).toContain("Saved models. Choose primary · models as an agent’s model.");
});

test("each list moves what it filled to the new report, drops a withdrawn model and keeps a typed one", async () => {
	discovered = [{ id: "blue", contextWindow: 16384 }];
	await page();
	await click("Connect a server");
	await type(field("Base URL"), "https://models.example.com/v1");
	await click("List models");
	expect(limits()).toEqual(["blue", "16384", "4096"]);
	discovered = [{ id: "blue", contextWindow: 8192 }];
	await click("List models");
	expect(limits()).toEqual(["blue", "8192", "2048"]);
	// A change elsewhere makes the draft reload, and the reload keeps where its values came from.
	await publish({ status: "connecting" });
	current = view({ version: "v2" });
	await publish({ status: "open" });
	await click("Load latest");
	discovered = [{ id: "red", contextWindow: 32768 }];
	await click("List models");
	expect(limits()).toEqual(["red", "32768", "4096"]);
	discovered = [];
	await click("List models");
	expect(limits()).toEqual(["", "", ""]);
	await type(field("Model"), "red");
	discovered = [{ id: "red", contextWindow: 32768 }, { id: "blue" }];
	await click("List models");
	expect(limits()).toEqual(["red", "32768", "4096"]);
	discovered = [];
	await click("List models");
	expect(limits()).toEqual(["red", "", ""]);
});

test("a reported output ceiling lowers the suggested cap, and a model with no reported window asks for one", async () => {
	discovered = [{ id: "gw/large", contextWindow: 131072, maxOutputTokens: 2000 }, { id: "gw/bare", maxOutputTokens: 1024 }];
	const element = await page();
	await click("Connect a server");
	await type(field("Base URL"), "https://openrouter.ai/api/v1");
	await click("List models");
	await choose("gw/large");
	expect(limits()).toEqual(["gw/large", "131072", "2000"]);
	expect(element.textContent).not.toContain("Not reported.");
	await choose("gw/bare");
	expect(limits()).toEqual(["gw/bare", "", "1024"]);
	expect(element.textContent).toContain("Not reported. Enter the server’s limit per request.");
	await type(field("Context window"), "65536");
	expect(element.textContent).not.toContain("Not reported.");
	await click("Test and save");
	await settle();
	expect(sentOps("routing-endpoint").at(-1)!.endpoint).toMatchObject({
		id: "openrouter",
		modelId: "gw/bare",
		contextWindow: 65536,
		maxOutputTokens: 1024,
	});
});

test("a finished list, or its failure, is brought into view, and typing scrolls nothing", async () => {
	const revealed: string[] = [];
	const prototype = window.HTMLElement.prototype as { scrollIntoView?: unknown };
	const before = prototype.scrollIntoView;
	prototype.scrollIntoView = function (this: HTMLElement) {
		revealed.push(this.querySelector("[aria-label='Served models']") ? "models" : this.textContent ?? "");
	};
	try {
		await page();
		await click("Connect a server");
		await type(field("Base URL"), "https://models.example.com/v1");
		await click("List models");
		expect(revealed).toEqual(["models"]);
		await type(field("Output cap"), "1024");
		discoverFailure = "The server is offline.";
		await click("List models");
		expect(revealed).toEqual(["models", "The server is offline."]);
	} finally {
		prototype.scrollIntoView = before;
	}
});

test("a typed base URL becomes what the host stores, and anything the host would refuse becomes nothing", () => {
	for (const [typed, stored] of [
		["models.example.com/v1", "https://models.example.com/v1"],
		["https://Gw.example.com/openai/v1/", "https://gw.example.com/openai/v1"],
		["http://127.0.0.1:8080/v1", "http://127.0.0.1:8080/v1"],
		["http://localhost:11434/v1", "http://localhost:11434/v1"],
		["localhost:8080/v1", "https://localhost:8080/v1"],
		["http://models.example.com/v1", undefined],
		["https://user:secret@models.example.com/v1", undefined],
		["https://models.example.com/v1?key=secret", undefined],
		["  ", undefined],
	] as const) {
		expect([typed, serverUrl(typed)]).toEqual([typed, stored]);
	}
});

test("a URL the host would refuse lists nothing and says why", async () => {
	await page();
	await click("Connect a server");
	await type(field("Base URL"), "http://models.example.com/v1");
	await click("List models");
	await click("Test and save");
	expect(sentOps("routing-discover")).toHaveLength(0);
	expect(sentOps("routing-endpoint")).toHaveLength(0);
	expect(document.querySelector("[role=alert]")?.textContent).toBe(
		"Use HTTPS, or HTTP on this machine, with no user name, password, query or fragment.",
	);
});

test("a listed model and the limits it filled go when the key changes or a relist fails, and typed limits stay", async () => {
	discovered = [{ id: "Qwen/Qwen3-Coder-480B", contextWindow: 32768 }, { id: "llama" }, { id: "small", contextWindow: 8192 }];
	await page();
	await click("Connect a server");
	await type(field("Base URL"), "https://llm.example.com/v1");
	await click("API key");
	await type(field("API key"), "sk-one");
	await click("List models");
	expect(served()).toEqual(["Qwen/Qwen3-Coder-480B", "llama", "small"]);
	expect(field("Model").value).toBe("");
	await choose("Qwen/Qwen3-Coder-480B");
	expect(limits()).toEqual(["Qwen/Qwen3-Coder-480B", "32768", "4096"]);
	await choose("small");
	expect(limits()).toEqual(["small", "8192", "2048"]);
	await type(field("Output cap"), "1024");
	await choose("llama");
	expect(limits()).toEqual(["llama", "", "1024"]);
	await choose("Qwen/Qwen3-Coder-480B");
	await type(field("API key"), "sk-two");
	expect(document.querySelector("[aria-label='Served models']")).toBeNull();
	expect(limits()).toEqual(["", "", "1024"]);
	await click("List models");
	await choose("Qwen/Qwen3-Coder-480B");
	discoverFailure = "The server refused the key.";
	await click("List models");
	await settle();
	expect(document.querySelector("[aria-label='Served models']")).toBeNull();
	expect(limits()).toEqual(["", "", "1024"]);
	expect(document.querySelector("[role=alert]")?.textContent).toBe("The server refused the key.");
	await type(field("Model"), "qwen-manual");
	await type(field("Context window"), "16384");
	await click("Test and save");
	await settle();
	expect(sentOps("routing-endpoint").at(-1)!.endpoint).toMatchObject({
		id: "llm",
		modelId: "qwen-manual",
		contextWindow: 16384,
		maxOutputTokens: 1024,
	});
});

test("while models are listing, the URL, key choice and location cannot change", async () => {
	let release!: () => void;
	discoverHeld = new Promise((resolve) => (release = resolve));
	await page();
	await click("Connect a server");
	await type(field("Base URL"), "http://127.0.0.1:9000/v1");
	await click("List models");
	expect(button("Listing…").disabled).toBe(true);
	expect(field("Base URL").disabled).toBe(true);
	await click("API key");
	await click("This machine");
	expect(document.querySelector("input[type=password]")).toBeNull();
	expect(button("Remote or gateway").getAttribute("aria-checked")).toBe("true");
	await act(async () => release());
	await settle();
	expect(served()).toEqual(["llama", "qwen"]);
	expect(button("List models").disabled).toBe(false);
});

test("Enter on where a server runs or on its key choice starts no test, whatever the form holds", async () => {
	const element = await page();
	await click("Connect a server");
	await type(field("Base URL"), "http://127.0.0.1:9000/v1");
	await type(field("Model"), "llama");
	await type(field("Context window"), "65536");
	await type(field("Output cap"), "8192");
	const options = [...element.querySelectorAll("form [role=radio]")];
	expect(options).toHaveLength(4);
	for (const option of options) await press(option, "Enter");
	await settle();
	expect(sentOps("routing-endpoint")).toHaveLength(0);
	await click("Test and save");
	await settle();
	expect(sentOps("routing-endpoint")).toHaveLength(1);
});

test("a long list filters, and Enter or Escape in the filter neither submits nor closes the form", async () => {
	discovered = Array.from({ length: 12 }, (_, index) => ({ id: `org/model-${index}` }));
	const element = await page();
	await click("Connect a server");
	await type(field("Base URL"), "https://llm.example.com/v1");
	await click("List models");
	const filter = element.querySelector<HTMLInputElement>("input[aria-label='Filter models']")!;
	await type(filter, "MODEL-1");
	expect(served()).toEqual(["org/model-1", "org/model-10", "org/model-11"]);
	expect(await press(filter, "Enter")).toBe(false);
	expect(await press(radio("org/model-1"), "Enter")).toBe(false);
	await press(filter, "Escape");
	expect(filter.value).toBe("");
	expect(element.querySelector("form[aria-label='Connect a server']")).not.toBeNull();
	await type(filter, "nothing");
	expect(element.textContent).toContain("No models match.");
	expect(sentOps("routing-endpoint")).toHaveLength(0);
});

test("another model from a saved server takes its URL, key choice and location, and nothing else", async () => {
	const rates = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 };
	current = view({ config: { version: 1, endpoints: [{ ...studio, revision: "abc123", rates }], policy: unrestricted } });
	discovered = [{ id: "llama", contextWindow: 32768 }, { id: "qwen", contextWindow: 65536 }];
	const element = await page();
	await click("Servers");
	await click("Add model from studio");
	const form = element.querySelector("form[aria-label='Add a model from studio']")!;
	expect(form).not.toBeNull();
	expect([field("Base URL").value, field("Name").value]).toEqual(["http://127.0.0.1:8080/v1", "studio-2"]);
	expect(limits()).toEqual(["", "", ""]);
	expect(button("This machine").getAttribute("aria-checked")).toBe("true");
	expect(button("Edit studio").disabled).toBe(true);
	expect(sentOps("routing-discover")).toHaveLength(0);
	await click("List models");
	expect(sent.at(-1)).toEqual({ op: "routing-discover", baseUrl: "http://127.0.0.1:8080/v1", auth: "none", details: true });
	expect(radio("llama").disabled).toBe(true);
	expect(form.textContent).toContain("Connected as studio");
	await choose("qwen");
	await click("Test and save");
	await settle();
	expect(sent.at(-1)).toEqual({
		op: "routing-endpoint",
		endpoint: {
			id: "studio-2",
			baseUrl: "http://127.0.0.1:8080/v1",
			modelId: "qwen",
			location: "local",
			auth: "none",
			contextWindow: 65536,
			maxOutputTokens: 4096,
		},
		version: "v1",
		createOnly: true,
	});
	expect(element.textContent).toContain("Saved studio-2. Choose qwen · studio-2 as an agent’s model.");
	expect(button("Edit studio-2").disabled).toBe(false);
});

test("another model's form closes, and frees the other actions, when the server it started from goes", async () => {
	const element = await page();
	await click("Servers");
	await click("Add model from studio");
	await publish({ status: "connecting" });
	current = view({ version: "v2", config: { version: 1, endpoints: [], policy } });
	await publish({ status: "open" });
	expect(element.querySelector("form[aria-label='Add a model from studio']")).toBeNull();
	expect(button("Connect a server").disabled).toBe(false);
	expect(sentOps("routing-discover")).toHaveLength(0);
});

test("another model from a keyed server asks for its key again and never sends the saved server's name", async () => {
	const gateway: Endpoint = { ...studio, id: "gateway", baseUrl: "https://llm.example.com/v1", location: "remote", auth: "key" };
	current = view({ config: { version: 1, endpoints: [studio, gateway], policy } });
	await page();
	await click("Servers");
	await click("Add model from gateway");
	expect(field("API key").placeholder).toBe("API key");
	await click("List models");
	expect(sentOps("routing-discover")).toHaveLength(0);
	expect(document.querySelector("[role=alert]")?.textContent).toBe("Enter the API key.");
	await type(field("API key"), "sk-new");
	await click("List models");
	expect(sent.at(-1)).toEqual({
		op: "routing-discover",
		baseUrl: "https://llm.example.com/v1",
		auth: "key",
		key: "sk-new",
		details: true,
	});
});

test("editing a saved server lists with its name, so its saved key can apply, and keeps its limits", async () => {
	discovered = [{ id: "llama", contextWindow: 131072 }, { id: "qwen" }];
	await page();
	await click("Servers");
	await click("Edit studio");
	await click("List models");
	expect(sent.at(-1)).toEqual({
		op: "routing-discover",
		baseUrl: "http://127.0.0.1:8080/v1",
		endpointId: "studio",
		auth: "none",
		details: true,
	});
	expect(radio("llama").checked).toBe(true);
	expect(limits()).toEqual(["llama", "32768", "4096"]);
	await click("Test and save");
	await settle();
	expect(sent.at(-1)).not.toHaveProperty("createOnly");
});

test("a new server cannot take a saved name or connect a model already connected at its URL", async () => {
	await page();
	await click("Connect a server");
	await type(field("Base URL"), "http://127.0.0.1:8080/v1");
	await type(field("Model"), "qwen");
	await type(field("Context window"), "8192");
	await type(field("Output cap"), "1024");
	await type(field("Name"), "studio");
	await click("Test and save");
	expect(document.querySelector("[role=alert]")?.textContent).toBe(
		"A server named studio is already saved. Choose another name.",
	);
	await type(field("Name"), "box");
	await type(field("Model"), "llama");
	await click("Test and save");
	expect(document.querySelector("[role=alert]")?.textContent).toBe("llama is already connected as studio.");
	expect(sentOps("routing-endpoint")).toHaveLength(0);
});

test("a server that lists nothing can still be entered by hand, and a failed tool test says agents cannot run on it", async () => {
	discovered = [];
	tools = false;
	const element = await page();
	await click("Connect a server");
	await type(field("Base URL"), "localhost:8080/v1");
	await click("List models");
	expect(sent.at(-1)).toMatchObject({ baseUrl: "https://localhost:8080/v1" });
	expect(element.textContent).toContain("The server listed no models. Enter its name.");
	await type(field("Model"), "my-model");
	await type(field("Context window"), "32768");
	await type(field("Output cap"), "2048");
	await click("Test and save");
	await settle();
	expect(sent.at(-1)!.endpoint).toEqual({
		id: "local",
		baseUrl: "https://localhost:8080/v1",
		modelId: "my-model",
		location: "remote",
		auth: "none",
		contextWindow: 32768,
		maxOutputTokens: 2048,
	});
	expect(element.textContent).toContain("Saved local. Its tool calls failed the test, so agents cannot run on my-model · local.");
	expect(element.textContent).toContain("no tools · token counts · structured output · agents cannot run on it");
});

test("a server form opened before another change saves only after loading the latest", async () => {
	await page();
	await click("Connect a server");
	await type(field("Name"), "box");
	await type(field("Base URL"), "http://127.0.0.1:9000/v1");
	await type(field("Model"), "qwen");
	await type(field("Context window"), "8192");
	await type(field("Output cap"), "1024");
	await click("Routing");
	await click("Move Big plans up");
	await click("Save");
	await settle();
	await click("Servers");
	expect(button("Test and save").disabled).toBe(true);
	await click("Load latest");
	await click("Test and save");
	await settle();
	expect(sent.filter((request) => request.op === "routing-endpoint")).toMatchObject([{ version: "v2" }]);
});

test("a removal asked before another change needs the latest version first", async () => {
	await page();
	await click("Servers");
	await click("Remove studio…");
	await click("Routing");
	await click("Move Big plans up");
	await click("Save");
	await settle();
	await click("Servers");
	expect(() => button("Remove server")).toThrow();
	await click("Load latest");
	await click("Remove server");
	await settle();
	expect(sent.filter((request) => request.op === "routing-remove")).toEqual([
		{ op: "routing-remove", endpointId: "studio", version: "v2" },
	]);
});

test("a remote URL cannot be marked as running on this machine", async () => {
	const element = await page();
	await click("Connect a server");
	await type(field("Base URL"), "https://llm.example.com/v1");
	const where = element.querySelector("[aria-labelledby$='-where']")!;
	expect([...where.querySelectorAll("button")].map((value) => value.textContent)).toEqual(["Remote or gateway"]);
	await type(field("Base URL"), "http://127.0.0.1:8080/v1");
	expect([...where.querySelectorAll("button")].map((value) => value.textContent)).toEqual([
		"Remote or gateway",
		"This machine",
	]);
});

test("a tested server shows what passed, including reasoning off", async () => {
	const element = await page();
	await click("Servers");
	expect(element.textContent).toContain("tools · token counts · structured output · reasoning off");
	expect(element.textContent).not.toContain("0a1b2c3d4e5f60718293");
});

test("reordering rules saves the whole policy with its restrictions kept", async () => {
	const element = await page();
	await click("Routing");
	expect(element.textContent).toContain("“Later” will never run");
	expect(element.textContent).toContain("Recaps → llama · studio, else hold");
	await click("Move Big plans up");
	expect(element.textContent).toContain("Unsaved changes");
	await click("Save");
	await settle();
	const saved = sent.find((request) => request.op === "routing-policy")!;
	expect(saved.version).toBe("v1");
	expect(saved.policy).toEqual({ ...policy, rules: [policy.rules[1]!, policy.rules[0]!] });
	expect(element.textContent).not.toContain("Unsaved changes");
});

test("a new rule needs a model before it can be saved or previewed", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	const before = sent.length;
	await click("Add rule");
	await settle();
	expect(element.textContent).toContain("Add a model to “Rule 3”.");
	expect(button("Save").disabled).toBe(true);
	expect(sent.slice(before).map((request) => request.op)).not.toContain("routing-preview");
	expect(element.textContent).toContain("Fix the change above to preview it.");
});

test("connecting a server keeps an unsaved policy edit and saves it on the new version", async () => {
	const element = await page();
	await click("Routing");
	await click("Move Big plans up");
	await click("Servers");
	await click("Connect a server");
	await type(field("Name"), "box");
	await type(field("Base URL"), "http://127.0.0.1:9000/v1");
	await type(field("Model"), "qwen");
	await type(field("Context window"), "8192");
	await type(field("Output cap"), "1024");
	await click("Test and save");
	await settle();
	await click("Routing");
	expect(element.textContent).toContain("Unsaved changes");
	expect(element.textContent).not.toContain("Routing changed elsewhere");
	await click("Save");
	await settle();
	const saved = sent.find((request) => request.op === "routing-policy")!;
	expect(saved.version).toBe("v2");
	expect((saved.policy as RoutingPolicy).rules.map((rule) => rule.name)).toEqual(["Big plans", "Local recaps"]);
});

test("the preview shows the host's choice, reason and excluded routes", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	const asked = sent.filter((request) => request.op === "routing-preview");
	expect(asked.at(-1)).toEqual({ op: "routing-preview", task: { purpose: "implement" } });
	expect(element.textContent).toContain("Picked by Automatic");
	expect(element.textContent).toContain("Prefer qualified local inference for bounded work.");
	expect(element.textContent).toContain("Why not the others (1)");
	expect(element.textContent).toContain("Opus · The account has reached a usage limit.");
});

test("a managed policy reads but cannot be edited", async () => {
	current = view({ managed: true });
	const element = await page();
	await click("Routing");
	expect(element.textContent).toContain("An administrator manages routing on this host.");
	expect(element.querySelector("button[aria-label='Add rule']")).toBeNull();
	expect([...element.querySelectorAll("[role=switch]")].every((value) => value.hasAttribute("data-disabled"))).toBe(true);
	await click("Servers");
	expect([...element.querySelectorAll("button")].some((value) => value.textContent === "Connect a server")).toBe(false);
});

const call = (fields: Partial<RoutingUsage["rows"][number]>): RoutingUsage["rows"][number] => ({
	at: new Date().toISOString(),
	calls: 1,
	workspace: "neuve",
	work: "chat",
	label: "Chat",
	model: local,
	input: 1000,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	costUsd: null,
	pricing: "unknown",
	...fields,
});
const measure = (name: string) =>
	act(async () =>
		[...document.querySelectorAll("[role=radio]")]
			.find((value) => value.textContent === name)!
			.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
	);

/** Assertions follow the report's labels and values across the two columns and disclosure. */
function summary(...facts: string[]) {
	const section = document.querySelector('[aria-label="Usage summary"]')!;
	const labels = [...section.querySelectorAll("p,dt,dd,span")].map((node) => node.textContent);
	for (const fact of facts) expect(labels).toContain(fact);
}

test("in cost, unpriced work never reads as free and a zero estimate reads as an estimate", async () => {
	usage = { rows: [call({}), call({ model: opus, pricing: "subscription", account: "work" })], gaps: [] };
	let element = await page();
	await measure("Cost");
	expect(element.textContent).toContain("Unpriced");
	expect(element.textContent).not.toContain("$0.00");
	expect(element.textContent).toContain("No call in this selection has a price.");
	await act(async () => root?.unmount());
	usage = { rows: [call({ pricing: "estimated", costUsd: 0 })], gaps: [] };
	element = await page();
	await measure("Cost");
	expect(element.textContent).toContain("$0.00 est.");
	expect(element.textContent).toContain("Every priced call in this selection cost $0.00.");
});

test("one server's model is one usage line across its tests", async () => {
	usage = {
		rows: [call({}), call({ model: { provider: "endpoint:studio:ffffffffffffffffffff", modelId: "llama" } })],
		gaps: [],
	};
	const element = await page();
	const lines = [...element.querySelectorAll("button[aria-expanded]")].filter((value) =>
		value.textContent?.includes("llama · studio")
	);
	expect(lines).toHaveLength(1);
	expect(lines[0]!.textContent).toContain("2 calls");
});

test("usage drills from a route into each call's decision", async () => {
	usage = {
		rows: [{
			at: new Date().toISOString(),
			calls: 1,
			workspace: "neuve",
			work: "recap",
			label: "Fix the parser",
			model: local,
			input: 1200,
			output: 300,
			cacheRead: 0,
			cacheWrite: 0,
			costUsd: 0,
			pricing: "estimated",
			decision: { ...decision, source: "rule", rule: "Local recaps", reason: "Matched Local recaps." },
		}],
		gaps: [{ message: "One review receipt had no token counts." }],
	};
	const element = await page();
	expect(element.textContent).toContain("1,500");
	summary("Estimated cost, USD", "$0.00", "Estimated from rates", "1 coverage gap");
	expect(element.textContent).not.toContain("One review receipt had no token counts.");
	await click("Breakdown1 coverage gap");
	expect(element.textContent).toContain("One review receipt had no token counts.");
	const line = [...element.querySelectorAll("button[aria-expanded]")].find((value) =>
		value.textContent?.includes("llama · studio")
	)!;
	await act(async () => (line as HTMLButtonElement).click());
	expect(element.textContent).toContain("Fix the parser");
	expect(element.textContent).toContain("Matched a rule · Local recaps");
	expect(element.textContent).not.toContain("Matched Local recaps.");
});

test("a cost total with unpriced calls names what it covers without repeating itself", async () => {
	usage = {
		rows: [call({ pricing: "estimated", costUsd: 4.54 }), call({ model: opus, pricing: "unknown" })],
		gaps: [],
	};
	const element = await page();
	await measure("Cost");
	expect(element.textContent).toContain("Cost of priced calls, USD$4.54");
	expect(element.textContent).toContain("Estimated from rates");
	summary("50% of tokens priced", "1K unpriced");
	await click("Breakdown");
	summary("1 unpriced call", "1,000 tokens");
	expect(element.textContent).not.toContain("$4.54 estimated from rates");
	expect(element.textContent).not.toContain("est.+");
});

test("a failed refresh after an empty load shows its error and keeps Refresh and the gaps", async () => {
	usage = { rows: [], gaps: [{ message: "One review receipt had no token counts." }, { workspace: "demo", message: "Some stores have no write-ahead log." }] };
	const element = await page();
	expect(element.textContent).toContain("demo · Some stores have no write-ahead log.");
	usageFailure = "The host could not read usage.";
	await click("Refresh");
	await settle();
	expect(element.querySelector("[role=alert]")?.textContent).toBe("The host could not read usage.");
	expect(element.textContent).toContain("One review receipt had no token counts.");
	expect(button("Refresh").disabled).toBe(false);
});

test("a refresh cut off by a lost connection stops refreshing, keeps the report and filters, and reloads once on reconnect", async () => {
	usage = { rows: [call({ input: 1000 })], gaps: [] };
	const element = await page();
	const period = element.querySelector<HTMLSelectElement>("select[aria-label=Period]")!;
	const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(period, "30");
		period.dispatchEvent(new window.Event("change", { bubbles: true }));
	});
	let release!: () => void;
	usageHeld = new Promise((resolve) => (release = resolve));
	usage = { rows: [call({ input: 5000 })], gaps: [] };
	await click("Refresh");
	expect(button("Refreshing…").disabled).toBe(true);

	await publish({ status: "connecting" });
	expect(element.textContent).toContain("Waiting for Neuve Helper…");
	expect(element.textContent).toContain("1,000");
	expect(period.value).toBe("30");
	expect(element.querySelectorAll("[aria-label='Refreshing…']").length).toBe(0);
	expect(element.querySelectorAll(".motion-safe\\:animate-spin").length).toBe(0);
	expect(button("Refresh").disabled).toBe(true);

	usageHeld = undefined;
	usage = { rows: [call({ input: 7000 })], gaps: [] };
	await publish({ status: "open" });
	await settle();
	expect(element.textContent).toContain("7,000");
	release();
	await settle();
	expect(element.textContent).toContain("7,000");
	expect(element.textContent).not.toContain("5,000");
	expect(period.value).toBe("30");
	expect(button("Refresh").disabled).toBe(false);
	expect(sentOps("routing-usage")).toHaveLength(3);
});

test("a workspace filter keeps that workspace's gaps and report-wide ones, never a neighbour's", async () => {
	usage = {
		rows: [
			call({ workspace: "demo" }),
			call({ workspace: "demo · aux" }),
			call({ workspace: "project" }),
			call({ workspace: "old", at: new Date(Date.now() - 10 * 86_400_000).toISOString() }),
		],
		gaps: [
			{ workspace: "demo", message: "Demo store has no log." },
			{ workspace: "demo · aux", message: "Aux store has no log." },
			{ workspace: "project", message: "Project store has no log." },
			{ message: "Records could not be read." },
			{ workspace: "old", message: "Old store has no log." },
		],
	};
	const element = await page();
	const listed = () => [...element.querySelectorAll('[aria-label="Coverage gaps"] li')].map((value) => value.textContent);
	const choose = async (workspace: string) => {
		if (!document.querySelector("select[aria-label=Workspace]")) await click("Filter");
		const select = document.querySelector<HTMLSelectElement>("select[aria-label=Workspace]")!;
		const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
		await act(async () => {
			setter.call(select, workspace);
			select.dispatchEvent(new window.Event("change", { bubbles: true }));
		});
	};
	await click("Breakdown5 coverage gaps");
	expect(listed()).toEqual([
		"demo · Demo store has no log.",
		"demo · aux · Aux store has no log.",
		"project · Project store has no log.",
		"Records could not be read.",
		"old · Old store has no log.",
	]);
	await choose("demo");
	expect(button("Breakdown2 coverage gaps").getAttribute("aria-expanded")).toBe("true");
	expect(listed()).toEqual(["demo · Demo store has no log.", "Records could not be read."]);
	await choose("demo · aux");
	expect(listed()).toEqual(["demo · aux · Aux store has no log.", "Records could not be read."]);
	await act(async () => button("Remove Workspace filter, demo · aux").click());
	expect(listed()).toHaveLength(5);
	await choose("project");
	expect(listed()).toEqual(["project · Project store has no log.", "Records could not be read."]);
	await choose("old");
	expect(element.textContent).toContain("Nothing matches these filters.");
	expect(listed()).toEqual(["Records could not be read.", "old · Old store has no log."]);
});

const line = (text: string) =>
	[...document.querySelectorAll("button[aria-expanded]")].find((value) => value.textContent?.includes(text))!.textContent!;
const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

test("a missing token report does not turn into a measured zero in the breakdown", async () => {
	usage = { rows: [call({ pricing: "reported", costUsd: 0, output: 13 }), call({ ...none, partial: true })], gaps: [] };
	const element = await page();
	await click("Breakdown");
	summary("1,013", "1 unpriced call", "1 incomplete record", "$0.00");
	const missing = [...element.querySelectorAll("dt")].find((item) => item.textContent === "1 unpriced call")!;
	expect(missing.nextElementSibling!.textContent).toBe("No token count");
	await click(line("llama · studio"));
	expect(element.textContent).toContain("No token count · Unpriced");
});

test("incomplete records without counters keep an unknown total and a reported zero price", async () => {
	usage = { rows: [call({ ...none, partial: true, pricing: "reported", costUsd: 0 })], gaps: [] };
	const element = await page();
	await click("Breakdown");
	summary("1 incomplete record", "Known cost, USD", "$0.00", "No token count");
	expect(line("llama · studio")).toContain("No token count");
	expect(element.textContent).not.toContain("0 tokens");
});

test("a day with missing counts reads differently from an empty day or a known zero", async () => {
	const prior = new Date();
	prior.setDate(prior.getDate() - 1);
	const counted = call({ at: prior.toISOString() });
	usage = { rows: [counted, call({ ...none, partial: true })], gaps: [] };
	await page();
	expect(slider()).toContain("No token count");
	expect(slider()).toContain("1 incomplete");
	usage = { rows: [counted, call(none)], gaps: [] };
	await click("Refresh");
	await settle();
	expect(slider()).toContain("0 tokens");
	usage = { rows: [counted], gaps: [] };
	await click("Refresh");
	await settle();
	expect(slider()).toContain("No activity");
});

test("calls with no recorded tokens say so in Tokens, never a price", async () => {
	usage = { rows: [call({ ...none, pricing: "estimated", costUsd: 0 })], gaps: [] };
	const element = await page();
	expect(element.textContent).toContain("No call in this selection recorded tokens.");
	expect(element.textContent).not.toContain("Every priced call");
});

test("a priced total with a zero-token unpriced call reads as partial billing", async () => {
	usage = { rows: [call({ pricing: "reported", costUsd: 0.5 }), call({ ...none })], gaps: [] };
	const element = await page();
	await measure("Cost");
	expect(element.textContent).toContain("Cost of priced calls, USD$0.50");
	summary("2 calls", "Reported by providers · 1K tokens", "1 unpriced call");
	expect(element.textContent).not.toContain("(0 tokens)");
	expect(line("llama · studio")).toContain("$0.50+");
	await act(async () => root?.unmount());
	usage = { rows: [call({ pricing: "reported", costUsd: 0.5 }), call({}), call({ ...none })], gaps: [] };
	const both = await page();
	await measure("Cost");
	summary("3 calls", "50% of tokens priced", "Reported by providers · 1K tokens", "1K unpriced");
	await click("Breakdown");
	expect(both.textContent).toContain("2 unpriced calls");
	summary("1,000 tokens");
});

test("plan calls with no recorded tokens read as plan usage, not unpriced", async () => {
	usage = { rows: [call({ ...none, model: opus, pricing: "subscription" })], gaps: [] };
	const element = await page();
	await measure("Cost");
	expect(element.textContent).toContain("Cost, USDPlan");
	summary("1 call", "1 call on a plan");
	expect(element.textContent).not.toContain("Unpriced");
	expect(line("Opus")).toContain("Plan");
});

test("incomplete records keep a priced total from reading as complete billing", async () => {
	usage = {
		rows: [call({ pricing: "reported", costUsd: 0.5, partial: true }), call({ ...none, model: opus, partial: true })],
		gaps: [],
	};
	const element = await page();
	await measure("Cost");
	expect(element.textContent).toContain("Cost of priced calls, USD$0.50");
	summary("1 unpriced call", "2 incomplete records");
	expect(line("llama · studio")).toContain("1 incomplete");
	expect(line("llama · studio")).toContain("$0.50+");
	expect(line("Opus")).toContain("1 incomplete");
	expect(line("Opus")).toContain("Unpriced");
	await act(async () => root?.unmount());
	usage = { rows: [call({ pricing: "reported", costUsd: 0.5, partial: true })], gaps: [] };
	const only = await page();
	await measure("Cost");
	expect(only.textContent).toContain("Known cost, USD$0.50");
	summary("1 call", "Reported by providers", "1 incomplete record");
	await act(async () => root?.unmount());
	usage = { rows: [call({ ...none, partial: true })], gaps: [] };
	await page();
	await measure("Cost");
	summary("Cost, USD", "Unpriced", "1 call", "1 unpriced call", "1 incomplete record");
});

const review = (fields: Partial<RoutingUsage["rows"][number]>) => call({ work: "review", label: "Review", ...fields });

test("review receipts count every call they hold, with tokens and cost counted once", async () => {
	usage = {
		rows: [
			review({ calls: 4, input: 3000, output: 500, pricing: "estimated", costUsd: 1.25 }),
			review({ calls: 2, input: 800, pricing: "estimated", costUsd: 0.5 }),
			review({ calls: 1, input: 200, pricing: "estimated", costUsd: 0.3 }),
			review({ calls: 7, model: opus, input: 1000, output: 250, pricing: "subscription", account: "work" }),
		],
		gaps: [],
	};
	const element = await page();
	summary("Tokens", "5,750", "14 calls", "$2.05", "Estimated from rates · 4.5K tokens", "1.3K on plans");
	await click("Breakdown");
	summary("7 calls on plans", "1,250 tokens");
	expect(line("llama · studio")).toContain("7 calls");
	expect(line("Opus")).toContain("7 calls");
	await click(line("Opus"));
	expect(element.textContent).toContain("Opus · work");
	const route = [...element.querySelectorAll("button[aria-expanded]")].find((value) => value.textContent?.includes("llama · studio"))!;
	await act(async () => (route as HTMLButtonElement).click());
	const details = [...element.querySelectorAll("li")].map((value) => value.textContent);
	expect(details.filter((value) => value?.includes("4 calls"))).toHaveLength(1);
	expect(details.filter((value) => value?.includes("2 calls"))).toHaveLength(1);
	expect(details.some((value) => value?.includes("1 call"))).toBe(false);
	await measure("Cost");
	summary("Cost of priced calls, USD", "$2.05", "14 calls", "Estimated from rates", "7 calls on plans");
});

const slider = () => document.querySelector("[role=slider]")!.getAttribute("aria-valuetext");

test("many sub-cent calls add to the cent they make in the headline, model line and day detail", async () => {
	usage = {
		rows: [
			...Array.from({ length: 15_000 }, () => call({ pricing: "reported", costUsd: 0.000001 })),
			call({ model: opus, pricing: "subscription", account: "work" }),
			call({ model: { provider: "openai", modelId: "free" } }),
		],
		gaps: [],
	};
	await page();
	await measure("Cost");
	summary("Cost of priced calls, USD", "$0.02", "Reported by providers · 15M tokens", "1K on plans · 1K unpriced");
	expect(line("llama · studio")).toMatch(/\$0\.02$/);
	expect(slider()).toContain("llama · studio $0.02");
});

test("other models in a day's detail add their sub-cent amounts exactly", async () => {
	const top = ["one", "two", "three", "four", "five"].map((modelId) => call({ model: { provider: "openai", modelId }, pricing: "reported", costUsd: 1 }));
	const tiny = Array.from({ length: 150 }, () => call({ model: { provider: "openai", modelId: "six" }, pricing: "estimated", costUsd: 0.0001 }));
	usage = { rows: [...top, ...tiny], gaps: [] };
	await page();
	await measure("Cost");
	expect(slider()).toContain("Other models $0.02");
	await click("Show all 6 models");
	expect(line("six")).toContain("$0.02 est.");
	summary("Reported and estimated, USD", "$5.02", "Reported and estimated");
	await click("Breakdown");
	summary("Reported by providers", "$5.00", "Estimated from rates", "$0.02");
});

const costCell = (text: string) => [...document.querySelectorAll("button[aria-expanded]")]
	.find((value) => value.textContent?.includes(text))!.lastElementChild!;

test("a model's cost marks an estimate it holds, apart from missing prices", async () => {
	usage = {
		rows: [
			call({ pricing: "reported", costUsd: 1 }),
			call({ pricing: "estimated", costUsd: 0.5 }),
			call({ model: opus, pricing: "reported", costUsd: 2 }),
			call({ model: opus }),
		],
		gaps: [],
	};
	await page();
	await measure("Cost");
	expect(costCell("llama · studio").textContent).toBe("$1.50 est.");
	expect(costCell("llama · studio").getAttribute("title")).toBe("Reported and estimated");
	expect(costCell("Opus").textContent).toBe("$2.00+");
	expect(costCell("Opus").getAttribute("title")).toBe("Some records are incomplete or have no price");
});

test("failed calls on records with no tokens count as unpriced calls", async () => {
	usage = {
		rows: [review({ calls: 4, pricing: "reported", costUsd: 2.05 }), review({ ...none, calls: 2 }), review({ ...none, calls: 1 })],
		gaps: [],
	};
	const element = await page();
	await measure("Cost");
	summary("Cost of priced calls, USD", "$2.05", "7 calls", "Reported by providers · 1K tokens", "3 unpriced calls");
	expect(element.textContent).not.toContain("100% of tokens priced");
	expect(line("llama · studio")).toContain("7 calls");
	expect(line("llama · studio")).toContain("$2.05+");
});

test("a selection with a record that has no call count counts records and says why", async () => {
	usage = {
		rows: [
			call({ calls: 3, pricing: "reported", costUsd: 0.5 }),
			call({ calls: null, model: opus, pricing: "subscription", account: "work" }),
			call({ calls: null, model: opus, pricing: "subscription", account: "work", partial: true, ...none }),
		],
		gaps: [],
	};
	const element = await page();
	summary("Tokens", "2,000", "3 records");
	await click("Breakdown");
	summary("2 records without a call count");
	expect(element.textContent).toContain("1 incomplete record");
	expect(element.textContent).not.toMatch(/\d+ calls? ·/);
	expect(line("llama · studio")).toContain("3 calls");
	expect(line("Opus")).toContain("2 records · 1 incomplete");
	await measure("Cost");
	summary("Cost of priced calls, USD", "$0.50", "3 records", "2 records without a call count", "Reported by providers", "2 records on plans", "1,000 tokens", "1 incomplete record");
	expect(line("llama · studio")).toContain("$0.50");
	expect(line("llama · studio")).not.toContain("$0.50+");
});

test("plan records with no tokens and no call count read as plan usage", async () => {
	usage = {
		rows: [
			call({ ...none, calls: 5, model: opus, pricing: "subscription" }),
			call({ ...none, calls: null, model: opus, pricing: "subscription" }),
		],
		gaps: [],
	};
	const element = await page();
	expect(element.textContent).toContain("No call in this selection recorded tokens.");
	await measure("Cost");
	await click("Breakdown");
	summary("Cost, USD", "Plan", "2 records", "1 record without a call count", "2 records on plans");
	expect(line("Opus")).toContain("2 records");
	expect(line("Opus")).toContain("Plan");
});

test("a refresh that changes whether counts are known changes the unit", async () => {
	usage = { rows: [call({ calls: 4 })], gaps: [] };
	const element = await page();
	expect(element.textContent).toContain("Tokens1,0004 calls");
	usage = { rows: [call({ calls: null })], gaps: [] };
	await click("Refresh");
	await settle();
	await click("Breakdown");
	summary("Tokens", "1,000", "1 record", "1 record without a call count");
	expect(element.textContent).not.toContain("4 calls");
	usage = { rows: [call({ calls: 4 }), call({ calls: 2 })], gaps: [] };
	await click("Refresh");
	await settle();
	expect(element.textContent).toContain("Tokens2,0006 calls");
	expect(element.textContent).not.toMatch(/\brecords?\b/);
});

test("price fields and the output cap are separate inputs", async () => {
	await page();
	await click("Connect a server");
	await click("Review and pricing");
	const ids = [...document.querySelectorAll("input")].map((value) => value.id).filter(Boolean);
	expect(new Set(ids).size).toBe(ids.length);
	expect(field("Output")).not.toBe(field("Output cap"));
	expect(field("Output").id).toContain("rate-");
});

test("saving leaves only a status, in the page's flow", async () => {
	const element = await page();
	await click("Routing");
	await click("Move Big plans up");
	await click("Save");
	await settle();
	expect(element.querySelector("[aria-label='Unsaved routing changes']")).toBeNull();
	expect(element.querySelector(".sticky")).toBeNull();
	expect([...element.querySelectorAll("[role=status]")].some((value) => value.textContent === "Saved.")).toBe(true);
});

test("a held preview says it once and keeps the host's reason", async () => {
	preview = {
		reason: "No eligible route for Local captions. Only local inference is allowed.",
		rule: "Local captions",
		excluded: [],
		task: { purpose: "caption", complexity: "bounded" },
		source: "hold",
		policyVersion: "p1",
	};
	const element = await page();
	await click("Routing");
	await settle();
	const result = element.querySelector("[aria-live][aria-busy]")!;
	expect(result.textContent!.split("On hold")).toHaveLength(2);
	expect(result.textContent).toContain("From Local captions");
	expect(result.textContent).toContain("Only local inference is allowed.");
});

test("a rule match names its rule once and keeps the facts after it", async () => {
	preview = { ...decision, source: "rule", rule: "Local captions", reason: "Matched Local captions. 12% remains, below 20%." };
	const element = await page();
	await click("Routing");
	await settle();
	expect(element.textContent).toContain("Matched a rule · Local captions");
	expect(element.textContent).not.toContain("Matched Local captions.");
	expect(element.textContent).toContain("12% remains, below 20%.");
});

test("a changed preview hides the earlier answer until the host replies", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	expect(element.textContent).toContain("Prefer qualified local inference");
	const work = [...document.querySelectorAll("select")].find((value) => value.querySelector("option[value=recap]")
		&& value.closest("section[aria-label='Preview']"))!;
	const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
	await act(async () => {
		setter.call(work, "recap");
		work.dispatchEvent(new window.Event("change", { bubbles: true }));
	});
	expect(element.textContent).not.toContain("Prefer qualified local inference");
	expect(element.textContent).toContain("Asking the host…");
	await settle();
	expect(element.textContent).toContain("Prefer qualified local inference");
});

// The host's answer can change with the form untouched, when an account's remaining share does.
const reserve: RouteDecision = {
	...decision,
	model: opus,
	reason: "Less than 12.5% is left on the watched account.",
	rule: "Big plans",
	source: "rule",
	excluded: [],
};
const answer = (element: HTMLElement) =>
	element.querySelector("section[aria-label='Preview'] [aria-live]")!.textContent;
const previews = () => sentOps("routing-preview").length;
const focusWindow = () => act(async () => void window.dispatchEvent(new window.Event("focus")));

test("returning to Routing asks again for the same task and hides the earlier answer until the host replies", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	await click("Move Big plans up");
	await type(field("Input tokens"), "13000");
	await type(field("Output tokens"), "2048");
	await settle();
	expect(answer(element)).toContain("Prefer qualified local inference");
	const before = previews();
	const asked = sentOps("routing-preview").at(-1)!;
	await click("Limits");
	preview = reserve;
	await settle();
	expect(previews()).toBe(before);
	await click("Routing");
	expect(answer(element)).not.toContain("Prefer qualified local inference");
	expect(answer(element)).toContain("Asking the host…");
	await settle();
	expect(sentOps("routing-preview").slice(before)).toEqual([asked]);
	expect(asked.task).toEqual({ purpose: "implement", inputTokens: 13000, outputTokens: 2048 });
	expect((asked.policy as RoutingPolicy).rules.map((rule) => rule.name)).toEqual(["Big plans", "Local recaps"]);
	expect(answer(element)).toContain(reserve.reason);
	expect([field("Input tokens").value, field("Output tokens").value]).toEqual(["13000", "2048"]);
	expect(element.textContent).toContain("Unsaved changes");
});

test("a new account report asks again while Routing is shown, and waits for the return while it is not", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	let before = previews();
	preview = reserve;
	await publish({ accounts: [] });
	expect(answer(element)).toContain("Asking the host…");
	await settle();
	await settle();
	expect(previews()).toBe(before + 1);
	expect(answer(element)).toContain(reserve.reason);
	await click("Usage");
	before = previews();
	preview = decision;
	await publish({ accounts: [] });
	await focusWindow();
	await settle();
	expect(previews()).toBe(before);
	await click("Routing");
	await settle();
	expect(previews()).toBe(before + 1);
	expect(answer(element)).toContain("Prefer qualified local inference");
});

test("a disconnected host is not asked, and reconnecting asks again", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	const before = previews();
	preview = reserve;
	await publish({ status: "connecting" });
	await focusWindow();
	await settle();
	expect(previews()).toBe(before);
	expect(answer(element)).not.toContain("Prefer qualified local inference");
	expect(answer(element)).not.toContain("Asking the host…");
	expect(element.querySelector("section[aria-label='Preview'] [aria-busy=true]")).toBeNull();
	await publish({ status: "open" });
	await settle();
	expect(previews()).toBe(before + 1);
	expect(answer(element)).toContain(reserve.reason);
});

test("an answer asked before leaving Routing never replaces the one asked on return", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	let release!: () => void;
	previewHeld = new Promise((resolve) => (release = resolve));
	await type(field("Input tokens"), "13000");
	await settle();
	await click("Limits");
	previewHeld = undefined;
	preview = reserve;
	await click("Routing");
	await settle();
	expect(answer(element)).toContain(reserve.reason);
	await act(async () => release());
	await settle();
	expect(answer(element)).toContain(reserve.reason);
	expect(answer(element)).not.toContain("Prefer qualified local inference");
});

test("coming back to the window asks again while Routing is shown", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	const before = previews();
	preview = reserve;
	await focusWindow();
	expect(answer(element)).toContain("Asking the host…");
	await settle();
	expect(previews()).toBe(before + 1);
	expect(answer(element)).toContain(reserve.reason);
});

test("a model offered only for reviews says so", async () => {
	current = view({
		models: [...view().models, { provider: "codex", modelId: "gpt", name: "GPT", local: false, available: false, review: true }],
	});
	const element = await page();
	await click("Routing");
	const options = [...element.querySelectorAll("option")].map((value) => value.textContent ?? "");
	expect(options.some((value) => value.startsWith("GPT (review only)"))).toBe(true);
	expect(options.some((value) => value.includes("(unavailable)"))).toBe(false);
});

const sentOps = (op: string) => sent.filter((request) => request.op === op);
async function serverWithPrices(prices: [string, string, string, string], window = "8192", output = "1024") {
	await page();
	await click("Connect a server");
	await type(field("Name"), "box");
	await type(field("Base URL"), "http://127.0.0.1:9000/v1");
	await type(field("Model"), "qwen");
	await type(field("Context window"), window);
	await type(field("Output cap"), output);
	await click("Review and pricing");
	for (const [index, label] of ["Input", "Output", "Cache read", "Cache write"].entries()) {
		await type(field(label), prices[index]!);
	}
}
async function reset() {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
}

test("a server removal keeps its confirmation exclusive until the owner cancels", async () => {
	await page();
	await click("Servers");
	await click("Remove studio…");
	expect(button("Edit studio").disabled).toBe(true);
	await publish({ status: "connecting" });
	expect(button("Remove server").disabled).toBe(true);
	await publish({ status: "open" });
	expect(button("Remove server").disabled).toBe(false);
	await click("Cancel");
	await click("Edit studio");
	expect(field("Name").value).toBe("studio");
	expect(sentOps("routing-remove")).toHaveLength(0);
});

test("a removed server cannot leave a pending action on a later server with the same name", async () => {
	await page();
	await click("Servers");
	await click("Remove studio…");
	await publish({ status: "connecting" });
	current = view({ version: "v2", config: { version: 1, endpoints: [], policy } });
	await publish({ status: "open" });
	await publish({ status: "connecting" });
	current = view({ version: "v3" });
	await publish({ status: "open" });
	expect(button("Edit studio").disabled).toBe(false);
	expect(button("Remove studio…").disabled).toBe(false);
	expect(sentOps("routing-remove")).toHaveLength(0);
});

test("another server action cannot discard an unsubmitted price or open a second form", async () => {
	await serverWithPrices(["0.625", "8", "0.125", "2.25"]);
	await click("Edit studio");
	expect(field("Name").value).toBe("box");
	expect(field("Input").value).toBe("0.625");
	await click("Cancel");
	await click("Edit studio");
	await click("Review and pricing");
	await type(field("Input"), "2.995");
	const servers = document.querySelector("section[aria-label='Servers']")!;
	const startAnother = () => act(async () => {
		[...document.querySelectorAll("button")].find(button =>
			!button.closest("[hidden]") && button.textContent === "Connect a server"
		)?.click();
	});
	await startAnother();
	expect(field("Input").value).toBe("2.995");
	await click("Usage");
	await startAnother();
	await click("Servers");
	expect(servers.querySelectorAll("form")).toHaveLength(1);
	expect(field("Input").value).toBe("2.995");
	expect(sentOps("routing-endpoint")).toHaveLength(0);
	await click("Cancel");
	await click("Connect a server");
	expect(field("Name").value).toBe("");
});

test("an unsaved server survives a disconnect and sends neither prices nor a key until confirmed online", async () => {
	await serverWithPrices(["1e-3", "0", ".5", "2"]);
	await click("API key");
	await type(field("API key"), "temporary-key");
	await publish({ status: "connecting" });
	expect(button("List models").disabled).toBe(true);
	expect(button("Test and save").disabled).toBe(true);
	expect(button("Cancel").disabled).toBe(false);
	await act(async () => {
		field("Model").form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
	});
	await publish({ status: "open" });
	expect(sentOps("routing-discover")).toHaveLength(0);
	expect(sentOps("routing-endpoint")).toHaveLength(0);
	expect(field("Input").value).toBe("1e-3");
	expect(field("API key").value).toBe("temporary-key");
	expect(button("List models").disabled).toBe(false);
	await click("Test and save");
	expect(sentOps("routing-endpoint")).toMatchObject([{
		version: "v1", key: "temporary-key",
		endpoint: {
			id: "box", baseUrl: "http://127.0.0.1:9000/v1", modelId: "qwen", contextWindow: 8192, maxOutputTokens: 1024,
			rates: { input: 0.001, output: 0, cacheRead: 0.5, cacheWrite: 2 },
		},
	}]);
	expect(document.querySelector("input[type=password]")).toBeNull();
});

test("reconnecting with a newer policy keeps a server edit stale until the owner reloads", async () => {
	await page();
	await click("Servers");
	await click("Edit studio");
	await type(field("Model"), "local-draft");
	await publish({ status: "connecting" });
	expect(field("Model").value).toBe("local-draft");
	expect(button("Test and save").disabled).toBe(true);
	current = view({ version: "v2" });
	await publish({ status: "open" });
	expect(field("Model").value).toBe("local-draft");
	expect(button("Test and save").disabled).toBe(true);
	expect(sentOps("routing-endpoint")).toHaveLength(0);
	await click("Load latest");
	expect(field("Model").value).toBe("llama");
	expect(button("Test and save").disabled).toBe(false);
});

test("a managed policy received on reconnect drops the draft key and disables server changes", async () => {
	const element = await page();
	await click("Servers");
	await click("Edit studio");
	await click("API key");
	await type(field("API key"), "temporary-key");
	await publish({ status: "connecting" });
	current = view({ managed: true, version: "v2" });
	await publish({ status: "open" });
	expect(element.querySelector("form[aria-label='Edit studio']")).toBeNull();
	expect(element.querySelector("input[type=password]")).toBeNull();
	expect(button("Edit studio").disabled).toBe(true);
	expect(button("Remove studio…").disabled).toBe(true);
	expect(sentOps("routing-discover")).toHaveLength(0);
	expect(sentOps("routing-endpoint")).toHaveLength(0);
	await publish({ status: "connecting" });
	current = view({ version: "v3" });
	await publish({ status: "open" });
	expect(element.querySelectorAll("form[aria-label='Edit studio']").length).toBe(0);
	expect(button("Edit studio").disabled).toBe(false);
});

test("prices keep what was typed, save decimal and exponent forms and refuse anything else", async () => {
	for (const bad of ["-0.5", "0,25", "0x10", "1000001", "1e"]) {
		await serverWithPrices([bad, "0", "0", "0"]);
		expect(field("Input").value).toBe(bad);
		await click("Test and save");
		await settle();
		expect(sentOps("routing-endpoint")).toEqual([]);
		expect(document.body.textContent).toContain("Enter prices in dollars per million tokens, from 0 to 1,000,000.");
		await reset();
	}
	await serverWithPrices(["1e-3", "0", ".5", "2"]);
	await click("Test and save");
	await settle();
	expect(sentOps("routing-endpoint").at(-1)!.endpoint).toMatchObject({
		rates: { input: 0.001, output: 0, cacheRead: 0.5, cacheWrite: 2 },
	});
});

test("token limits must be whole numbers as typed and are never reread", async () => {
	const window = "Enter the context window as whole tokens, up to 100,000,000.";
	const cap = "Enter the output cap as whole tokens, up to 100,000,000.";
	for (const [context, output, problem] of [
		["1.5", "1024", window],
		["8192", "-1", cap],
		["8192", "1e3", cap],
		["100000001", "1024", window],
	] as const) {
		await serverWithPrices(["", "", "", ""], context, output);
		expect(field("Context window").value).toBe(context);
		expect(field("Output cap").value).toBe(output);
		await click("Test and save");
		await settle();
		expect(sentOps("routing-endpoint")).toEqual([]);
		expect(document.body.textContent).toContain(problem);
		await reset();
	}
});

test("a saved price reloads as the same number and saves unchanged", async () => {
	const rates = { input: 1e-7, output: 0, cacheRead: 0.5, cacheWrite: 12.25 };
	current = view({ config: { version: 1, endpoints: [{ ...studio, rates }], policy } });
	await page();
	await click("Servers");
	await click("Edit studio");
	expect(field("Input").value).toBe("1e-7");
	await click("Test and save");
	await settle();
	expect(sentOps("routing-endpoint").at(-1)!.endpoint).toMatchObject({ rates });
});

const openRule = (name: string) =>
	act(async () =>
		[...document.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")]
			.find((value) => value.textContent?.startsWith(name))!.click()
	);
const savedRule = (index: number) => (sentOps("routing-policy").at(-1)!.policy as RoutingPolicy).rules[index];

test("a rule's input size keeps what was typed and saves only a whole number or blank", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	await openRule("Big plans");
	const size = field("Input of at least (tokens)");
	for (const bad of ["1.5", "-1", "0x10", "1e3"]) {
		const before = sentOps("routing-preview").length;
		await type(size, bad);
		await settle();
		expect(size.value).toBe(bad);
		expect(element.textContent).toContain("Enter the input size in “Big plans” as whole tokens, or leave it blank.");
		expect(button("Save").disabled).toBe(true);
		expect(sentOps("routing-preview").length).toBe(before);
	}
	await type(size, "0");
	await click("Save");
	await settle();
	expect(savedRule(1)).toEqual({ ...policy.rules[1]!, minInputTokens: 0 });
	await type(size, "");
	await click("Save");
	await settle();
	const { minInputTokens: _, ...anySize } = policy.rules[1]!;
	expect(savedRule(1)).toEqual(anySize);
});

test("a remaining share keeps what was typed and saves a fraction above 0 up to 100", async () => {
	const watched = { ...policy.rules[1]!, below: { model: opus, remainingPercent: 20 } };
	current = view({ config: { version: 1, endpoints: [studio], policy: { ...policy, rules: [policy.rules[0]!, watched] } } });
	const element = await page();
	await click("Routing");
	await settle();
	await openRule("Big plans");
	const share = element.querySelector<HTMLInputElement>("input[aria-label='Remaining share']")!;
	for (const bad of ["150", "0", "", "-5", "1,5"]) {
		const before = sentOps("routing-preview").length;
		await type(share, bad);
		await settle();
		expect(share.value).toBe(bad);
		expect(element.textContent).toContain("Set the remaining share in “Big plans” above 0 and up to 100%.");
		expect(button("Save").disabled).toBe(true);
		expect(sentOps("routing-preview").length).toBe(before);
	}
	await type(share, "12.5");
	await click("Save");
	await settle();
	expect(savedRule(1)!.below).toEqual({ model: opus, remainingPercent: 12.5 });
	expect(share.value).toBe("12.5");
});

test("a watched model with no account keeps showing as the rule's watched model, and an account model still selects", async () => {
	const watched = { ...policy.rules[1]!, below: { model: local, remainingPercent: 20 } };
	current = view({ config: { version: 1, endpoints: [studio], policy: { ...policy, rules: [policy.rules[0]!, watched] } } });
	const element = await page();
	await click("Routing");
	await settle();
	await openRule("Big plans");
	const select = element.querySelector<HTMLSelectElement>("select[aria-label='Account model to watch']")!;
	expect(select.selectedOptions[0]!.textContent).toBe("llama · studio (missing)");
	expect(select.selectedOptions[0]!.disabled).toBe(true);
	expect([...select.options].filter((option) => !option.disabled).map((option) => option.textContent))
		.toEqual(["Any remaining capacity", "Opus"]);
	await type(element.querySelector<HTMLInputElement>("input[aria-label='Remaining share']")!, "15");
	await settle();
	expect(select.selectedOptions[0]!.textContent).toBe("llama · studio (missing)");
	await act(async () => {
		select.value = select.options[[...select.options].findIndex((option) => option.textContent === "Opus")]!.value;
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await click("Save");
	await settle();
	expect(savedRule(1)!.below).toEqual({ model: opus, remainingPercent: 15 });
	expect(select.selectedOptions[0]!.textContent).toBe("Opus");
});

test("typed rule text moves with its rule and Discard restores the saved number", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	await openRule("Big plans");
	await type(field("Input of at least (tokens)"), "1.5");
	await click("Move Big plans up");
	expect(field("Input of at least (tokens)").value).toBe("1.5");
	expect(element.textContent).toContain("Enter the input size in “Big plans” as whole tokens, or leave it blank.");
	expect(button("Save").disabled).toBe(true);
	const before = sentOps("routing-preview").length;
	await click("Discard");
	await settle();
	await openRule("Big plans");
	expect(field("Input of at least (tokens)").value).toBe("50000");
	expect(sentOps("routing-preview").length).toBeGreaterThan(before);
	expect(element.textContent).toContain("Prefer qualified local inference");
});

test("an open rule stays open when another rule moves past it, in either direction", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	const expanded = (name: string) =>
		[...document.querySelectorAll("ol[aria-label='Rules, first match wins'] button[aria-expanded]")]
			.find((value) => value.textContent?.startsWith(name))!.getAttribute("aria-expanded");
	await openRule("Big plans");
	await type(field("Input of at least (tokens)"), "1.5");
	await click("Move Local recaps down");
	expect(expanded("Big plans")).toBe("true");
	expect(expanded("Local recaps")).toBe("false");
	expect(field("Input of at least (tokens)").value).toBe("1.5");
	expect(element.textContent).toContain("Enter the input size in “Big plans” as whole tokens, or leave it blank.");
	expect(button("Save").disabled).toBe(true);
	await type(field("Input of at least (tokens)"), "50000");
	await click("Save");
	await settle();
	expect((sentOps("routing-policy").at(-1)!.policy as RoutingPolicy).rules).toEqual([policy.rules[1]!, policy.rules[0]!]);
	await click("Move Local recaps up");
	expect(expanded("Big plans")).toBe("true");
	expect(expanded("Local recaps")).toBe("false");
	expect(field("Input of at least (tokens)").value).toBe("50000");
});

test("preview token estimates are asked only as whole numbers, with zero input and positive output", async () => {
	const element = await page();
	await click("Routing");
	await settle();
	await type(field("Input tokens"), "0");
	await settle();
	expect(sentOps("routing-preview").at(-1)!.task).toEqual({ purpose: "implement", inputTokens: 0 });
	const output = "Enter output tokens as a whole number above 0, or leave it blank.";
	for (const [label, bad, problem, restore] of [
		["Output tokens", "0", output, ""],
		["Output tokens", "1.5", output, ""],
		["Input tokens", "-1", "Enter input tokens as a whole number, or leave it blank.", "0"],
	] as const) {
		const before = sentOps("routing-preview").length;
		await type(field(label), bad);
		await settle();
		expect(field(label).value).toBe(bad);
		expect(element.textContent).toContain(problem);
		expect(element.textContent).not.toContain("Prefer qualified local inference");
		expect(sentOps("routing-preview").length).toBe(before);
		await type(field(label), restore);
	}
	await type(field("Output tokens"), "2048");
	await settle();
	expect(sentOps("routing-preview").at(-1)!.task).toEqual({ purpose: "implement", inputTokens: 0, outputTokens: 2048 });
	expect(element.textContent).toContain("Prefer qualified local inference");
});

const at = Date.parse("2026-12-17T12:00:00.000Z");
const iso = (offset: number) => new Date(at + offset).toISOString();
const limit = (fields: Partial<LimitWindow> = {}): LimitWindow => ({
	window: "weekly",
	status: "allowed",
	observedAt: iso(-60_000),
	...fields,
});

test("a window's amount left is never rounded up, and a positive remainder never reads as none", () => {
	for (const [utilization, amount] of [
		[0.87501, "12.499% left"],
		[0.875, "12.5% left"],
		[0.877, "12.3% left"],
		[0.88, "12% left"],
		[0.99999, "0.001% left"],
		[0.9999999, "<0.001% left"],
		[0.123456789, "87.654% left"],
		[0.0000001, "99.999% left"],
		[0, "100% left"],
		[1, "0% left"],
	] as const) {
		expect([utilization, windowFacts(limit({ utilization }), at).amount]).toEqual([utilization, amount]);
	}
	expect(windowFacts(limit({ status: "rejected", utilization: 1 }), at).amount).toBe("Limit reached");
	expect(windowFacts(limit(), at).amount).toBe("No amount reported");
});

test("a report is current for fifteen minutes and never when dated ahead of now", () => {
	const facts = (observedAt: string | undefined) => windowFacts(limit({ utilization: 0.5, observedAt }), at);
	expect(facts(iso(-15 * 60_000))).toMatchObject({ stale: false, freshness: "Reported 15 minutes ago" });
	expect(facts(iso(-15 * 60_000 - 1))).toMatchObject({ stale: true, freshness: "Out of date, reported 15 minutes ago" });
	expect(facts(iso(1))).toMatchObject({ stale: true, freshness: "Out of date, report time is in the future" });
	expect(facts(iso(5 * 60_000))).toMatchObject({ stale: true, freshness: "Out of date, report time is in the future" });
	expect(facts(undefined)).toMatchObject({ stale: true, freshness: "Not reported" });
});

test("limits show each current window's amount with its meter, and drop a window whose reset has passed", async () => {
	const account: AccountStatus = {
		name: "work" as AccountStatus["name"],
		kind: "chatgpt-subscription",
		signIn: { state: "signed-in" },
		checkedAt: iso(0),
		limits: [
			limit({ window: "five-hour", utilization: 0.87501, resetsAt: iso(3_600_000) }),
			limit({ window: "weekly", utilization: 0.9999999 }),
			limit({ window: "overage", status: "rejected", utilization: 1 }),
			limit({ window: "other", utilization: 0.2, resetsAt: iso(-1) }),
			limit({ window: "weekly-model", model: "Opus" }),
			limit({ window: "other", utilization: 0 }),
			limit({ window: "weekly-model", model: "Sonnet", status: "rejected" }),
		],
	};
	const element = document.body.appendChild(document.createElement("div"));
	root = createRoot(element);
	await act(async () => root!.render(<Limits accounts={[account]} now={at} />));
	const meters = [...element.querySelectorAll("[role=meter]")];
	expect(meters.map((meter) => [meter.getAttribute("aria-label"), meter.getAttribute("aria-valuenow")])).toEqual([
		["5-hour limit used", "87.501"],
		["Weekly limit used", "99.99999"],
		["Extra usage used", "100"],
		["Limit used", "0"],
		["Weekly limit (Sonnet) used", "100"],
	]);
	expect((meters[0]!.firstElementChild as HTMLElement).style.width).toBe("87.501%");
	expect(element.textContent).toContain("12.499% left");
	expect(element.textContent).toContain("<0.001% left");
	expect(element.textContent).toContain("Weekly limit (Opus)");
	expect(element.textContent).toContain("No amount reported");
	expect(element.textContent).toContain("100% left");
	expect(element.textContent?.match(/Limit reached/g)).toHaveLength(2);
	expect(element.textContent).not.toContain("80% left");
});
