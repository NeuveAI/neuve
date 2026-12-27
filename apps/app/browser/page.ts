import type { Browser, Tab } from "../../neuve-web/apps/web/browser/chrome";
import { COUNTER, HOST, type Counts } from "./counter";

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
	Enter: { code: "Enter", key: "Enter", windowsVirtualKeyCode: 13 },
	Escape: { code: "Escape", key: "Escape", windowsVirtualKeyCode: 27 },
	Home: { code: "Home", key: "Home", windowsVirtualKeyCode: 36 },
	End: { code: "End", key: "End", windowsVirtualKeyCode: 35 },
	ArrowDown: { code: "ArrowDown", key: "ArrowDown", windowsVirtualKeyCode: 40 },
	PageDown: { code: "PageDown", key: "PageDown", windowsVirtualKeyCode: 34 },
	Tab: { code: "Tab", key: "Tab", windowsVirtualKeyCode: 9 },
	Space: { code: "Space", key: " ", windowsVirtualKeyCode: 32 },
	a: { code: "KeyA", key: "a", windowsVirtualKeyCode: 65 },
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
	 * Opens Ace signed in and at rest, with the short channel in front. The window's size and
	 * the motion preference are fixed, so neither the screen nor the system's settings enter a count.
	 */
	static async open(browser: Browser, url: string): Promise<Page> {
		const tab = await browser.open("about:blank", `${HOST};${COUNTER}`);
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
		await page.motion("no-preference");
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

	/** Sets the system's "reduce motion" preference, as the page sees it. */
	async motion(value: "no-preference" | "reduce"): Promise<void> {
		await this.tab.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
	}

	/** Makes the window this high and wide. */
	async size(height: number, width = 1280): Promise<void> {
		await this.tab.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
	}

	/** Runs a function in the page with `found` as its `this`, and waits for its answer. */
	private async on({ node }: Found, functionDeclaration: string): Promise<unknown> {
		const { object } = (await this.tab.send("DOM.resolveNode", { backendNodeId: node })) as { object: { objectId: string } };
		const { result } = (await this.tab.send("Runtime.callFunctionOn", {
			objectId: object.objectId,
			functionDeclaration,
			awaitPromise: true,
			returnByValue: true,
		})) as { result: { value?: unknown } };
		await this.tab.send("Runtime.releaseObject", { objectId: object.objectId });
		return result.value;
	}

	/** Whether the keyboard is on `found`. */
	private async focused(found: Found): Promise<boolean> {
		return (await this.on(found, "function () { return document.activeElement === this }")) === true;
	}

	/**
	 * The element once it has stopped sliding or growing, so that a press aimed at it lands on it.
	 * Animations that never end, or that follow scrolling, are not waited for.
	 */
	private async still(role: string, name: string): Promise<Found> {
		await this.on(await this.find(role, name), `async function () {
			for (let element = this; element; element = element.parentElement)
				await Promise.allSettled(element.getAnimations()
					.filter(({ effect, timeline }) => timeline === document.timeline && effect.getComputedTiming().endTime !== Infinity)
					.map((animation) => animation.finished));
		}`);
		return this.find(role, name);
	}

	private async mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number, button = "left"): Promise<void> {
		// A held button presses at half force; a press without force is a screen reader's.
		await this.tab.send("Input.dispatchMouseEvent", { type, x, y, button, ...(type === "mouseMoved" ? { clickCount: 0 } : { clickCount: 1, force: type === "mousePressed" ? 0.5 : 0 }) });
	}

	async pressAt(x: number, y: number, button = "left"): Promise<void> {
		await this.moveTo(x, y);
		await this.mouse("mousePressed", x, y, button);
		await this.mouse("mouseReleased", x, y, button);
	}

	async press(role: string, name: string, button = "left"): Promise<void> {
		const { x, y } = await this.still(role, name);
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

	/** Drags across text from one point to another, as a person selects it, and answers what is selected. */
	async select(from: { x: number; y: number }, to: { x: number; y: number }): Promise<string> {
		await this.moveTo(from.x, from.y);
		await this.mouse("mousePressed", from.x, from.y);
		await this.mouse("mouseMoved", (from.x + to.x) / 2, (from.y + to.y) / 2);
		await this.mouse("mouseMoved", to.x, to.y);
		await this.mouse("mouseReleased", to.x, to.y);
		return this.tab.evaluate("String(getSelection())");
	}

	/** Presses the shortcut that selects everything, and answers what is selected. */
	async selectAll(): Promise<string> {
		await this.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: CTRL, commands: ["selectAll"], ...KEYS.a });
		await this.tab.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: CTRL, ...KEYS.a });
		return this.tab.evaluate("String(getSelection())");
	}

	/** Turns the mouse wheel over a point; a positive `by` scrolls down. */
	async wheel(x: number, y: number, by: number): Promise<void> {
		await this.tab.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: by });
	}

	/** Holds a finger on an element past Chrome's long-press time, then lifts it. */
	async longPress(role: string, name: string): Promise<void> {
		const { x, y } = await this.find(role, name);
		await this.tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
		await this.tab.send("Input.synthesizeTapGesture", { x, y, duration: 1_200, gestureSourceType: "touch" });
	}

	/** Taps a point with a finger, on a page that from here on is a touch screen's. */
	async tap({ x, y }: Pick<Found, "x" | "y">): Promise<void> {
		await this.tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
		await this.tab.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, force: 0.5 }] });
		await this.tab.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	}

	/** Moves the keyboard to an element, as Tab does. */
	async focus(role: string, name: string): Promise<void> {
		await this.on(await this.find(role, name), "function () { this.focus() }");
		await this.focuses(role, name);
	}

	/** Opens another tab in front, as a person switching away, and comes back to this one. */
	async visitAnotherTab(): Promise<void> {
		const { targetId } = await this.tab.send("Target.createTarget", { url: "about:blank" });
		await this.wait("the other tab in front", () => this.tab.evaluate<boolean>("document.hidden"));
		await this.tab.front();
		await this.wait("this tab in front", () => this.tab.evaluate<boolean>("document.hasFocus()"));
		await this.tab.send("Target.closeTarget", { targetId });
		await this.rest();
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

	/** The page's totals once it has stopped changing and the host has answered all it was asked. */
	async rest(): Promise<Counts> {
		let last = await this.totals();
		let since = Date.now();
		while (Date.now() - since < REST_MS) {
			await Bun.sleep(50);
			const now = await this.totals();
			if (!Bun.deepEquals(now, last) || (await this.tab.evaluate<number>("__host.asked.size")) > 0) since = Date.now();
			last = now;
		}
		await this.tab.send("HeapProfiler.collectGarbage");
		const { nodes } = (await this.tab.send("Memory.getDOMCounters")) as { nodes: number };
		return { ...last, nodes };
	}

	/**
	 * What `interaction` costs, from one rest to the next. The host's messages arrive in one bunch
	 * for each round of requests meanwhile, so that the count is of Ace's work and not of how fast
	 * the machine answered.
	 */
	async cost(interaction: () => Promise<unknown>): Promise<Counts> {
		const before = await this.rest();
		await this.tab.evaluate("__host.hold = true");
		await interaction();
		const after = await this.rest();
		await this.tab.evaluate("__host.hold = false");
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
