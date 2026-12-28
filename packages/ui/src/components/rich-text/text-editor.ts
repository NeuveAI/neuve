import { closeHistory } from "prosemirror-history";
import type { EditorState } from "prosemirror-state";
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

	function emit(change: EditorChange) {
		for (let listener of listeners) listener(change);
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
		// Android's keyboards compose every word, so holding the list back for one would never show it.
		// A key pressed while composing says so itself, and the menu leaves it alone.
		composing: () => false,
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
		/** Tells the menu what the editor did since `before`. */
		changed(before: EditorState) {
			let { doc } = view.state;
			let start = before.doc.content.findDiffStart(doc.content);
			let ends = before.doc.content.findDiffEnd(doc.content);
			if (start === null || !ends) return emit({ type: "selection" });
			// Repeated text can make the two ends overlap the start.
			let overlap = Math.max(0, start - Math.min(ends.a, ends.b));
			emit({
				type: "input",
				range: { start, end: ends.a + overlap },
				inserted: doc.textBetween(start, ends.b + overlap, "\n\n", "\uFFFC"),
				user: true,
			});
		},
		/** Has the menu read the typed text again, after what there is to list for it changed. */
		reread() {
			let at = view.state.selection.to;
			emit({ type: "input", range: { start: at, end: at }, inserted: "", user: true });
		},
	};
}

type TextEditor = ReturnType<typeof createTextEditor>;

export { createTextEditor, type TextEditor };
