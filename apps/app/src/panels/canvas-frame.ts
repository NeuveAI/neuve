import { applyOps, equal, type Panel, type RequestedOp, stateOps } from "@ace/channel/panel-change";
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

/** What the app sends the frame. A null theme attribute is absent; while `archived`, the state cannot be changed; `parts` are the named parts to locate. */
export type ToFrame = {
	theme?: Record<string, string | null>;
	state?: Panel["state"];
	archived?: boolean;
	parts?: string[];
	source?: string;
};
/** What the frame sends the app, as JSON text. The app treats it as untrusted. */
export type FromFrame =
	| { kind: "change"; text: string; ops: RequestedOp[] }
	| { kind: "part"; part?: string }
	| { kind: "points"; points: { part: string; x: number; y: number }[] }
	| { kind: "error"; text: string };

/** What a canvas's module is given each time it draws. */
type Drawn = {
	state: Record<string, unknown>;
	change: (text: string, ops: RequestedOp[]) => void;
	preview: (ops: RequestedOp[]) => void;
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

const store = createStore();
/** The state last received, with any change made here since. */
const held = atom<Panel["state"]>({});
/** What this window is trying and has not asked anyone to keep. */
const tried = atom<RequestedOp[]>([]);
const shown = atom((get) => applied(get(held), get(tried)));

function Live({ component, ...actions }: Omit<Drawn, "state"> & { component: ComponentType<Drawn> }) {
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
	/** What everyone had when this window began trying. */
	let began: Panel["state"] | undefined;
	const show = (ops: RequestedOp[]) => {
		began = ops.length ? began ?? store.get(held) : undefined;
		store.set(tried, ops);
	};
	const preview = (ops: RequestedOp[]) => {
		if (!archived && !givenUp) show(ops);
	};
	const change = (text: string, ops: RequestedOp[]) => {
		if (archived || givenUp) return;
		// An edit brought back to where it began is no change, though someone else may have changed the value since.
		if (!began || ![began, store.get(shown)].every((state) => equal(applied(state, ops), state))) {
			tell({ kind: "change", text, ops });
			store.set(held, (state) => applied(state, ops));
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
	body.append(box);
	document.body.append(body);
	const root = createRoot(box, { onUncaughtError: fail });
	// React reports what an event handler throws to the window. Browser notices carry no error.
	addEventListener("error", ({ error }) => {
		if (error) fail(error);
	});

	const load = async (source: string) => {
		const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
		try {
			const component: ComponentType<Drawn> = (await import(/* @vite-ignore */ url)).default(TOOLS);
			root.render(createElement(Live, { component, change, preview }));
		} finally {
			URL.revokeObjectURL(url);
		}
	};

	addEventListener("pointerdown", ({ pointerType }) => {
		lifting ||= givenUp && !pressed;
		lifted();
		pressed = true;
		// A drawing may prevent the focus a press brings, and Escape must reach it. A finger's focus would close the keyboard under it.
		if (pointerType !== "touch") window.focus();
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
	body.addEventListener("pointerover", ({ target }) => {
		if (target instanceof Element) tell({ kind: "part", part: target.closest<HTMLElement>("[data-part]")?.dataset.part });
	});
	body.addEventListener("pointerleave", () => tell({ kind: "part" }));

	let parts: string[] = [];
	let told = "[]";
	const place = () => {
		const points = parts.flatMap((part) => {
			const target = body.querySelector(`[data-part="${CSS.escape(part)}"]`)?.getBoundingClientRect();
			return target ? [{ part, x: target.left + target.width * 0.6, y: target.top + target.height * 0.6 }] : [];
		});
		const next = JSON.stringify(points);
		if (next === told) return;
		told = next;
		tell({ kind: "points", points });
	};
	new MutationObserver(place).observe(body, { subtree: true, childList: true, attributes: true, characterData: true });
	new ResizeObserver(place).observe(body);
	body.addEventListener("scroll", place, true);

	port.onmessage = ({ data }: MessageEvent<ToFrame>) => {
		for (const [name, value] of Object.entries(data.theme ?? {})) {
			if (value === null) document.documentElement.removeAttribute(name);
			else document.documentElement.setAttribute(name, value);
		}
		if (data.state) store.set(held, data.state);
		if (data.archived !== undefined) archived = data.archived;
		if (archived) show([]);
		if (data.parts) {
			parts = data.parts;
			place();
		}
		if (data.source !== undefined) load(data.source).catch(fail);
	};
}

/** Takes one port, from the app only: another canvas's frame can also post to this window. */
const start = ({ source, ports: [port] }: MessageEvent) => {
	if (source !== window.parent || !port) return;
	removeEventListener("message", start);
	connect(port);
};
addEventListener("message", start);
