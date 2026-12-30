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
	/** The frame element whose document holds it, when that is not the page's own. */
	readonly frame: number | undefined;
	/** The session that knows `node`, when Chrome runs its frame as a target of its own. */
	readonly session?: string | undefined;
}

type Place = Pick<Found, "node" | "frame" | "session">;

/** The x and y of each corner, clockwise from the top left. */
type Quad = [number, number, number, number, number, number, number, number];

interface AxNode {
	ignored: boolean;
	backendDOMNodeId?: number;
}

interface FrameTree {
	frame: { id: string };
	childFrames?: FrameTree[];
}

const KEYS: Record<string, { code: string; key: string; windowsVirtualKeyCode: number; text?: string }> = {
	Enter: { code: "Enter", key: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
	Escape: { code: "Escape", key: "Escape", windowsVirtualKeyCode: 27 },
	Backspace: { code: "Backspace", key: "Backspace", windowsVirtualKeyCode: 8 },
	Delete: { code: "Delete", key: "Delete", windowsVirtualKeyCode: 46 },
	Home: { code: "Home", key: "Home", windowsVirtualKeyCode: 36 },
	End: { code: "End", key: "End", windowsVirtualKeyCode: 35 },
	ArrowLeft: { code: "ArrowLeft", key: "ArrowLeft", windowsVirtualKeyCode: 37 },
	ArrowRight: { code: "ArrowRight", key: "ArrowRight", windowsVirtualKeyCode: 39 },
	ArrowDown: { code: "ArrowDown", key: "ArrowDown", windowsVirtualKeyCode: 40 },
	ArrowUp: { code: "ArrowUp", key: "ArrowUp", windowsVirtualKeyCode: 38 },
	PageDown: { code: "PageDown", key: "PageDown", windowsVirtualKeyCode: 34 },
	Tab: { code: "Tab", key: "Tab", windowsVirtualKeyCode: 9 },
	Space: { code: "Space", key: " ", windowsVirtualKeyCode: 32 },
	a: { code: "KeyA", key: "a", windowsVirtualKeyCode: 65 },
	b: { code: "KeyB", key: "b", windowsVirtualKeyCode: 66 },
	k: { code: "KeyK", key: "k", windowsVirtualKeyCode: 75 },
};
const CTRL = 2;

/** What a person presses, by element and by role. The hidden copy of a control that a form keeps is not pressed. */
const CONTROLS = ":is(button, [data-slot=button], summary, select, a[href], input:is([type=radio], [type=checkbox]), [role=button], [role=link], [role=switch], [role=radio], [role=checkbox], [role=tab], [role^=menuitem], [role=option]):not(input[aria-hidden=true])";

/** How long a page must stay unchanged to count as at rest. */
const REST_MS = 400;
const WAIT_MS = 15_000;
/** How long one look waits for Chrome to answer. */
const LOOK_MS = 5_000;

/** Ace in one tab, used as a person uses it: found by role and name, driven by real input. */
export class Page {
	/** Bytes of scripts, styles and fonts the page has loaded, as they are once unpacked. */
	loaded = 0;

	/** What each document has counted. One that went away keeps its last count, so no cost is lost with it. */
	private readonly counted = new Map<string, Omit<Counts, "nodes" | "layouts">>();

	/** The layouts of the page and of each frame with a session of its own, kept in the same way. */
	private readonly layouts = new Map<string | undefined, number>();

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

	/** The page's own session, then that of each frame Chrome runs apart from it. */
	private sessions(): (string | undefined)[] {
		return [undefined, ...this.tab.frames.values()];
	}

	private async root(session?: string): Promise<number> {
		const { root } = (await this.tab.send("DOM.getDocument", { depth: 0 }, session)) as { root: { backendNodeId: number } };
		return root.backendNodeId;
	}

	/** An element's box as its session measures it, or nothing while it is not shown. */
	private async box(edge: "border" | "content", { node, session }: Pick<Found, "node" | "session">): Promise<Quad | undefined> {
		const box = (await this.tab.send("DOM.getBoxModel", { backendNodeId: node }, session).catch(() => undefined)) as
			| { model: Record<"border" | "content", Quad> }
			| undefined;
		return box?.model[edge];
	}

	/** The page's document, then that of every frame in it, which the page's own scripts may not be able to read. */
	private async documents(): Promise<Place[]> {
		const { frameTree } = (await this.tab.send("Page.getFrameTree")) as unknown as { frameTree: FrameTree };
		const documents: Place[] = [{ node: await this.root(), frame: undefined }];
		const frames = [...(frameTree.childFrames ?? [])];
		// Frames inside a frame join the end of the list while it is walked.
		for (const { frame, childFrames = [] } of frames) {
			frames.push(...childFrames);
			const { backendNodeId } = (await this.tab.send("DOM.getFrameOwner", { frameId: frame.id })) as { backendNodeId: number };
			const { node } = (await this.tab.send("DOM.describeNode", { backendNodeId })) as {
				node: { contentDocument?: { backendNodeId: number } };
			};
			if (!node.contentDocument) throw new Error(`frame ${frame.id} has no document to look in`);
			documents.push({ node: node.contentDocument.backendNodeId, frame: backendNodeId });
		}
		// The page's frame tree leaves out the frames Chrome runs apart.
		for (const [frameId, session] of [...this.tab.frames]) {
			const { backendNodeId: frame } = (await this.tab.send("DOM.getFrameOwner", { frameId })) as { backendNodeId: number };
			documents.push({ node: await this.root(session), frame, session });
		}
		return documents;
	}

	/** Every element shown with this role and name, in the page or a frame. */
	async all(role: string, name?: string): Promise<Found[]> {
		// By node, as the page's own tree may reach into a frame that is also asked by itself.
		const found = new Map<string, Found>();
		for (const { node: backendNodeId, frame, session } of await this.documents()) {
			// Chrome never answers for the accessibility tree of a frame that is not shown, so such a frame is not asked.
			const corner = frame === undefined ? ([0, 0] as const) : await this.box("content", { node: frame });
			if (!corner) continue;
			// A frame in a hidden tab panel keeps its box, so its visibility is asked as well.
			if (frame !== undefined && !(await this.on({ node: frame }, "function () { return this.checkVisibility({ visibilityProperty: true }) }"))) continue;
			// A frame that runs apart measures from its own corner, and input is aimed from the page's.
			const [dx, dy] = session === undefined ? ([0, 0] as const) : corner;
			const { nodes } = (await this.tab.send("Accessibility.queryAXTree", {
				backendNodeId,
				role,
				...(name === undefined ? {} : { accessibleName: name }),
			}, session)) as unknown as { nodes: AxNode[] };
			for (const { ignored, backendDOMNodeId: node } of nodes) {
				if (ignored || node === undefined) continue;
				const box = await this.box("border", { node, session });
				if (!box) continue;
				const [left, top, right, , , bottom] = box;
				found.set(`${session ?? ""}:${node}`, {
					node,
					x: dx + (left + right) / 2,
					y: dy + (top + bottom) / 2,
					top: dy + top,
					bottom: dy + bottom,
					frame,
					session,
				});
			}
		}
		return [...found.values()];
	}

	/** Waits for `look` to answer something, and fails naming `what`. */
	async wait<T>(what: string, look: () => Promise<T | undefined | false | void>): Promise<T> {
		const deadline = Date.now() + WAIT_MS;
		for (;;) {
			// Chrome may leave a look unanswered; that is a look that saw nothing.
			const seen = await Promise.race([look().catch(() => undefined), Bun.sleep(Math.min(LOOK_MS, deadline - Date.now()))]);
			if (seen) return seen;
			if (Date.now() >= deadline) throw new Error(`${what}: not within ${WAIT_MS / 1000} s`);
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

	/** How many elements hold exactly this text, in the page and its frames. */
	async count(text: string): Promise<number> {
		let count = 0;
		for (const document of await this.documents())
			count += Number(await this.on(document, `function () { return document.evaluate(${JSON.stringify(`count(//body//text()[.=${JSON.stringify(text)}])`)}, document, null, XPathResult.NUMBER_TYPE).numberValue }`));
		return count;
	}

	/** The value of `expression` inside the frame with this title, or nothing while there is no such frame. */
	async inside<T>(title: string, expression: string): Promise<T | undefined> {
		for (const { node, frame, session } of await this.documents())
			if (frame !== undefined && (await this.on({ node: frame }, "function () { return this.title }")) === title)
				return (await this.on({ node, session }, `function () { return ${expression} }`)) as T;
		return undefined;
	}

	/** Sets the system's "reduce motion" preference, as the page sees it. */
	async motion(value: "no-preference" | "reduce"): Promise<void> {
		await this.tab.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
	}

	/** Makes the window this high and wide. */
	async size(height: number, width = 1280): Promise<void> {
		await this.tab.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
	}

	/** Runs a function in the document of `found`, with it as `this`, and waits for its answer. */
	private async on({ node, session }: Pick<Found, "node" | "session">, functionDeclaration: string): Promise<unknown> {
		const { object } = (await this.tab.send("DOM.resolveNode", { backendNodeId: node }, session)) as { object: { objectId: string } };
		const { result, exceptionDetails } = (await this.tab.send("Runtime.callFunctionOn", {
			objectId: object.objectId,
			functionDeclaration,
			awaitPromise: true,
			returnByValue: true,
		}, session)) as { result: { value?: unknown }; exceptionDetails?: { text: string } };
		await this.tab.send("Runtime.releaseObject", { objectId: object.objectId }, session);
		if (exceptionDetails) throw new Error(exceptionDetails.text);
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
		const found = await this.find(role, name);
		// What is in a frame also moves with the pane around the frame.
		for (const place of found.frame === undefined ? [found] : [found, { node: found.frame }])
			await this.on(place, `async function () {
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

	/** Presses a point, in the frame with `session` when one is given. Once the button is down, the press is over when that frame goes away, answered or not. */
	async pressAt(x: number, y: number, button = "left", session?: string): Promise<void> {
		const gone = new Promise<void>((done) => {
			if (session !== undefined) this.tab.on("Target.detachedFromTarget", ({ sessionId }) => sessionId === session && done());
		});
		await Promise.race([this.moveTo(x, y), gone.then(() => { throw new Error("The frame went away before the press"); })]);
		for (const type of ["mousePressed", "mouseReleased"] as const) await Promise.race([this.mouse(type, x, y, button), gone]);
	}

	async press(role: string, name: string, button = "left"): Promise<void> {
		const { x, y, session } = await this.still(role, name);
		await this.pressAt(x, y, button, session);
	}

	async hover(role: string, name: string): Promise<void> {
		const { x, y } = await this.find(role, name);
		await this.moveTo(x, y);
	}

	moveTo(x: number, y: number): Promise<void> {
		return this.mouse("mouseMoved", x, y, "none");
	}

	/** Drags an element sideways, `step` pixels at each of `moves`, and runs `during` where it ends, before it is let go. */
	async drag(role: string, name: string, step: number, moves: number, during?: (x: number, y: number) => Promise<void>): Promise<void> {
		const found = await this.find(role, name);
		const { x, y } = found;
		// Chrome sends the pointer to the page, not to a frame it has only just shown.
		await this.wait(`the pointer on ${role} "${name}"`, async () => {
			await this.moveTo(x, y);
			return this.on(found, "function () { return this.matches(':hover') }");
		});
		await this.mouse("mousePressed", x, y);
		for (let move = 1; move <= moves; move++) await this.mouse("mouseMoved", x + step * move, y);
		await during?.(x + step * moves, y);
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

	/** Makes the page a touch screen's from here on, with a finger for a pointer. */
	async touch(): Promise<void> {
		await this.tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
		await this.wait("a coarse pointer", () => this.tab.evaluate<boolean>("matchMedia('(pointer: coarse)').matches"));
	}

	/** Taps a point with a finger, on a page that from here on is a touch screen's. */
	async tap({ x, y }: Pick<Found, "x" | "y">): Promise<void> {
		await this.touch();
		await this.tab.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, force: 0.5 }] });
		await this.tab.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	}

	/**
	 * What is wrong for a finger with each button, link, summary, select, switch, radio, checkbox, tab,
	 * menu item and option shown `within` an element: something else where a finger lands on it or at the
	 * middle of an edge of the 44px around that. One drawn under 44px may take the presses round it, and is
	 * named by its size when it doesn't. A label that presses its control is part of it. What a scroller can
	 * bring into view, clear of its scroll padding, is judged there, and every scroll place is put back; a
	 * picker that closes on a scroll closes. Not judged: a link in a sentence, what is inert, a container
	 * that asks for a mouse's sizes, and a row the browser skips drawing while it is out of view. Never
	 * looked at: text fields, sliders, separators that resize, and anything in a frame, as in a live
	 * canvas, or in a shadow root, as in the emoji picker. Says so when it found nothing to judge.
	 */
	missed(within = "body"): Promise<string[]> {
		return this.tab.evaluate(`(() => {
			const FINGER = 44, controls = ${JSON.stringify(CONTROLS)}, within = ${JSON.stringify(within)};
			const shown = (each) => each.checkVisibility({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true });
			const inSentence = (link) => {
				for (let each = link; link.localName === "a" && getComputedStyle(each).display === "inline"; each = each.parentElement)
					if ([...each.parentElement.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && /\\p{L}/u.test(node.data))) return true;
				return false;
			};
			// Chrome rounds how far a box scrolls, so within a pixel is as far.
			const reaches = (room, over) => room >= 1 && over > 0 && over <= room + 1;
			const holders = (each) => each.parentElement && getComputedStyle(each).position !== "fixed" ? [each.parentElement, ...holders(each.parentElement)] : [];
			// The box round what takes the press, and where in it a finger lands.
			const measure = (seen) => {
				const boxes = seen.map((part) => part.getBoundingClientRect()), x = boxes[0].left + boxes[0].width / 2, y = boxes[0].top + boxes[0].height / 2;
				const left = Math.min(...boxes.map((box) => box.left)), right = Math.max(...boxes.map((box) => box.right));
				const top = Math.min(...boxes.map((box) => box.top)), bottom = Math.max(...boxes.map((box) => box.bottom));
				// A small control by the end of its label takes the finger further in.
				const land = (at, from, to) => to - from < FINGER ? (from + to) / 2 : Math.min(Math.max(at, from + FINGER / 2), to - FINGER / 2);
				const midX = land(x, left, right), midY = land(y, top, bottom);
				return { left, right, top, bottom, x, y, midX, midY };
			};
			// How far a box scrolls to bring where a finger lands to its middle, as a header can stick to its edge. Nothing if no scroll brings in all that sticks out.
			const toMiddle = (box, { left, right, top, bottom, midX, midY }) => {
				const { overflowX, overflowY, scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(box), view = box.getBoundingClientRect();
				// A bar that stays over the box's top or bottom takes its scroll padding.
				const viewTop = view.top + (parseFloat(scrollPaddingTop) || 0), viewBottom = view.bottom - (parseFloat(scrollPaddingBottom) || 0);
				// Scrolling never makes room for a finger in a view smaller than one.
				const x = /auto|scroll/.test(overflowX) && view.width >= FINGER && (reaches(box.scrollLeft, view.left - left) || reaches(box.scrollWidth - box.clientWidth - box.scrollLeft, right - view.right));
				const y = /auto|scroll/.test(overflowY) && viewBottom - viewTop >= FINGER && (reaches(box.scrollTop, viewTop - top) || reaches(box.scrollHeight - box.clientHeight - box.scrollTop, bottom - viewBottom));
				return (x || y) && { left: x ? midX - (view.left + view.right) / 2 : 0, top: y ? midY - (viewTop + viewBottom) / 2 : 0, behavior: "instant" };
			};
			// What sticks out may be only the room a finger takes round a small control.
			const bring = (box, at) => toMiddle(box, at) || toMiddle(box, { ...at, left: Math.min(at.left, at.midX - FINGER / 2), right: Math.max(at.right, at.midX + FINGER / 2), top: Math.min(at.top, at.midY - FINGER / 2), bottom: Math.max(at.bottom, at.midY + FINGER / 2) });
			let judged = 0;
			const covered = (name, pressed, seen) => {
				judged++;
				const { left, right, top, bottom, x, y, midX, midY } = measure(seen), width = right - left, height = bottom - top;
				const small = width < FINGER || height < FINGER, reach = FINGER / 2 - (small ? 0.5 : 1);
				const missed = [[x, y], [midX - reach, midY], [midX + reach, midY], [midX, midY - reach], [midX, midY + reach]].flatMap(([atX, atY]) => {
					const hit = document.elementFromPoint(atX, atY);
					return pressed.includes(hit?.closest(controls + ", label")) ? [] : [name + " is covered at " + Math.round(atX - x) + "," + Math.round(atY - y) + " by " + (hit ? hit.closest("button, a, [data-slot]")?.ariaLabel || hit.className || hit.localName : "the window's edge")];
				});
				return small && missed.length ? [name + " is " + Math.floor(width) + "×" + Math.floor(height)] : missed;
			};
			const scrolledOut = [];
			const faults = (each) => {
				// A press on a select's label only moves the keyboard to it.
				const pressed = [each, ...(each.localName === "select" ? [] : each.labels ?? [])], seen = pressed.filter(shown);
				if (!seen.length || each.closest("[inert], [class*='--button-touch:0px']") || inSentence(each)) return [];
				const at = measure(seen);
				const name = (each.ariaLabel || each.ariaLabelledByElements?.[0]?.textContent || seen.at(-1).innerText || "").trim().slice(0, 40) || each.localName;
				if (!holders(each).some((box) => bring(box, at))) return covered(name, pressed, seen);
				scrolledOut.push([each, name, pressed, seen]);
				return [];
			};
			const broughtIn = ([each, name, pressed, seen]) => {
				const moved = [];
				try {
					for (const box of holders(each)) {
						const by = bring(box, measure(seen));
						if (!by) continue;
						moved.push([box, box.style.scrollbarWidth, { left: box.scrollLeft, top: box.scrollTop, behavior: "instant" }]);
						// Once scrolled, a desktop's scrollbar shows for a moment and takes the presses under it. A phone's takes none.
						box.style.scrollbarWidth = "none";
						box.scrollBy(by);
					}
					return covered(name, pressed, seen);
				} finally {
					for (const [box, scrollbarWidth, place] of moved) {
						box.scrollTo(place);
						box.style.scrollbarWidth = scrollbarWidth;
						// A scrollbar that takes room changes how far its box scrolls.
						box.scrollTo(place);
					}
				}
			};
			// A control that takes no press now may let the points through, to it or past it, so all take them while any is judged.
			const off = [...document.querySelectorAll(":disabled, [aria-disabled=true]")].filter(shown).map((each) => [each, each.style.pointerEvents]);
			try {
				for (const [each] of off) each.style.pointerEvents = "auto";
				const wrong = [...document.querySelectorAll(":is(" + within + ") " + controls)].flatMap(faults);
				// Last, as scrolling moves what else is in view.
				wrong.push(...scrolledOut.flatMap(broughtIn));
				return judged || wrong.length ? wrong : ["Nothing to press in " + within];
			} finally {
				for (const [each, pointerEvents] of off) each.style.pointerEvents = pointerEvents;
			}
		})()`);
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

	/** Holds a key until it has repeated three times, then lifts it; Enter presses a button that has the keyboard. `pressed` is waited for before the first repeat. */
	async hold(name: keyof typeof KEYS, modifiers = 0, pressed?: () => Promise<unknown>): Promise<void> {
		await this.tab.send("Input.dispatchKeyEvent", { type: "keyDown", modifiers, ...KEYS[name] });
		await pressed?.();
		for (const autoRepeat of [true, true, true]) await this.tab.send("Input.dispatchKeyEvent", { type: "keyDown", modifiers, autoRepeat, ...KEYS[name] });
		await this.tab.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers, ...KEYS[name] });
	}

	/** Holds Enter for `ms` as a keyboard does, which presses what has the keyboard at each repeat. */
	async holdEnter(ms = 500): Promise<void> {
		for (let press = 0; press < ms / 33; press++) {
			await this.tab.send("Input.dispatchKeyEvent", { type: "keyDown", autoRepeat: press > 0, text: "\r", ...KEYS.Enter });
			await Bun.sleep(33);
		}
		await this.tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...KEYS.Enter });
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
		// Chrome counts the layouts of a frame it runs apart in that frame's session only.
		for (const session of this.sessions()) {
			const { metrics } = (await this.tab.send("Performance.getMetrics", {}, session)) as { metrics: Array<{ name: string; value: number }> };
			this.layouts.set(session, metrics.find(({ name }) => name === "LayoutCount")!.value);
		}
		// Each frame runs a React and a counter of its own.
		for (const { node, session } of await this.documents())
			this.counted.set(`${session ?? ""}:${node}`, (await this.on({ node, session }, "function () { return { parts: __count.parts, changed: __count.changed } }")) as { parts: number; changed: number });
		let parts = 0;
		let changed = 0;
		for (const count of this.counted.values()) {
			parts += count.parts;
			changed += count.changed;
		}
		let layouts = 0;
		for (const count of this.layouts.values()) layouts += count;
		return { parts, changed, layouts };
	}

	/** DOM nodes alive in the page and its frames once garbage is collected. */
	private async nodes(): Promise<number> {
		const sessions = this.sessions();
		// Chrome counts nodes by process, which frames may share; each process has one isolate for its pages.
		const alive = new Map<unknown, number>();
		for (const session of sessions) {
			const isolate = sessions.length > 1 ? (await this.tab.send("Runtime.getIsolateId", {}, session)).id : undefined;
			await this.tab.send("HeapProfiler.collectGarbage", {}, session);
			const { nodes } = (await this.tab.send("Memory.getDOMCounters", {}, session)) as { nodes: number };
			alive.set(isolate, nodes);
		}
		return [...alive.values()].reduce((sum, nodes) => sum + nodes, 0);
	}

	/** The page's totals once it has stopped changing and the host has answered all it was asked. */
	async rest(): Promise<Counts> {
		// A frame may be replaced between finding it and reading its count, so each look may be taken again.
		const look = () => this.wait("the count of every document", () => this.totals());
		let last = await look();
		let since = Date.now();
		while (Date.now() - since < REST_MS) {
			await Bun.sleep(50);
			const now = await look();
			if (!Bun.deepEquals(now, last) || (await this.tab.evaluate<number>("__host.asked.size")) > 0) since = Date.now();
			last = now;
		}
		return { ...last, nodes: await this.wait("the nodes of every document", () => this.nodes()) };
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
