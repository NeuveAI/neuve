import type { Ace } from "./ace";
import type { Page } from "./page";

/** A canvas with one slider, moved in its own window while held and for everyone once let go. */
const FLOOR = `export default ({ React }) => function Floor({ state, change, preview }) {
	const ops = (event) => [{ path: ["floor"], now: Number(event.currentTarget.value) }];
	return React.createElement("div", { "data-part": "floor" }, React.createElement("input", {
		"aria-label": "Kept free", type: "range", min: 0, max: 100, value: state.floor,
		onChange: (event) => preview(ops(event)),
		onPointerUp: (event) => change("Moved the floor to " + event.currentTarget.value + " GB", ops(event)),
	}), React.createElement("output", null, state.floor + " GB kept free"));
}`;

/** Has the agent make a canvas called Floor in the channel shown, and waits until it has. */
export async function makeCanvas(page: Page, ace: Ace, source = FLOOR): Promise<void> {
	ace.play([
		{ tool: "live_canvas", args: { title: "Floor", source, state: { floor: 50 } }, id: "make" },
		{ text: "Made it" },
	]);
	await page.press("generic", "Message");
	await page.type("go");
	await page.press("button", "Send");
	await page.text("Made it");
	await page.find("tab", "Floor");
}
