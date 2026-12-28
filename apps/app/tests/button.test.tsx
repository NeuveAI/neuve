// Why: an unavailable button promises that its press does nothing and that it reads as unavailable. A form
// submits from the press itself, not from `onClick`, and a caller may pass an `aria-disabled` of its own.
import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
Object.assign(globalThis, {
	window: dom.window,
	document: dom.window.document,
	navigator: dom.window.navigator,
	HTMLElement: dom.window.HTMLElement,
	customElements: dom.window.customElements,
	getComputedStyle: dom.window.getComputedStyle,
	requestAnimationFrame: dom.window.requestAnimationFrame,
	cancelAnimationFrame: dom.window.cancelAnimationFrame,
	Node: dom.window.Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

pageGlobals(window);
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Button } = await import("@ace/ui");

test("an unavailable button submits no form and reads as unavailable, whatever its caller passes", async () => {
	let submits = 0;
	const element = document.body.appendChild(document.createElement("div"));
	const root = createRoot(element);
	const press = async (unavailable: string | null) => {
		await act(async () =>
			root.render(
				<form onSubmit={(event) => (event.preventDefault(), submits++)}>
					<Button type="submit" aria-disabled={undefined} unavailable={unavailable}>Send</Button>
				</form>,
			)
		);
		const button = element.querySelector("button")!;
		await act(async () => button.click());
		return [button.getAttribute("aria-disabled"), submits];
	};
	expect(await press("Write something first")).toEqual(["true", 0]);
	expect(await press(null)).toEqual([null, 1]);
	await act(async () => root.unmount());
	element.remove();
});
