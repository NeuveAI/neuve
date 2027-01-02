import { applyOps, equal, isRecord, type Panel, type RequestedOp, stateOps } from "@ace/channel/panel-change";
import * as controls from "@ace/ui/canvas-parts";
import { refuseLink } from "@ace/ui/refuse-link";
import { atom, createStore, useAtom } from "jotai";
import { useAtomValueRawSync } from "jotai/react";
import {
	Children,
	type ComponentType,
	createElement,
	Fragment,
	isValidElement,
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import { createRoot } from "react-dom/client";

/** A named part and where it is in the frame's viewport. */
export type Place = { part: string; x: number; y: number; width: number; height: number };
/**
 * What the app sends the frame. A null theme attribute is absent; while `archived`, the state cannot
 * be changed; `parts` are the named parts to locate. `state` is what to draw, and `stored`, sent with
 * it while a suggestion is open, the values without that suggestion. While `pointing`, a press or
 * Enter picks a part and nothing reaches the canvas; the ring stays on `picked`, the part being asked about.
 */
export type ToFrame = {
	theme?: Record<string, string | null>;
	state?: Panel["state"];
	stored?: Panel["state"];
	archived?: boolean;
	parts?: string[];
	pointing?: "choosing" | "asking" | null;
	picked?: string;
	/** The box that asks about the part is under it. */
	under?: boolean;
	source?: string;
};
/** What the frame sends the app, as JSON text. The app treats it as untrusted. */
export type FromFrame =
	| { kind: "change"; text: string; ops: RequestedOp[] }
	/** An edit was not made, as it needs the open suggestion kept or put back. */
	| { kind: "refused" }
	| { kind: "start"; text: string }
	/** What only this window tries has changed what the canvas shows. */
	| { kind: "tried" }
	| { kind: "part"; part?: string }
	| { kind: "points"; points: Place[] }
	| ({ kind: "pick" } & Place)
	/** The canvas has drawn without the part being asked about. */
	| { kind: "gone"; part: string }
	| { kind: "escape" }
	| { kind: "error"; text: string };

/** What a canvas's module is given each time it draws. */
type Drawn = {
	state: Record<string, unknown>;
	change: (text: string, ops: RequestedOp[]) => void;
	preview: (ops: RequestedOp[]) => void;
	start: (text: string) => void;
};

type Control = { label?: string; "aria-label"?: string; "data-part"?: string; "data-control"?: string; children?: ReactNode };
const wordsOf = (node: ReactNode): string =>
	Children.toArray(node).map((child) => isValidElement<Control>(child) ? wordsOf(child.props.children) : child).join("");
/** Ace's controls, each a part by its own name unless the canvas gives it another. `data-control` marks those named so. */
const CONTROLS = Object.fromEntries(Object.entries(controls).map(([name, control]) => [name, (props: Control) => {
	const { label, "aria-label": aria, "data-part": part, children } = props;
	return createElement(control as ComponentType<Control>, part ? props : { ...props, "data-part": label ?? aria ?? wordsOf(children), "data-control": "" });
}]));

/** What a canvas's module builds with: React without its state hooks, atoms for what only one person sees, and Ace's own controls. */
const TOOLS = {
	React: { createElement, Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef },
	atom,
	useAtom,
	...CONTROLS,
};

/** The state with `ops` made on it; ops that cannot be made show nothing. */
function applied(state: Panel["state"], ops: RequestedOp[]): Panel["state"] {
	if (!ops.length) return state;
	try {
		return applyOps({ source: "", state }, stateOps(ops)).state;
	} catch {
		return state;
	}
}

const at = (state: Panel["state"], path: string[]) =>
	path.reduce<RequestedOp["now"]>((value, key) => isRecord(value) ? value[key] : undefined, state);

/** A value that has nothing else in it. */
const plain = (value: RequestedOp["now"]) => typeof value !== "object" || value === null;

const NAMED = "[data-part]:not([data-part=''])";
/** A part to point at. A control's own name counts only outside a part the canvas named. */
const PART = `${NAMED}:not(${NAMED} [data-control])`;
/** The part that holds `target`. */
const partOf = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>(PART) : null;

function place(target: HTMLElement): Place {
	const { x, y, width, height } = target.getBoundingClientRect();
	return { part: target.dataset.part!, x, y, width, height };
}

/** All a press, a tap or a key sends. Hovering stays the canvas's own. */
const PRESSES = [
	...["pointerdown", "pointermove", "pointerup", "mousedown", "mousemove", "mouseup", "click", "dblclick", "auxclick"],
	...["contextmenu", "touchstart", "touchmove", "touchend", "keydown", "keyup", "beforeinput"],
];

const store = createStore();
/** The state last received, with any change made here since. */
const held = atom<Panel["state"]>({});
/** What this window is trying and has not asked anyone to keep. */
const tried = atom<RequestedOp[]>([]);
const shown = atom((get) => applied(get(held), get(tried)));

/** Runs the canvas's component, and `onDrawn` once it has drawn, though it be nothing. */
function Live({ component, onDrawn, ...actions }: Omit<Drawn, "state"> & { component: ComponentType<Drawn>; onDrawn: () => void }) {
	useLayoutEffect(onDrawn, [onDrawn]);
	return createElement(component, { ...actions, state: useAtomValueRawSync(shown, { store }) });
}

function connect(port: MessagePort) {
	const tell = (message: FromFrame) => port.postMessage(JSON.stringify(message));
	const fail = (cause: unknown) => tell({ kind: "error", text: cause instanceof Error ? cause.message : String(cause) });
	let archived = false;
	let pressed = false;
	/** Escape gave up a press, or what a held key tried. Nothing it asks for is taken until it is lifted or another begins. */
	let givenUp = false;
	/** The key last pressed, whose release alone ends what keys try. None once Escape or another window has ended it. */
	let keyHeld: string | undefined;
	/** A key is held, or was just released, that can still press something. */
	let keying = false;
	/** The values without the open suggestion, while there is one. */
	let stored: Panel["state"] | undefined;
	/** What everyone had when this window began trying. */
	let began: { state: Panel["state"]; stored?: Panel["state"] } | undefined;
	const show = (ops: RequestedOp[]) => {
		if (began || ops.length) tell({ kind: "tried" });
		began = ops.length ? began ?? { state: store.get(held), stored } : undefined;
		store.set(tried, ops);
	};
	/** The person was told that what they are trying waits for the suggestion. It waits until the next press, key or input begins, even if the suggestion goes first. */
	let refused = false;
	/**
	 * Whether `ops` could store what nobody kept. Where the open suggestion changes something, only a plain value
	 * without a condition may be written, and none into a record that only it adds. A value just as suggested is the
	 * person's own only if written alone, and once they have finished only if `own`, what they were trying, is there too.
	 */
	const refuses = (ops: RequestedOp[], own?: RequestedOp[]) => {
		if (refused) return true;
		const state = store.get(held);
		const without = stored;
		const refuse = !!without && ops.some(({ path, now, if: condition }) => {
			const [suggested, kept] = [at(state, path), at(without, path)];
			return path.some((_, end) => isRecord(at(state, path.slice(0, end))) && !isRecord(at(without, path.slice(0, end))))
				|| !equal(suggested, kept) && (!!condition || ![suggested, kept, now].every(plain)
					|| equal(now, suggested) && (ops.length > 1 || !!own && !own.some((op) => equal(op.path, path))));
		});
		// Nothing is said of an edit that would leave everything as it looks.
		refused = refuse && !ops.every(({ path, now }) => equal(at(state, path), now));
		if (refused) tell({ kind: "refused" });
		return refuse;
	};
	const preview = (ops: RequestedOp[]) => {
		if (archived || givenUp) return;
		const state = store.get(held);
		// A press can try the value already there. That is no try until another follows.
		show(refuses(ops) || !began && equal(applied(state, ops), state) ? [] : ops);
	};
	const record = (text: string, ops: RequestedOp[]) => {
		if (archived || givenUp) return;
		const same = (state: Panel["state"]) => equal(applied(state, ops), state);
		// An edit brought back to where it began is no change, though someone else may have changed the value since.
		if (!(began && [began.state, store.get(shown), began.stored ?? began.state].every(same)) && !refuses(ops, store.get(tried))) {
			tell({ kind: "change", text, ops });
			store.set(held, (state) => applied(state, ops));
			stored &&= applied(stored, ops);
		}
		show([]);
	};
	/** In this turn a change was not made, or ended a try of something else. Words offered with it would name what nobody sees. */
	let unmade = false;
	const change = (text: string, ops: RequestedOp[]) => {
		const before = store.get(shown);
		const after = applied(before, ops.map((op) => ({ ...op, if: undefined })));
		record(text, ops);
		// Ops that cannot be made leave the very same state.
		if (!ops.length || after !== before && equal(after, store.get(held))) return;
		unmade = true;
		setTimeout(() => {
			unmade = false;
		});
	};
	/** Text is no key's or press's: it stays on trial until its field is left, and can come without either. */
	const writing = () => document.activeElement?.matches(":read-write");
	let lifting = false;
	const lifted = () => {
		if (!lifting) return;
		if (givenUp) keyHeld = undefined;
		lifting = pressed = keying = givenUp = false;
		if (!writing()) show([]);
	};
	/** Ends what is tried with its press or key, once all that hears the release has run and before the next one starts. */
	const lift = () => {
		lifting = true;
		setTimeout(lifted);
	};

	const body = document.createElement("div");
	body.className = "fixed inset-0 overflow-auto bg-background";
	const box = document.createElement("div");
	// A canvas is often as narrow as a phone, where a field takes the larger text only a finger needs.
	box.className = "min-h-full p-4 text-ui tabular-nums not-touch:[&_input]:text-xs/relaxed";
	const tag = document.createElement("div");
	tag.id = "pointed";
	tag.className = "pointer-events-none z-50 max-w-64 truncate rounded-sm bg-foreground px-2 py-px text-xs leading-[1.5] font-medium text-background empty:hidden";
	// After the canvas, for a name can only hang on a part laid out before it.
	body.append(box, tag);
	document.body.append(body);
	const root = createRoot(box, { onUncaughtError: fail });
	// React reports what an event handler throws to the window. Browser notices carry no error.
	addEventListener("error", ({ error }) => {
		if (error) fail(error);
	});

	const start = (text: string) => {
		// Words go when the values change, so they follow a change made by the same press.
		queueMicrotask(() => archived || unmade || tell({ kind: "start", text: String(text) }));
	};

	let pointing: ToFrame["pointing"];
	let pointed: HTMLElement | null = null;
	let picked: string | undefined;
	const ring = (part: HTMLElement | null) => {
		if (part === pointed) return;
		pointed?.removeAttribute("data-pointed");
		pointed = part;
		part?.setAttribute("data-pointed", "");
		tag.textContent = part?.dataset.part ?? "";
	};
	const pick = (part: HTMLElement | null) => {
		if (!part) return;
		ring(part);
		// A finger leaves the part as it lifts, before the app has answered.
		pointing = "asking";
		picked = part.dataset.part;
		tell({ kind: "pick", ...place(part) });
	};
	/** Takes a press or key for picking a part, so that the canvas hears nothing of it. Tab and the browser's shortcuts still work. */
	const take = (event: Event) => {
		event.stopImmediatePropagation();
		if (event instanceof KeyboardEvent) {
			const { type, key, repeat, isComposing, keyCode, metaKey, ctrlKey } = event;
			if (isComposing || keyCode === 229) return;
			if (type === "keydown" && !repeat) {
				if (key === "Escape") tell({ kind: "escape" });
				if (key === "Enter") pick(pointed);
			}
			if (key !== "Tab" && !metaKey && !ctrlKey) event.preventDefault();
			return;
		}
		// Not as it enters a part, for it may be on one already when pointing begins.
		if (event.type === "pointermove" && pointing === "choosing") ring(partOf(event.target));
		// A disabled control is sent no click, and a screen reader's press is nothing else.
		if (event.type === "click" || event instanceof PointerEvent && event.type === "pointerup" && !event.button) pick(partOf(event.target));
		// A finger may scroll, but a native slider would follow it.
		if (/^(pointer|touch)/.test(event.type) && !(event.target instanceof HTMLInputElement)) return;
		event.preventDefault();
	};
	let taking = new AbortController();
	/** An input method's keys cannot be stopped, but it writes nothing in a read-only field. */
	const still = (field: EventTarget | null) => {
		if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) || field.readOnly) return;
		field.readOnly = true;
		taking.signal.addEventListener("abort", () => {
			field.readOnly = false;
		});
	};
	/** The parts named for a screen reader because the canvas gives them no label, and the name each was given. */
	const named = new Map<HTMLElement, string | null>();
	/** Gives Tab a stop at each part it would pass by, and the stop the part's name, until pointing ends. A tabindex or label of the canvas's own stays as it is. */
	const reach = () => {
		if (!pointing) return;
		const stops = [...body.querySelectorAll<HTMLElement>("*")].filter((element) =>
			element.tabIndex >= 0 && !element.matches(":disabled, a:not([href])") && element.checkVisibility({ visibilityProperty: true }));
		const reached = new Set(stops.map(partOf));
		for (const part of body.querySelectorAll<HTMLElement>(`${PART}:not([tabindex])`)) {
			if (reached.has(part)) continue;
			part.tabIndex = 0;
			if (!part.matches("[aria-label], [aria-labelledby]")) named.set(part, null);
			taking.signal.addEventListener("abort", () => {
				part.removeAttribute("tabindex");
				if (named.delete(part)) part.removeAttribute("aria-label");
			});
		}
		for (const [part, name] of named) {
			const next = part.dataset.part ?? null;
			// A label it was not given here is the canvas's own.
			if (part.ariaLabel !== name) named.delete(part);
			// The canvas may have given the element to another part. Setting a name again would be seen as a change.
			else if (name !== next) named.set(part, part.ariaLabel = next);
		}
	};
	const point = (next: ToFrame["pointing"]) => {
		if (!next !== !pointing) {
			taking.abort();
			taking = new AbortController();
			if (next) for (const type of PRESSES) addEventListener(type, take, { capture: true, passive: false, signal: taking.signal });
			ring(next && document.hasFocus() ? partOf(document.activeElement) : null);
		}
		pointing = next;
		if (next) document.documentElement.setAttribute("data-pointing", next);
		else document.documentElement.removeAttribute("data-pointing");
	};

	const load = async (source: string) => {
		const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
		try {
			const component: ComponentType<Drawn> = (await import(/* @vite-ignore */ url)).default(TOOLS);
			root.render(createElement(Live, { component, onDrawn, change, preview, start }));
		} finally {
			URL.revokeObjectURL(url);
		}
	};

	addEventListener("pointerdown", ({ pointerType }) => {
		lifting ||= givenUp && !pressed;
		lifted();
		refused = false;
		pressed = true;
		// A drawing may prevent the focus a press brings, and Escape must reach it. A finger's focus would close the keyboard under it.
		if (pointerType !== "touch" && !pointing) window.focus();
	}, true);
	for (const type of ["pointerup", "pointercancel"] as const) addEventListener(type, ({ isPrimary }) => isPrimary && lift(), true);
	// A frame can miss a release outside it. The pointer then comes back with no button held.
	addEventListener("pointermove", ({ buttons }) => pressed && !buttons && lift(), true);
	// Another window or the menu a press opens can take its release.
	for (const type of ["blur", "contextmenu"]) addEventListener(type, () => {
		keyHeld = undefined;
		lift();
	});
	addEventListener("keyup", ({ key, code }) => {
		// macOS reports no release of a key while Command is held, so Command's own stands for it.
		if (pressed || keyHeld !== undefined && keyHeld !== code && key !== "Meta") return;
		givenUp ||= keyHeld === undefined;
		lift();
	}, true);
	addEventListener("keydown", ({ key, code, keyCode, isComposing, repeat }) => {
		lifted();
		refused &&= pressed || repeat;
		// WebKit ends a composition before it reports the key that ended it, and only 229 still marks that key.
		if (key === "Escape" && !isComposing && keyCode !== 229) {
			givenUp ||= pressed || !!began && !writing();
			show([]);
		} else if (!/^(Shift|Alt|Control|Meta)/.test(key)) {
			keyHeld = code;
			keying = true;
			givenUp &&= pressed || repeat;
		}
	}, true);
	// A screen reader's press can be only a click, and its step of a slider only an input. So are the values of the system's colour picker, which stay on trial until the canvas records them.
	for (const type of ["click", "input"]) addEventListener(type, () => {
		if (pressed || keying) return;
		refused = false;
		if (type === "click") lift();
	}, true);
	document.addEventListener("dragover", refuseLink);
	body.addEventListener("pointerover", ({ target }) => tell({ kind: "part", part: partOf(target)?.dataset.part }));
	body.addEventListener("pointerleave", () => {
		tell({ kind: "part" });
		if (pointing === "choosing") ring(null);
	});
	body.addEventListener("focusin", ({ target }) => pointing && still(target));
	for (const type of ["focusin", "focusout"] as const)
		body.addEventListener(type, ({ target }) => pointing === "choosing" && ring(type === "focusin" ? partOf(target) : null));

	let parts: string[] = [];
	let told = "[]";
	let drawn = false;
	const find = (part: string) => body.querySelector<HTMLElement>(`${PART}[data-part="${CSS.escape(part)}"]`);
	const locate = () => {
		reach();
		// The canvas may have drawn the part anew, or given its element to another.
		const name = picked ?? tag.textContent;
		if (name && !(pointed?.isConnected && pointed.dataset.part === name)) ring(find(name));
		// One that has drawn nothing yet may still have it.
		if (picked !== undefined && !pointed && drawn) {
			tell({ kind: "gone", part: picked });
			picked = undefined;
		}
		const points = parts.flatMap((part) => {
			const target = pointed?.dataset.part === part ? pointed : find(part);
			return target ? [place(target)] : [];
		});
		const next = JSON.stringify(points);
		if (next === told) return;
		told = next;
		tell({ kind: "points", points });
	};
	const onDrawn = () => {
		drawn = true;
		locate();
	};
	new MutationObserver(locate).observe(body, { subtree: true, childList: true, attributes: true, characterData: true });
	new ResizeObserver(locate).observe(body);
	body.addEventListener("scroll", locate, true);

	port.onmessage = ({ data }: MessageEvent<ToFrame>) => {
		for (const [name, value] of Object.entries(data.theme ?? {})) {
			if (value === null) document.documentElement.removeAttribute(name);
			else document.documentElement.setAttribute(name, value);
		}
		if (data.state) {
			store.set(held, data.state);
			stored = data.stored;
		}
		if (data.pointing !== undefined) {
			point(data.pointing);
			picked = data.picked;
			locate();
		}
		if (data.under !== undefined) document.documentElement.toggleAttribute("data-under", data.under);
		if (data.archived !== undefined) archived = data.archived;
		if (archived) show([]);
		if (data.parts) {
			parts = data.parts;
			locate();
		}
		if (data.source !== undefined) load(data.source).catch(fail);
	};
}

/** Takes one port, from the app only: another canvas's frame can also post to this window. */
const open = ({ source, ports: [port] }: MessageEvent) => {
	if (source !== window.parent || !port) return;
	removeEventListener("message", open);
	connect(port);
};
addEventListener("message", open);
