import { type EditorState, Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { SearchIndex } from "emoji-mart";

import type { AgentLineView } from "../../types";

import { isPlan } from "./references";
import { schema } from "./schema";

type SuggestState = {
	active: boolean;
	range: { from: number; to: number } | null;
	query: string;
};

const INACTIVE: SuggestState = { active: false, range: null, query: "" };

const suggestKey = new PluginKey<SuggestState>("mention-suggest");
const documentKey = new PluginKey<SuggestState>("document-suggest");
const emojiKey = new PluginKey<SuggestState>("emoji-suggest");

function createSuggestPlugin(
	key: PluginKey<SuggestState>,
	find: (state: EditorState) => SuggestState,
	opts?: {
		decoration?: string;
		input?: (
			view: EditorView,
			from: number,
			to: number,
			text: string,
			state: SuggestState,
		) => boolean;
	},
) {
	return new Plugin<SuggestState>({
		key,
		state: {
			init: () => INACTIVE,
			apply(tr, prev, _old, state) {
				if (!prev.active && !tr.docChanged) return INACTIVE;
				return find(state);
			},
		},
		props: {
			handleTextInput(view, from, to, text) {
				let state = key.getState(view.state);
				return state ? opts?.input?.(view, from, to, text, state) || false : false;
			},
			decorations(state) {
				if (!opts?.decoration) return DecorationSet.empty;
				let s = key.getState(state);
				if (!s?.active || !s.range) return DecorationSet.empty;
				return DecorationSet.create(state.doc, [
					Decoration.inline(s.range.from, s.range.to, { class: opts.decoration }),
				]);
			},
		},
	});
}

function findMention(state: EditorState) {
	let sel = state.selection;
	if (!sel.empty) return INACTIVE;

	let $pos = sel.$from;
	let text = $pos.parent.textBetween(0, $pos.parentOffset, "", "\uFFFC");
	let match = /(^|[\s([{\uFFFC])@([\w.-]*)$/.exec(text);
	if (!match) return INACTIVE;

	let query = match[2]!;
	let from = $pos.start() + $pos.parentOffset - match[0]!.length + match[1]!.length;
	let to = $pos.start() + $pos.parentOffset;
	return { active: true, range: { from, to }, query };
}

function findDocument(state: EditorState) {
	let sel = state.selection;
	if (!sel.empty) return INACTIVE;

	let $pos = sel.$from;
	if ($pos.parent.type === schema.nodes.code_block) return INACTIVE;
	let marks = state.storedMarks || $pos.marks();
	if (schema.marks.code.isInSet(marks) || schema.marks.link.isInSet(marks)) return INACTIVE;

	let text = $pos.parent.textBetween(0, $pos.parentOffset, "", "\uFFFC");
	let match = /(^|[\s([{\uFFFC])&([a-z0-9.-]*)$/i.exec(text);
	if (!match) return INACTIVE;

	let query = match[2]!;
	let from = $pos.start() + $pos.parentOffset - match[0]!.length + match[1]!.length;
	let to = $pos.start() + $pos.parentOffset;
	return { active: true, range: { from, to }, query };
}

/**
 * An `agent` entry's `id` is its chat; it becomes a mention only when picked from the list. `label`
 * is what its chip reads where it differs from the `name` the text carries.
 */
type Mention = { name: string; label?: string; avatar?: string; id?: string; agent?: AgentLineView };

/**
 * Tracks `@query` text behind the cursor and auto-converts on space.
 */
function suggestPlugin(source: { current: Mention[] | undefined }) {
	return createSuggestPlugin(suggestKey, findMention, {
		decoration: "mention-suggest",
		input: (view, from, _to, text, state) => {
			if (text !== " ") return false;
			if (!state.active || !state.range || !state.query) return false;

			let mentions = source.current;
			let match = mentions?.find(m => m.name.toLowerCase() === state.query.toLowerCase());
			if (mentions && !match || match?.agent) return false;

			let node = schema.nodes.mention.create({
				name: state.query,
				id: match?.id || null,
				avatar: match?.avatar || null,
			});
			let tr = view.state.tr
				.delete(state.range.from, from)
				.insert(state.range.from, [node, schema.text(" ")]);

			view.dispatch(tr);
			return true;
		},
	});
}

/** Tracks `&query` text behind the cursor and auto-converts the Plan's name on space. */
function documentPlugin(plan: { current: boolean }) {
	return createSuggestPlugin(documentKey, findDocument, {
		decoration: "document-suggest",
		input: (view, from, _to, text, state) => {
			if (text !== " ") return false;
			if (!state.active || !state.range || !state.query) return false;

			if (!plan.current || !isPlan(state.query)) return false;
			let tr = view.state.tr
				.delete(state.range.from, from)
				.insert(state.range.from, [schema.nodes.plan.create(), schema.text(" ")]);

			view.dispatch(tr);
			return true;
		},
	});
}

function findEmoji(state: EditorState) {
	let sel = state.selection;
	if (!sel.empty) return INACTIVE;

	let $pos = sel.$from;
	if ($pos.parent.type === schema.nodes.code_block) return INACTIVE;

	let text = $pos.parent.textBetween(0, $pos.parentOffset, "", "\uFFFC");
	let match = /:([\w+-]+)$/.exec(text);
	if (!match) return INACTIVE;

	let query = match[1]!;
	let from = $pos.start() + $pos.parentOffset - match[0]!.length;
	let to = $pos.start() + $pos.parentOffset;
	return { active: true, range: { from, to }, query };
}

type EmojiHit = {
	id: string;
	name: string;
	skins: { native?: string; src?: string }[];
};

/**
 * Tracks `:query` for emoji autocomplete, and auto-converts completed `:name:`
 * shortcodes typed without accepting the popup (covers native shortcodes like
 * `:t-rex:` and custom team emojis like `:Ace:`). Lookup is case-insensitive.
 */
function emojiPlugin() {
	return createSuggestPlugin(emojiKey, findEmoji, {
		decoration: "emoji-suggest",
		input: (view, _from, _to, text, state) => {
			if (text !== ":" || !state.active || !state.range || !state.query) return false;

			let query = state.query;
			let from = state.range.from;

			(async () => {
				let results = await SearchIndex.search(query, { maxResults: 8, caller: null });
				if (!results?.length) return;

				let q = query.toLowerCase();
				let match = (results as EmojiHit[]).find(
					e => e.id.toLowerCase() === q || e.name.toLowerCase() === q,
				);
				if (!match) return;

				let doc = view.state.doc;
				let to = from + query.length + 2;
				if (to > doc.content.size) return;
				if (doc.textBetween(from, to, "", "\uFFFC") !== `:${query}:`) return;

				let skin = match.skins[0]!;
				let node = skin.native
					? schema.text(skin.native)
					: skin.src
					? schema.nodes.emoji.create({ id: match.id, name: match.name, src: skin.src })
					: null;
				if (!node) return;

				view.dispatch(view.state.tr.replaceWith(from, to, node));
			})();

			return false;
		},
	});
}

const LISTS = [["@", suggestKey], ["&", documentKey], [":", emojiKey]] as const;

/** The text before the caret that may name a mention, the Plan or an emoji, if there is any. */
function typedAt(state: EditorState) {
	for (let [char, key] of LISTS) {
		let { range, query } = key.getState(state) ?? INACTIVE;
		if (range) return { char, range, query };
	}
}

/** Shows placeholder text when the editor is empty. */
function placeholderPlugin(ref: { current: string }) {
	return new Plugin({
		props: {
			decorations(state) {
				if (!ref.current) return DecorationSet.empty;
				let doc = state.doc;
				if (
					doc.childCount !== 1 || !doc.firstChild!.isTextblock || doc.firstChild!.content.size > 0
				) return DecorationSet.empty;
				return DecorationSet.create(doc, [
					Decoration.node(0, doc.firstChild!.nodeSize, {
						class: "is-empty",
						"data-placeholder": ref.current,
					}),
				]);
			},
		},
	});
}

export {
	documentPlugin,
	emojiPlugin,
	type Mention,
	placeholderPlugin,
	suggestPlugin,
	typedAt,
};
