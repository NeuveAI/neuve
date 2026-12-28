import {
	type ComponentPropsWithRef,
	type Ref,
	useCallback,
	useEffect,
	useEffectEvent,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import { Fragment, type Mark, type Node, Slice } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, chainCommands, exitCode, newlineInCode } from "prosemirror-commands";
import { inputRules, undoInputRule } from "prosemirror-inputrules";
import { createHighlightPlugin } from "prosemirror-highlight";
import { createParser } from "prosemirror-highlight/shiki";
import { SearchIndex } from "emoji-mart";
import type { TextEditorAdapter } from "@ui-sdk/react/trigger-menu";
import { useLocalAtom } from "../../hooks/use-local-atom";
import { initEmoji } from "../../lib/emoji";
import { getHighlighter } from "../../lib/highlighter";
import { cn, isUrl } from "../../lib/utils";

import { readSaved, schema } from "./schema";
import {
	backspaceCodeBlock,
	codeBlockRule,
	exitCodeBlock,
	markdownRules,
	setLink,
	splitList,
	toggleBold,
	toggleBullet,
	toggleCode,
	toggleCodeBlock,
	toggleItalic,
	toggleOrdered,
	toggleQuote,
	toggleStrike,
	toggleUnderline,
} from "./commands";
import {
	documentPlugin,
	emojiPlugin,
	type Mention,
	placeholderPlugin,
	suggestPlugin,
	typedAt,
} from "./plugins";
import { isPlan, isPlanBoundary, PLAN_NAME } from "./references";
import type { Suggestion } from "./suggestion-menu";
import { createTextEditor } from "./text-editor";
import "./rich-text.css";

function findMentions(mentions: Mention[] | undefined, query: string): Suggestion[] {
	let found = mentions?.filter(({ name }) => name.toLowerCase().includes(query.toLowerCase())) ?? [];
	return found.map(({ name, label, avatar, id, agent }) => ({
		key: id ?? name,
		label: name,
		agent,
		avatar,
		insert: {
			type: "mention",
			value: name,
			label: name,
			data: { name, id: id || null, avatar: avatar || null, label: label || null },
		},
	}));
}

function findPlan(query: string): Suggestion[] {
	return PLAN_NAME.includes(query.toLowerCase())
		? [{ key: PLAN_NAME, label: PLAN_NAME, insert: { type: "plan", value: PLAN_NAME, label: PLAN_NAME } }]
		: [];
}

async function searchEmoji(query: string): Promise<Suggestion[]> {
	let found: { id: string; name: string; skins: { native?: string; src?: string }[] }[] | null =
		await SearchIndex.search(query, { maxResults: 8, caller: null });
	return (found ?? []).map(({ id, name, skins }) => {
		let { native, src } = skins[0]!;
		return native
			? { key: id, label: `${native} ${name}`, insert: native }
			: { key: id, label: name, avatar: src, insert: { type: "emoji", value: id, label: name, data: { id, name, src } } };
	});
}

/** No mouse or trackpad: a phone, or a tablet without a keyboard case. */
function touchOnly() {
	return !matchMedia("(any-pointer: fine)").matches;
}

function getAnchor(view: EditorView, pos: number) {
	let box = view.coordsAtPos(pos);
	return {
		getBoundingClientRect: () =>
			new DOMRect(box.left, box.top, box.right - box.left, box.bottom - box.top),
	};
}

function getPaste(e: ClipboardEvent) {
	let uri = e.clipboardData?.getData("text/uri-list");
	if (uri) {
		let value = uri
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line && !line.startsWith("#"));
		if (value) return value;
	}

	let text = e.clipboardData?.getData("text/plain")?.trim();
	return text || "";
}

function inline(
	text: string,
	marks: readonly Mark[],
	mentions: Map<string, Mention>,
	plan = false,
) {
	let out: Node[] = [];
	let re = /(^|\s)@([\w.-]+)|(^|[\s([{])&([a-z0-9]+(?:-[a-z0-9]+)*\.md)|(^|[\s([{])(plan\.md)/gi;
	let last = 0;
	let match;

	function push(from: number, to: number) {
		if (to > from) out.push(schema.text(text.slice(from, to), marks));
	}

	while ((match = re.exec(text)) !== null) {
		if (match[4]) {
			if (schema.marks.link.isInSet(marks)) continue;
			let from = match.index + match[3]!.length;
			let to = from + match[4].length + 1;
			if (!plan || !isPlan(match[4]) || !isPlanBoundary(text.slice(to))) continue;
			push(last, from);
			out.push(schema.nodes.plan.create());
			last = to;
			continue;
		}

		if (match[6]) {
			if (!plan || schema.marks.link.isInSet(marks)) continue;
			let from = match.index + match[5]!.length;
			let to = from + match[6].length;
			if (!isPlanBoundary(text.slice(to))) continue;
			push(last, from);
			out.push(schema.nodes.plan.create());
			last = to;
			continue;
		}

		let name = match[2]!;
		let item = mentions.get(name.toLowerCase());
		if (!item) continue;

		let from = match.index + match[1]!.length;
		let to = from + name.length + 1;
		push(last, from);
		out.push(schema.nodes.mention.create({
			id: item.id ?? null,
			name: item.name,
			avatar: item.avatar ?? null,
		}));
		last = to;
	}

	if (!out.length) return null;
	push(last, text.length);
	return out;
}

function fragment(
	data: Fragment,
	mentions: Map<string, Mention>,
	plan = false,
) {
	let out: Node[] = [];
	let changed = false;

	data.forEach(node => {
		if (node.type === schema.nodes.code_block) {
			out.push(node);
			return;
		}

		if (node.isText) {
			let nodes = node.text && !schema.marks.code.isInSet(node.marks)
				? inline(node.text, node.marks, mentions, plan)
				: null;
			out.push(...(nodes || [node]));
			changed ||= !!nodes;
			return;
		}

		if (node.type === schema.nodes.mention && node.attrs.id) {
			out.push(schema.text(`@${node.attrs.name}`, node.marks));
			changed = true;
			return;
		}

		if (node.isLeaf) {
			out.push(node);
			return;
		}

		let next = fragment(node.content, mentions, plan);
		out.push(next === node.content ? node : node.copy(next));
		changed ||= next !== node.content;
	});

	return changed ? Fragment.fromArray(out) : data;
}

function pasted(
	slice: Slice,
	list?: Mention[],
	plan = false,
) {
	if (!list?.length && !plan) return slice;
	let mentions = new Map(list?.flatMap(item => item.agent ? [] : [[item.name.toLowerCase(), item]]) || []);
	let content = fragment(slice.content, mentions, plan);
	return content === slice.content ? slice : new Slice(content, slice.openStart, slice.openEnd);
}

type Props =
	& Omit<
		ComponentPropsWithRef<"div">,
		"defaultValue" | "onChange" | "onKeyDown" | "onSubmit" | "ref"
	>
	& {
		/** Ref to the ProseMirror EditorView for toolbar integration. */
		ref?: Ref<EditorView | null>;
		/** Called on every document change. */
		onChange?: (view: EditorView) => void;
		/** Called on every state update, including selection changes. */
		onUpdate?: (view: EditorView) => void;
		/** Called before internal key handling. Return true to consume the event. */
		onKeyDown?: (view: EditorView, event: KeyboardEvent) => boolean;
		/** Called on Enter (without Shift). Use for send. */
		onSubmit?: (view: EditorView) => void;
		/** Called when the editor wants the parent to edit a link. */
		onLink?: (anchor: { getBoundingClientRect: () => DOMRect }) => void;
		/** Users for @mention autocomplete. */
		mentions?: Mention[];
		/** Enables the reserved Plan reference in & autocomplete and pasted text. */
		plan?: boolean;
		/** Placeholder shown when the editor is empty. */
		placeholder?: string;
		/** Initial document content as ProseMirror Node JSON. */
		defaultValue?: Record<string, unknown>;
	};

/**
 * Rich text editor built on ProseMirror.
 *
 * Supports semantic rich text formatting plus mentions.
 */
function useEditor(
	{
		ref,
		onChange,
		onUpdate,
		onKeyDown,
		onSubmit,
		onLink,
		mentions,
		plan = false,
		placeholder,
		defaultValue,
		...props
	}: Props,
) {
	let label = typeof props["aria-label"] === "string" ? props["aria-label"] : undefined;
	let initial = useMemo(() => defaultValue, []);
	let mount = useRef<HTMLDivElement>(null);
	let mentionsRef = useRef(mentions);
	let view = useRef<EditorView | null>(null);
	let placeholderRef = useRef(placeholder || "");
	let planRef = useRef(plan);
	let editor = useRef<ReturnType<typeof createTextEditor> | null>(null);
	let [adapter, setAdapter] = useLocalAtom<TextEditorAdapter | undefined>(() => undefined);
	// Kept once nothing is offered, so a closing list keeps its rows while its exit plays.
	let [suggestions, setSuggestions] = useLocalAtom<Suggestion[]>(() => []);
	let [menu, setMenu] = useLocalAtom<typeof import("./suggestion-menu") | undefined>(() => undefined);
	let offered = useRef(false);
	useLayoutEffect(() => {
		mentionsRef.current = mentions;
		planRef.current = plan;
	}, [mentions, plan]);

	function offer(items: Suggestion[]) {
		offered.current = items.length > 0;
		if (!items.length) return;
		setSuggestions(items);
		// Loaded once there is something to list, so opening Ace does not wait for it.
		void import("./suggestion-menu").then(setMenu);
	}

	/** Settles what to list for the text now before the caret. An emoji search answers later, and keeps the rows of the search before it until then. */
	function suggest(state: EditorState, before?: EditorState) {
		let typed = typedAt(state);
		if (!typed) return offer([]);
		if (typed.char === "@") return offer(findMentions(mentions, typed.query));
		if (typed.char === "&") return offer(plan ? findPlan(typed.query) : []);
		let last = before && typedAt(before);
		if (last?.range.from !== typed.range.from || last.char !== ":") offer([]);
		void searchEmoji(typed.query).then((items) => {
			let now = view.current && typedAt(view.current.state);
			if (now?.char !== ":" || now.query !== typed.query || now.range.from !== typed.range.from) return;
			offer(items);
			if (!items.length) editor.current?.reread();
		});
	}

	let suggested = useEffectEvent(suggest);
	let change = useEffectEvent((view: EditorView) => onChange?.(view));
	let update = useEffectEvent((view: EditorView) => onUpdate?.(view));
	let paste = useEffectEvent((slice: Slice) => pasted(slice, mentions, plan));
	let keydown = useEffectEvent((v: EditorView, e: KeyboardEvent) => {
		if (onKeyDown?.(v, e)) return true;
		let composing = e.isComposing || v.composing;

		if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && exitCodeBlock(v.state, v.dispatch)) {
			e.preventDefault();
			return true;
		}

		if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
			e.preventDefault();
			onLink?.(getAnchor(v, v.state.selection.from));
			return true;
		}

		// A phone's Return key adds a line, as in other mobile chat apps; its Send button sends.
		if (
			onSubmit && e.key === "Enter" && !composing && !e.shiftKey && !e.metaKey && !e.ctrlKey
			&& !touchOnly()
		) {
			e.preventDefault();
			onSubmit(v);
			return true;
		}
		return false;
	});

	useLayoutEffect(() => {
		let el = mount.current;
		if (!el) return;

		initEmoji();

		let doc = initial ? readSaved(initial) : undefined;
		let parser: ReturnType<typeof createParser> | null = null;
		let ready = getHighlighter().then(h => {
			parser = createParser(h, { theme: "ace" });
		});
		let plugins = [
			emojiPlugin(),
			suggestPlugin(mentionsRef),
			documentPlugin(planRef),
			createHighlightPlugin({
				parser: (args) => parser ? parser(args) : ready,
				languageExtractor: (node) => node.attrs.params || undefined,
			}),
			inputRules({ rules: [codeBlockRule(), ...markdownRules()] }),
			keymap({
				"Mod-b": toggleBold,
				"Mod-i": toggleItalic,
				"Mod-u": toggleUnderline,
				"Mod-e": toggleCode,
				"Mod-Shift-s": toggleStrike,
				"Mod-Alt-7": toggleOrdered(),
				"Mod-Alt-8": toggleBullet(),
				"Mod-Shift-.": toggleQuote,
				"Mod-Alt-`": toggleCodeBlock,
				"Mod-Enter": exitCodeBlock,
				"Enter": splitList,
				"Shift-Enter": chainCommands(newlineInCode, exitCode, splitList, (state, dispatch) => {
					if (dispatch) {
						let br = state.schema.nodes.hard_break;
						dispatch(state.tr.replaceSelectionWith(br.create()).scrollIntoView());
					}
					return true;
				}),
				// Backspace right after a rule fires restores what was typed, for anyone who wanted it literal.
				"Backspace": chainCommands(undoInputRule, backspaceCodeBlock),
				"Mod-z": undo,
				"Mod-Shift-z": redo,
				"Mod-y": redo,
			}),
			keymap(baseKeymap),
			history(),
			placeholderPlugin(placeholderRef),
		];

		let v = new EditorView(el, {
			state: EditorState.create({ schema, doc, plugins }),
			dispatchTransaction(tr) {
				let before = v.state;
				v.updateState(before.apply(tr));
				suggested(v.state, before);
				lists.changed(before);
				if (tr.docChanged) change(v);
				update(v);
			},
			handleClick(_view, _pos, e) {
				let target = e.target;
				if (!(target instanceof Element)) return false;
				let link = target.closest("a[href]");
				if (!(link instanceof HTMLAnchorElement)) return false;
				if (!(e.metaKey || e.ctrlKey)) return false;
				e.preventDefault();
				window.open(link.href, "_blank", "noopener,noreferrer");
				return true;
			},
			handleKeyDown: (view, event) => keydown(view, event),
			handleDOMEvents: {
				// The menu closes as the person leaves the window, and they find it again as they come back.
				focus: () => lists.reread(),
				paste(v, e) {
					// Copied text can carry a picture of itself or its file. The text wins, so the message box never sees them.
					if (e.clipboardData?.types.includes("text/plain")) e.stopPropagation();
					// WebKit would insert a pasted image outside the schema.
					else if (e.clipboardData?.files.length) {
						e.preventDefault();
						return true;
					}
					let text = getPaste(e);
					if (!text || !isUrl(text)) return false;
					if (v.state.selection.$from.parent.type === schema.nodes.code_block) return false;
					e.preventDefault();
					return setLink(text)(v.state, v.dispatch);
				},
			},
			clipboardTextParser(text, $context) {
				let content: Node[] = [];
				let marks = $context.marks();
				// Plain-text line breaks must not become paragraph separators.
				for (let [index, line] of text.split(/\r\n?|\n/).entries()) {
					if (index) content.push(schema.nodes.hard_break.create(null, null, marks));
					if (line) content.push(schema.text(line, marks));
				}
				return new Slice(Fragment.fromArray(content), 0, 0);
			},
			transformPasted(slice) {
				return paste(slice);
			},
		});

		let lists = createTextEditor(v, () => offered.current);
		view.current = v;
		editor.current = lists;
		setAdapter(lists.adapter);
		update(v);

		return () => {
			view.current = null;
			editor.current = null;
			v.destroy();
		};
	}, [initial]);

	useImperativeHandle<EditorView | null, EditorView | null>(ref, () => view.current);
	useEffect(() => {
		view.current?.setProps({
			attributes: { role: "textbox", "aria-multiline": "true", ...(label ? { "aria-label": label } : {}) },
		});
	}, [label]);

	useEffect(() => {
		placeholderRef.current = placeholder || "";
		let v = view.current;
		if (v) v.dispatch(v.state.tr);
	}, [placeholder]);

	useEffect(() => {
		let v = view.current;
		if (v) v.dispatch(v.state.tr);
	}, [plan]);

	let reread = useCallback(() => editor.current?.reread(), []);

	return { mount, adapter, menu, suggestions, reread };
}

function RichText({ className, ...props }: Props) {
	let { mount, adapter, menu, suggestions, reread } = useEditor(props);
	let {
		ref,
		onChange,
		onUpdate,
		onKeyDown,
		onSubmit,
		onLink,
		mentions,
		plan,
		placeholder,
		defaultValue,
		...attributes
	} = props;

	return (
		<div
			ref={mount}
			className={cn("rich-text content", className)}
			{...attributes}
		>
			{menu && adapter && <menu.SuggestionMenu editor={adapter} suggestions={suggestions} onChange={reread} />}
		</div>
	);
}

export { type Mention, RichText };
