import { applyOps, difference, equal, isRecord, type Panel, type RequestedOp, stateOps } from "@ace/channel/panel-change";
import * as controls from "@ace/ui/canvas-parts";
import { refuseLink } from "@ace/ui/refuse-link";
import { atom, createStore, useAtom } from "jotai";
import { useAtomValueRawSync } from "jotai/react";
import {
	type ComponentType,
	createElement,
	Fragment,
	memo,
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
	source?: string;
};
/** What the frame sends the app, as JSON text. The app treats it as untrusted. */
export type FromFrame =
	| { kind: "change"; text: string; ops: RequestedOp[] }
	/** An edit was not made, as it needs the open suggestion kept or put back. */
	| { kind: "refused" }
	| { kind: "start"; text: string }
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

/** What a canvas's module builds with: React without its state hooks, atoms for what only one person sees, and Ace's own controls. */
const TOOLS = {
	React: { createElement, Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef },
	atom,
	useAtom,
	...controls,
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

/** `op` as only the fields it changes, where it writes a whole record. One that is as in `from` or as in `held` is not its own. */
function changed(from: Panel["state"], held: Panel["state"], stored: Panel["state"], op: RequestedOp): RequestedOp[] {
	const was = at(from, op.path);
	if (!isRecord(was) || !isRecord(op.now)) return [op];
	const fields = difference(was, op.now)
		.map(({ path, now }) => ({ path: [...op.path, ...path], now }))
		.filter(({ path, now }) => !equal(at(held, path), now));
	// A condition is on the record as a whole, so only the whole record can keep it.
	return op.if && fields.length ? [{ ...op, now: at(applied(stored, fields), op.path) }] : fields;
}

/** The named part that holds `target`. */
const partOf = (target: EventTarget | null) =>
	target instanceof Element ? target.closest<HTMLElement>("[data-part]:not([data-part=''])") : null;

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
	/** The values without the open suggestion, while there is one. */
	let stored: Panel["state"] | undefined;
	/** What everyone had when this window began trying. */
	let began: { state: Panel["state"]; stored?: Panel["state"] } | undefined;
	const show = (ops: RequestedOp[]) => {
		began = ops.length ? began ?? { state: store.get(held), stored } : undefined;
		store.set(tried, ops);
	};
	/** A record written whole must not carry the suggested fields beside the one that was changed, though the suggestion came during the trial. */
	const edits = (from: { state: Panel["state"]; stored?: Panel["state"] }, ops: RequestedOp[]) =>
		stored || from.stored ? ops.flatMap((op) => changed(from.state, store.get(held), stored ?? store.get(held), op)) : ops;
	/** Whether `op` asks for the value the canvas was given at its path. */
	const asGiven = (op: RequestedOp) => !op.if || equal(op.if.value, at(store.get(held), op.path));
	/** `op` for the channel, where "as the canvas was given it" is what is stored without the suggestion. */
	const sent = (op: RequestedOp) => stored && op.if && asGiven(op) ? { ...op, if: { value: at(stored, op.path) } } : op;
	/** The person knows that what they are doing makes no change. */
	let refused = false;
	/**
	 * Until the open suggestion is settled, a record that only it adds takes no edit, in it or of it, and neither
	 * does a value on a condition that is true only without it. Says so once for each try.
	 */
	const refuses = (edit: RequestedOp[]) => {
		const state = store.get(held);
		const refuse = !!stored && edit.some((op) => !asGiven(op) && equal(op.if?.value, at(stored!, op.path)) || op.path.some((_, end) => {
			const record = op.path.slice(0, end + 1);
			return isRecord(at(state, record)) && !isRecord(at(stored!, record));
		}));
		if (refuse && !refused && !edit.every(({ path, now }) => equal(at(state, path), now))) {
			refused = true;
			tell({ kind: "refused" });
		}
		return refuse;
	};
	const preview = (ops: RequestedOp[]) => {
		if (!archived && !givenUp) show(refuses(edits(began ?? { state: store.get(held) }, ops)) ? [] : ops);
	};
	const change = (text: string, ops: RequestedOp[]) => {
		if (archived || givenUp) return;
		const from = began ?? { state: store.get(held), stored };
		// A field left as it was found is no edit, and must not take a suggestion nobody kept.
		const untouched = !began && /^(blur|focusout)$/.test(window.event?.type ?? "");
		const edit = edits(from, ops);
		const same = (state: Panel["state"]) => equal(applied(state, edit), state);
		// An edit brought back to where it began is no change, though someone else may have changed the value since.
		if (!(untouched && same(from.state)) && !(began && [from.state, store.get(shown), from.stored ?? from.state].every(same)) && !refuses(edit)) {
			const ops = edit.map(sent);
			tell({ kind: "change", text, ops });
			store.set(held, (state) => applied(state, edit));
			stored &&= applied(stored, ops);
		}
		show([]);
	};
	/** Text is no key's or press's: it stays on trial until its field is left, and can come without either. */
	const writing = () => document.activeElement?.matches(":read-write");
	let lifting = false;
	const lifted = () => {
		if (!lifting) return;
		if (givenUp) keyHeld = undefined;
		lifting = pressed = givenUp = false;
		if (writing()) return;
		refused = false;
		show([]);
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
	tag.className = "pointer-events-none z-50 max-w-64 truncate rounded-md bg-foreground px-2 text-xs leading-[1.5] font-medium text-background empty:hidden";
	// After the canvas, for a name can only hang on a part laid out before it.
	body.append(box, tag);
	document.body.append(body);
	const root = createRoot(box, { onUncaughtError: fail });
	// React reports what an event handler throws to the window. Browser notices carry no error.
	addEventListener("error", ({ error }) => {
		if (error) fail(error);
	});

	const start = (text: string) => {
		if (!archived) tell({ kind: "start", text: String(text) });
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
		// WebKit ends a composition before it reports the key that ended it, and only 229 still marks that key.
		if (key === "Escape" && !isComposing && keyCode !== 229) {
			givenUp ||= pressed || !!began && !writing();
			show([]);
		} else if (!/^(Shift|Alt|Control|Meta)/.test(key)) {
			keyHeld = code;
			givenUp &&= pressed || repeat;
		}
	}, true);
	document.addEventListener("dragover", refuseLink);
	body.addEventListener("pointerover", ({ target }) => tell({ kind: "part", part: partOf(target)?.dataset.part }));
	body.addEventListener("pointerleave", () => {
		tell({ kind: "part" });
		if (pointing === "choosing") ring(null);
	});
	body.addEventListener("focusin", ({ target }) => pointing && still(target));
	body.addEventListener("focusout", () => {
		refused = false;
	});
	for (const type of ["focusin", "focusout"] as const)
		body.addEventListener(type, ({ target }) => pointing === "choosing" && ring(type === "focusin" ? partOf(target) : null));

	let parts: string[] = [];
	let told = "[]";
	let drawn = false;
	const find = (part: string) => body.querySelector<HTMLElement>(`[data-part="${CSS.escape(part)}"]`);
	const locate = () => {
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
			document.documentElement.toggleAttribute("data-suggested", !!stored);
		}
		if (data.pointing !== undefined) {
			point(data.pointing);
			picked = data.picked;
			locate();
		}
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
