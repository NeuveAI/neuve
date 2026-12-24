import { useEffect, useEffectEvent, useMemo, useRef } from "react";
import type { Node } from "prosemirror-model";
import type { EditorView } from "prosemirror-view";

import { schema } from "../components/rich-text/schema";

/** Every composer open on this page, told which draft's words were accepted. */
const open = new Set<(key: string, doc: Node) => void>();

/** Marks what this page tells other tabs, since its own composers have already been told. */
const page = Math.random();

/** What the person wrote, by each document in which the composer has since changed only the mode's marker. */
const written = new WeakMap<Node, Node>();

/** `doc` as the person wrote it, before the composer fitted its marker to a mode. */
function words(doc: Node): Node {
	return written.get(doc) ?? doc;
}

/** Storage can be full or unavailable; a failed write must never break editor input. */
function attempt(fn: () => void): boolean {
	try {
		fn();
		return true;
	} catch {
		return false;
	}
}

function get(store: "localStorage" | "sessionStorage", key: string): string | null {
	try {
		return window[store].getItem(key);
	} catch {
		return null;
	}
}

function remove(key: string) {
	attempt(() => localStorage.removeItem(key));
	attempt(() => sessionStorage.removeItem(key));
}

/**
 * Read a saved draft. Earlier versions kept drafts in sessionStorage. A durable draft wins;
 * otherwise a live legacy draft moves to localStorage. The legacy copy is dropped only once a
 * durable one exists, so a failed write keeps it and a later clear cannot resurrect it.
 */
function read(key: string): Record<string, unknown> | undefined {
	let raw = get("localStorage", key);
	const legacy = get("sessionStorage", key);
	if (legacy !== null) {
		let durable = raw !== null || attempt(() => localStorage.setItem(key, legacy));
		if (durable) attempt(() => sessionStorage.removeItem(key));
		raw ||= legacy;
	}
	try {
		return raw ? JSON.parse(raw) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Persist composer input to localStorage, scoped by key (defaults to pathname), so drafts
 * survive a browser or app restart. Every edit is written synchronously: a quit can follow the
 * last keystroke immediately, and neither timers nor unmount run then. Call `clear` on send.
 *
 * The words and the model shown for them are one record, so neither is kept or cleared without the
 * other. `model` is undefined when no picker showed one, and from drafts of earlier versions; any
 * other value is as it was stored, for the caller to check.
 *
 * `onAccepted` gets the words of a sent message once any composer settles them for this draft. What
 * it changes in the editor is not saved, since another tab may have saved newer words.
 */
function useDraft(scope?: string, onAccepted?: (doc: Node) => void) {
	let k = `ace:draft:${scope || location.pathname}`;
	let initial = useMemo(() => read(k), [k]);
	let quiet = useRef(false);
	function quietly(change: () => void) {
		quiet.current = true;
		try {
			change();
		} finally {
			quiet.current = false;
		}
	}
	let forget = useEffectEvent((key: string, doc: Node) => {
		if (key === k) quietly(() => onAccepted?.(doc));
	});
	useEffect(() => {
		let listener = (key: string, doc: Node) => forget(key, doc);
		open.add(listener);
		// Named for the draft, so the browser hands its words only to tabs that have it open.
		let tabs: BroadcastChannel | undefined;
		attempt(() => {
			tabs = new BroadcastChannel(k);
			// A tab on another version may send what this one can't read.
			tabs.onmessage = ({ data }) => void attempt(() => {
				if (data.page !== page) forget(k, schema.nodeFromJSON(data.doc));
			});
		});
		return () => {
			open.delete(listener);
			tabs?.close();
		};
	}, [k]);

	/** Save the document and its model. Removes the key when blank, as nothing blank can be sent. */
	function save(view: EditorView, model?: string) {
		if (quiet.current) return;
		if (!view.state.doc.textContent.trim()) return remove(k);
		attempt(() => localStorage.setItem(k, JSON.stringify({ ...view.state.doc.toJSON(), model })));
	}

	/**
	 * Fit the mode's marker to the words. `change` is the composer's, so the draft stays saved as the
	 * person wrote it, and each composer that opens it adds or drops its own marker.
	 */
	function mark(view: EditorView, change: () => void) {
		let before = words(view.state.doc);
		quietly(change);
		if (view.state.doc !== before) written.set(view.state.doc, before);
	}

	/**
	 * Give the saved draft `model`, unless another tab has since saved words other than `doc`. Only a
	 * model the person `chose` replaces one the draft has; one merely shown fills in for none.
	 */
	function bind(doc: Node, model: string, chose = false) {
		attempt(() => {
			let saved = read(k);
			if (!saved || (!chose && saved.model !== undefined)) return;
			if (!doc.type.schema.nodeFromJSON(saved).eq(words(doc))) return;
			localStorage.setItem(k, JSON.stringify({ ...saved, model }));
		});
	}

	/** Clear draft immediately. */
	function clear() {
		remove(k);
	}

	/**
	 * Forget `doc`, a sent message now accepted, in the saved draft and in every composer open on it,
	 * in any of the browser's tabs. Works after the sender closed. Newer words stay as they were saved,
	 * with their model.
	 */
	function accepted(doc: Node) {
		let sent = words(doc);
		attempt(() => {
			let saved = read(k);
			if (saved && doc.type.schema.nodeFromJSON(saved).eq(sent)) remove(k);
		});
		for (let listener of open) listener(k, sent);
		attempt(() => {
			let tabs = new BroadcastChannel(k);
			tabs.postMessage({ page, doc: sent.toJSON() });
			tabs.close();
		});
	}

	return { defaultValue: initial, model: initial?.model, save, mark, bind, clear, accepted };
}

export { useDraft, words };
