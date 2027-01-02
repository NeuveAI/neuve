import {
	type ComponentType,
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	type Ref,
	useCallback,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useSyncExternalStore,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { atom, type PrimitiveAtom, useSetAtom } from "jotai";
import { useAtomValueRawSync } from "jotai/react";

import type { TabRename, WindowState } from "@ace/host/protocol";
import * as Split from "@ace/split-tabs";
import {
	Button,
	ContextMenu,
	ContextMenuContent,
	ContextMenuGroup,
	ContextMenuItem,
	ContextMenuTrigger,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuTrigger,
	ResizeGrip,
	ReviewLinkProvider,
	reviewPath,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@ace/ui";
import {
	IconCanvas,
	IconCheck,
	IconChevronDown,
	IconFileDiff,
	IconFork,
	IconListTree,
	IconLock,
	IconMessage,
	IconMonitor,
	IconPencil,
	IconPlus,
	IconRows,
	IconSplitView,
	IconTasks,
	IconTerminal,
	IconThread,
	IconX,
} from "@ace/ui/icons";

import { isFocused, subscribe as onFocus } from "../focus";
import { held, nextRaised, reviewInView, type ShownReviews } from "../review-card";
import { host } from "../host";
import { hosted } from "../hosted";
import { register } from "../review-destination";
import { Bar as Header, BAR_BUTTON } from "./bar";
import { Rename } from "./rename";
import {
	CHAT,
	type Content,
	content,
	fallback,
	type Kind,
	type Meta,
	read,
	write,
} from "./storage";
import { type DndDrag, type DndDrop, useDnd } from "./use-dnd";
import { subscribe as onTyping, typingIn } from "./typing";
import { useResize } from "./use-resize";

export { CHAT, type Content };

/** The mounted channel's tabs, for switchers outside its tree; a window shows one channel. */
export const switcher: {
	current?: { window: () => WindowState; show: (uid: string, ring?: boolean) => void };
} = {};

type Icon = ComponentType<{ className?: string }>;
type Choice = Exclude<Kind, "blank" | "canvas">;
/** What a new tab can hold: a kind of tab, or one of the channel's canvases. */
type Offer = { title: string } & ({ type: Choice } | { type: "canvas"; panel: string });

type Item = {
	uid: string;
	name: string;
	kind: Kind;
	chat: boolean;
	icon: Icon;
	/** Something new arrived since it was last shown. */
	fresh?: boolean;
};

/** A tab to show: the chat's Diff, its Plan at a plan, the Work log at an agent's chat, a canvas, or what the channel has one of. */
export type Asked =
	| { type: "chat" }
	| { type: "requests" }
	| { type: "agent-thread"; chat: number }
	| { type: "diff" }
	| { type: "plan"; plan?: string }
	| { type: "work"; chat?: number; sought?: boolean }
	| { type: "canvas"; panel: string };

/** Messages by others after `since` and up to `until`, in ms, which arrived out of the person's sight. */
type Unread = { since: number; until: number };

/** Renders a tab's content; `update` merges into the tab's persisted content, and `unread` is what the agent thread's tab was last opened to. */
export type Render = (
	data: Content,
	uid: string,
	active: boolean,
	update: (patch: Partial<Content>) => void,
	unread?: Unread,
) => ReactNode;

type Props = {
	/** Where the layout persists: one per channel. */
	id: string;
	name: string;
	/** The Chat tab's icon, which marks where the channel runs. */
	icon?: Icon;
	/** The chat new Diff and Terminal tabs show. */
	chat: number;
	/** Whether the chat's lane has changes, once known. */
	changed?: boolean;
	render: Render;
	/** Channel controls immediately before the header's new-tab button; `tight` where they have room for one button. */
	actions?: (tight: boolean) => ReactNode;
	/** Notified when a tab is closed, so owners can release its resources. */
	onTabClose?: (uid: string, data: Content) => void;
	/** Receives the function that shows the tab asked for, opening one if needed. */
	opener?: { current?: (tab: Asked) => void };
	/** The chat's newest plan, once known; a plan the layout hasn't opened a tab for opens one. */
	plan?: string;
	/**
	 * The chat's reviews, once known. Its newest own review opens the Review tab when it starts, and
	 * each review waiting on a person brings the tab into view when it finishes.
	 */
	reviews?: ShownReviews;
	/**
	 * The agent thread's chat, and when its newest message by someone else was sent, 0 until it is
	 * read; absent while the channel has no agents, when Agent thread is not offered. The first agent opens
	 * its tab behind the chat, once.
	 */
	thread?: { chat: number; at: number };
	/**
	 * How many agents and failed runs the channel's work log holds; absent while the channel has no
	 * build, when Work log is not offered. The first agent opens a Work log tab behind the chat, once.
	 */
	work?: number;
	/** Whether the host sends the channel's permission requests. Their tab is offered once it does, and closed when it can't. */
	requests?: boolean;
	/** The channel's canvases, oldest first, each offered as a tab. */
	canvases?: { id: string; title: string }[];
	/** The chat's newest canvas, once known; one the layout hasn't opened a tab for opens one. */
	canvas?: string;
	/** Running shells no client shows; each without a tab here opens as a background Terminal tab. */
	shells?: { terminal: string; chat?: number }[];
	/** Whether this host opens the channel's shells; only then is Terminal offered. */
	terminals: boolean;
};

const MIN = 350;
const CHAT_MIN = 450;
// The old app also offered Browse and Browser Preview; they return when their backends do.
const CHOICES: Choice[] = ["chat", "plan", "agent-thread", "work", "requests", "diff", "terminal", "review"];
const ICONS: Record<Kind, Icon> = {
	blank: IconSplitView,
	chat: IconMessage,
	plan: IconTasks,
	diff: IconFileDiff,
	terminal: IconTerminal,
	live: IconMonitor,
	review: IconListTree,
	"agent-thread": IconThread,
	work: IconFork,
	canvas: IconCanvas,
	requests: IconLock,
};
const TITLES: Record<Kind, string> = {
	blank: "Blank",
	chat: "Chat",
	plan: "Plan",
	diff: "Diff",
	terminal: "Terminal",
	live: "Live",
	review: "Review",
	"agent-thread": "Agent thread",
	work: "Work log",
	canvas: "Canvas",
	requests: "Permission requests",
};

/** An atom's value and its setter. A write made while the layout mounts is not missed. */
function useNow<Value>(source: PrimitiveAtom<Value>) {
	return [useAtomValueRawSync(source), useSetAtom(source)] as const;
}

/** One mounted layout's tabs and what it has already opened by itself, from what was saved. */
function layoutState(id: string) {
	const saved = read(id);
	return {
		api: Split.create(saved.state, { min: minimum }),
		meta: atom(saved.meta),
		diff: atom(saved.diff),
		planned: atom(saved.plans),
		reviewed: atom(saved.reviews),
		raised: atom(saved.raised),
		seen: atom(saved.work),
		heard: atom(saved.thread),
		unread: atom<Unread | undefined>(undefined),
		drawn: atom(saved.canvases),
	};
}

function minimum(tab?: Split.Tab) {
	return tab === CHAT ? CHAT_MIN : MIN;
}

function title(uid: string, name: string, data: Content, count = 1, total = 1) {
	if (uid === CHAT) return name;
	if (data.name) return data.name;
	if (data.type === "review" && data.title) return data.title;
	const label = TITLES[data.type];
	return total > 1 ? `${label} ${count}` : label;
}

function item(
	uid: string,
	name: string,
	icon: Icon,
	data: Content = fallback(uid),
	count?: number,
	total?: number,
): Item {
	return {
		uid,
		name: title(uid, name, data, count, total),
		kind: data.type,
		chat: uid === CHAT,
		icon: uid === CHAT ? icon : ICONS[data.type],
	};
}

function list(tabs: string[], name: string, icon: Icon, meta: Meta) {
	const totals = new Map<Kind, number>();
	for (const uid of tabs) {
		if (uid === CHAT) continue;
		const type = (meta[uid] || fallback(uid)).type;
		totals.set(type, (totals.get(type) || 0) + 1);
	}

	const counts = new Map<Kind, number>();
	return new Map(tabs.map((uid) => {
		const value = meta[uid] || fallback(uid);
		const count = uid === CHAT ? 1 : (counts.get(value.type) || 0) + 1;
		counts.set(value.type, count);
		return [uid, item(uid, name, icon, value, count, totals.get(value.type))];
	}));
}

function hint(side?: Split.Side) {
	if (side === "left") return "inset-y-2 left-2 w-1/2";
	if (side === "right") return "inset-y-2 right-2 w-1/2";
	if (side === "top") return "inset-x-2 top-2 h-1/2";
	if (side === "bottom") return "inset-x-2 bottom-2 h-1/2";
	return "inset-2";
}

function top(pane: Split.Pane) {
	return pane.area[0][0] === "RS";
}

function column(pane: Split.Pane) {
	const col = pane.area[1];
	return `${col[0]} / ${col[1]}`;
}

/** `ring` marks a tab focused for the keyboard, such as on leaving a review with Escape. */
function focus(uid: string, ring = false) {
	const tab = document.querySelector<HTMLElement>(`[data-layout-tab="${CSS.escape(uid)}"]`);
	if (!tab) return;
	if (ring) {
		// A focus moved by script after a pointer click shows no :focus-visible, so it is marked.
		tab.dataset.focusRing = "";
		tab.addEventListener("blur", () => delete tab.dataset.focusRing, { once: true });
	}
	tab.focus();
}

/** Moves the keyboard once what it goes to is drawn, unless the person presses somewhere first. */
function soon(move: () => void) {
	const frame = requestAnimationFrame(move);
	document.addEventListener("pointerdown", () => cancelAnimationFrame(frame), { capture: true, once: true });
}

/** Whether the keyboard is inside a Review tab's embedded review. */
const isReviewing = () => !!document.activeElement?.hasAttribute("data-review-frame");

/** Moves focus into a Review tab's embedded review, or onto the tab while it lists reviews. */
function enter(uid: string) {
	const frame = document.querySelector<HTMLElement>(`[data-review-frame="${CSS.escape(uid)}"]`);
	if (frame) frame.focus();
	else focus(uid);
}

const offerKey = (offer: Offer) => offer.type === "canvas" ? offer.panel : offer.type;

function Blank({ choices, onChoose }: { choices: Offer[]; onChoose: (choice: Offer) => void }) {
	return (
		<div className="flex h-full min-h-0 items-center justify-center px-4 contain-content">
			<div className="flex max-h-full min-w-0 flex-col overflow-y-auto py-2 contain-style">
				{choices.map((choice) => {
					const Icon = ICONS[choice.type];
					return (
						<Button
							key={offerKey(choice)}
							type="button"
							variant="ghost"
							size="lg"
							className="w-56 justify-start gap-2 rounded-sm px-2.5 text-ui text-muted-foreground hover:text-foreground"
							onClick={() => onChoose(choice)}
						>
							<Icon className="size-3.5" aria-hidden />
							<span className="min-w-0 flex-1 truncate text-left">{choice.title}</span>
						</Button>
					);
				})}
			</div>
		</div>
	);
}

type AddProps = { choices: Offer[]; onAdd: (choice: Offer) => void };

function Choices({ choices, onAdd }: AddProps) {
	return choices.map((choice) => {
		const Icon = ICONS[choice.type];
		return (
			<DropdownMenuItem key={offerKey(choice)} className="font-medium" onClick={() => onAdd(choice)}>
				<Icon
					aria-hidden
					className="size-3.5 text-foreground"
				/>
				<span className="min-w-0 flex-1 truncate">{choice.title}</span>
			</DropdownMenuItem>
		);
	});
}

function Add({ ref, ...props }: AddProps & { ref?: Ref<HTMLButtonElement> }) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						ref={ref}
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label="New tab"
						className={`${BAR_BUTTON} mr-2 touch:mr-0.5 ml-0.5 electrobun-webkit-app-region-no-drag`}
					/>
				}
			>
				<IconPlus aria-hidden />
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				sideOffset={4}
				className="max-h-80 inline-56 overflow-y-auto"
			>
				<DropdownMenuGroup>
					<Choices {...props} />
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** Every tab of a pane. */
function More({
	ref,
	pane,
	items,
	onSelect,
}: {
	ref: Ref<HTMLButtonElement>;
	pane: Split.Pane;
	items: Map<string, Item>;
	onSelect: (id: string) => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						ref={ref}
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={`All ${pane.tabs.length} tabs`}
						className={`${BAR_BUTTON} ml-0.5 electrobun-webkit-app-region-no-drag`}
					/>
				}
			>
				<IconChevronDown aria-hidden />
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="end"
				sideOffset={4}
				className="max-h-80 inline-56 overflow-y-auto"
			>
				<DropdownMenuGroup>
					{pane.tabs.map((id) => {
						const item = items.get(id);
						if (!item) return null;
						const Icon = item.icon;
						return (
							<DropdownMenuItem
								key={id}
								data-active={pane.active === id || undefined}
								className="font-medium"
								onClick={() => onSelect(id)}
							>
								<Icon
									aria-hidden
									className="size-3.5 text-foreground"
								/>
								<span className="min-w-0 flex-1 truncate">{item.name}</span>
								{pane.active === id && <IconCheck aria-hidden className="size-3.5 text-foreground" />}
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function Ghost({ item, drag, ref }: { item: Item; drag: DndDrag; ref: Ref<HTMLDivElement> }) {
	const Icon = item.icon;

	return (
		<div
			ref={ref}
			data-layout-preview
			className="pointer-events-none fixed top-0 left-0 z-50 flex h-8 max-w-44 items-center gap-1.5 rounded-md border border-border bg-background/95 px-3 text-xs font-medium text-foreground opacity-95 shadow-lg backdrop-blur contain-layout"
			style={{ transform: `translate3d(${drag.x}px, ${drag.y}px, 0)` }}
		>
			<Icon aria-hidden className="size-3.5 shrink-0" />
			<span className="truncate">{item.name}</span>
		</div>
	);
}

function Tool({
	label,
	tip,
	disabled,
	children,
	onClick,
}: {
	label: string;
	tip: string;
	disabled: boolean;
	children: ReactNode;
	onClick: () => void;
}) {
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<span className="inline-flex shrink-0">
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label={label}
							disabled={disabled}
							className={BAR_BUTTON}
							onClick={onClick}
						>
							{children}
						</Button>
					</span>
				}
			/>
			<TooltipContent>{tip}</TooltipContent>
		</Tooltip>
	);
}

function Tools({
	split,
	can,
}: {
	split: (side: "right" | "bottom") => void;
	can: (side: "right" | "bottom") => boolean;
}) {
	const right = can("right");
	const down = can("bottom");

	return (
		<div className="ml-auto flex h-full shrink-0 items-center border-l border-border px-1 contain-style electrobun-webkit-app-region-no-drag">
			<Tool
				label="Split right"
				tip={right ? "Split right" : "Too little space"}
				disabled={!right}
				onClick={() => split("right")}
			>
				<IconSplitView aria-hidden />
			</Tool>
			<Tool
				label="Split down"
				tip={down ? "Split down" : "Too little space"}
				disabled={!down}
				onClick={() => split("bottom")}
			>
				<IconRows aria-hidden />
			</Tool>
		</div>
	);
}

type TabProps = {
	item: Item;
	pane: string;
	selected: boolean;
	dragging: boolean;
	insert: boolean;
	flat: boolean;
	onSelect: (id: string) => void;
	onClose: (id: string) => void;
	onRename: (id: string, name: string) => void;
	onStart: (event: PointerEvent<HTMLElement>, id: string) => void;
	onNav: (event: KeyboardEvent<HTMLElement>) => void;
};

function Tab({
	item,
	pane,
	selected,
	dragging,
	insert,
	flat,
	onSelect,
	onClose,
	onRename,
	onStart,
	onNav,
}: TabProps) {
	const id = item.uid;
	const Icon = item.icon;
	const [open, setOpen] = useNow(useMemo(() => atom(false), []));

	function rename(event: Event) {
		event.stopPropagation();
		if (item.chat) return;
		setOpen(true);
	}

	function close(event: Event) {
		event.stopPropagation();
		if (item.chat) return;
		onClose(id);
	}

	function cancel() {
		setOpen(false);
		soon(() => focus(id));
	}

	function save(name: string) {
		if (item.chat) return;
		onRename(id, name);
		setOpen(false);
	}

	const tab = (
		<div
			role="tab"
			id={`tab-${id}`}
			aria-selected={selected}
			aria-controls={`panel-${id}`}
			tabIndex={selected ? 0 : -1}
			data-layout-tab={id}
			data-layout-pane={pane}
			data-active={selected || undefined}
			data-dragging={dragging || undefined}
			className={`relative flex h-bar min-w-0 flex-1 touch-none items-center gap-1.5 border-r border-border pr-3 pl-3 text-xs font-medium text-muted-foreground contain-style touch:min-w-[min(var(--spacing-touch),100cqi)] data-active:text-foreground -outline-offset-2 outline-ring data-focus-ring:outline-2 data-focus-ring:outline-solid ${
				item.chat ? "" : "touch:pl-0 touch:@max-[7rem]/tabs:pl-3"
			} ${
				flat ? "cursor-default" : "cursor-default data-dragging:cursor-grabbing"
			}`}
			onClick={(event) => {
				event.preventDefault();
				onSelect(id);
			}}
			onKeyDown={(event) => {
				if (!item.chat && (event.key === "Backspace" || event.key === "Delete")) {
					event.preventDefault();
					return onClose(id);
				}
				onNav(event);
			}}
			onPointerDown={(event) => onStart(event, id)}
		>
			{insert && (
				<span
					data-layout-insert
					className="pointer-events-none absolute top-1 -left-px z-10 h-6 w-0.5 rounded-full bg-primary"
				/>
			)}
			<span className={`relative flex size-3.5 shrink-0 items-center justify-center @max-[5rem]/tabs:hidden! ${item.chat ? "" : "touch:hidden touch:@max-[7rem]/tabs:flex"}`}>
				<Icon
					aria-hidden
					className={`size-3.5 transition-opacity duration-150 ${
						item.chat
							? ""
							: "opacity-0 touch:opacity-100 notouch:opacity-100 notouch:group-hover/tab:opacity-0 group-has-focus-visible/tab:opacity-0"
					}`}
				/>
			</span>
			<span data-tab-name className="min-w-0 flex-1 truncate">{item.name}</span>
			{item.fresh && <span role="img" aria-label="New" className="size-2 shrink-0 rounded-full bg-primary forced-colors:bg-[CanvasText]" />}
		</div>
	);

	return (
		<>
			<ContextMenu>
				<div
					role="presentation"
					data-dragging={dragging || undefined}
					className="group/tab relative flex max-w-[min(10rem,100cqi)] shrink-0 supports-[min-width:calc-size(max-content,size)]:min-w-[calc-size(max-content,min(size,10rem,100cqi))] supports-[min-width:calc-size(max-content,size)]:max-w-none supports-[min-width:calc-size(max-content,size)]:shrink has-data-active:bg-background electrobun-webkit-app-region-no-drag data-dragging:opacity-40"
				>
					<ContextMenuTrigger render={tab} />
					{!item.chat && (
						<button
							type="button"
							aria-label={`Close ${item.name}`}
							tabIndex={-1}
							className="group/x absolute top-1/2 left-[19px] inline-flex size-6 shrink-0 -translate-x-1/2 -translate-y-1/2 items-center justify-center opacity-100 touch:static touch:order-first touch:size-touch touch:translate-none touch:@max-[7rem]/tabs:hidden transition-opacity duration-150 notouch:opacity-0 notouch:group-hover/tab:opacity-100 group-has-focus-visible/tab:opacity-100"
							onPointerDown={(event) => event.stopPropagation()}
							onClick={(event) => {
								event.preventDefault();
								event.stopPropagation();
								onClose(id);
							}}
						>
							<span className="inline-flex size-4 items-center justify-center rounded-[5px] text-muted-foreground transition-colors group-has-data-active/tab:text-foreground group-hover/x:bg-(--nv-raised-2) group-hover/x:text-foreground">
								<IconX aria-hidden className="size-3" />
							</span>
						</button>
					)}
				</div>
				<ContextMenuContent sideOffset={4} className="inline-36">
					<ContextMenuGroup>
						<ContextMenuItem disabled={item.chat} onClick={rename}>
							<IconPencil aria-hidden className="text-current" />
							Rename
						</ContextMenuItem>
						<ContextMenuItem disabled={item.chat} onClick={close}>
							<IconX aria-hidden className="text-current" />
							Close
						</ContextMenuItem>
					</ContextMenuGroup>
				</ContextMenuContent>
			</ContextMenu>
			{open && <Rename name={item.name} onSave={save} onCancel={cancel} />}
		</>
	);
}

/** How wide an element's text is, also where it is cut or takes no room. */
function textWidth(element: Element): number {
	const range = document.createRange();
	range.selectNodeContents(element);
	return range.getBoundingClientRect().width;
}

/** What gives the tabs room: the channel's access buttons drop their words, then go in one menu. */
type Fold = "words" | "icons" | "menu";

type BarProps = {
	actions?: (tight: boolean) => ReactNode;
	pane: Split.Pane;
	items: Map<string, Item>;
	flat: boolean;
	drag?: DndDrag;
	drop?: DndDrop;
	edge?: boolean;
	start?: boolean;
	end?: boolean;
	style?: CSSProperties;
	onFork: (side: "right" | "bottom") => void;
	can: (side: "right" | "bottom") => boolean;
	onSelect: (id: string) => void;
	choices: Offer[];
	onAdd: (choice: Offer) => void;
	onClose: (id: string) => void;
	onRename: (id: string, name: string) => void;
	onStart: (event: PointerEvent<HTMLElement>, id: string) => void;
	onNav: (event: KeyboardEvent<HTMLElement>, pane: Split.Pane) => void;
};

function Bar({
	actions,
	pane,
	items,
	flat,
	drag,
	drop,
	edge,
	start,
	end,
	style,
	onFork,
	can,
	onSelect,
	choices,
	onAdd,
	onClose,
	onRename,
	onStart,
	onNav,
}: BarProps) {
	const before = drop?.kind === "tab" ? drop.before : undefined;
	const strip = useRef<HTMLDivElement>(null);
	const [more, setMore] = useNow(useMemo(() => atom(false), []));
	const [fold, setFold] = useNow(useMemo(() => atom<Fold>("words"), []));
	const all = useRef<HTMLButtonElement>(null);
	const add = useRef<HTMLButtonElement>(null);
	const names = pane.tabs.map((id) => items.get(id)?.name).join();
	// What the channel's access takes without its words, in bar heights: a face, an icon and 3 buttons.
	const access = actions ? 4 : 0;

	// Keep the active tab in view, offer every tab in a menu once the strip overflows, and fold the channel's
	// access where the bar has no room for it beside the tabs' whole names. The fold is measured only from what
	// neither it nor the strip's least width moves: that width is set beside the access alone, which gives way to
	// it until the bar needs the menu.
	useLayoutEffect(() => {
		const el = strip.current;
		if (!el) return;

		function fit() {
			if (!el || !add.current) return;
			const bar = el.parentElement!;
			const high = bar.clientHeight;
			const { right } = bar.getBoundingClientRect();
			// A bar that isn't laid out has nothing to measure.
			if (!right) return;
			const room = right - el.getBoundingClientRect().left;
			const wide = (element: Element) => element.getBoundingClientRect().width;
			// Without calc-size a tab never grows past its most, so it asks for no more.
			const grows = CSS.supports("width", "calc-size(max-content, size)");
			const whole = Array.from(el.querySelectorAll("[data-tab-name]")).reduce((sum, name) =>
				sum + wide(name.closest("[role=presentation]")!) + (grows ? textWidth(name) - wide(name) : 0), 0);
			const tabs = Math.ceil(Math.max(5 * high, whole));
			const icons = tabs + access * high + right - add.current.getBoundingClientRect().left;
			// The words, of which a machine's name takes at most 140px, what stands between them, and every face after the
			// first, which is as wide as it is high.
			const labels = Array.from(bar.querySelectorAll("[data-bar-label]"));
			const faces = bar.querySelector<HTMLElement>("[data-bar-faces] > *");
			const words = labels.reduce((sum, label) => sum + Math.min(140, textWidth(label)), 0.6 * high)
				+ (faces ? faces.offsetWidth - faces.offsetHeight : 0);
			const next = room < icons ? "menu" : !labels.length || room <= 560 || room < icons + words ? "icons" : "words";
			setFold(next);
			// The faces give way to the tabs, so nobody's arrival folds the buttons.
			el.style.minWidth = next === "menu" || !access ? "" : `${tabs}px`;
			// Read with the menu out of the row: a tab is never wider than the strip, so the room the menu takes
			// can't be added back.
			if (all.current) all.current.style.position = "absolute";
			setMore(el.scrollWidth > el.clientWidth + 1);
			if (all.current) all.current.style.position = "";
			if (!pane.active) return;
			const tab = el.querySelector(`[data-layout-tab="${CSS.escape(pane.active)}"]`);
			if (!tab) return;
			const box = el.getBoundingClientRect();
			const rect = tab.getBoundingClientRect();
			if (rect.left < box.left) el.scrollLeft -= box.left - rect.left;
			else if (rect.right > box.right) el.scrollLeft += rect.right - box.right;
		}

		fit();
		const observer = new ResizeObserver(fit);
		observer.observe(el);
		// The tabs stop at their least width while the bar goes on narrowing.
		observer.observe(el.parentElement!);
		// A word that takes no room changes no size.
		const words = new MutationObserver(fit);
		words.observe(el.parentElement!, { characterData: true, subtree: true });
		return () => {
			observer.disconnect();
			words.disconnect();
		};
	}, [pane.active, pane.tabs, names, access, fold]);

	return (
		<div
			data-fold={fold}
			className={`[--button-touch:44px] flex h-bar min-w-0 shrink-0 items-center overflow-hidden bg-(--nv-expand) contain-style ${
				edge
					? "relative before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:z-10 before:w-px before:-translate-x-1/2 before:bg-border before:content-['']"
					: ""
			} shadow-[inset_0_-1px_0_var(--border)] ${start ? "pl-bar" : ""} ${end ? "pr-bar" : ""}`}
			style={style}
		>
			<div
				role="tablist"
				data-layout-tabs
				data-axis="x"
				data-layout-pane={pane.uid}
				ref={strip}
				className="overflow-x-auto overflow-y-hidden scrollbar-none @container/tabs flex h-full min-w-0 flex-1 items-center contain-style"
				onWheel={(event) => {
					if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY;
				}}
			>
				{pane.tabs.map((id) => {
					const item = items.get(id);
					if (!item) return null;
					return (
						<Tab
							key={id}
							item={item}
							pane={pane.uid}
							selected={pane.active === id}
							dragging={drag?.uid === id}
							insert={before === id}
							flat={flat}
							onSelect={onSelect}
							onClose={onClose}
							onRename={onRename}
							onStart={onStart}
							onNav={(event) => onNav(event, pane)}
						/>
					);
				})}
				{drop?.kind === "bar" && (
					<span
						data-layout-insert
						className="pointer-events-none mx-0.5 h-6 w-0.5 shrink-0 rounded-full bg-primary"
					/>
				)}
			</div>
			{more && <More ref={all} pane={pane} items={items} onSelect={onSelect} />}
			{actions?.(fold === "menu")}
			<Add ref={add} choices={choices} onAdd={onAdd} />
			{!flat && <Tools split={onFork} can={can} />}
		</div>
	);
}

type PaneProps = BarProps & {
	meta: Meta;
	focused: boolean;
	header: boolean;
	render: Render;
	onFocus: () => void;
	onChoose: (uid: string, choice: Offer) => void;
	onUpdate: (uid: string, patch: Partial<Content>) => void;
	/** Goes back to the chat, as Escape does in a Review tab. */
	onLeave: () => void;
};

function Pane(props: PaneProps) {
	const {
		pane,
		items,
		meta,
		focused,
		drop,
		header,
		render,
		choices,
		onFocus,
		onChoose,
		onUpdate,
		onLeave,
	} = props;
	const hover = drop?.kind === "pane" ? drop : undefined;
	const blocked = !!hover?.side && !hover.valid;

	return (
		<section
			data-active={focused || undefined}
			className="group/pane relative flex min-h-0 flex-col overflow-hidden bg-background contain-content"
			style={{ gridArea: Split.place(pane) }}
			onFocusCapture={onFocus}
		>
			{!header && <Bar {...props} />}
			<div
				data-layout-zone
				data-layout-pane={pane.uid}
				className="relative min-h-0 flex-1 contain-style"
			>
				{pane.tabs.map((id) => {
					const item = items.get(id);
					if (!item) return null;
					const active = pane.active === id;
					const data = meta[id] || fallback(id);
					const node = data.type === "blank"
						? null
						: render(data, id, active, (patch) => onUpdate(id, patch));
					return (
						<div
							key={id}
							role="tabpanel"
							id={`panel-${id}`}
							aria-labelledby={`tab-${id}`}
							tabIndex={active ? 0 : -1}
							inert={!active}
							className={`absolute inset-0 flex min-h-0 flex-col overflow-hidden outline-none contain-content [container-type:size] ${
								active ? "" : "pointer-events-none invisible"
							}`}
							// Escape anywhere in a Review tab's own page; the framed review sends its own.
							onKeyDown={data.type === "review"
								? (event) => {
									if (event.key !== "Escape" || event.defaultPrevented) return;
									event.preventDefault();
									onLeave();
								}
								: undefined}
						>
							{node || (
								<Blank
									choices={choices}
									onChoose={(choice) => onChoose(id, choice)}
								/>
							)}
						</div>
					);
				})}
				{hover && (
					<div
						data-layout-drop={hover.side || "center"}
						className={`pointer-events-none absolute z-20 flex items-center justify-center rounded-md border text-xs font-medium backdrop-blur-sm contain-content ${
							blocked
								? "border-(--nv-muted)/45 bg-muted/30 text-muted-foreground"
								: "border-primary bg-primary/20"
						} ${hint(hover.side)}`}
					>
						{blocked && "Too small"}
					</div>
				)}
			</div>
		</section>
	);
}

function useLayout(
	{
		id,
		name,
		icon = ICONS.chat,
		chat,
		changed,
		onTabClose,
		opener,
		plan,
		reviews,
		shells,
		thread,
		work,
		requests,
		canvases,
		canvas,
	}: Props,
) {
	const { api, ...saved } = useMemo(() => layoutState(id), []);
	const [meta, setMeta] = useNow(saved.meta);
	const [diff, setDiff] = useNow(saved.diff);
	const [planned, setPlanned] = useNow(saved.planned);
	const [reviewed, setReviewed] = useNow(saved.reviewed);
	const [raised, setRaised] = useNow(saved.raised);
	const [seen, setSeen] = useNow(saved.seen);
	const [heard, setHeard] = useNow(saved.heard);
	const [unread, setUnread] = useNow(saved.unread);
	const [drawn, setDrawn] = useNow(saved.drawn);
	const state = useSyncExternalStore(api.subscribe, api.get, api.get);
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const focused = useSyncExternalStore(onFocus, isFocused);
	const { view, css, grips, grid, flat, desktop, box, measure } = useResize(
		api,
		state,
		minimum,
	);
	const fit = { width: box.width, height: box.height, min: minimum } satisfies Split.Fit;
	const dnd = useDnd(api, flat, fit);
	const items = list(view.tabs, name, icon, meta);
	for (const item of items.values()) {
		const data = meta[item.uid];
		if (data?.type !== "canvas" || data.name) continue;
		item.name = canvases?.find((value) => value.id === data.panel)?.title ?? item.name;
	}
	const inFront = (kind: Kind) => view.panes.some((pane) => pane.active && meta[pane.active]?.type === kind);
	const reading = inFront("agent-thread");
	const shown = inFront("work");
	for (const item of items.values()) {
		item.fresh = item.kind === "agent-thread"
			? !reading && (thread?.at ?? 0) > (heard ?? 0)
			: item.kind === "work" && !shown && (work ?? 0) > (seen ?? 0);
	}
	const ghost = dnd.drag;
	const drag = ghost
		? items.get(ghost.uid) || item(ghost.uid, name, icon, meta[ghost.uid])
		: undefined;

	const persist = useEffectEvent(() =>
		write(id, { state: api.get(), meta, diff, plans: planned, work: seen, reviews: reviewed, raised, canvases: drawn, thread: heard })
	);
	useEffect(() => persist(), [id, state, meta, diff, planned, seen, reviewed, raised, drawn, heard]);

	const snapshot = useEffectEvent((): WindowState => {
		const active = new Set(view.panes.map((pane) => pane.active));
		return {
			channel: { id, name },
			tabs: [...items.values()].map((item) => ({
				id: item.uid,
				name: item.name,
				type: item.kind,
				active: active.has(item.uid),
			})),
			focused,
		};
	});
	const command = useEffectEvent((request: TabRename) => {
		if (request.expires <= Date.now()) throw new Error("Tab rename expired");
		if (request.channel !== id) throw new Error("This window is showing another channel");
		if (request.live !== undefined) {
			flushSync(() => watch(request.live!, request.name));
			persist();
			return snapshot();
		}
		if (!api.get().tabs.includes(request.tab)) throw new Error("Tab is no longer open");
		if (request.tab === CHAT) throw new Error("Rename the channel to change its Chat tab");
		// The host must acknowledge the name that the client has actually rendered and saved.
		flushSync(() => rename(request.tab, request.name, false));
		persist();
		return snapshot();
	});

	const show = useEffectEvent((uid: string, ring?: boolean) => activate(uid, ring));

	useLayoutEffect(() => {
		host.onRename = command;
		switcher.current = { window: snapshot, show };
		return () => {
			host.onRename = undefined;
			switcher.current = undefined;
			if (!hosted) host.request({ op: "window", value: null }).catch(() => {});
		};
	}, []);

	useEffect(() => {
		// Tab control is the owner's, on their own host.
		if (status !== "open" || hosted) return;
		host.request({ op: "window", value: snapshot() }).catch(() => {});
	}, [id, name, state, meta, canvases, flat, status, focused]);

	/**
	 * Where a new tab goes: in front of the chat, behind it, or beside it. Without room beside the
	 * chat it goes in front, or behind when it is to open quietly.
	 */
	function place(where: "front" | "behind" | "beside" | "quietly beside"): Split.Open {
		const current = api.get();
		const to: Split.Target = { pane: Split.host(current, CHAT)?.uid };
		if (where === "behind") return { to, background: true };
		const side: Split.Target = { ...to, side: "right" };
		if (where !== "front" && !flat && Split.can(current, { ...fit, open: { to: side } })) {
			return { to: side, fit };
		}
		return { to: flat ? undefined : to, background: where === "quietly beside" };
	}

	/** The pane already beside the chat, while the window shows more than one. */
	function neighbour() {
		if (flat) return;
		const { panes } = api.get();
		const [left, right] = Split.host(api.get(), CHAT)!.area[1];
		return panes.find(({ area: [, [start, end]] }) => start === right || end === left);
	}

	/** Moves a tab out of the chat's pane, whose front tab stays, or its Chat tab when this one was in front. */
	function moveOut(tab: string, to: Split.Target) {
		const { uid, active } = Split.host(api.get(), CHAT)!;
		api.move({ tab, to, fit });
		api.select({ tab: active && active !== tab ? active : CHAT, pane: uid });
	}

	/**
	 * Shows `data` in the tab named by `at`, or in a new one opened there. Returns the tab, or
	 * nothing when a new one has no room.
	 */
	function put(data: Content, at: string | Split.Open) {
		const uid = typeof at === "string" ? at : `tab-${api.get().seq + 1}`;
		if (typeof at !== "string" && !api.open({ ...at, tab: uid })) return;
		setMeta((meta) => ({ ...meta, [uid]: data }));
		return uid;
	}

	/** The open tab of what has one: Plan and Diff for each chat, Agent thread, Work log and Permission requests for the channel, and each canvas. */
	function find(asked: Asked) {
		return api.get().tabs.find((uid) => {
			const value = meta[uid];
			if (value?.type === "canvas") return asked.type === "canvas" && value.panel === asked.panel;
			return value?.type === asked.type && (value.type === "work" || value.type === "agent-thread" || !("chat" in value) || value.chat === chat);
		});
	}

	// New changes open a Diff tab behind the Chat tab once; closing it keeps it closed until the
	// changes clear and new ones appear.
	useEffect(() => {
		if (changed === undefined) return;
		if (!changed) return setDiff(false);
		if (diff) return;
		setDiff(true);
		if (!find({ type: "diff" })) put(content("diff", chat), place("behind"));
	}, [api, chat, changed, diff, meta]);

	// A Plan tab opens beside the chat once for each new plan, or behind it when there is no room;
	// a closed one stays closed until the agent writes another plan.
	const showPlan = useEffectEvent((plan?: string) => {
		const open = find({ type: "plan" });
		return put(
			{ type: "plan", chat, plan, name: open && meta[open]?.name },
			open ?? place("quietly beside"),
		);
	});

	useEffect(() => {
		if (!plan || plan === planned[chat]) return;
		setPlanned((planned) => ({ ...planned, [chat]: plan }));
		showPlan();
	}, [chat, plan, planned]);

	// What the thread's dot counted as new is what its New line sits above, until the tab is next opened.
	useEffect(() => {
		if (reading) setUnread({ since: heard ?? 0, until: Date.now() });
	}, [reading]);

	// The agent thread's tab and the work log's open behind the chat once, in that order, when the
	// channel's first agent starts; a closed one stays closed. Showing one marks everything in it seen.
	useEffect(() => {
		if (!thread) return;
		if (reading) {
			if (thread.at > (heard ?? -1)) setHeard(thread.at);
			return;
		}
		if (heard !== undefined) return;
		setHeard(0);
		const asked = { type: "agent-thread" as const, chat: thread.chat };
		if (!find(asked)) put(asked, place("behind"));
	}, [api, thread?.chat, thread?.at, heard, reading, meta]);

	useEffect(() => {
		if (!work) return;
		// More seen than there is now would leave what comes next unmarked.
		if (shown || (seen ?? 0) > work) {
			if (seen !== work) setSeen(work);
			return;
		}
		if (seen !== undefined) return;
		setSeen(0);
		if (!find({ type: "work" })) put({ type: "work" }, place("behind"));
	}, [api, work, seen, shown, meta]);

	// Tabs are kept per browser window, so a shell whose tab was lost would otherwise run unseen.
	const adopt = useEffectEvent((shells: { terminal: string; chat?: number }[]) => {
		const shown = new Set(
			Object.values(meta).map((value) => value.type === "terminal" && value.terminal),
		);
		for (const shell of shells) {
			if (shown.has(shell.terminal)) continue;
			const data: Content = { type: "terminal", chat: shell.chat ?? chat, terminal: shell.terminal };
			if (!put(data, place("behind"))) break;
		}
	});

	useEffect(() => {
		if (shells?.length) adopt(shells);
	}, [shells]);

	/** Shows a canvas beside the chat: in the pane already there, else in one of its own while there is room. */
	function draw(panel: string) {
		const open = find({ type: "canvas", panel });
		const pane = neighbour()?.uid;
		if (open && !flat) {
			const chat = Split.host(api.get(), CHAT)!;
			const to: Split.Target = pane ? { pane } : { pane: chat.uid, side: "right" };
			if (chat.tabs.includes(open) && (pane || Split.can(api.get(), { ...fit, move: { tab: open, to } }))) moveOut(open, to);
		}
		return open ?? put({ type: "canvas", panel }, pane ? { to: { pane } } : place("beside"));
	}

	useEffect(() => {
		const open = requests === false && find({ type: "requests" });
		if (open) close(open);
	}, [requests, meta]);

	const ask = useEffectEvent((asked: Asked) => {
		if (asked.type === "chat") return activate(CHAT);
		if (asked.type === "canvas") {
			const uid = draw(asked.panel);
			if (uid) activate(uid);
			return;
		}
		const open = find(asked);
		const uid = asked.type === "diff"
			? open ?? put(content("diff", chat), place("front"))
			: asked.type === "plan"
			? showPlan(asked.plan)
			: put({ ...asked, name: open && meta[open]?.name }, open ?? place("beside"));
		if (uid) activate(uid);
	});

	useLayoutEffect(() => {
		if (!opener) return;
		opener.current = ask;
		return () => void (opener.current = undefined);
	}, [opener]);

	// One Review tab per channel takes every review link: the one shown in a pane, else the first.
	// Every caller's path is checked again here, so nothing but a review entry route is framed. A
	// `quiet` link, the chat's new review, brings the tab into view without taking focus: beside the
	// chat when there is room, else in front of it in a single-pane layout, else behind it, or in
	// front of it too when the review `waits` on the person.
	const review = useEffectEvent((href: string, quiet = false, waits = false) => {
		const path = reviewPath(href);
		if (!path) return;
		const current = api.get();
		const reviews = current.tabs.filter((uid) => meta[uid]?.type === "review");
		const shown = new Set(current.panes.map((pane) => pane.active));
		const open = reviews.find((uid) => shown.has(uid)) || reviews[0];
		if (open) {
			// A new route loads the review app again, which names the tab anew; a person's own name stays.
			const value = meta[open];
			if (value?.type === "review" && value.path !== path) {
				put({ type: "review", path, name: value.name }, open);
			}
			if (quiet) {
				const home = Split.host(current, open)?.uid;
				const chat = Split.host(current, CHAT)?.uid;
				const to: Split.Target = { pane: chat, side: "right" };
				// A single-pane layout shows the focused pane's tab, so there selecting is what brings it
				// forward.
				if (flat) return void api.select({ tab: open });
				if (home !== chat) {
					if (!shown.has(open)) api.select({ tab: open, pane: home });
				} else if (Split.can(current, { ...fit, move: { tab: open, to } })) {
					moveOut(open, to);
				} else if (waits) api.select({ tab: open, pane: home });
				api.focus({ pane: current.focus });
				return;
			}
			const pane = Split.host(current, open);
			api.select({ tab: open, pane: flat ? undefined : pane?.uid });
			soon(() => enter(open));
			return;
		}
		const uid = put(
			{ type: "review", path },
			place(!quiet ? "front" : waits || flat ? "beside" : "quietly beside"),
		);
		if (!uid) return;
		if (quiet) api.focus({ pane: current.focus });
		else soon(() => enter(uid));
	});

	useLayoutEffect(() => register(id, (path) => review(path)), [id]);

	// The Review tab moves to each new review the chat starts, opening beside the chat as a Plan tab
	// does; a closed one stays closed until the next review. Reviews a chat holds the first time it
	// loads here are only noted, so an upgrade doesn't open a tab in every channel with old reviews.
	// Each finished review of the channel that waits on the person brings the tab into view once, one
	// at a time, as `nextRaised` picks it, once the keyboard is out of the review and out of the pane
	// whose front tab it would change.
	const reviewing = useSyncExternalStore(onFocus, isReviewing);
	const typing = useSyncExternalStore(onTyping, typingIn);
	const tabs = state.tabs.filter((uid) => meta[uid]?.type === "review");
	const front = new Set(state.panes.map((pane) => pane.active));
	const tab = tabs.find((uid) => front.has(uid)) || tabs[0];
	const chatPane = Split.host(state, CHAT)?.uid;
	const to: Split.Target = { pane: chatPane, side: "right" };
	const busy = reviewing || held(state, {
		tab,
		chat: CHAT,
		beside: Split.can(state, { ...fit, ...(tab ? { move: { tab, to } } : { open: { to } }) }),
		single: view.panes.length < 2,
		typing,
	});
	const open = reviewInView(view.panes, (uid) => {
		const content = meta[uid];
		return content?.type === "review" ? content.path : undefined;
	});
	useEffect(() => {
		if (!reviews) return;
		const { newest, finished } = reviews;
		const last = reviewed[chat];
		const next = newest?.review ?? "";
		const started = last === undefined || next > last;
		if (started) setReviewed((reviewed) => ({ ...reviewed, [chat]: next }));
		const waits = nextRaised(finished, raised, open, busy);
		if (waits?.forward) review(waits.review.path, true, true);
		else if (waits) setRaised((raised) => [...raised, waits.review.review]);
		else if (started && last !== undefined && newest) review(newest.path, true);
	}, [chat, reviews, reviewed, raised, open, busy]);

	// A canvas opens beside the chat that made it once, without taking focus, and waits as a review does
	// for the keyboard to leave the pane it would cover; a closed one stays closed. Nothing has room
	// until the window is measured.
	const covers = held(state, { tab: neighbour()?.active, chat: CHAT, beside: true, single: view.panes.length < 2, typing });
	useEffect(() => {
		if (!canvas || canvas === drawn[chat]) return;
		const open = find({ type: "canvas", panel: canvas });
		if (!open && (!box.width || covers)) return;
		setDrawn((drawn) => ({ ...drawn, [chat]: canvas }));
		if (open) return;
		const { focus } = api.get();
		const pane = neighbour()?.uid;
		put({ type: "canvas", panel: canvas }, pane ? { to: { pane } } : place("quietly beside"));
		api.focus({ pane: focus });
	}, [chat, canvas, drawn, meta, box.width, covers]);

	const link = useCallback((path: string) => review(path), []);

	function nav(event: KeyboardEvent<HTMLElement>, pane: Split.Pane) {
		// Escape on a Review tab goes back to the chat, as it does inside the review.
		const from = event.currentTarget.dataset.layoutTab;
		if (event.key === "Escape" && from && meta[from]?.type === "review") {
			event.preventDefault();
			return activate(CHAT, true);
		}
		const tabs = pane.tabs;
		if (tabs.length < 2) return;

		const i = pane.active ? tabs.indexOf(pane.active) : 0;
		let next = i;
		if (event.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
		else if (event.key === "ArrowRight") next = (i + 1) % tabs.length;
		else if (event.key === "Home") next = 0;
		else if (event.key === "End") next = tabs.length - 1;
		else return;

		event.preventDefault();
		const uid = tabs[next]!;
		api.select({ tab: uid, pane: flat ? undefined : pane.uid });
		focus(uid);
	}

	const heads = view.panes.filter(top);
	const frame = {
		gridTemplateColumns: css.gridTemplateColumns,
		gridTemplateRows: "var(--spacing-bar) minmax(0, 1fr)",
	} satisfies CSSProperties;
	const body = {
		gridColumn: "1 / -1",
		gridRow: "2",
		gridTemplateColumns: "subgrid",
		gridTemplateRows: css.gridTemplateRows,
	} satisfies CSSProperties;

	function choose(uid: string, pane: Split.Pane) {
		if (dnd.consume()) return;
		api.select({ tab: uid, pane: flat ? undefined : pane.uid });
	}

	function allow(pane: Split.Pane, side: "right" | "bottom") {
		return Split.can(state, { ...fit, open: { to: { pane: pane.uid, side } } });
	}

	function activate(uid: string, ring = false) {
		const pane = Split.host(api.get(), uid);
		api.select({ tab: uid, pane: flat ? undefined : pane?.uid });
		soon(() => focus(uid, ring));
	}

	/** What a kind of tab there is one of asks for; nothing for a kind that opens a new tab each time. */
	function lone(offer: Offer | { type: "blank" }): Exclude<Asked, { type: "chat" | "diff" | "plan" }> | undefined {
		if (offer.type === "agent-thread") return thread && { type: offer.type, chat: thread.chat };
		if (offer.type === "work" || offer.type === "requests") return { type: offer.type };
		if (offer.type === "canvas") return { type: offer.type, panel: offer.panel };
	}

	function add(pane: Split.Pane, offer: Offer | { type: "blank" }, side?: "right" | "bottom") {
		if (offer.type === "chat") return activate(CHAT);
		const asked = lone(offer);
		if (asked) return ask(asked);
		if (offer.type === "canvas") return;
		const uid = put(
			content(offer.type, chat),
			side ? { to: { pane: pane.uid, side }, fit } : { to: flat ? undefined : { pane: pane.uid } },
		);
		if (!uid) return;
		soon(() => focus(uid));
	}

	// One tab per watched window, split to the right of the chat the first time.
	function watch(target: number, name: string) {
		// A relaunched app has a new window ID; its tab of the same name follows it.
		const open = api.get().tabs.find((uid) => {
			const value = meta[uid];
			return value?.type === "live" && (value.window === target || !!name && value.name === name);
		});
		const uid = put(
			{ type: "live", window: target, name: name || undefined },
			open ?? place("beside"),
		);
		if (!uid) throw new Error("This Neuve window has no room for another tab");
		if (open) activate(open);
	}

	function swap(uid: string, offer: Offer) {
		if (offer.type === "chat") {
			close(uid);
			return activate(CHAT);
		}
		const asked = lone(offer);
		if (asked && find(asked)) {
			close(uid);
			return ask(asked);
		}
		put(asked ?? content(offer.type, chat), uid);
		soon(() => focus(uid));
	}

	function close(uid: string) {
		if (!api.close({ tab: uid })) return;
		const data = meta[uid];
		setMeta((meta) => {
			const next = { ...meta };
			delete next[uid];
			return next;
		});
		if (data) onTabClose?.(uid, data);
	}

	function rename(uid: string, name: string, restoreFocus = true) {
		if (uid === CHAT) return;
		const label = name.trim() || undefined;
		if (label && label.length > 80) throw new Error("Tab names must be 80 characters or fewer");
		setMeta((meta) => {
			const value = meta[uid] || fallback(uid);
			return value.name === label ? meta : { ...meta, [uid]: { ...value, name: label } };
		});
		if (restoreFocus) soon(() => focus(uid));
	}

	function update(uid: string, patch: Partial<Content>) {
		setMeta((meta) => {
			const value = meta[uid];
			if (!value) return meta;
			return { ...meta, [uid]: { ...value, ...patch } as Content };
		});
	}

	return {
		unread,
		api,
		meta,
		view,
		grips,
		grid,
		flat,
		desktop,
		measure,
		dnd,
		items,
		ghost,
		drag,
		nav,
		heads,
		frame,
		body,
		choose,
		allow,
		add,
		swap,
		close,
		rename,
		update,
		link,
		leave: () => activate(CHAT, true),
	};
}

/** The original Ace tabbed layout: panes split on a grid, each with a strip of draggable tabs. */
export function Layout(props: Props) {
	const {
		api,
		meta,
		view,
		grips,
		grid,
		flat,
		desktop,
		measure,
		dnd,
		items,
		ghost,
		drag,
		nav,
		heads,
		frame,
		body,
		choose,
		allow,
		add,
		swap,
		close,
		rename,
		update,
		link,
		leave,
		unread,
	} = useLayout(props);

	function bar(pane: Split.Pane) {
		return {
			pane,
			actions: pane.uid === heads.at(-1)?.uid ? props.actions : undefined,
			items,
			flat,
			drag: ghost,
			drop: dnd.drop?.pane === pane.uid ? dnd.drop : undefined,
			onFork: (side: "right" | "bottom") => add(pane, { type: "blank" }, side),
			can: (side: "right" | "bottom") => allow(pane, side),
			onSelect: (uid: string) => choose(uid, pane),
			choices: [...CHOICES.filter((choice) =>
				(choice !== "terminal" || props.terminals) && (choice !== "work" || props.work !== undefined)
				&& (choice !== "agent-thread" || props.thread)
				&& (choice !== "requests" || props.requests)
				// A hosted service has no review desk, and may refuse to read a lane's changes.
				&& (!hosted || (choice !== "review" && (choice !== "diff" || props.changed !== undefined)))
			).map((type) => ({ type, title: TITLES[type] })), ...(props.canvases ?? []).map(({ id, title }) => ({ type: "canvas" as const, panel: id, title }))],
			onAdd: (offer: Offer) => add(pane, offer),
			onClose: close,
			onRename: rename,
			onStart: (event: PointerEvent<HTMLElement>, uid: string) => dnd.start(event, uid, pane.uid),
			onNav: nav,
		} satisfies BarProps;
	}

	// Review links in any tab, such as a reply in the chat, open the channel's Review tab.
	return (
		<ReviewLinkProvider value={link}>
			<div className="grid min-h-0 min-w-0 flex-1 overflow-hidden contain-style" style={frame}>
				<Header>
					<div className="col-[1/-1] grid h-full min-w-0 [grid-template-columns:subgrid] overflow-hidden contain-style">
						{heads.map((pane) => (
							<Bar
								key={pane.uid}
								{...bar(pane)}
								edge={pane.area[1][0] !== "CS"}
								start={pane.area[1][0] === "CS"}
								end={pane.area[1][1] === "CE"}
								style={{ gridColumn: column(pane), gridRow: "1" }}
							/>
						))}
					</div>
				</Header>
				<div ref={grid} className="relative grid min-h-0 bg-background contain-style" style={body}>
					{view.panes.map((pane) => (
						<Pane
							key={pane.uid}
							{...bar(pane)}
							meta={meta}
							focused={view.focus === pane.uid}
							header={top(pane)}
							render={(data, uid, active, update) => props.render(data, uid, active, update, unread)}
							onFocus={() => {
								if (!flat) api.focus({ pane: pane.uid });
							}}
							onChoose={swap}
							onUpdate={update}
							onLeave={leave}
						/>
					))}
					{desktop
						&& grips.map((handle) => (
							<ResizeGrip
								key={handle.uid}
								axis={handle.axis}
								measure={() => measure(handle)}
								aria-label={handle.axis === "col" ? "Resize columns" : "Resize rows"}
								aria-valuemin={0}
								aria-valuemax={100}
								aria-valuenow={Math.round(handle.ratio * 100)}
								className={`z-30 contain-strict ${ghost ? "pointer-events-none" : ""} ${
									handle.axis === "col" ? "-translate-x-1/2" : "-translate-y-1/2"
								}`}
								style={{ gridArea: Split.place(handle) }}
							/>
						))}
				</div>
				{drag && ghost
					&& createPortal(<Ghost item={drag} drag={ghost} ref={dnd.preview} />, document.body)}
			</div>
		</ReviewLinkProvider>
	);
}
