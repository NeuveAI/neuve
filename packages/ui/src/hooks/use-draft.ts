import { useEffect, useEffectEvent, useMemo, useRef } from "react";
import type { Node } from "prosemirror-model";
import type { EditorView } from "prosemirror-view";

/** Every open composer, told which draft's words were accepted. */
const open = new Set<(key: string, doc: Node) => void>();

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
 * `onAccepted` runs when any composer's `accepted` names this draft. What it changes in the editor is
 * not saved, since another tab may have saved newer words.
 */
function useDraft(scope?: string, onAccepted?: (doc: Node) => void) {
	let k = `ace:draft:${scope || location.pathname}`;
	let initial = useMemo(() => read(k), [k]);
	let forgetting = useRef(false);
	let forget = useEffectEvent((key: string, doc: Node) => {
		if (key !== k) return;
		forgetting.current = true;
		try {
			onAccepted?.(doc);
		} finally {
			forgetting.current = false;
		}
	});
	useEffect(() => {
		let listener = (key: string, doc: Node) => forget(key, doc);
		open.add(listener);
		return () => void open.delete(listener);
	}, []);

	/** Save the document and its model. Removes the key when blank, as nothing blank can be sent. */
	function save(view: EditorView, model?: string) {
		if (forgetting.current) return;
		if (!view.state.doc.textContent.trim()) return remove(k);
		attempt(() => localStorage.setItem(k, JSON.stringify({ ...view.state.doc.toJSON(), model })));
	}

	/**
	 * Give the saved draft `model`, unless another tab has since saved words other than `doc`. Only a
	 * model the person `chose` replaces one the draft has; one merely shown fills in for none.
	 */
	function bind(doc: Node, model: string, chose = false) {
		attempt(() => {
			let saved = read(k);
			if (!saved || (!chose && saved.model !== undefined)) return;
			if (!doc.type.schema.nodeFromJSON(saved).eq(doc)) return;
			localStorage.setItem(k, JSON.stringify({ ...saved, model }));
		});
	}

	/** Clear draft immediately. */
	function clear() {
		remove(k);
	}

	/**
	 * Forget `doc`, a sent message now accepted, in the saved draft and in every composer open on it.
	 * Works after the sender closed. Newer words stay as they were saved, with their model.
	 */
	function accepted(doc: Node) {
		attempt(() => {
			let saved = read(k);
			if (saved && doc.type.schema.nodeFromJSON(saved).eq(doc)) remove(k);
		});
		for (let listener of open) listener(k, doc);
	}

	return { defaultValue: initial, model: initial?.model, save, bind, clear, accepted };
}

export { useDraft };
