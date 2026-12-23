import type { Browser, Tab } from "../../neuve-web/apps/web/browser/chrome";
import { COUNTER, type Counts } from "./counter";

/** An element as assistive technology finds it: by role and accessible name. */
export interface Found {
	readonly node: number;
	/** The middle of the element, where a person presses. */
	readonly x: number;
	readonly y: number;
	readonly top: number;
	readonly bottom: number;
}

interface AxNode {
	ignored: boolean;
	backendDOMNodeId?: number;
}

const KEYS: Record<string, { code: string; key: string; windowsVirtualKeyCode: number }> = {
	Escape: { code: "Escape", key: "Escape", windowsVirtualKeyCode: 27 },
	End: { code: "End", key: "End", windowsVirtualKeyCode: 35 },
	k: { code: "KeyK", key: "k", windowsVirtualKeyCode: 75 },
};
const CTRL = 2;

/** How long a page must stay unchanged to count as at rest. */
const REST_MS = 400;
const WAIT_MS = 15_000;

/** Ace in one tab, used as a person uses it: found by role and name, driven by real input. */
export class Page {
	/** Bytes of scripts, styles and fonts the page has loaded, as they are once unpacked. */
	loaded = 0;

	private constructor(readonly tab: Tab) {}

	/**
	 * Opens Ace signed in and at rest, with the short channel in front. The window's size and the reduced-motion
	 * preference are fixed, so no animation frame and no screen size enters a count.
	 */
	static async open(browser: Browser, url: string): Promise<Page> {
		const tab = await browser.open("about:blank", COUNTER);
		await Promise.all([
			tab.send("Performance.enable"),
			tab.send("Network.enable"),
			tab.send("Network.setCacheDisabled", { cacheDisabled: true }),
		]);
		const page = new Page(tab);
		const code = new Set<unknown>();
		tab.on("Network.responseReceived", ({ requestId, type }) => {
			if (["Script", "Stylesheet", "Font"].includes(String(type))) code.add(requestId);
		});
		tab.on("Network.dataReceived", ({ requestId, dataLength }) => {
			if (code.has(requestId)) page.loaded += Number(dataLength);
		});
		await page.size(800);
		await tab.navigate(url);
		await page.press("link", "Channels");
		await page.press("button", "Channel short");
		await page.text("Answer 2");
		await page.rest();
		return page;
	}

	/** Every element shown with this role and name. */
	async all(role: string, name?: string): Promise<Found[]> {
		const { root } = (await this.tab.send("DOM.getDocument", { depth: 0 })) as { root: { backendNodeId: number } };
		const { nodes } = (await this.tab.send("Accessibility.queryAXTree", {
			backendNodeId: root.backendNodeId,
			role,
			...(name === undefined ? {} : { accessibleName: name }),
		})) as unknown as { nodes: AxNode[] };
		const found: Found[] = [];
		for (const { ignored, backendDOMNodeId: node } of nodes) {
			if (ignored || node === undefined) continue;
			const box = (await this.tab.send("DOM.getBoxModel", { backendNodeId: node }).catch(() => undefined)) as
				| { model: { border: number[] } }
				| undefined;
			if (!box) continue;
			const [left, top, right, , , bottom] = box.model.border as [number, number, number, number, number, number];
			found.push({ node, x: (left + right) / 2, y: (top + bottom) / 2, top, bottom });
		}
		return found;
	}

	/** Waits for `look` to answer something, and fails naming `what`. */
	async wait<T>(what: string, look: () => Promise<T | undefined | false | void>): Promise<T> {
		const deadline = Date.now() + WAIT_MS;
		for (;;) {
			const seen = await look().catch(() => undefined);
			if (seen) return seen;
			if (Date.now() > deadline) throw new Error(`${what}: not within ${WAIT_MS / 1000} s`);
			await Bun.sleep(25);
		}
	}

	find(role: string, name?: string): Promise<Found> {
		return this.wait(`${role} "${name ?? ""}"`, async () => (await this.all(role, name))[0]);
	}

	/** Waits until nothing is shown with this role and name. */
	gone(role: string, name?: string): Promise<true> {
		return this.wait(`no ${role} "${name ?? ""}"`, async () => (await this.all(role, name)).length === 0 || undefined);
	}

	/** Waits until the keyboard is on the element with this role and name. */
	focuses(role: string, name: string): Promise<true> {
		return this.wait(`focus on ${role} "${name}"`, async () => {
			for (const found of await this.all(role, name)) if (await this.focused(found)) return true;
		});
	}

	/** How many elements hold exactly this text. */
	count(text: string): Promise<number> {
		return this.tab.evaluate(`document.evaluate(${JSON.stringify(`count(//body//text()[.=${JSON.stringify(text)}])`)}, document, null, XPathResult.NUMBER_TYPE).numberValue`);
	}

	/** Makes the window this high, 1280 wide. */
	async size(height: number): Promise<void> {
		await this.tab.send("Emulation.setDeviceMetricsOverride", { width: 1280, height, deviceScaleFactor: 1, mobile: false });
	}

	/** Whether the keyboard is on `found`. */
	private async focused({ node }: Found): Promise<boolean> {
		const { object } = (await this.tab.send("DOM.resolveNode", { backendNodeId: node })) as { object: { objectId: string } };
		const { result } = (await this.tab.send("Runtime.callFunctionOn", {
			objectId: object.objectId,
			functionDeclaration: "function () { return document.activeElement === this }",
			returnByValue: true,
		})) as { result: { value: boolean } };
		return result.value;
	}

	private async mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number, button = "left"): Promise<void> {
		await this.tab.send("Input.dispatchMouseEvent", { type, x, y, button, clickCount: type === "mouseMoved" ? 0 : 1 });
	}

	async pressAt(x: number, y: number, button = "left"): Promise<void> {
		await this.moveTo(x, y);
		await this.mouse("mousePressed", x, y, button);
		await this.mouse("mouseReleased", x, y, button);
	}

	async press(role: string, name: string, button = "left"): Promise<void> {
		const { x, y } = await this.find(role, name);
		await this.pressAt(x, y, button);
	}

	async hover(role: string, name: string): Promise<void> {
		const { x, y } = await this.find(role, name);
		await this.moveTo(x, y);
	}

	moveTo(x: number, y: number): Promise<void> {
		return this.mouse("mouseMoved", x, y, "none");
	}

	/** Drags an element sideways, `step` pixels at each of `moves`. */
	async drag(role: string, name: string, step: number, moves: number): Promise<void> {
		const { x, y } = await this.find(role, name);
		await this.moveTo(x, y);
		await this.mouse("mousePressed", x, y);
		for (let move = 1; move <= moves; move++) await this.mouse("mouseMoved", x + step * move, y);
		await this.mouse("mouseReleased", x + step * moves, y);
	}

	/** Holds a finger on an element past Chrome's long-press time, then lifts it. */
	async longPress(role: string, name: string): Promise<void> {
		const { x, y } = await this.find(role, name);
		await this.tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
		await this.tab.send("Input.synthesizeTapGesture", { x, y, duration: 1_200, gestureSourceType: "touch" });
	}

	async key(name: keyof typeof KEYS, modifiers = 0): Promise<void> {
		for (const type of ["rawKeyDown", "keyUp"]) await this.tab.send("Input.dispatchKeyEvent", { type, modifiers, ...KEYS[name] });
	}

	/** Opens the command palette from the keyboard. */
	palette(): Promise<void> {
		return this.key("k", CTRL);
	}

	async type(text: string): Promise<void> {
		for (const char of text) {
			await this.tab.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, text: char });
			await this.tab.send("Input.dispatchKeyEvent", { type: "keyUp", key: char });
		}
	}

	private async totals(): Promise<Omit<Counts, "nodes">> {
		const { metrics } = (await this.tab.send("Performance.getMetrics")) as { metrics: Array<{ name: string; value: number }> };
		const count = await this.tab.evaluate<{ parts: number; changed: number }>("({ parts: __count.parts, changed: __count.changed })");
		return { ...count, layouts: metrics.find(({ name }) => name === "LayoutCount")!.value };
	}

	/** The page's totals once it has stopped changing. */
	async rest(): Promise<Counts> {
		let last = await this.totals();
		let since = Date.now();
		while (Date.now() - since < REST_MS) {
			await Bun.sleep(50);
			const now = await this.totals();
			if (!Bun.deepEquals(now, last)) since = Date.now();
			last = now;
		}
		await this.tab.send("HeapProfiler.collectGarbage");
		const { nodes } = (await this.tab.send("Memory.getDOMCounters")) as { nodes: number };
		return { ...last, nodes };
	}

	/**
	 * What `interaction` costs, from one rest to the next. Chrome runs the page four times slower
	 * from here on: a quick processor draws a channel once more in the frame after it opens, where a
	 * slow one folds that into the frame before, and the count must not depend on which.
	 */
	async cost(interaction: () => Promise<unknown>): Promise<Counts> {
		await this.tab.send("Emulation.setCPUThrottlingRate", { rate: 4 });
		const before = await this.rest();
		await interaction();
		const after = await this.rest();
		return {
			parts: after.parts - before.parts,
			changed: after.changed - before.changed,
			layouts: after.layouts - before.layouts,
			nodes: after.nodes,
		};
	}

	/** Waits for a line of text to be in the document; looking never makes Chrome lay it out. */
	async text(text: string): Promise<void> {
		await this.wait(`"${text}"`, async () => (await this.count(text)) > 0);
	}
}
