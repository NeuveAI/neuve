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
 * turn's summary shows, and its steps have folded away. Each canvas in a channel needs a title of its own. Answers the canvas's id.
 */
export async function makeCanvas(page: Page, ace: Ace, source = FLOOR, title = "Floor", state: object = { floor: 50 }): Promise<string> {
	// The window remembers which canvases are open in its tabs.
	const open = () => page.tab.evaluate<string[]>("JSON.stringify({ ...localStorage }).match(/[0-9a-f]{8}-[0-9a-f-]{27}/g) ?? []");
	const before = await open();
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
	return page.wait("the new canvas, remembered", async () => (await open()).find((id) => !before.includes(id)));
}

/** Has the agent change a canvas, and waits until it has finished and said `done`, which no other turn may say. */
export async function edit(page: Page, ace: Ace, args: { id: string; version?: string; source?: string; change: object }, done: string): Promise<void> {
	ace.play([{ tool: "live_canvas", args, id: done }, { text: done }]);
	// Three presses in one place, one edit after another, are a triple click, which selects the draft.
	await page.focus("textbox", "Message");
	await page.type("go");
	await page.press("button", "Send");
	await page.text(done);
}

/** Has the agent suggest values for a canvas, and waits until it has finished. */
export const suggest = (page: Page, ace: Ace, id: string, text: string, ops: object[], turn: string): Promise<void> =>
	edit(page, ace, { id, change: { suggest: true, text, ops } }, `Suggested ${turn}`);
