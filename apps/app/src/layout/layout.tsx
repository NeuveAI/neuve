import {
	type ComponentType,
	type CSSProperties,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	type Ref,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { createPortal, flushSync } from "react-dom";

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
	ReviewLinkProvider,
	reviewPath,
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@ace/ui";
import {
	IconChevronDown,
	IconFileDiff,
	IconFork,
	IconListTree,
	IconMessage,
	IconMonitor,
	IconPencil,
	IconPlus,
	IconRows,
	IconSplitView,
	IconTasks,
	IconTerminal,
	IconX,
} from "@ace/ui/icons";

import { isFocused, subscribe as onFocus } from "../focus";
import { held, nextRaised, reviewInView, type ShownReviews } from "../review-card";
import { host } from "../host";
import { hosted } from "../hosted";
import { register } from "../review-destination";
import { Bar as Header } from "./bar";
import { Grip } from "./grip";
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
type Choice = Exclude<Kind, "blank">;

type Item = {
	uid: string;
	name: string;
	kind: Kind;
	chat: boolean;
	icon: Icon;
	/** Something new arrived since it was last shown. */
	fresh?: boolean;
};

/** Renders a tab's content; `update` merges into the tab's persisted content. */
export type Render = (
	data: Content,
	uid: string,
	active: boolean,
	update: (patch: Partial<Content>) => void,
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
	/** Channel controls immediately before the header's new-tab button. */
	actions?: ReactNode;
	/** Notified when a tab is closed, so owners can release its resources. */
	onTabClose?: (uid: string, data: Content) => void;
	/** Receives the function that shows the chat's Diff tab, opening one beside the chat if needed. */
	opener?: { current?: () => void };
	/** The chat's newest plan, once known; a plan the layout hasn't opened a tab for opens one. */
	plan?: string;
	/** Receives the function that shows the chat's Plan tab at a plan, opening one if needed. */
	planOpener?: { current?: (plan?: string) => void };
	/**
	 * The chat's reviews, once known. Its newest own review opens the Review tab when it starts, and
	 * each review waiting on a person brings the tab into view when it finishes.
	 */
	reviews?: ShownReviews;
	/**
	 * How many agents and messages the channel's work log holds; absent while the channel has no
	 * build, when Work log is not offered. The first agent opens a Work log tab behind the chat, once.
	 */
	work?: number;
	/** Receives the function that shows the Work log tab at an agent's chat, opening one if needed. */
	workOpener?: { current?: (chat?: number) => void };
	/** Running shells no client shows; each without a tab here opens as a background Terminal tab. */
	shells?: { terminal: string; chat?: number }[];
	/** Whether this host opens the channel's shells; only then is Terminal offered. */
	terminals: boolean;
};

const MIN = 350;
const CHAT_MIN = 450;
// The old app also offered Browse and Browser Preview; they return when their backends do.
const CHOICES: Choice[] = ["chat", "plan", "work", "diff", "terminal", "review"];
const ICONS: Record<Kind, Icon> = {
	blank: IconSplitView,
	chat: IconMessage,
	plan: IconTasks,
	diff: IconFileDiff,
	terminal: IconTerminal,
	live: IconMonitor,
	review: IconListTree,
	work: IconFork,
};
const TITLES: Record<Kind, string> = {
	blank: "Blank",
	chat: "Chat",
	plan: "Plan",
	diff: "Diff",
	terminal: "Terminal",
	live: "Live",
	review: "Review",
	work: "Work log",
};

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

/** Whether the keyboard is inside a Review tab's embedded review. */
const isReviewing = () => !!document.activeElement?.hasAttribute("data-review-frame");

/** Moves focus into a Review tab's embedded review, or onto the tab while it lists reviews. */
function enter(uid: string) {
	const frame = document.querySelector<HTMLElement>(`[data-review-frame="${CSS.escape(uid)}"]`);
	if (frame) frame.focus();
	else focus(uid);
}

function Blank(
	{ item, choices, onChoose }: {
		item: Item;
		choices: Choice[];
		onChoose: (choice: Choice) => void;
	},
) {
	const Icon = item.icon;

	if (item.kind === "blank") {
		return (
			<div className="flex h-full min-h-0 items-center justify-center px-4 contain-content">
				<div className="scrollbar-muted flex max-h-full min-w-0 flex-col overflow-y-auto py-2 contain-style">
					{choices.map((choice) => {
						const Icon = ICONS[choice];
						return (
							<Button
								key={choice}
								type="button"
								variant="ghost"
								size="lg"
								className="w-56 justify-start text-muted-foreground hover:text-foreground"
								onClick={() => onChoose(choice)}
							>
								<Icon data-icon="inline-start" aria-hidden />
								<span className="min-w-0 flex-1 truncate text-left">{TITLES[choice]}</span>
							</Button>
						);
					})}
				</div>
			</div>
		);
	}

	return (
		<div className="flex h-full min-h-0 flex-col items-center justify-center gap-2 px-4 text-sm font-medium text-muted-foreground contain-content">
			<span className="flex size-8 items-center justify-center rounded-md bg-muted text-muted-foreground contain-strict">
				<Icon aria-hidden className="size-4" />
			</span>
			<span className="max-w-full truncate">{item.name}</span>
		</div>
	);
}

function Add({ choices, onAdd }: { choices: Choice[]; onAdd: (choice: Choice) => void }) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label="New tab"
						className="mr-2 ml-0.5 shrink-0 text-muted-foreground electrobun-webkit-app-region-no-drag"
					/>
				}
			>
				<IconPlus aria-hidden />
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				sideOffset={6}
				className="scrollbar-muted max-h-80 w-56 overflow-y-auto"
			>
				<DropdownMenuGroup>
					{choices.map((choice) => {
						const Icon = ICONS[choice];
						return (
							<DropdownMenuItem key={choice} onClick={() => onAdd(choice)}>
								<Icon
									aria-hidden
									className="size-3.5 text-muted-foreground group-focus/dropdown-menu-item:text-popover-foreground"
								/>
								<span className="min-w-0 flex-1 truncate">{TITLES[choice]}</span>
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function More({
	pane,
	items,
	onSelect,
}: {
	pane: Split.Pane;
	items: Map<string, Item>;
	onSelect: (id: string) => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={`All ${pane.tabs.length} tabs`}
						className="ml-0.5 shrink-0 text-muted-foreground electrobun-webkit-app-region-no-drag"
					/>
				}
			>
				<IconChevronDown aria-hidden />
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="end"
				sideOffset={6}
				className="scrollbar-muted max-h-80 w-56 overflow-y-auto"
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
								className="data-active:font-medium"
								onClick={() => onSelect(id)}
							>
								<Icon
									aria-hidden
									className="size-3.5 text-muted-foreground group-focus/dropdown-menu-item:text-popover-foreground"
								/>
								<span className="min-w-0 flex-1 truncate">{item.name}</span>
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
							className="shrink-0 text-muted-foreground"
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
	const [open, setOpen] = useState(false);

	function rename(event: MouseEvent<HTMLElement>) {
		event.stopPropagation();
		if (item.chat) return;
		setOpen(true);
	}

	function close(event: MouseEvent<HTMLElement>) {
		event.stopPropagation();
		if (item.chat) return;
		onClose(id);
	}

	function cancel() {
		setOpen(false);
		requestAnimationFrame(() => focus(id));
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
			className={`relative flex h-8 max-w-40 shrink-0 touch-none items-center gap-1.5 border-r border-border pr-3 pl-3 text-xs font-medium text-muted-foreground outline-none contain-style touch:pr-1 data-active:bg-background data-active:text-foreground data-focus-ring:ring-2 data-focus-ring:ring-ring data-focus-ring:ring-inset ${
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
			<span className="relative flex size-3.5 shrink-0 items-center justify-center">
				<Icon
					aria-hidden
					className={`size-3.5 transition-opacity duration-150 ${
						item.chat
							? ""
							: "opacity-0 notouch:opacity-100 notouch:group-hover/tab:opacity-0 group-has-focus-visible/tab:opacity-0"
					}`}
				/>
			</span>
			<span className="min-w-0 flex-1 truncate">{item.name}</span>
			{item.fresh && <span role="img" aria-label="New" className="size-2 shrink-0 rounded-full bg-primary" />}
		</div>
	);

	return (
		<>
			<ContextMenu>
				<div
					role="presentation"
					data-dragging={dragging || undefined}
					className="group/tab relative flex max-w-40 shrink-0 electrobun-webkit-app-region-no-drag data-dragging:opacity-40"
				>
					<ContextMenuTrigger render={tab} />
					{!item.chat && (
						<button
							type="button"
							aria-label={`Close ${item.name}`}
							tabIndex={-1}
							className="group/x absolute top-1/2 left-[19px] inline-flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center opacity-100 transition-opacity duration-150 notouch:opacity-0 notouch:group-hover/tab:opacity-100 group-has-focus-visible/tab:opacity-100"
							onPointerDown={(event) => event.stopPropagation()}
							onClick={(event) => {
								event.preventDefault();
								event.stopPropagation();
								onClose(id);
							}}
						>
							<span className="inline-flex size-4 items-center justify-center rounded-md text-muted-foreground transition-colors group-hover/x:bg-muted/60 group-hover/x:text-foreground">
								<IconX aria-hidden className="size-3" />
							</span>
						</button>
					)}
				</div>
				<ContextMenuContent sideOffset={4} className="w-36">
					<ContextMenuGroup>
						<ContextMenuItem disabled={item.chat} onClick={rename}>
							<IconPencil aria-hidden />
							Rename
						</ContextMenuItem>
						<ContextMenuItem disabled={item.chat} onClick={close}>
							<IconX aria-hidden />
							Close
						</ContextMenuItem>
					</ContextMenuGroup>
				</ContextMenuContent>
			</ContextMenu>
			<Rename open={open} name={item.name} onSave={save} onCancel={cancel} />
		</>
	);
}

type BarProps = {
	actions?: ReactNode;
	pane: Split.Pane;
	items: Map<string, Item>;
	flat: boolean;
	drag?: DndDrag;
	drop?: DndDrop;
	edge?: boolean;
	line?: boolean;
	start?: boolean;
	end?: boolean;
	style?: CSSProperties;
	onFork: (side: "right" | "bottom") => void;
	can: (side: "right" | "bottom") => boolean;
	onSelect: (id: string) => void;
	choices: Choice[];
	onAdd: (choice: Choice) => void;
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
	line = true,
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
	const [more, setMore] = useState(false);

	// Keep the active tab in view, and offer every tab in a menu once the strip overflows.
	useLayoutEffect(() => {
		const el = strip.current;
		if (!el) return;

		function fit() {
			if (!el) return;
			setMore(el.scrollWidth > el.clientWidth + 1);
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
		return () => observer.disconnect();
	}, [pane.active, pane.tabs]);

	return (
		<div
			className={`flex h-8 min-w-0 shrink-0 items-center overflow-hidden bg-muted/45 contain-style ${
				edge
					? "relative before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:z-10 before:w-px before:-translate-x-1/2 before:bg-border before:content-['']"
					: ""
			} ${line ? "border-b border-border" : ""} ${start ? "pl-8" : ""} ${end ? "pr-8" : ""}`}
			style={style}
		>
			<div
				role="tablist"
				data-layout-tabs
				data-axis="x"
				data-layout-pane={pane.uid}
				ref={strip}
				className="scroll-fade scrollbar-none flex h-full min-w-0 flex-1 items-center contain-style"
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
			{more && <More pane={pane} items={items} onSelect={onSelect} />}
			{actions}
			<Add choices={choices} onAdd={onAdd} />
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
	onChoose: (uid: string, choice: Choice) => void;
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
							className={`absolute inset-0 flex min-h-0 flex-col overflow-hidden outline-none contain-content ${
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
									item={item}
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
								? "border-muted-foreground/45 bg-muted/30 text-muted-foreground"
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
		planOpener,
		reviews,
		shells,
		work,
		workOpener,
	}: Props,
) {
	const [data] = useState(() => read(id));
	const [api] = useState(() => Split.create(data.state, { min: minimum }));
	const [meta, setMeta] = useState<Meta>(data.meta);
	const [diff, setDiff] = useState(data.diff);
	const [planned, setPlanned] = useState(data.plans);
	const [reviewed, setReviewed] = useState(data.reviews);
	const [raised, setRaised] = useState(data.raised);
	const [seen, setSeen] = useState(data.work);
	const state = useSyncExternalStore(api.subscribe, api.get, api.get);
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const focused = useSyncExternalStore(onFocus, isFocused);
	const { view, css, grips, grid, flat, desktop, box, start: resize, key: nudge } = useResize(
		api,
		state,
		minimum,
	);
	const fit = { width: box.width, height: box.height, min: minimum } satisfies Split.Fit;
	const dnd = useDnd(api, flat, fit);
	const items = list(view.tabs, name, icon, meta);
	const shown = view.panes.some((pane) => pane.active && meta[pane.active]?.type === "work");
	if (!shown && work !== undefined && work > (seen ?? 0)) {
		for (const item of items.values()) if (item.kind === "work") item.fresh = true;
	}
	const ghost = dnd.drag;
	const drag = ghost
		? items.get(ghost.uid) || item(ghost.uid, name, icon, meta[ghost.uid])
		: undefined;

	useEffect(() => {
		write(id, state, meta, diff, planned, seen, reviewed, raised);
	}, [id, state, meta, diff, planned, seen, reviewed, raised]);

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
	const persist = useEffectEvent(() => write(id, api.get(), meta, diff, planned, seen, reviewed, raised));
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
	}, [id, name, state, meta, flat, status, focused]);

	// New changes open a Diff tab behind the Chat tab once; closing it keeps it closed until the
	// changes clear and new ones appear.
	useEffect(() => {
		if (changed === undefined) return;
		if (!changed) return setDiff(false);
		if (diff) return;
		setDiff(true);
		if (Object.values(meta).some((value) => value.type === "diff" && value.chat === chat)) return;
		const uid = `tab-${api.get().seq + 1}`;
		const pane = Split.host(api.get(), CHAT)?.uid;
		if (!api.open({ tab: uid, to: { pane }, background: true })) return;
		setMeta((meta) => ({ ...meta, [uid]: content("diff", chat) }));
	}, [api, chat, changed, diff, meta]);

	// A new tab goes beside the chat when there is room, else into the chat's pane, where `quiet`
	// keeps it behind the chat.
	function place(uid: string, quiet: boolean) {
		const current = api.get();
		const pane = Split.host(current, CHAT)?.uid;
		const side = !flat && Split.can(current, { ...fit, open: { to: { pane, side: "right" } } });
		const to: Split.Target | undefined = side ? { pane, side: "right" } : flat ? undefined : { pane };
		return api.open({ tab: uid, to, ...(side ? { fit } : quiet ? { background: true } : {}) });
	}

	// A Plan tab opens beside the chat once for each new plan, or behind it when there is no room;
	// a closed one stays closed until the agent writes another plan.
	const beside = useEffectEvent((target?: string) => {
		const at = (name?: string): Content => ({
			type: "plan",
			chat,
			...(target ? { plan: target } : undefined),
			...(name ? { name } : undefined),
		});
		const open = api.get().tabs.find((uid) => {
			const value = meta[uid];
			return value?.type === "plan" && value.chat === chat;
		});
		if (open) {
			setMeta((meta) => ({ ...meta, [open]: at(meta[open]?.name) }));
			return open;
		}
		const uid = `tab-${api.get().seq + 1}`;
		if (!place(uid, true)) return;
		setMeta((meta) => ({ ...meta, [uid]: at() }));
		return uid;
	});

	useEffect(() => {
		if (!plan || plan === planned[chat]) return;
		setPlanned((planned) => ({ ...planned, [chat]: plan }));
		beside();
	}, [chat, plan, planned]);

	useLayoutEffect(() => {
		if (!planOpener) return;
		planOpener.current = (target) => {
			const uid = beside(target);
			if (uid) activate(uid);
		};
		return () => void (planOpener.current = undefined);
	}, [planOpener]);

	// The work log's tab opens behind the chat once, when the channel's first agent starts; a
	// closed one stays closed. Showing it marks everything in it seen.
	useEffect(() => {
		if (!work) return;
		if (shown) {
			if (seen !== work) setSeen(work);
			return;
		}
		if (seen !== undefined) return;
		setSeen(0);
		if (Object.values(meta).some((value) => value.type === "work")) return;
		const uid = `tab-${api.get().seq + 1}`;
		const pane = Split.host(api.get(), CHAT)?.uid;
		if (!api.open({ tab: uid, to: { pane }, background: true })) return;
		setMeta((meta) => ({ ...meta, [uid]: { type: "work" } }));
	}, [api, work, seen, shown, meta]);

	const toWork = useEffectEvent((target?: number) => {
		const at: Content = { type: "work", ...(target ? { chat: target } : undefined) };
		const open = api.get().tabs.find((uid) => meta[uid]?.type === "work");
		if (open) {
			setMeta((meta) => {
				const name = meta[open]?.name;
				return { ...meta, [open]: { ...at, ...(name ? { name } : undefined) } };
			});
			return activate(open);
		}
		const uid = `tab-${api.get().seq + 1}`;
		if (!place(uid, false)) return;
		setMeta((meta) => ({ ...meta, [uid]: at }));
		requestAnimationFrame(() => focus(uid));
	});

	useLayoutEffect(() => {
		if (!workOpener) return;
		workOpener.current = toWork;
		return () => void (workOpener.current = undefined);
	}, [workOpener]);

	// Tabs are kept per browser window, so a shell whose tab was lost would otherwise run unseen.
	const adopt = useEffectEvent((shells: { terminal: string; chat?: number }[]) => {
		const shown = new Set(
			Object.values(meta).map((value) => value.type === "terminal" && value.terminal),
		);
		const pane = Split.host(api.get(), CHAT)?.uid;
		const added: Meta = {};
		for (const shell of shells) {
			if (shown.has(shell.terminal)) continue;
			const uid = `tab-${api.get().seq + 1}`;
			if (!api.open({ tab: uid, to: { pane }, background: true })) break;
			added[uid] = { type: "terminal", chat: shell.chat ?? chat, terminal: shell.terminal };
		}
		setMeta((meta) => ({ ...meta, ...added }));
	});

	useEffect(() => {
		if (shells?.length) adopt(shells);
	}, [shells]);

	const reveal = useEffectEvent(() => {
		const tabs = api.get().tabs;
		const uid = tabs.find((uid) => {
			const value = meta[uid];
			return value?.type === "diff" && value.chat === chat;
		});
		if (uid) return activate(uid);
		const pane = Split.host(api.get(), CHAT);
		if (pane) add(pane, "diff");
	});

	useLayoutEffect(() => {
		if (!opener) return;
		opener.current = reveal;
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
			setMeta((meta) => {
				const value = meta[open];
				if (value?.type !== "review" || value.path === path) return meta;
				const name = value.name;
				return { ...meta, [open]: { type: "review", path, ...(name ? { name } : undefined) } };
			});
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
					const front = Split.host(current, CHAT)?.active;
					api.move({ tab: open, to, fit });
					// The pane it leaves would show its first tab; its front tab stays in front there.
					api.select({ tab: front && front !== open ? front : CHAT, pane: chat });
				} else if (waits) api.select({ tab: open, pane: home });
				api.focus({ pane: current.focus });
				return;
			}
			const pane = Split.host(current, open);
			api.select({ tab: open, pane: flat ? undefined : pane?.uid });
			requestAnimationFrame(() => enter(open));
			return;
		}
		const uid = `tab-${current.seq + 1}`;
		const pane = Split.host(current, CHAT)?.uid;
		const opened = !quiet
			? api.open({ tab: uid, to: flat ? undefined : { pane } })
			: flat
			? api.open({ tab: uid })
			: place(uid, !waits);
		if (!opened) return;
		setMeta((meta) => ({ ...meta, [uid]: { type: "review", path } }));
		if (quiet) api.focus({ pane: current.focus });
		else requestAnimationFrame(() => enter(uid));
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
	const [link] = useState(() => (path: string) => review(path));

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
		gridTemplateRows: "2rem minmax(0, 1fr)",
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
		requestAnimationFrame(() => focus(uid, ring));
	}

	function add(pane: Split.Pane, choice: Choice | "blank", side?: "right" | "bottom") {
		// There is one Chat tab per chat and one Work log per channel, so choosing either shows it.
		if (choice === "chat") return activate(CHAT);
		if (choice === "work") return toWork();
		const uid = `tab-${api.get().seq + 1}`;
		const to: Split.Target | undefined = side
			? { pane: pane.uid, side }
			: flat
			? undefined
			: { pane: pane.uid };
		if (!api.open({ tab: uid, to, ...(side ? { fit } : {}) })) return;
		setMeta((meta) => ({ ...meta, [uid]: content(choice, chat) }));
		requestAnimationFrame(() => focus(uid));
	}

	// One tab per watched window, split to the right of the chat the first time.
	function watch(target: number, name: string) {
		// A relaunched app has a new window ID; its tab of the same name follows it.
		const open = api.get().tabs.find((uid) => {
			const value = meta[uid];
			return value?.type === "live" && (value.window === target || !!name && value.name === name);
		});
		if (open) {
			setMeta((meta) => ({
				...meta,
				[open]: { type: "live", window: target, ...(name ? { name } : undefined) },
			}));
			return activate(open);
		}
		const uid = `tab-${api.get().seq + 1}`;
		const pane = Split.host(api.get(), CHAT)?.uid;
		const side = !flat && Split.can(api.get(), { ...fit, open: { to: { pane, side: "right" } } });
		const to: Split.Target | undefined = side
			? { pane, side: "right" }
			: flat
			? undefined
			: { pane };
		if (!api.open({ tab: uid, to, ...(side ? { fit } : {}) })) {
			throw new Error("This Neuve window has no room for another tab");
		}
		setMeta((meta) => ({
			...meta,
			[uid]: { type: "live", window: target, ...(name ? { name } : undefined) },
		}));
	}

	function swap(uid: string, choice: Choice) {
		if (choice === "chat") {
			close(uid);
			return activate(CHAT);
		}
		if (choice === "work" && api.get().tabs.some((tab) => meta[tab]?.type === "work")) {
			close(uid);
			return toWork();
		}
		setMeta((meta) => ({ ...meta, [uid]: content(choice, chat) }));
		requestAnimationFrame(() => focus(uid));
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
		if (restoreFocus) requestAnimationFrame(() => focus(uid));
	}

	function update(uid: string, patch: Partial<Content>) {
		setMeta((meta) => {
			const value = meta[uid];
			if (!value) return meta;
			return { ...meta, [uid]: { ...value, ...patch } as Content };
		});
	}

	return {
		api,
		meta,
		view,
		grips,
		grid,
		flat,
		desktop,
		resize,
		nudge,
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
		resize,
		nudge,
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
	} = useLayout(props);

	function bar(pane: Split.Pane) {
		return {
			pane,
			actions: pane.uid === heads.at(-1)?.uid ? props.actions : undefined,
			items,
			flat,
			drag: ghost,
			drop: dnd.drop?.pane === pane.uid ? dnd.drop : undefined,
			onFork: (side: "right" | "bottom") => add(pane, "blank", side),
			can: (side: "right" | "bottom") => allow(pane, side),
			onSelect: (uid: string) => choose(uid, pane),
			choices: CHOICES.filter((choice) =>
				(choice !== "terminal" || props.terminals) && (choice !== "work" || props.work !== undefined)
				// A hosted service has no review desk, and may refuse to read a lane's changes.
				&& (!hosted || (choice !== "review" && (choice !== "diff" || props.changed !== undefined)))
			),
			onAdd: (choice: Choice) => add(pane, choice),
			onClose: close,
			onRename: rename,
			onStart: (event: PointerEvent<HTMLElement>, uid: string) => dnd.start(event, uid, pane.uid),
			onNav: nav,
		} satisfies BarProps;
	}

	// Review links in any tab, such as a reply in the chat, open the channel's Review tab.
	return (
		<ReviewLinkProvider value={link}>
			<TooltipProvider>
				<div className="grid min-h-0 min-w-0 flex-1 overflow-hidden contain-style" style={frame}>
					<Header>
						<div className="col-[1/-1] grid h-full min-w-0 [grid-template-columns:subgrid] overflow-hidden contain-style">
							{heads.map((pane) => (
								<Bar
									key={pane.uid}
									{...bar(pane)}
									edge={pane.area[1][0] !== "CS"}
									line={false}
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
								render={props.render}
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
								<Grip
									key={handle.uid}
									handle={handle}
									frozen={!!ghost}
									onStart={resize}
									onKey={nudge}
								/>
							))}
					</div>
					{drag && ghost
						&& createPortal(<Ghost item={drag} drag={ghost} ref={dnd.preview} />, document.body)}
				</div>
			</TooltipProvider>
		</ReviewLinkProvider>
	);
}
