import { closeHistory } from "prosemirror-history";
import type { Transaction } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { createTriggerMenuController, type EditorChange, type TextEditorAdapter } from "@ui-sdk/react/trigger-menu";

import { typedAt } from "./plugins";

/**
 * Connects the SDK's trigger menu to a ProseMirror view, with document positions as its offsets.
 *
 * The menu takes Enter and Escape as soon as it reads a match, whether or not it has anything to
 * list. So the typed text is withheld until `offered` says there is something, and those keys stay
 * the message box's.
 */
function createTextEditor(view: EditorView, offered: () => boolean) {
	let listeners = new Set<(change: EditorChange) => void>();
	let controller = createTriggerMenuController();
	let current: string | null = null;
	let listed: string | undefined;
	let changing = false;

	function emit(change: EditorChange) {
		for (let listener of listeners) listener(change);
	}

	/** Has the menu read the typed text at the caret. A list left open as the window was left closes if its text is gone. */
	function read() {
		let at = view.state.selection.to;
		emit({ type: "input", range: { start: at, end: at }, inserted: "", user: true });
		if (controller.isOpen() && !controller.getMatch()) controller.close();
	}

	let adapter: TextEditorAdapter = {
		element: view.dom,
		tokens: true,
		textBefore() {
			let typed = offered() && typedAt(view.state);
			return typed ? { text: typed.char + typed.query, offset: typed.range.from } : null;
		},
		selection() {
			let { from, to } = view.state.selection;
			return view.hasFocus() ? { start: from, end: to } : null;
		},
		rectAt(offset) {
			if (offset > view.state.doc.content.size) return null;
			let { left, right, top, bottom } = view.coordsAtPos(offset);
			return { x: left, y: top, width: right - left, height: bottom - top };
		},
		replace({ start, end }, content) {
			let { schema, tr } = view.state;
			if (typeof content === "string") tr.insertText(content, start, end);
			else tr.replaceWith(start, end, [schema.nodes[content.type]!.create(content.data), schema.text(" ")]);
			view.dispatch(closeHistory(tr));
			view.focus();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		// The menu reads nothing until this is false, so it takes a change of many parts as one.
		// Android's keyboards compose every word, so holding the list back for one would never show it.
		// A key pressed while composing says so itself, and the menu leaves it alone.
		composing: () => changing,
	};

	return {
		adapter,
		controller,
		/** Takes the item the menu has made current. */
		highlight(value: string | null) {
			current = value;
		},
		/** Picks the current item, if there is one, and answers whether a list is open. */
		pick() {
			let open = controller.isOpen();
			if (open && current !== null) controller.choose(current);
			return open;
		},
		/** Tells the menu what a transaction did, so a list the person closed stays closed as its text moves. */
		changed(tr: Transaction) {
			let edits: EditorChange[] = [];
			for (let map of tr.mapping.maps) {
				map.forEach((from, to, start, end) =>
					edits.push({
						type: "input",
						range: { start, end: start + to - from },
						// The menu only counts what came in, and blocks take up positions without any text.
						inserted: "\uFFFC".repeat(end - start),
						user: true,
					})
				);
			}
			if (!edits.length) return emit({ type: "selection" });
			changing = true;
			for (let edit of edits) emit(edit);
			changing = false;
			read();
		},
		/**
		 * Has the menu read the typed text again, after what there is to list for it changed. A list
		 * of the same text that has a current item is left alone, as reading would start it again.
		 */
		reread() {
			let text = adapter.textBefore(0)?.text;
			if (controller.getMatch() && text === listed && current !== null) return;
			listed = text;
			read();
		},
	};
}

type TextEditor = ReturnType<typeof createTextEditor>;

export { createTextEditor, type TextEditor };
