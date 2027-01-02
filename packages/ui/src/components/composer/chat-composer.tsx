import { pick } from "../../lib/emoji";
import {
	type ComponentProps,
	type ComponentType,
	type CSSProperties,
	type ReactNode,
	type Ref,
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import { createFileInputController } from "@ui-sdk/react/file-input";
import { Toolbar, ToolbarButton, ToolbarGroup } from "@ui-sdk/react/toolbar";
import { AnimatePresence, m as motion } from "motion/react";
import type { MarkType, Node as ProseMirrorNode, NodeType } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { toast } from "@ui-sdk/react/toast";

import { canDictate, useDictation } from "../../hooks/use-dictation";
import { useDraft, words } from "../../hooks/use-draft";
import { useHistory } from "../../hooks/use-history";
import { useLocalAtom } from "../../hooks/use-local-atom";
import { useMic } from "../../hooks/use-mic";
import { lookupCustomEmoji } from "../../lib/emoji";
import { touchScreen } from "../../lib/control-height";
import { parse } from "../../lib/markdown";
import { leaving } from "../../lib/leaving";
import { pressOnce } from "../../lib/press-once";
import { cn, isUrl } from "../../lib/utils";
import { Button } from "../../ui/button";
import { CHEVRON, ChoiceItem, ChoiceMenu } from "../../ui/dropdown-menu";
import { type Emoji, EmojiPicker } from "../../ui/emoji-picker";
import { Field, FieldLabel } from "../../ui/field";
import { Input } from "../../ui/input";
import { Popover, PopoverContent, PopoverTitle } from "../../ui/popover";
import { Spinner } from "../../ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { Waveform } from "../../ui/waveform";

import { type Attachment, AttachmentList } from "./attachment-list";
import { Composer } from "./composer";
import { submitState } from "./submit-state";
import { ComposerToolbar, type ComposerToolbarEvent } from "./composer-toolbar";
import { type Cause, held, modeChange } from "./mode-marker";
import { canSendMessage } from "./send";
import { mentionTokens } from "./mention-tokens";
import { type Effort, type Model, ModelPicker } from "./model-picker";
import { useAttachments } from "./use-attachments";
import {
	clearLink,
	getLinkInfo,
	setLink as setLinkCmd,
	toggleBold,
	toggleBullet,
	toggleCode,
	toggleCodeBlock,
	toggleItalic,
	toggleOrdered,
	toggleQuote,
	toggleStrike,
	toggleUnderline,
} from "../rich-text/commands";
import {
	type Mention,
	RichText,
} from "../rich-text/rich-text";
import { schema } from "../rich-text/schema";
import {
	IconArrowUpMicro,
	IconCheckMicro,
	IconChevronDownMicro,
	IconListTodoMicro,
	IconMessageMicro,
	IconMicMicro,
	IconSparkleMicro,
	IconStop,
	IconTextMicro,
	IconXMicro,
} from "../../icons";

/** A selectable mode (e.g. Chat, Ace, Plan). */
type Mode = {
	id: string;
	/** What the box calls it. A mode that is alone needs none, and then isn't named there. */
	name?: string;
	placeholder: string;
	/** Optional icon shown in the mode picker. */
	icon?: ComponentType<{ className?: string }>;
	/** The icon's tone, as an agent's in the agent picker. */
	color?: string;
	/** If set, auto-inserts the named mention when this mode is active. */
	mention?: string;
	/** Earlier mention names recognized as the same mode, without advertising them. */
	mentionAliases?: readonly string[];
};

/** A selectable agent or execution mode. */
type Agent = {
	id: string;
	name: string;
	description?: string;
	color?: string;
	icon?: ComponentType<{ className?: string }>;
};

function glyph(mode?: Mode): ComponentType<{ className?: string; style?: CSSProperties }> {
	if (mode?.icon) return mode.icon;
	switch (mode?.id) {
		case "ace":
			return IconSparkleMicro;
		case "plan":
			return IconListTodoMicro;
		default:
			return IconMessageMicro;
	}
}

/** Payload passed to `onSend`. */
type SendPayload = {
	doc: ProseMirrorNode;
	text: string;
	attachments: Attachment[];
	mode: string;
	model?: string;
	agent?: string;
};

/** Imperative handle exposed via `ref`. */
type ChatComposerHandle = {
	focus: () => void;
	/** Give the text the keyboard that nothing on the page has, without opening a phone's. */
	regain: () => void;
	/** Read the current document without changing the editor or its saved draft. */
	get: () => ProseMirrorNode | undefined;
	/**
	 * Forget a sent document once it is accepted, wherever its draft is still shown or saved. Keep the
	 * handle that sent it: it still works after its composer closes or moves to another scope.
	 */
	accepted: (doc: ProseMirrorNode) => void;
	set: (text: string) => void;
	insert: (text: string) => void;
};

type Props = {
	/** Storage scope for drafts and recalled messages. Defaults to the current pathname. */
	scope?: string;
	mentions?: Mention[];
	/** Enables the reserved Plan reference in & autocomplete. */
	plan?: boolean;
	/** Available modes. Defaults to a single "chat" mode. */
	modes?: Mode[];
	/** Available models. Omit to hide the model picker. */
	models?: Model[];
	/** Available agents and execution modes. Omit to hide the agent picker. */
	agents?: Agent[];
	/** Overrides the active mode's placeholder. */
	placeholder?: string;
	/** Enables dictation where the runtime can transcribe speech. Defaults to false. */
	mic?: boolean;
	mode?: string;
	/** `chosen` when the person picked the mode in the mode menu, not a draft or a key. */
	onModeChange?: (mode: string, chosen?: boolean) => void;
	model?: string;
	onModelChange?: (model: string) => void;
	agent?: string;
	onAgentChange?: (agent: string) => void;
	/** Reasoning efforts for the selected model. Omit to hide the effort picker. */
	efforts?: Effort[];
	effort?: string;
	onEffortChange?: (effort: string) => void;
	attachments?: Attachment[];
	onAttachmentsChange?: (next: Attachment[]) => void;
	onTypingChange?: (value: boolean) => void;
	onTextChange?: (text: string) => void;
	/** Whether an agent response is in progress. */
	busy?: boolean;
	/** Whether the submit control should show a loading state. */
	submitBusy?: boolean;
	/** The loading submit control's label, naming what submission waits on. */
	submitLabel?: string;
	/** Whether the Stop control should be shown. Defaults to `busy`. */
	canStop?: boolean;
	/** Whether attachments can be added. Defaults to `true`. */
	canAttach?: boolean;
	/** Whether the current draft is editing an existing message. */
	editing?: boolean;
	/** Whether submitting is currently allowed. Defaults to true. */
	canSend?: boolean;
	/** Whether the composer clears immediately after submit. Defaults to true. */
	clearOnSend?: boolean;
	/** Called when the user stops the active agent response. */
	onStop?: () => void;
	/** Called when the user cancels message editing. */
	onCancelEdit?: () => void;
	/** Whether nothing can be sent from here, as in an archived channel: it shows no one a message would go to and takes no dictation. */
	off?: boolean;
	/** Whether the formatting toolbar starts open. Defaults to true. */
	tools?: boolean;
	/** Draws a line only before the last group of formatting tools. */
	joinedTools?: boolean;
	/** Called when the user submits. */
	onSend: (payload: SendPayload) => void;
	/** Shown just before the submit control, e.g. a context meter. */
	accessory?: ReactNode;
	className?: string;
	ref?: Ref<ChatComposerHandle>;
};

type Active = {
	bold: boolean;
	italic: boolean;
	underline: boolean;
	strike: boolean;
	link: boolean;
	ordered: boolean;
	bullet: boolean;
	quote: boolean;
	code: boolean;
	pre: boolean;
};

type LinkState = {
	open: boolean;
	name: string;
	href: string;
	anchor: HTMLElement | { getBoundingClientRect: () => DOMRect } | null;
};

type EmojiState = {
	open: boolean;
	anchor: HTMLElement | { getBoundingClientRect: () => DOMRect } | null;
};

type Command = (
	state: EditorView["state"],
	dispatch?: (tr: EditorView["state"]["tr"]) => void,
) => boolean;

const DEFAULT_MODES: Mode[] = [
	{ id: "chat", name: "Chat", placeholder: "Chat with your team, @ to mention" },
];


const EMPTY_ACTIVE: Active = {
	bold: false,
	italic: false,
	underline: false,
	strike: false,
	link: false,
	ordered: false,
	bullet: false,
	quote: false,
	code: false,
	pre: false,
};

const EMPTY_LINK: LinkState = { open: false, name: "", href: "", anchor: null };
const EMPTY_EMOJI: EmojiState = { open: false, anchor: null };
const IDLE = 5000;
const ESCAPE_WINDOW = 350;

const ACTIONS = {
	bold: toggleBold,
	italic: toggleItalic,
	underline: toggleUnderline,
	strike: toggleStrike,
	ordered: toggleOrdered(),
	bullet: toggleBullet(),
	quote: toggleQuote,
	code: toggleCode,
	pre: toggleCodeBlock,
} satisfies Record<Exclude<ComposerToolbarEvent["action"], "attach" | "emoji" | "link">, Command>;

function hasMark(view: EditorView, type: MarkType) {
	let { state } = view;
	let { from, to, empty } = state.selection;
	if (empty) return !!type.isInSet(state.storedMarks || state.selection.$from.marks());
	return state.doc.rangeHasMark(from, to, type);
}

function hasNode(view: EditorView, type: NodeType) {
	let { $from } = view.state.selection;
	for (let d = $from.depth; d > 0; d--) {
		if ($from.node(d).type === type) return true;
	}
	return false;
}

function getActive(view: EditorView): Active {
	return {
		bold: hasMark(view, schema.marks.strong),
		italic: hasMark(view, schema.marks.em),
		underline: hasMark(view, schema.marks.underline),
		strike: hasMark(view, schema.marks.strike),
		link: hasMark(view, schema.marks.link),
		ordered: hasNode(view, schema.nodes.ordered_list),
		bullet: hasNode(view, schema.nodes.bullet_list),
		quote: hasNode(view, schema.nodes.blockquote),
		code: hasMark(view, schema.marks.code),
		pre: view.state.selection.$from.parent.type === schema.nodes.code_block,
	};
}

function hasMention(view: EditorView, name: string, aliases: readonly string[] = []) {
	let found = false;
	view.state.doc.descendants(node => {
		if (found) return false;
		if (isMention(node, name, aliases)) found = true;
		if (aliases.length && node.isText && mentionTokens(node.text || "", [name, ...aliases]).length) {
			found = true;
		}
	});
	return found;
}

function isMention(node: ProseMirrorNode, name: string, aliases: readonly string[] = []) {
	return node.type === schema.nodes.mention
		&& typeof node.attrs.name === "string"
		&& [name, ...aliases].some(value => node.attrs.name.toLowerCase() === value.toLowerCase());
}

function demoteMentions(view: EditorView, name: string, aliases: readonly string[] = []) {
	let { tr } = view.state;
	let changed = false;
	view.state.doc.descendants((node, pos) => {
		if (aliases.length && node.isText) {
			let text = node.text || "";
			for (let token of mentionTokens(text, [name, ...aliases])) {
				let leading = pos === 1 && !text.slice(0, token.from).trim();
				let end = leading ? token.to + (text[token.to] === " " ? 1 : 0) : token.from + 1;
				tr.delete(tr.mapping.map(pos + token.from), tr.mapping.map(pos + end));
				changed = true;
			}
			return;
		}
		if (!isMention(node, name, aliases)) return;
		let from = tr.mapping.map(pos);
		changed = true;
		let end = from + node.nodeSize;
		// The leading mention is the mode's marker, not the person's words; leaving the mode drops it.
		if (pos === 1) tr.delete(from, tr.doc.textBetween(end, end + 1) === " " ? end + 1 : end);
		else tr.replaceWith(from, end, schema.text(node.attrs.name));
	});
	if (changed) view.dispatch(tr);
	return changed;
}

function demoteLeadingMention(view: EditorView, name: string, aliases: readonly string[] = []) {
	let block = view.state.doc.firstChild;
	if (!block?.isTextblock) return false;

	let start = 1;
	let names = [name, ...aliases];
	let offset = 0;

	for (let i = 0; i < block.childCount; i++) {
		let node = block.child(i);
		let pos = start + offset;
		if (node.isText) {
			let value = node.text || "";
			let i = value.length - value.trimStart().length;
			if (i === value.length) {
				offset += node.nodeSize;
				continue;
			}
			let match = names.find(name => {
				let text = `@${name}`;
				let after = value[i + text.length];
				return value.slice(i, i + text.length).toLowerCase() === text.toLowerCase()
					&& (!after || /\s/.test(after));
			});
			if (!match) break;
			view.dispatch(view.state.tr.delete(pos + i, pos + i + 1));
			return true;
		}
		if (isMention(node, name, aliases)) {
			view.dispatch(
				view.state.tr.replaceWith(pos, pos + node.nodeSize, schema.text(node.attrs.name)),
			);
			return true;
		}
		break;
	}

	return false;
}

function promoteMention(view: EditorView, entry: Mention, aliases: readonly string[] = []) {
	let block = view.state.doc.firstChild;
	if (!block?.isTextblock) return false;

	let start = 1;
	let names = [entry.name, ...aliases];
	let offset = 0;

	for (let i = 0; i < block.childCount; i++) {
		let node = block.child(i);
		let pos = start + offset;
		if (!node.isText) break;

		let value = node.text || "";
		let j = value.length - value.trimStart().length;
		if (j === value.length) {
			offset += node.nodeSize;
			continue;
		}
		let match = names.flatMap(name => [name, `@${name}`]).find(name => {
			let after = value[j + name.length];
			return value.slice(j, j + name.length).toLowerCase() === name.toLowerCase()
				&& (!after || /\s/.test(after));
		});
		if (!match) break;
		let size = match.length;

		let mention = schema.nodes.mention.create({
			id: entry.id ?? null,
			name: entry.name,
			avatar: entry.avatar ?? null,
		});
		view.dispatch(view.state.tr.replaceWith(pos + j, pos + j + size, mention));
		return true;
	}

	return false;
}

function insertModeMention(view: EditorView, entry: Mention) {
	let tr = view.state.tr.insert(1, [modeMention(entry), schema.text(" ")]);
	view.dispatch(tr.setSelection(view.state.selection.map(tr.doc, tr.mapping)));
}

function modeMention(entry: Mention) {
	return schema.nodes.mention.create({
		id: entry.id ?? null,
		name: entry.name,
		avatar: entry.avatar ?? null,
	});
}

function presentation({
	modes,
	curMode,
	editing,
	canAttach,
	curAttach,
	value,
	canSend,
	canStop,
	busy,
	onStop,
	models,
	agents,
	curAgent,
	mic,
	empty,
}: {
	modes: Mode[];
	curMode: string;
	editing: boolean;
	canAttach: boolean;
	curAttach: Attachment[];
	value: string;
	canSend: boolean;
	canStop?: boolean;
	busy: boolean;
	onStop?: () => void;
	models?: Model[];
	agents?: Agent[];
	curAgent?: string;
	mic: boolean;
	empty: boolean;
}) {
	let item = modes.find(m => m.id === curMode);
	let attachable = canAttach && !editing;
	let current = editing ? modes[0] ?? item : item;
	let id = current?.id ?? curMode;
	let ace = id === "ace";
	let planning = id === "plan";
	let sendable = canSendMessage({ text: value, attachments: curAttach, enabled: canSend });
	let stop = (canStop ?? busy) && !!onStop;
	let showModel = !editing && (ace || planning) && !!models?.length;
	let showAgent = !editing && ace && !!agents?.length;
	let selectedAgent = agents?.find(item => item.id === curAgent) ?? agents?.[0];
	let AgentIcon = selectedAgent?.icon
		?? (selectedAgent?.id === "plan" ? IconListTodoMicro : IconSparkleMicro);
	// The submit button doubles as the mic only while there is nothing to send; otherwise the
	// options toolbar carries the mic so dictation can still extend a draft.
	let voice = mic && !busy && empty && !curAttach.length;

	return {
		attachable,
		current,
		ace,
		planning,
		sendable,
		stop,
		showModel,
		showAgent,
		selectedAgent,
		AgentIcon,
		voice,
	};
}

/** Opinionated chat composer: rich text, attachments, mentions,
 * modes, models, and an optional microphone. */
function useComposer({
	scope,
	mentions,
	plan = false,
	modes = DEFAULT_MODES,
	models,
	agents,
	placeholder,
	mic: dictation = false,
	mode,
	onModeChange,
	model,
	onModelChange,
	agent,
	onAgentChange,
	efforts,
	effort,
	onEffortChange,
	attachments,
	onAttachmentsChange,
	onTypingChange,
	onTextChange,
	busy = false,
	submitBusy = false,
	submitLabel,
	canStop,
	canAttach = true,
	editing = false,
	canSend = true,
	clearOnSend = true,
	onStop,
	onCancelEdit,
	off = false,
	tools = true,
	onSend,
	accessory,
	className,
	ref,
}: Props) {
	let [modeState, setModeState] = useLocalAtom(() => mode ?? modes[0]!.id);
	let [modelState, setModelState] = useLocalAtom(() => model ?? models?.[0]?.id);
	let [agentState, setAgentState] = useLocalAtom(() => agent ?? agents?.[0]?.id);
	let {
		current: curAttach,
		ref: attachRef,
		add: addFiles,
		remove: removeAttach,
		reset: resetAttach,
	} = useAttachments(
		attachments,
		onAttachmentsChange,
	);

	let curMode = mode ?? (modes.some(item => item.id === modeState) ? modeState : modes[0]!.id);
	let curModel = model
		?? (models?.some(item => item.id === modelState) ? modelState : models?.[0]?.id);
	let curAgent = agent
		?? (agents?.some(item => item.id === agentState) ? agentState : agents?.[0]?.id);

	let [empty, setEmpty] = useLocalAtom(() => true);
	let [value, setValue] = useLocalAtom(() => "");
	let [recording, setRecording] = useLocalAtom(() => false);
	let [toolbar, setToolbar] = useLocalAtom(() => tools);
	let [active, setActive] = useLocalAtom(() => EMPTY_ACTIVE);
	let [link, setLinkState] = useLocalAtom<LinkState>(() => EMPTY_LINK);
	let [emoji, setEmoji] = useLocalAtom<EmojiState>(() => EMPTY_EMOJI);

	let draft = useDraft(scope, (sent) => {
		let v = view.current;
		// An edit closes when accepted, and the next edit may already show the same words.
		if (v && !latest.current.editing && words(v.state.doc).eq(sent)) wipe();
	});
	// The saved draft is the scope's and the mode the chat's, so a restored draft moves no mode.
	let restoring = useRef(!!draft.defaultValue);
	let history = useHistory(scope);
	let mic = dictation && canDictate && !off;
	let analyser = useMic(mic && recording);
	let dictated = useRef({ from: 0, size: 0, before: "", after: "" });
	useDictation(mic && recording, (text) => {
		let v = view.current!;
		let { from, size, before, after } = dictated.current;
		let words = before + text + after;
		v.dispatch(v.state.tr.insertText(words, from, from + size));
		dictated.current.size = words.length;
	}, (reason) => {
		setRecording(false);
		if (reason) toast("Voice input stopped", { description: reason });
	});

	let view = useRef<EditorView | null>(null);
	let picker = useMemo(createFileInputController, []);
	let selection = useRef<{ from: number; to: number } | null>(null);
	let submit = useRef<HTMLButtonElement>(null);

	let inputs = {
		modes,
		mentions,
		plan,
		onModeChange,
		onModelChange,
		onAgentChange,
		onAttachmentsChange,
		onTypingChange,
		onTextChange,
		onCancelEdit,
		onSend,
		mode,
		model,
		agent,
		attachments,
		editing,
		off,
	};
	let latest = useRef(inputs);

	let modeRef = useRef(curMode);
	let modelRef = useRef(curModel);
	let agentRef = useRef(curAgent);
	// Handlers stage ref updates before React commits. Reconcile even when controlled props stay equal.
	useLayoutEffect(() => {
		latest.current = inputs;
		modeRef.current = curMode;
		modelRef.current = curModel;
		agentRef.current = curAgent;
	});
	let typing = useRef(false);
	let esc = useRef(0);
	let timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	function type(value: boolean, force = false) {
		if (timer.current) {
			clearTimeout(timer.current);
			timer.current = undefined;
		}
		let changed = typing.current !== value;
		if (changed) {
			typing.current = value;
		}
		if (changed || force) {
			latest.current.onTypingChange?.(value);
		}
		if (value) timer.current = setTimeout(() => type(false), IDLE);
	}

	useEffect(() => {
		return () => {
			type(false);
			if (timer.current) clearTimeout(timer.current);
		};
	}, []);

	/** Applies what a cause reports, through the one rule; says whether anything was reported. */
	function updateMode(cause: Cause<Mode>, from?: string) {
		let change = modeChange(latest.current.modes, modeRef.current, cause, from);
		if (!change) return false;
		modeRef.current = change.mode;
		if (latest.current.mode === undefined) setModeState(change.mode);
		latest.current.onModeChange?.(change.mode, change.chosen);
		return true;
	}

	function updateModel(next: string) {
		if (next === modelRef.current) return;
		modelRef.current = next;
		if (latest.current.model === undefined) setModelState(next);
		latest.current.onModelChange?.(next);
	}

	function updateAgent(next: string) {
		if (next === agentRef.current) return;
		agentRef.current = next;
		if (latest.current.agent === undefined) setAgentState(next);
		latest.current.onAgentChange?.(next);
	}

	/** Empties the editor down to its mode's marker. */
	function wipe() {
		let v = view.current;
		if (!v) return;
		let mode = latest.current.modes.find(m => m.id === modeRef.current);
		let entry = mode?.mention
			? latest.current.mentions?.find(m => m.name === mode.mention)
			: undefined;
		let doc = parse();
		let tr = v.state.tr.replaceWith(0, v.state.doc.content.size, doc.content);
		if (!latest.current.editing && entry) {
			tr = tr.insert(1, [modeMention(entry), schema.text(" ")]);
			tr = tr.setSelection(TextSelection.atEnd(tr.doc));
		}
		v.dispatch(tr);
		type(false);
	}

	function clear() {
		wipe();
		draft.clear();
	}

	function cancel() {
		clear();
		latest.current.onCancelEdit?.();
		view.current?.focus();
	}

	useImperativeHandle(ref, () => ({
		focus: () => view.current?.focus(),
		regain,
		get: () => view.current?.state.doc,
		accepted: draft.accepted,
		set: (text: string) => {
			let v = view.current;
			if (!v) return;
			let doc = parse(
				text,
				latest.current.mentions,
				latest.current.plan,
			);
			let tr = v.state.tr.replaceWith(0, v.state.doc.content.size, doc.content);
			v.dispatch(tr.setSelection(TextSelection.atEnd(tr.doc)));
			v.focus();
		},
		insert: (text: string) => {
			let v = view.current;
			if (!v) return;
			v.dispatch(v.state.tr.insertText(text));
			v.focus();
		},
	}));

	/** Drops the markers of every mode but `mode`: a leading one goes, a later one becomes plain text. */
	function unmark(v: EditorView, mode?: string) {
		draft.mark(v, () => {
			for (let m of latest.current.modes) {
				if (m.id === mode || !m.mention) continue;
				demoteMentions(v, m.mention, m.mentionAliases);
			}
		});
	}

	// Until the person places the caret in a restored draft, what is added goes after its words.
	useEffect(() => {
		let v = view.current;
		if (v && draft.defaultValue) v.dispatch(v.state.tr.setSelection(TextSelection.atEnd(v.state.doc)));
	}, []);

	// Sync mention-modes: keep the doc in sync with the active mode.
	let synced = useRef<string | undefined>(undefined);
	useEffect(() => {
		let v = view.current;
		if (!v || !mentions?.length) return;
		if (latest.current.editing) return;

		// A held mode sheds markers when it is entered, so a mention typed in it later stays put.
		let entered = synced.current !== curMode;
		synced.current = curMode;
		if (entered || off || !held(curMode)) unmark(v, off ? undefined : curMode);
		mark(v, curMode);
	}, [curMode, mentions, modes, off]);

	// A model first listed after the words were typed is the one shown for them.
	useEffect(() => {
		if (view.current && curModel) draft.bind(view.current.state.doc, curModel);
	}, [curModel]);

	/** Gives the draft the mode's own marker when it lacks one. */
	function mark(v: EditorView, mode: string) {
		if (latest.current.off) return;
		let target = latest.current.modes.find(m => m.id === mode);
		if (!target?.mention) return;
		let entry = latest.current.mentions?.find(x => x.name === target.mention);
		if (!entry || hasMention(v, entry.name, target.mentionAliases)) return;
		draft.mark(v, () => {
			if (!promoteMention(v, entry, target.mentionAliases)) insertModeMention(v, entry);
		});
	}

	function run(cmd: Command) {
		let v = view.current;
		if (!v) return;
		cmd(v.state, v.dispatch);
		v.focus();
	}

	function closeLink() {
		selection.current = null;
		setLinkState((prev) => ({ ...prev, open: false }));
	}

	function closeEmoji() {
		setEmoji(EMPTY_EMOJI);
	}

	/** Gives the keyboard to the text with its caret where it was, which focusing the element alone can lose. */
	function focusText() {
		view.current?.focus();
		return view.current?.dom;
	}

	function regain() {
		if (document.activeElement === document.body && !touchScreen()?.matches) focusText();
	}

	/** Readies the text for a popup, which gives the keyboard back to what had it: the text, unless a key pressed the button. */
	function lend(anchor: HTMLElement | { getBoundingClientRect: () => DOMRect }) {
		if (document.activeElement !== anchor) focusText();
	}

	function openEmoji(anchor: HTMLElement | { getBoundingClientRect: () => DOMRect }) {
		closeLink();
		lend(anchor);
		setEmoji(emoji.open && emoji.anchor === anchor ? EMPTY_EMOJI : { open: true, anchor });
	}

	function insertEmoji(item: Emoji) {
		let v = view.current;
		if (v) {
			let { from } = v.state.selection;
			let custom = item.native ? undefined : lookupCustomEmoji(item.id);
			let tr = custom
				? v.state.tr.insert(
					from,
					schema.nodes.emoji.create({ id: item.id, name: custom.alt, src: custom.src }),
				)
				: v.state.tr.insertText(pick(item), from);
			v.dispatch(tr);
			v.focus();
		}
		closeEmoji();
	}

	function openLink(anchor: HTMLElement | { getBoundingClientRect: () => DOMRect }) {
		closeEmoji();
		let v = view.current;
		if (!v) return;
		lend(anchor);
		let current = getLinkInfo(v.state);
		let { from, to, empty } = v.state.selection;
		let text = empty ? "" : v.state.doc.textBetween(from, to, " ");
		let name = "";
		let href = "";

		if (current) {
			name = current.text;
			href = current.href;
		} else if (text) {
			if (isUrl(text)) href = text;
			else name = text;
		}

		// The panel opens over the words the link is on.
		let [start, end] = [v.coordsAtPos(current?.from ?? from), v.coordsAtPos(current?.to ?? to, -1)];
		let words = new DOMRect(start.left, start.top, start.top === end.top ? end.right - start.left : 0, end.bottom - start.top);
		setLinkState({ open: true, name, href, anchor: { getBoundingClientRect: () => words } });
		selection.current = { from, to };
	}

	function restore() {
		let v = view.current;
		let range = selection.current;
		if (!v || !range) return null;
		v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, range.from, range.to)));
		return v;
	}

	function saveLink() {
		let v = restore();
		if (!v) return closeLink();
		if (!link.href.trim()) clearLink(v.state, v.dispatch);
		else setLinkCmd(link.href, link.name)(v.state, v.dispatch);
		closeLink();
		v.focus();
	}

	function removeLink() {
		let v = restore();
		if (!v) return closeLink();
		clearLink(v.state, v.dispatch);
		closeLink();
		v.focus();
	}

	function record() {
		// Browsers expose the microphone only to secure pages, such as a host's tailnet HTTPS address.
		if (!window.isSecureContext) {
			toast("Voice input needs HTTPS", {
				description:
					"Browsers keep the microphone off over HTTP. Open Neuve at this host's https:// address to dictate.",
			});
			return;
		}
		let { doc, selection: { from, to } } = view.current!.state;
		// Like system dictation: replace the selection, and keep spaces between the words already
		// there and the dictated ones.
		let before = /\S/.test(doc.textBetween(Math.max(0, from - 1), from)) ? " " : "";
		let after = /\w/.test(doc.textBetween(to, Math.min(doc.content.size, to + 1))) ? " " : "";
		dictated.current = { from, size: to - from, before, after };
		setRecording(true);
	}

	function send() {
		let v = view.current;
		if (!v) return;
		setRecording(false);
		let text = v.state.doc.textContent;
		let sentMode = modeRef.current;
		let attachments = attachRef.current;
		if (!canSendMessage({ text, attachments, enabled: canSend })) return;
		type(false);
		latest.current.onSend({
			doc: v.state.doc,
			text,
			attachments,
			mode: sentMode,
			model: modelRef.current,
			agent: agentRef.current,
		});
		history.push(v, sentMode);
		if (clearOnSend) {
			clear();
			resetAttach();
		}
		v.focus();
	}

	function action(event: ComposerToolbarEvent) {
		if (event.action === "attach") {
			picker.open();
			return;
		}
		if (event.action === "emoji") return openEmoji(event.trigger);
		if (event.action === "link") return openLink(event.trigger);
		run(ACTIONS[event.action]);
	}

	function change(v: EditorView) {
		draft.save(v, modelRef.current);
		history.reset();
		let value = Boolean(v.state.doc.textContent);
		type(value, value);
	}

	function keydown(v: EditorView, e: KeyboardEvent) {
		let ms = latest.current.modes;
		if (!ms.length) return false;
		if (e.key === "Escape" && latest.current.editing) {
			esc.current = 0;
			e.preventDefault();
			cancel();
			return true;
		}
		if (e.key === "Escape") {
			if (e.repeat) return true;
			let now = e.timeStamp;
			let last = esc.current;
			let double = last > 0 && now - last <= ESCAPE_WINDOW;
			let cur = ms.find(m => m.id === modeRef.current);
			if (updateMode({ kind: "escape", double })) {
				esc.current = 0;
				e.preventDefault();
				let { mention, mentionAliases } = cur ?? {};
				if (mention) {
					draft.mark(v, () => {
						if (!demoteMentions(v, mention, mentionAliases)) demoteLeadingMention(v, mention, mentionAliases);
					});
				}
				return true;
			}
			esc.current = now;
			for (let m of ms) {
				if (!m.mention || !demoteLeadingMention(v, m.mention, m.mentionAliases)) continue;
				e.preventDefault();
				return true;
			}
		}
		// The recalled text lands first and may already move the mode; judge from the mode before.
		let before = modeRef.current;
		return history.handleKey(v, e, mode => {
			updateMode({ kind: "recall", mode }, before);
			let next = modeRef.current;
			// Held, the recalled text sheds another mode's marker, as the mode itself shows none; a
			// Plan message recalled into a mode with a marker takes that mode's marker.
			if (held(next)) unmark(v, next);
			else if (held(mode)) mark(v, next);
		}, before);
	}

	function update(v: EditorView) {
		setActive(getActive(v));
		let text = v.state.doc.textContent;
		let value = Boolean(text);
		setValue(text);
		setEmpty(!value);
		latest.current.onTextChange?.(text);

		let restored = restoring.current;
		restoring.current = false;
		if (latest.current.off || !latest.current.mentions?.length) return;
		updateMode(
			restored
				? { kind: "restore" }
				: { kind: "draft", has: m => !!m.mention && hasMention(v, m.mention, m.mentionAliases) },
		);
	}

	let {
		attachable,
		current,
		ace,
		planning,
		sendable,
		stop,
		showModel,
		showAgent,
		selectedAgent,
		AgentIcon,
		voice,
	} = presentation({
		modes,
		curMode,
		editing,
		canAttach,
		curAttach,
		value,
		canSend,
		canStop,
		busy,
		onStop,
		models,
		agents,
		curAgent,
		mic,
		empty,
	});

	return {
		mentions,
		plan,
		modes,
		agents,
		efforts,
		effort,
		onEffortChange,
		placeholder,
		mic,
		canSend,
		busy,
		submitBusy,
		off,
		submitLabel,
		onStop,
		accessory,
		className,
		curAttach,
		analyser,
		recording,
		toolbar,
		ace,
		attachable,
		editing,
		active,
		picker,
		view,
		draft,
		focusText,
		regain,
		submit,
		change,
		keydown,
		update,
		openLink,
		send,
		current,
		addFiles,
		removeAttach,
		action,
		showAgent,
		showModel,
		updateMode,
		selectedAgent,
		AgentIcon,
		updateAgent,
		voice,
		models,
		curModel,
		updateModel,
		onModelChange,
		setToolbar,
		sendable,
		stop,
		empty,
		planning,
		record,
		setRecording,
		cancel,
		link,
		closeLink,
		setLinkState,
		saveLink,
		removeLink,
		emoji,
		closeEmoji,
		insertEmoji,
	};
}

type ComposerState = ReturnType<typeof useComposer>;

/** The edge and light of the box while the microphone is on, which grow with the voice. */
const RECORDING = "is-recording border-(--live) shadow-[0_0_0_1px_var(--live),0_0_calc(8px+20px*var(--level,0))_calc(3px*var(--level,0))_color-mix(in_srgb,var(--live)_calc(20%+30%*var(--level,0)),transparent)]!";

function ChatComposer(props: Props) {
	let state = useComposer(props);
	let {
		className,
		curAttach,
		removeAttach,
		recording,
		ace,
		planning,
		attachable,
		addFiles,
		picker,
		toolbar,
		active,
		action,
		view,
		draft,
		focusText,
		mentions,
		plan,
		openLink,
		change,
		keydown,
		send,
		update,
		placeholder,
		current,
		editing,
		off,
	} = state;
	return (
		<Composer className={className}>
			<AttachmentList attachments={curAttach} onRemove={removeAttach} onDone={focusText} />
			<Composer.Body
				className={recording ? RECORDING : editing || off ? undefined : ace ? "border-accent/55" : planning ? "border-(--agent-plan-line)/55" : undefined}
				picker={picker}
				onFiles={attachable ? addFiles : undefined}
			>
				<Composer.Header open={toolbar}>
					<ComposerToolbar joined={props.joinedTools} disabled={{ attach: !attachable }} value={active} open={{ link: state.link.open, emoji: state.emoji.open }} onAction={action} />
				</Composer.Header>
				<Composer.Input>
					<RichText
						ref={view}
						aria-label="Message"
						defaultValue={draft.defaultValue}
						mentions={mentions}
						plan={plan}
						onLink={openLink}
						onChange={change}
						onKeyDown={keydown}
						onSubmit={send}
						onUpdate={update}
						placeholder={placeholder ?? current?.placeholder}
						className="flex min-h-0 flex-col text-sm text-foreground"
					/>
				</Composer.Input>
				<Composer.Footer>
					<ComposerOptions state={state} />
					<ComposerButtons state={state} />
				</Composer.Footer>
			</Composer.Body>
			<ComposerLink state={state} />
			<ComposerEmoji state={state} />
		</Composer>
	);
}

function ComposerMode({ state }: { state: ComposerState }) {
	let { editing, current, modes, updateMode, focusText } = state;
	let Icon = glyph(current);
	if (modes.length < 2 && !editing) {
		return current?.name && (
			<span className="flex h-7 touch:h-touch shrink-0 items-center gap-1 px-2 text-xs/4 font-medium text-muted-foreground">
				<Icon className="size-3.5" style={{ color: current.color }} />
				{current.name}
			</span>
		);
	}
	return (
		<ChoiceMenu
			className="min-inline-32"
			value={current?.id}
			onChoose={(mode) => updateMode({ kind: "menu", mode })}
			finalFocus={focusText}
			trigger={
				<ToolbarButton
					aria-label={current && `Mode: ${current.name}`}
					disabled={editing}
					focusableWhenDisabled={false}
					render={<Button variant="ghost" className="touch-inset-y text-muted-foreground" />}
				>
					<Icon style={{ color: current?.color }} />
					{current?.name}
					<IconChevronDownMicro className={CHEVRON} />
				</ToolbarButton>
			}
		>
			{modes.map(m => {
				let Icon = glyph(m);
				return (
					<ChoiceItem key={m.id} value={m.id}>
						<Icon className="text-muted-foreground" style={{ color: m.color }} />
						<span className="min-w-0 flex-1 truncate font-medium">{m.name}</span>
					</ChoiceItem>
				);
			})}
		</ChoiceMenu>
	);
}

function ComposerAgent({ state }: { state: ComposerState }) {
	let { AgentIcon, selectedAgent, agents, updateAgent, focusText } = state;
	if (!selectedAgent) return null;
	return (
		<ChoiceMenu
			className="inline-auto min-inline-56"
			value={selectedAgent.id}
			onChoose={updateAgent}
			finalFocus={focusText}
			trigger={
				<ToolbarButton render={<Button variant="ghost" className="touch-inset-y text-muted-foreground" />}>
					<AgentIcon className="size-3" style={{ color: selectedAgent.color }} />
					<span className="max-w-32 truncate">{selectedAgent.name}</span>
					<IconChevronDownMicro className={CHEVRON} />
				</ToolbarButton>
			}
		>
			{agents?.map((entry) => {
				let EntryIcon = entry.icon
					?? (entry.id === "plan" ? IconListTodoMicro : IconSparkleMicro);
				return (
					<ChoiceItem key={entry.id} value={entry.id}>
						<EntryIcon style={{ color: entry.color }} />
						<span className="min-w-0 flex-1">
							<span className="block truncate">{entry.name}</span>
							{entry.description && (
								<span className="block max-w-64 truncate text-xs text-muted-foreground">
									{entry.description}
								</span>
							)}
						</span>
					</ChoiceItem>
				);
			})}
		</ChoiceMenu>
	);
}

function ComposerModel({ state }: { state: ComposerState }) {
	let { models, curModel, updateModel, onModelChange, efforts, effort, onEffortChange, focusText } = state;
	return (
		<ModelPicker
			toolbar
			models={models ?? []}
			model={curModel}
			onModelChange={onModelChange && updateModel}
			efforts={efforts}
			effort={effort}
			onEffortChange={onEffortChange}
			finalFocus={focusText}
		/>
	);
}

function ComposerOptions({ state }: { state: ComposerState }) {
	let {
		showAgent,
		showModel,
		selectedAgent,
		recording,
		analyser,
		toolbar,
		setToolbar,
		mic,
		voice,
		record,
		submit,
		submitBusy,
	} = state;
	let wave = useRef<HTMLSpanElement>(null);
	return (
		<Toolbar
			aria-label="Composer options"
			className="contents"
		>
			<ToolbarGroup className="flex min-w-0 items-center gap-0.5">
				<ComposerMode state={state} />
				{showAgent && selectedAgent && <ComposerAgent state={state} />}
				{showModel && <ComposerModel state={state} />}
			</ToolbarGroup>
			{recording
				? (
					<Waveform
						ref={wave}
						analyser={analyser}
						className="w-7 justify-center text-muted-foreground touch:w-touch"
						onLevel={(level) => wave.current?.closest<HTMLElement>("[class*='composer:body']")?.style.setProperty("--level", String(level))}
					/>
				)
				: (
					<ToolbarGroup className="flex items-center gap-0.5">
						{mic && !voice && !submitBusy && (
							<Tooltip>
								<TooltipTrigger
									render={
										<ToolbarButton
											ref={leaving(() => submit.current?.focus())}
											aria-label="Record"
											onClick={record}
											render={
												<Button
													variant="ghost"
													size="icon"
													className="touch-inset text-muted-foreground"
												/>
											}
										/>
									}
								>
									<IconMicMicro />
								</TooltipTrigger>
								<TooltipContent>Record</TooltipContent>
							</Tooltip>
						)}
						<Tooltip>
							<TooltipTrigger
								render={
									<ToolbarButton
										aria-label="Formatting tools"
										aria-pressed={toolbar}
										onClick={() => setToolbar(t => !t)}
										render={
											<Button
												variant="ghost"
												size="icon"
												className="touch-inset text-muted-foreground"
											/>
										}
									/>
								}
							>
								<IconTextMicro />
							</TooltipTrigger>
							<TooltipContent>{toolbar ? "Hide tools" : "Show tools"}</TooltipContent>
						</Tooltip>
					</ToolbarGroup>
				)}
		</Toolbar>
	);
}

/** Stops a reply or leaves an edit, from behind Send. */
function Tucked({ label, className, ...props }: ComponentProps<"button"> & { label: string }) {
	return (
		<Tooltip>
			<TooltipTrigger render={<button type="button" aria-label={label} className={cn("tucked", className)} {...props} />} />
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

/** One of the round buttons at the end of the footer, named by its tooltip's words. */
function RoundButton({ label, className, ...props }: ComponentProps<typeof Button> & { label: string }) {
	return (
		<Tooltip>
			<TooltipTrigger render={<Button size="icon" aria-label={label} className={cn("touch-inset rounded-full", className)} {...props} />} />
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

const SUBMIT_ICONS = {
	mic: IconMicMicro,
	send: IconArrowUpMicro,
	plan: IconListTodoMicro,
	stop: IconStop,
	edit: IconCheckMicro,
	loading: Spinner,
};

const FLY = { duration: 0.2, ease: [0.2, 0, 0, 1] } as const;

/** The light round Send, in the colour of who the message goes to. */
const GLOW = {
	agent: "[--glow:var(--accent)]",
	plan: "[--glow:var(--agent-plan-line)]",
};

/** The button that sends, records or saves, drawn and marked busy by `mode`. */
export function SubmitButton({ mode, glow, ...props }: ComponentProps<typeof RoundButton> & { mode: keyof typeof SUBMIT_ICONS; glow?: keyof typeof GLOW }) {
	let Icon = SUBMIT_ICONS[mode];
	let busy = mode === "loading";
	return (
		<RoundButton
			aria-busy={busy || undefined}
			onKeyDown={pressOnce}
			className={cn(
				"overflow-hidden shadow-none active:scale-94! enabled:hover:bg-muted-foreground unavailable:disabled:bg-muted! unavailable:text-(--nv-ink-2)! unavailable:disabled:shadow-[inset_0_0_0_1px_var(--edge)]! touch:unavailable:disabled:shadow-none!",
				mode === "stop" && "bg-(--live) text-white enabled:hover:bg-(--live-hover)",
				glow && [GLOW[glow], "shadow-[0_0_12px_1px_color-mix(in_srgb,var(--glow)_45%,transparent)] touch:shadow-none touch:drop-shadow-[0_0_12px_color-mix(in_srgb,var(--glow)_45%,transparent)]"],
			)}
			{...props}
		>
			{busy && <Spinner className="size-4" />}
			{/* The arrow leaves upwards as the message goes, and comes back from below. */}
			<AnimatePresence initial={false}>
				{!busy && (
					<motion.span key="icon" className="absolute" initial={{ y: 28, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -28, opacity: 0 }} transition={FLY}>
						<Icon className="size-4" />
					</motion.span>
				)}
			</AnimatePresence>
		</RoundButton>
	);
}

function ComposerSubmit({ state }: { state: ComposerState }) {
	let { mic, voice, busy, editing, off, recording, submitBusy, submitLabel, ace, planning, record, setRecording, send, sendable, canSend, submit } = state;
	let { mode, label } = submitState({
		busy: submitBusy,
		busyLabel: submitLabel,
		recording: mic && recording,
		editing,
		empty: voice,
		plan: planning,
	});
	return (
		<SubmitButton
			ref={submit}
			mode={mode}
			label={label}
			glow={editing || off || voice || recording ? undefined : ace ? "agent" : planning ? "plan" : undefined}
			disabled={mode !== "stop" && (mode === "loading" || (!sendable && (!mic || busy || !canSend)))}
			onClick={mode === "mic" ? record : mode === "stop" ? () => setRecording(false) : send}
		/>
	);
}

function ComposerButtons({ state }: { state: ComposerState }) {
	let { stop, onStop, editing, cancel, accessory, regain } = state;
	return (
		<div className="ml-auto flex items-center gap-0.5">
			{accessory}
			<span className="relative ml-7 flex items-center touch:ml-0 not-pointer-coarse:has-[.tucked]:before:absolute before:-inset-2 before:-left-5.5">
				{editing
					? <Tucked label="Cancel edit" className="bg-(--nv-raised-2) text-foreground hover:bg-[light-dark(#ddd5c3,#38342f)]" onClick={cancel}><IconXMicro className="size-3" /></Tucked>
					: stop && <Tucked ref={leaving(regain)} label="Stop response" className="bg-(--live) hover:bg-(--live-hover)" onClick={onStop}><span className="size-2 rounded-[2px] bg-white" /></Tucked>}
				<ComposerSubmit state={state} />
			</span>
		</div>
	);
}

function ComposerLink({ state }: { state: ComposerState }) {
	let { link, closeLink, setLinkState, saveLink, removeLink } = state;
	let id = useId();
	return (
		<Popover
			open={link.open}
			// Focus can leave for the command palette and come back, and what is typed here must still be there.
			onOpenChange={(open, { reason }) => open || reason === "focus-out" || closeLink()}
		>
			<PopoverContent
				anchor={link.anchor || undefined}
				side="top"
				align="start"
				sideOffset={4}
				className="w-80 max-w-[calc(100vw-2rem)] p-3"
				initialFocus="[name=href]"
			>
				<PopoverTitle className="sr-only">Link</PopoverTitle>
				<form
					className="flex flex-col gap-2.5"
					onSubmit={(event) => {
						event.preventDefault();
						saveLink();
					}}
				>
					<Field orientation="horizontal">
						<FieldLabel htmlFor={`${id}-href`} className="w-11 flex-none! text-xs/4">Link</FieldLabel>
						<Input
							className="h-8 px-2.5 text-xs -outline-offset-1"
							id={`${id}-href`}
							name="href"
							value={link.href}
							onChange={(event) => setLinkState((prev) => ({ ...prev, href: event.target.value }))}
							placeholder="https://example.com"
						/>
					</Field>
					<Field orientation="horizontal">
						<FieldLabel htmlFor={`${id}-text`} className="w-11 flex-none! text-xs/4">Name</FieldLabel>
						<Input
							className="h-8 px-2.5 text-xs -outline-offset-1"
							id={`${id}-text`}
							name="text"
							value={link.name}
							onChange={(event) => setLinkState((prev) => ({ ...prev, name: event.target.value }))}
							placeholder="Link label"
						/>
					</Field>
					<div className="flex justify-end gap-1.5">
						<Button variant="ghost" size="sm" type="button" onClick={closeLink}>Cancel</Button>
						<Button variant="ghost" size="sm" type="button" onClick={removeLink}>Remove</Button>
						<Button size="sm" type="submit">Apply</Button>
					</div>
				</form>
			</PopoverContent>
		</Popover>
	);
}

function ComposerEmoji({ state }: { state: ComposerState }) {
	let { emoji, closeEmoji, insertEmoji } = state;
	return (
		<Popover
			open={emoji.open}
			// A press on its own button is that button's to answer, which closes it.
			onOpenChange={(open, { reason, event }) =>
				open || (reason === "outside-press" && event?.composedPath().includes(emoji.anchor as HTMLElement)) || closeEmoji()}
		>
			<PopoverContent
				anchor={emoji.anchor || undefined}
				side="top"
				align="start"
				sideOffset={10}
				className="flex max-h-(--available-height) flex-col overflow-hidden p-0"
				initialFocus="none"
			>
				<PopoverTitle className="sr-only">Emoji</PopoverTitle>
				<EmojiPicker onSelect={insertEmoji} />
			</PopoverContent>
		</Popover>
	);
}

export {
	type Agent,
	ChatComposer,
	type ChatComposerHandle,
	type Mode,
	type SendPayload,
};
