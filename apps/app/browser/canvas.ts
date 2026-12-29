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

/** The scripted model's summary of a finished turn. */
const SUMMARY = "Completed the scripted work.";

/**
 * Has the agent make a canvas in the channel shown, and waits until its card has stopped moving: the
 * turn's summary shows, and its steps have folded away. Each canvas in a channel needs a title of its own.
 */
export async function makeCanvas(page: Page, ace: Ace, source = FLOOR, title = "Floor", state: object = { floor: 50 }): Promise<void> {
	ace.play([
		{ tool: "live_canvas", args: { title, source, state }, id: `make-${title}` },
		{ text: `Made ${title}` },
	]);
	await page.press("textbox", "Message");
	await page.type("go");
	await page.press("button", "Send");
	await page.text(`Made ${title}`);
	await page.find("tab", title);
	// The summary stands between the message and the answer; older turns leave the page as the chat grows.
	await page.wait("the finished turn, folded", () => page.tab.evaluate<boolean>(`(() => {
		const turn = document.body.innerText.split(${JSON.stringify(`Made ${title}`)})[0].split("\\n go\\n").at(-1);
		return turn.includes(${JSON.stringify(SUMMARY)}) && !turn.includes("Used 1 tool");
	})()`));
}
