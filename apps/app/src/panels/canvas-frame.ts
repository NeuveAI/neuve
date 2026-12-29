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
	/** What everyone had when the pointer, and when a key, went down, with what was changed here since, until it is lifted. */
	const began = new Map<"pointer" | "key", Panel["state"]>();
	// A value put back to where it began, or to what everyone has, is no longer tried, so that others' changes show.
	// Nor is one that everyone's state cannot take now: it would come back with the value it was tried on.
	const preview = (ops: RequestedOp[]) => {
		const now = store.get(held);
		// A state the ops cannot be made on, as it is from before the value was added, comes back as the same object.
		const back = equal(applied(now, ops), now) || [...began.values()].some((state) => applied(state, ops) !== state && equal(applied(state, ops), state));
		if (!archived) store.set(tried, back ? [] : ops);
	};
	const change = (text: string, ops: RequestedOp[]) => {
		if (archived) return;
		tell({ kind: "change", text, ops });
		store.set(held, (state) => applied(state, ops));
		for (const [hand, state] of began) began.set(hand, applied(state, ops));
		store.set(tried, []);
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

	addEventListener("pointerdown", ({ isPrimary }) => isPrimary && began.set("pointer", store.get(held)), true);
	addEventListener("keydown", () => began.has("key") || began.set("key", store.get(held)), true);
	for (const type of ["pointerup", "lostpointercapture"] as const) addEventListener(type, ({ isPrimary }) => isPrimary && began.delete("pointer"));
	for (const type of ["keyup", "blur"]) addEventListener(type, () => began.delete("key"));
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
		// What was tried on a value now removed must not come back with it.
		if (store.get(shown) === store.get(held)) store.set(tried, []);
		if (data.archived !== undefined) archived = data.archived;
		if (archived) store.set(tried, []);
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
