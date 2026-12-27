import { expect, mock, test } from "bun:test";
import { createStore, Provider } from "jotai";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

const { window } = new JSDOM("<!doctype html><body></body>");
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });

const listeners = new Set<() => void>();
const host = {
	status: "open",
	people: {} as Record<string, string>,
	subscribe: (listener: () => void) => {
		listeners.add(listener);
		return () => void listeners.delete(listener);
	},
};
const tell = (change: Partial<typeof host>) => {
	Object.assign(host, change);
	for (const listener of listeners) listener();
};
mock.module("../src/host", () => ({ host }));
pageGlobals(window);
const { act, useLayoutEffect } = await import("react");
const { createRoot } = await import("react-dom/client");
const { peopleFact, statusFact, useHostFact } = await import("../src/host-facts");

// Why: every part of Ace will read the host through this. One value for all of it would draw every
// reader on each change; a plain atom read misses a change that lands before it subscribes; and a
// part with its own store would read a copy the host never writes to.
test("a host change draws only its readers, inside any store, and none is missed", () => {
	const drawn = { status: [] as string[], people: [] as string[] };
	function Status() {
		drawn.status.push(useHostFact(statusFact));
		return null;
	}
	function People() {
		drawn.people.push(Object.values(useHostFact(peopleFact)).join());
		// The host speaks after the first draw and before effects subscribe.
		useLayoutEffect(() => tell({ people: { a: "Ada" } }), []);
		return null;
	}
	const root = createRoot(document.body);
	act(() =>
		root.render(
			<Provider store={createStore()}>
				<Status />
				<People />
			</Provider>,
		)
	);
	expect(drawn).toEqual({ status: ["open"], people: ["", "Ada"] });
	act(() => tell({ status: "closed" }));
	expect(drawn).toEqual({ status: ["open", "closed"], people: ["", "Ada"] });
	act(() => root.unmount());
});
