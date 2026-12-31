// Why: a card that says an agent waits on the person must take them to that agent's question,
// which only that agent's view on the work log holds; the agents' conversation holds none.
import "../../../packages/ui/tests/canvas";

import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

const dom = new JSDOM("<!doctype html><body></body>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.window.document,
	navigator: dom.window.navigator,
	HTMLElement: dom.window.HTMLElement,
	Node: dom.window.Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

pageGlobals(window);
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
// The card is reached only through the timeline, so it is imported from its own module.
const { BuildActionsProvider, BuildCard } = await import("../../../packages/ui/src/components/requests/build");
import type { BuildCardView } from "@ace/ui";

const OPEN = { key: "build-card:b", open: true };
const view = (states: BuildCardView["agents"][number]["state"][]): BuildCardView => ({
	build: "b",
	agents: states.map((state, index) => ({ chat: index + 2, role: "implementer", name: `Agent ${index}`, state })),
	stoppable: true,
});

// Why: a merge can't be taken back, and the card offers Merge until the channel says it happened.
test("Merge pressed twice merges once, and a refusal offers it again", async () => {
	const merges: PromiseWithResolvers<void>[] = [];
	const element = document.body.appendChild(document.createElement("div"));
	const root = createRoot(element);
	const merge = () => (merges.push(Promise.withResolvers<void>()), merges.at(-1)!.promise);
	await act(async () =>
		root.render(
			<BuildActionsProvider value={{ open: () => {}, stop: async () => {}, merge, mayStop: true }}>
				<BuildCard view={{ ...view(["done"]), mergeable: true }} width={440} fold={OPEN} />
			</BuildActionsProvider>,
		)
	);
	const press = () => act(async () => [...element.querySelectorAll("button")].find((value) => value.textContent!.startsWith("Merg"))!.click());
	await press();
	await press();
	expect(merges).toHaveLength(1);
	await act(async () => merges[0]!.reject(new Error("The checks have not passed")));
	await press();
	expect(merges).toHaveLength(2);
	await act(async () => root.unmount());
	element.remove();
});

async function opened(card: BuildCardView) {
	const asked: (number | undefined)[] = [];
	const element = document.body.appendChild(document.createElement("div"));
	const root = createRoot(element);
	await act(async () =>
		root.render(
			<BuildActionsProvider value={{ open: (chat) => void asked.push(chat), stop: async () => {}, mayStop: true }}>
				<BuildCard view={card} width={440} fold={OPEN} />
			</BuildActionsProvider>,
		)
	);
	const button = [...element.querySelectorAll("button")].find((value) => value.textContent === "Open work log")!;
	await act(async () => button.click());
	await act(async () => root.unmount());
	element.remove();
	return asked;
}

test("Open work log goes to the waiting agent's view, and to the agents' conversation otherwise", async () => {
	expect(await opened(view(["running", "waiting", "done"]))).toEqual([3]);
	expect(await opened(view(["running", "done"]))).toEqual([undefined]);
});
