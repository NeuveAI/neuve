import { useLocalAtom } from "../../hooks/use-local-atom";
import { SessionOptions } from "./session-options";
const EMPTY_REPOS: SessionSidebarRepo[] = [];

import type { ComponentPropsWithRef, MouseEvent, ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";
import { atom } from "jotai";
import { useAtom } from "jotai/react";
import * as format from "../../lib/format";
import { AnimatePresence, m as motion, useReducedMotion } from "motion/react";

import { Presence } from "../presence/presence";
import { SessionItem } from "../session-item/session-item";
import { channelsNeedPerson, countNeedingPerson } from "../session-item/session-row";
import type { MoveTarget, SidebarRow } from "../session-item/session-item.types";
import { middle } from "../../lib/truncate";
import { cn } from "../../lib/utils";
import { SMALL_FONT } from "../blocks/constants";
import { Avatar, AvatarFallback, AvatarImage } from "../../ui/avatar";
import { Button } from "../../ui/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuTrigger,
} from "../../ui/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import { Skeleton } from "../../ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import {
	IconArchive,
	IconArrowDownToLine,
	IconCheck,
	IconChevronDown,
	IconPlus,
	IconRows,
	IconTrash,
	IconUsers,
	IconX,
} from "../../icons";

export type SessionSidebarGroupId =
	| "pinned"
	| "mine"
	| "team"
	| "inactive"
	| "archived"
	| `project:${string}`
	/** A teammate's channels by owner, with `:archived` for their archived ones. */
	| `team:${string}`;

export type SessionSidebarGroup = {
	id: SessionSidebarGroupId;
	label: string;
	/** A teammate who owns the group's channels; the label shortens first so it stays visible. */
	owner?: string;
	/** Follows the label and is never truncated with it, such as Offline. */
	note?: string;
	rows: SidebarRow[];
	/** Preserve caller ordering for ranked or hierarchical groups. */
	sort?: "creation" | "none";
	collapsed?: boolean;
	onNewSession?: () => void;
	/** Forget the project's folder on this host; its files stay. */
	onRemove?: () => void;
};

export type SessionSidebarRepo = {
	id: string;
	kind?: "project" | "all";
	name: string;
	org: string;
	avatar?: string;
	/** Shown on hover, such as the project's full path. */
	title?: string;
	/** The picker offers removing it when `onRepoRemove` is provided. */
	removable?: boolean;
};

export type SessionSidebarProps = Omit<ComponentPropsWithRef<"aside">, "children" | "onSelect"> & {
	projectName?: string;
	/** People here in the selected project, shown beside the project picker. */
	here?: SidebarRow["online"];
	repos?: SessionSidebarRepo[];
	selectedRepoId?: SessionSidebarRepo["id"];
	groups: SessionSidebarGroup[];
	lobby?: SidebarRow;
	loading?: boolean;
	selectedUid?: SidebarRow["uid"];
	onRepoChange?: (repo: SessionSidebarRepo) => void;
	onRepoRemove?: (repo: SessionSidebarRepo) => void;
	onSelect?: (row: SidebarRow) => void;
	onPin?: (row: SidebarRow) => void;
	onUnpin?: (row: SidebarRow) => void;
	onArchive?: (row: SidebarRow) => void;
	/** When provided, the channels header's context menu offers "Archive inactive". */
	onArchiveInactive?: () => void;
	/** When provided, the channels header's menus offer "Share project…". */
	onShareProject?: () => void;
	onFork?: (row: SidebarRow) => void;
	onInfo?: (row: SidebarRow) => void;
	onLeave?: (row: SidebarRow) => void;
	onDelete?: (row: SidebarRow) => void;
	onRebuildLobby?: (row: SidebarRow) => void;
	onRename?: (row: SidebarRow) => void;
	/** Rows whose capabilities allow moving list these destinations as "Move to …" items. */
	onMoveTargets?: (row: SidebarRow) => Promise<MoveTarget[]>;
	onMove?: (row: SidebarRow, target: MoveTarget) => Promise<void>;
	onCompute?: (row: SidebarRow, action: "start" | "stop") => void;
	onToggleGroup?: (id: SessionSidebarGroupId) => void;
	onNewSession?: () => void;
	/** When provided, a "…" menu button appears offering "Continue a pull request…". */
	onContinuePr?: () => void;
	/** When provided, the "…" menu offers "Start from an issue…". */
	onStartIssue?: () => void;
	onAddRepo?: () => void;
	/** When provided, the project menu offers "Clone from URL…" beside "Open folder…". */
	onCloneRepo?: () => void;
	groupHeaderClassName?: string;
	empty?: ReactNode;
};

const CHEVRON_TRANSITION = { duration: 0.15, ease: "easeOut" as const };
const CHEVRON_TRANSITION_REDUCED = { duration: 0, ease: "easeOut" as const };
const GROUP_TRANSITION = { duration: 0.18, ease: "easeOut" as const };
const GROUP_TRANSITION_REDUCED = { duration: 0, ease: "easeOut" as const };
const PANE_TRANSITION = { type: "spring" as const, duration: 0.28, bounce: 0 };
const PANE_TRANSITION_REDUCED = { duration: 0 };

function count(groups: SessionSidebarGroup[]) {
	return groups.reduce((total, group) => total + group.rows.length, 0);
}

function byCreation(a: SidebarRow, b: SidebarRow) {
	return b.createdAt - a.createdAt || b.uid.localeCompare(a.uid);
}

function rowKey(row: SidebarRow) {
	return row.renderKey ?? row.uid;
}

function fallback(name: string) {
	return name.charAt(0).toUpperCase();
}

function byOrg(repos: SessionSidebarRepo[]) {
	let groups = new Map<string, SessionSidebarRepo[]>();
	for (let repo of repos) {
		if (repo.kind === "all") continue;
		let list = groups.get(repo.org);
		if (list) list.push(repo);
		else groups.set(repo.org, [repo]);
	}
	return [...groups];
}

function RepoAvatar({ repo, className }: { repo: SessionSidebarRepo; className?: string }) {
	if (repo.kind === "all") return <IconRows className={cn("size-4", className)} aria-hidden />;
	let name = repo.org || repo.name;
	let source = repo.avatar || (repo.org ? format.avatar(repo.org) : undefined);
	return (
		<Avatar size="sm" className={className}>
			{source && <AvatarImage src={source} alt={name} />}
			<AvatarFallback>{fallback(name)}</AvatarFallback>
		</Avatar>
	);
}

function RepoName({ name, title }: { name: string; title?: string }) {
	let root = useRef<HTMLSpanElement>(null);
	let [label, setLabel] = useLocalAtom(() => name);

	useLayoutEffect(() => {
		function update() {
			let outer = root.current;
			if (!outer) return;
			let font = typeof getComputedStyle === "undefined"
				? SMALL_FONT
				: getComputedStyle(outer).font || SMALL_FONT;
			setLabel(middle(name, outer.clientWidth, font));
		}

		update();
		let observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
		if (root.current) observer?.observe(root.current);
		return () => {
			observer?.disconnect();
		};
	}, [name]);

	return (
		<span ref={root} className="min-w-0 flex-1 overflow-hidden whitespace-nowrap font-medium">
			<span
				title={title || (label === name ? undefined : name)}
				className="inline-block max-w-full align-bottom"
			>
				{label}
			</span>
		</span>
	);
}

function RepoRow({ repo, selected, onRepoChange, onRepoRemove }: {
	repo: SessionSidebarRepo;
	selected: boolean;
	onRepoChange?: (repo: SessionSidebarRepo) => void;
	onRepoRemove?: (repo: SessionSidebarRepo) => void;
}) {
	function remove(event: MouseEvent<HTMLButtonElement>) {
		event.preventDefault();
		event.stopPropagation();
		onRepoRemove?.(repo);
	}

	return (
		<DropdownMenuItem
			className={cn(
				"group/repo pr-1.5 hover:bg-muted/50 focus:bg-muted/50 data-highlighted:bg-muted/50",
				selected && "bg-muted hover:bg-muted focus:bg-muted data-highlighted:bg-muted",
			)}
			onClick={() => onRepoChange?.(repo)}
			onKeyDown={event => {
				if (event.target !== event.currentTarget || !onRepoRemove) return;
				if (event.key !== "Delete" && event.key !== "Backspace") return;
				event.preventDefault();
				event.stopPropagation();
				onRepoRemove(repo);
			}}
		>
			<RepoName name={repo.name} title={repo.title} />
			<span className="relative grid size-5 shrink-0 place-items-center">
				{selected && (
					<IconCheck className="size-3.5 transition-opacity duration-150 ease-out group-hover/repo:opacity-0" />
				)}
				{onRepoRemove && (
					<Tooltip>
						<TooltipTrigger
							render={
								<button
									type="button"
									aria-label={`Remove ${repo.name}`}
									className="pointer-events-none absolute grid size-6 place-items-center rounded-md text-muted-foreground opacity-0 transition-[background-color,color,opacity] duration-150 ease-out hover:bg-foreground/10 hover:text-foreground focus-visible:bg-foreground/10 focus-visible:text-foreground group-hover/repo:text-foreground group-hover/repo:pointer-events-auto group-hover/repo:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
									onPointerDown={(event) => event.stopPropagation()}
									onMouseUp={(event) => event.stopPropagation()}
									onKeyDown={event => {
										if (event.key === "Enter" || event.key === " ") event.stopPropagation();
									}}
									onKeyUp={event => {
										if (event.key === "Enter" || event.key === " ") event.stopPropagation();
									}}
									onClick={remove}
								/>
							}
						>
							<IconX className="size-3" />
						</TooltipTrigger>
						<TooltipContent side="right" sideOffset={8}>
							Remove project
						</TooltipContent>
					</Tooltip>
				)}
			</span>
		</DropdownMenuItem>
	);
}

/** The shared project menu used by the session sidebar and project dashboard. */
export function ProjectPicker(
	{
		projectName,
		repos = EMPTY_REPOS,
		selectedRepoId,
		onRepoChange,
		onRepoRemove,
		onAddRepo,
		onCloneRepo,
		trigger,
		children,
	}: {
		projectName?: string;
		repos?: SessionSidebarRepo[];
		selectedRepoId?: SessionSidebarRepo["id"];
		onRepoChange?: (repo: SessionSidebarRepo) => void;
		onRepoRemove?: (repo: SessionSidebarRepo) => void;
		onAddRepo?: () => void;
		onCloneRepo?: () => void;
		trigger?: ReactElement;
		children?: ReactNode;
	},
) {
	let selected = repos.find((repo) => repo.id === selectedRepoId) ?? repos[0];
	let orgGroups = useMemo(() => byOrg(repos), [repos]);
	let all = repos.find((repo) => repo.kind === "all");

	if (!selected) {
		return <div className="truncate text-sm font-medium">{projectName ?? "Projects"}</div>;
	}
	let name = selected.org ? `${selected.org}/${selected.name}` : selected.name;

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				title={selected.title}
				render={trigger || (
					<Button
						variant="ghost"
						className="-ml-1 h-7 w-[calc(100%+6px)] min-w-0 max-w-none justify-start gap-1.5 py-0 pr-2 pl-1.5 text-sidebar-foreground hover:bg-background/50 aria-expanded:bg-background/50"
						aria-label={`Select project, currently ${name}`}
					/>
				)}
			>
				{children || (
					<>
						<RepoAvatar repo={selected} />
						<span className="min-w-0 truncate text-xs/relaxed font-medium">{selected.name}</span>
						<IconChevronDown
							strokeWidth={3.3}
							className="ml-auto size-2.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-in-out motion-reduce:transition-none group-data-open/button:rotate-180"
						/>
					</>
				)}
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				sideOffset={6}
				className="max-h-[400px] inline-[186px] select-none"
			>
				{all && (
					<>
						<RepoRow repo={all} selected={all.id === selected.id} onRepoChange={onRepoChange} />
						<DropdownMenuSeparator className="my-0.5" />
					</>
				)}
				{(onAddRepo || onCloneRepo) && (
					<>
						{onAddRepo && (
							<DropdownMenuItem className={cn("mt-0", !onCloneRepo && "mb-1")} onClick={onAddRepo}>
								<IconPlus className="size-3.5 text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate">Open folder…</span>
							</DropdownMenuItem>
						)}
						{onCloneRepo && (
							<DropdownMenuItem className="mt-0 mb-1" onClick={onCloneRepo}>
								<IconArrowDownToLine className="size-3.5 text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate">Clone from URL…</span>
							</DropdownMenuItem>
						)}
						{orgGroups.length > 0 && <DropdownMenuSeparator className="my-0.5" />}
					</>
				)}
				{orgGroups.map(([org, list], index) => (
					<DropdownMenuGroup
						key={org}
						className={index === orgGroups.length - 1 ? "mb-0.5" : undefined}
					>
						{index > 0 && <DropdownMenuSeparator className="my-1.5" />}
						<DropdownMenuLabel className="py-1 pr-2 pl-2">
							<span className="truncate">{org || "Projects"}</span>
						</DropdownMenuLabel>
						{list.map((repo) => (
							<RepoRow
								key={repo.id}
								repo={repo}
								selected={repo.id === selected.id}
								onRepoChange={onRepoChange}
								onRepoRemove={repo.removable ? onRepoRemove : undefined}
							/>
						))}
					</DropdownMenuGroup>
				))}
				{selected.removable && onRepoRemove && (
					<>
						<DropdownMenuSeparator className="my-0.5" />
						<DropdownMenuItem onClick={() => onRepoRemove(selected)}>Remove project…</DropdownMenuItem>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** The group's whole name, for hover and screen readers when the header shortens it. */
const name = (group: SessionSidebarGroup) =>
	group.owner ? `${group.label} · ${group.owner}` : group.label;

function GroupHeaderContent({ group, collapsed }: {
	group: SessionSidebarGroup;
	collapsed: boolean;
}) {
	let reduced = useReducedMotion();

	return (
		<>
			{group.id === "archived" && (
				<IconArchive
					aria-hidden
					className="size-3.5 shrink-0"
				/>
			)}
			<span className="flex min-w-0">
				<span className="truncate">{group.label}</span>
				{group.owner && <span className="shrink-0 whitespace-pre">{` · ${group.owner}`}</span>}
				{group.note && <span className="shrink-0 whitespace-pre">{` · ${group.note}`}</span>}
			</span>
			<motion.span
				aria-hidden
				initial={false}
				animate={{ rotate: collapsed ? -90 : 0 }}
				transition={reduced ? CHEVRON_TRANSITION_REDUCED : CHEVRON_TRANSITION}
				className="grid size-2.5 shrink-0 place-items-center opacity-0 touch:opacity-100 transition-opacity duration-150 ease-out motion-reduce:transition-none group-hover/header:opacity-100 group-focus-visible/header:opacity-100"
			>
				<IconChevronDown
					strokeWidth={3.3}
					className="size-2.5"
				/>
			</motion.span>
		</>
	);
}

function GroupRows({
	rows,
	pinned,
	archived,
	selectedUid,
	onSelect,
	onPin,
	onUnpin,
	onArchive,
	onFork,
	onInfo,
	onLeave,
	onDelete,
	onRename,
	onMoveTargets,
	onMove,
	onCompute,
}: {
	rows: SidebarRow[];
	pinned: boolean;
	archived: boolean;
	selectedUid?: SidebarRow["uid"];
	onSelect?: (row: SidebarRow) => void;
	onPin?: (row: SidebarRow) => void;
	onUnpin?: (row: SidebarRow) => void;
	onArchive?: (row: SidebarRow) => void;
	onFork?: (row: SidebarRow) => void;
	onInfo?: (row: SidebarRow) => void;
	onLeave?: (row: SidebarRow) => void;
	onDelete?: (row: SidebarRow) => void;
	onRename?: (row: SidebarRow) => void;
	onMoveTargets?: (row: SidebarRow) => Promise<MoveTarget[]>;
	onMove?: (row: SidebarRow, target: MoveTarget) => Promise<void>;
	onCompute?: (row: SidebarRow, action: "start" | "stop") => void;
}) {
	return (
		<div className={cn("px-1.5 pb-2", archived ? "pt-0" : "pt-1")}>
			{rows.map((row) => (
				<SessionItem
					key={rowKey(row)}
					data={row}
					style={row.depth
						? { paddingInlineStart: `calc(var(--spacing) * ${1 + row.depth * 3})` }
						: undefined}
					selected={row.uid === selectedUid}
					pinned={pinned}
					onPin={onPin}
					onUnpin={onUnpin}
					onArchive={onArchive}
					onFork={onFork}
					onInfo={onInfo}
					onLeave={onLeave}
					onDelete={onDelete}
					onRename={onRename}
					onMoveTargets={onMoveTargets}
					onMove={onMove}
					onCompute={onCompute}
					// SessionItem is not memoized, and selecting still needs row identity.
					// Keep this local until SessionItem grows a dedicated onSelect prop.
					onClick={() => onSelect?.(row)}
				/>
			))}
		</div>
	);
}

function Group({
	group,
	selectedUid,
	onSelect,
	onPin,
	onUnpin,
	onArchive,
	onArchiveInactive,
	onShareProject,
	onFork,
	onInfo,
	onLeave,
	onDelete,
	onToggleGroup,
	onNewSession,
	onContinuePr,
	onStartIssue,
	groupHeaderClassName,
	showHeader = true,
	full = false,
	onRename,
	onMoveTargets,
	onMove,
	onCompute,
}: {
	group: SessionSidebarGroup;
	selectedUid?: SidebarRow["uid"];
	onSelect?: (row: SidebarRow) => void;
	onPin?: (row: SidebarRow) => void;
	onUnpin?: (row: SidebarRow) => void;
	onArchive?: (row: SidebarRow) => void;
	onFork?: (row: SidebarRow) => void;
	onInfo?: (row: SidebarRow) => void;
	onLeave?: (row: SidebarRow) => void;
	onDelete?: (row: SidebarRow) => void;
	onRename?: (row: SidebarRow) => void;
	onMoveTargets?: (row: SidebarRow) => Promise<MoveTarget[]>;
	onMove?: (row: SidebarRow, target: MoveTarget) => Promise<void>;
	onCompute?: (row: SidebarRow, action: "start" | "stop") => void;
	onArchiveInactive?: () => void;
	onShareProject?: () => void;
	onToggleGroup?: (id: SessionSidebarGroupId) => void;
	onNewSession?: () => void;
	onContinuePr?: () => void;
	onStartIssue?: () => void;
	groupHeaderClassName?: string;
	showHeader?: boolean;
	full?: boolean;
}) {
	let pinned = group.id === "pinned";
	let archived = group.id === "archived";
	let rows = useMemo(
		() =>
			pinned || group.sort === "none" || group.rows.some(row => row.depth !== undefined)
				? group.rows
				: [...group.rows].sort(byCreation),
		[group.rows, group.sort, pinned],
	);
	let onPinRow = archived ? undefined : onPin;
	let collapsed = showHeader && Boolean(group.collapsed);
	let needy = collapsed ? countNeedingPerson(rows, selectedUid) : 0;
	let need = needy > 0 ? channelsNeedPerson(needy) : undefined;
	let content = useId();
	let reduced = useReducedMotion();
	let transition = reduced ? GROUP_TRANSITION_REDUCED : GROUP_TRANSITION;
	let header = useRef<HTMLDivElement>(null);
	let panel = useRef<HTMLDivElement>(null);
	let action = group.onNewSession || (group.id === "mine" ? onNewSession : undefined);
	let actionLabel = group.id.startsWith("project:")
		? `New channel in ${group.label}`
		: "New channel";
	let archiveInactive = group.id === "mine" ? onArchiveInactive : undefined;
	let shareProject = group.id === "mine" ? onShareProject : undefined;
	let create = useCallback(() => {
		if (collapsed) onToggleGroup?.(group.id);
		action?.();
	}, [action, collapsed, group.id, onToggleGroup]);
	// With larger text the buttons are no wider than a finger, so that "Channels" keeps its last letter.
	let actionButtonClassName =
		"size-6 touch:@max-[10.6rem]/header:min-w-[44px] border border-transparent bg-clip-padding text-muted-foreground shadow-none hover:border-edge hover:bg-background/50 hover:text-sidebar-foreground";

	useEffect(() => {
		let button = header.current;

		if (!showHeader || !archived || collapsed) {
			if (button) delete button.dataset.shadow;
			return;
		}

		let root = panel.current;
		if (!root) return;

		let update = () => {
			if (!button) return;
			if (root.scrollTop > 0) button.dataset.shadow = "true";
			else delete button.dataset.shadow;
		};

		update();
		root.addEventListener("scroll", update, { passive: true });
		return () => root.removeEventListener("scroll", update);
	}, [archived, collapsed, rows.length, showHeader]);

	let body = (
		<GroupRows
			rows={rows}
			pinned={pinned}
			archived={archived}
			selectedUid={selectedUid}
			onSelect={onSelect}
			onPin={onPinRow}
			onUnpin={onUnpin}
			onArchive={onArchive}
			onFork={onFork}
			onInfo={onInfo}
			onLeave={onLeave}
			onDelete={onDelete}
			onRename={onRename}
			onMoveTargets={onMoveTargets}
			onMove={onMove}
			onCompute={onCompute}
		/>
	);
	let panelClassName = cn(
		"overflow-hidden",
		archived
			&& "scroll-fade min-h-0 flex-1 [--focus-offset:-2px]",
	);

	return (
		<motion.section
			layout="position"
			transition={transition}
			data-group={group.id}
			className={cn(
				"relative min-w-0",
				full && "flex min-h-0 flex-1 flex-col overflow-hidden",
				archived && !full && "flex max-h-[min(45vh,18rem)] min-h-0 flex-col overflow-hidden",
			)}
		>
			{showHeader && (
				<ContextMenu>
					<ContextMenuTrigger
						disabled={!archiveInactive && !shareProject && !group.onRemove}
						render={
							<div
								ref={header}
								data-group-header
								className={cn(
									"@container/header sticky top-0 z-20 ml-[5px] mr-[3px] flex min-h-7 touch:min-h-11.5 w-[calc(100%-8px)] items-center rounded-md border border-transparent bg-transparent pr-1 touch:pr-2.25 pl-[9px] text-xs font-medium text-muted-foreground shadow-none transition-[background-color,border-color,box-shadow] duration-150 data-[shadow=true]:border-edge data-[shadow=true]:bg-sidebar data-[shadow=true]:shadow-surface",
									groupHeaderClassName,
								)}
							/>
						}
					>
						<button
							type="button"
							aria-label={`${collapsed ? "Expand" : "Collapse"} ${name(group)}${
								group.note ? `, ${group.note}` : ""
							}${need ? `, ${need}` : ""}`}
							title={[name(group), group.note].filter(Boolean).join(" · ")}
							aria-expanded={!collapsed}
							aria-controls={content}
							onClick={() => onToggleGroup?.(group.id)}
							className="group/header flex min-w-0 flex-1 flex-col items-start justify-center self-stretch rounded-md py-1 pr-2 @max-[10.6rem]/header:pr-0 text-left transition-colors duration-150 -outline-offset-2"
						>
							<span className="flex max-w-full min-w-0 items-center gap-2 @max-[10.6rem]/header:gap-0.5">
								<GroupHeaderContent
									group={group}
									collapsed={collapsed}
								/>
							</span>
							{need && <span className="font-medium text-person">{need}</span>}
						</button>
						{action && (
							<div className="flex items-center gap-0.5 @max-[10.6rem]/header:gap-0">
								<Tooltip>
									<TooltipTrigger
										render={
											<Button
												size="icon-sm"
												variant="ghost"
												className={actionButtonClassName}
												aria-label={actionLabel}
												onClick={create}
											>
												<IconPlus className="size-3.5" />
											</Button>
										}
									/>
									<TooltipContent side="right">{actionLabel}</TooltipContent>
								</Tooltip>
								{group.id === "mine" && (
									<SessionOptions
										className={actionButtonClassName}
										onContinuePr={onContinuePr}
										onStartIssue={onStartIssue}
										onArchiveInactive={archiveInactive}
										onShareProject={shareProject}
										onRemoveProject={group.onRemove}
									/>
								)}
							</div>
						)}
					</ContextMenuTrigger>
					<ContextMenuContent className="inline-40">
						{archiveInactive && (
							<ContextMenuItem onClick={archiveInactive}>
								<IconArchive className="size-3.5" />
								Archive inactive
							</ContextMenuItem>
						)}
						{shareProject && (
							<ContextMenuItem onClick={shareProject}>
								<IconUsers className="size-3.5" />
								Share project…
							</ContextMenuItem>
						)}
						{group.onRemove && (
							<ContextMenuItem onClick={group.onRemove}>
								<IconTrash className="size-3.5" />
								Remove project…
							</ContextMenuItem>
						)}
					</ContextMenuContent>
				</ContextMenu>
			)}
			<AnimatePresence initial={false} mode="popLayout">
				{!collapsed && (
					<motion.div
						ref={panel}
						key="rows"
						id={content}
						layoutScroll={archived}
						layout="position"
						initial={reduced ? false : { opacity: 0 }}
						animate={{ opacity: 1 }}
						exit={{ opacity: 0 }}
						transition={transition}
						className={panelClassName}
					>
						{body}
					</motion.div>
				)}
			</AnimatePresence>
		</motion.section>
	);
}

function LoadingRows() {
	return (
		<div aria-label="Loading channels" aria-busy="true" className="flex flex-col gap-2">
			<LoadingGroup rows={2} labelWidth="w-12" />
			<LoadingGroup rows={3} labelWidth="w-24" />
			<LoadingGroup rows={2} labelWidth="w-20" />
		</div>
	);
}

function LoadingGroup({ rows, labelWidth }: { rows: number; labelWidth: string }) {
	let placeholder = "bg-sidebar-accent/80 dark:bg-sidebar-accent";

	return (
		<section>
			<div className="flex h-7 items-center px-2 pt-1.5 pl-3.5">
				<Skeleton className={cn("h-3", placeholder, labelWidth)} />
			</div>
			<div className="pt-1 pr-1.5 pb-1 pl-2.5">
				{Array.from(
					{ length: rows },
					(_, index) => (
						<div key={index} className="-my-0.5 flex h-8 items-center px-1 touch:my-0 touch:h-touch">
							<Skeleton
								className={cn(
									"h-4 min-w-0 flex-1",
									placeholder,
									index === rows - 1 && "max-w-36",
									index === 0 && "max-w-44",
								)}
							/>
						</div>
					),
				)}
			</div>
		</section>
	);
}

function DefaultEmpty({ onNewSession }: Pick<SessionSidebarProps, "onNewSession">) {
	return (
		<div className="flex h-full min-h-40 flex-col items-center justify-center gap-3 px-6 pb-16 text-center">
			<div className="text-sm font-medium text-sidebar-foreground">No channels yet</div>
			<Button size="sm" onClick={onNewSession}>New channel</Button>
		</div>
	);
}

function ArchiveButton({ onClick }: { onClick: () => void }) {
	return (
		<button
			type="button"
			aria-label="Show archived channels"
			onClick={onClick}
			className="group/archive mx-[5px] flex h-7 touch:h-touch w-[calc(100%-8px)] items-center gap-2 rounded-lg px-2 text-left text-xs font-medium text-muted-foreground transition-[background-color,color,scale] duration-150 ease-out motion-reduce:transition-colors hover:bg-background/50 hover:text-sidebar-foreground motion-safe:active:scale-[0.96] -outline-offset-2"
		>
			<IconArchive aria-hidden className="size-3.5 shrink-0" />
			<span className="min-w-0 flex-1 truncate">Archived</span>
			<IconChevronDown
				aria-hidden
				strokeWidth={3.3}
				className="size-2.5 shrink-0 -rotate-90 transition-transform duration-150 ease-out motion-reduce:transition-none motion-safe:group-hover/archive:translate-x-0.5"
			/>
		</button>
	);
}

function ArchivedHeader({ onBack }: { onBack: () => void }) {
	return (
		<div className="flex shrink-0 flex-col border-b border-border/60 dark:border-border/50">
			<button
				type="button"
				aria-label="Back to active channels"
				onClick={onBack}
				className="group/back mx-[5px] flex h-7 touch:h-touch w-[calc(100%-8px)] min-w-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-[background-color,color,scale] duration-150 ease-out motion-reduce:transition-colors hover:bg-background/50 hover:text-sidebar-foreground motion-safe:active:scale-[0.96] -outline-offset-2"
			>
				<IconChevronDown
					aria-hidden
					strokeWidth={3.3}
					className="size-2.5 shrink-0 rotate-90 transition-transform duration-150 ease-out motion-reduce:transition-none motion-safe:group-hover/back:-translate-x-0.5"
				/>
				<span className="truncate">Back</span>
			</button>
			<div className="mx-[5px] flex h-7 w-[calc(100%-8px)] min-w-0 items-center rounded-md px-2 text-xs font-medium text-muted-foreground">
				<span className="min-w-0 truncate">Archived</span>
			</div>
		</div>
	);
}

export function ProjectSidebar({
	projectName,
	here,
	repos,
	selectedRepoId,
	onRepoChange,
	onRepoRemove,
	onAddRepo,
	onCloneRepo,
	children,
	className,
	...props
}:
	& ComponentPropsWithRef<"aside">
	& Pick<
		SessionSidebarProps,
		| "projectName"
		| "here"
		| "repos"
		| "selectedRepoId"
		| "onRepoChange"
		| "onRepoRemove"
		| "onAddRepo"
		| "onCloneRepo"
	>)
{
	return (
		<aside
			className={cn(
				"flex h-full w-64 min-w-56 flex-col overflow-hidden bg-sidebar text-sidebar-foreground select-none",
				className,
			)}
			{...props}
		>
			<header className="flex h-10.5 touch:h-13 shrink-0 items-center border-b border-border/60 pr-2 pl-3 dark:border-transparent">
				<div className="flex min-w-0 flex-1 translate-y-0.5 touch:translate-y-0 items-center">
					<ProjectPicker
						projectName={projectName}
						repos={repos}
						selectedRepoId={selectedRepoId}
						onRepoChange={onRepoChange}
						onRepoRemove={onRepoRemove}
						onAddRepo={onAddRepo}
						onCloneRepo={onCloneRepo}
					/>
				</div>
				{here && <Presence members={here} />}
			</header>
			{children}
		</aside>
	);
}

function partition(groups: SessionSidebarGroup[], create: boolean) {
	let total = count(groups);
	let archived = groups.find((group) => group.id === "archived" && group.rows.length > 0);
	let visible = groups.filter((group) =>
		group.id !== "archived"
		&& (group.rows.length > 0 || group.onNewSession || (group.id === "mine" && create))
	);
	let hasCreateAction = visible.some((group) =>
		group.onNewSession || (group.id === "mine" && create)
	);
	let visibleKey = visible.map((group) =>
		`${group.id}:${group.collapsed ? 1 : 0}:${group.rows.length}`
	).join("|");
	return { total, archived, visible, hasCreateAction, visibleKey };
}

type GroupActions = Omit<ComponentPropsWithRef<typeof Group>, "group">;

function SessionRows({
	loading,
	total,
	hasCreateAction,
	empty,
	lobby,
	onRebuildLobby,
	selectLobby,
	visible,
	actions,
}: Pick<SessionSidebarProps, "loading" | "empty" | "lobby" | "onRebuildLobby"> & {
	total: number;
	hasCreateAction: boolean;
	selectLobby: () => void;
	visible: SessionSidebarGroup[];
	actions: GroupActions;
}) {
	let { onNewSession, selectedUid } = actions;
	return (loading
		? <LoadingRows />
		: total === 0 && !hasCreateAction
		? (empty ?? <DefaultEmpty onNewSession={onNewSession} />)
		: (
			<>
				{lobby && (
					<div className="pr-1.5 pl-[7px] pt-2 pb-1.5">
						<SessionItem
							data={lobby}
							selected={lobby.uid === selectedUid}
							onClick={selectLobby}
							onRebuild={onRebuildLobby}
						/>
					</div>
				)}
				{visible.map((group) => <Group key={group.id} group={group} {...actions} />)}
			</>
		));
}

export function SessionSidebar(
	{
		projectName,
		repos,
		selectedRepoId,
		groups,
		lobby,
		loading,
		selectedUid,
		onRepoChange,
		onRepoRemove,
		onSelect,
		onPin,
		onUnpin,
		onArchive,
		onArchiveInactive,
		onShareProject,
		onFork,
		onInfo,
		onLeave,
		onDelete,
		onRebuildLobby,
		onRename,
		onMoveTargets,
		onMove,
		onCompute,
		onToggleGroup,
		onNewSession,
		onContinuePr,
		onStartIssue,
		onAddRepo,
		onCloneRepo,
		groupHeaderClassName,
		empty,
		className,
		ref,
		...props
	}: SessionSidebarProps,
) {
	let { total: rows, archived, visible, hasCreateAction, visibleKey } = partition(
		groups,
		!!onNewSession,
	);
	let total = rows + (lobby ? 1 : 0);
	let hasArchived = Boolean(archived);
	let key = `${lobby ? lobby.uid : ""}|${visibleKey}`;
	let viewport = useRef<HTMLDivElement>(null);
	let reduced = useReducedMotion();
	// Keyed so the view returns to active when the archived group goes away.
	let source = useMemo(() => atom<"active" | "archived">("active"), [hasArchived]);
	let [view, setView] = useAtom(source);
	let selectLobby = useCallback(() => {
		if (lobby) onSelect?.(lobby);
	}, [lobby, onSelect]);

	useEffect(() => {
		let root = viewport.current;
		if (!root) return;

		let update = () => {
			let rootRect = root.getBoundingClientRect();
			let groups = root.querySelectorAll<HTMLElement>(":scope > section[data-group]");

			for (let group of groups) {
				let header = group.querySelector<HTMLElement>(":scope > [data-group-header]");
				let button = header?.querySelector<HTMLButtonElement>("button[aria-expanded]");
				if (!header || !button || button.getAttribute("aria-expanded") !== "true") {
					if (header) delete header.dataset.shadow;
					continue;
				}

				let rect = group.getBoundingClientRect();
				let top = rect.top - rootRect.top + root.scrollTop;
				let next = root.scrollTop > top + 1 && root.scrollTop < top + group.offsetHeight - 1;
				if (next) header.dataset.shadow = "true";
				else delete header.dataset.shadow;
			}
		};

		update();
		root.addEventListener("scroll", update, { passive: true });
		window.addEventListener("resize", update, { passive: true });
		return () => {
			root.removeEventListener("scroll", update);
			window.removeEventListener("resize", update);
		};
	}, [key]);

	let actions: GroupActions = {
		selectedUid,
		onSelect,
		onPin,
		onUnpin,
		onArchive,
		onArchiveInactive,
		onShareProject,
		onFork,
		onInfo,
		onLeave,
		onDelete,
		onRename,
		onMoveTargets,
		onMove,
		onCompute,
		onToggleGroup,
		onNewSession,
		onContinuePr,
		onStartIssue,
		groupHeaderClassName,
	};

	return (
		<ProjectSidebar
			ref={ref}
			className={className}
			projectName={projectName}
			repos={repos}
			selectedRepoId={selectedRepoId}
			onRepoChange={onRepoChange}
			onRepoRemove={onRepoRemove}
			onAddRepo={onAddRepo}
			onCloneRepo={onCloneRepo}
			{...props}
		>
			<div className="relative min-h-0 flex-1 overflow-hidden">
				<motion.div
					initial={false}
					animate={{ x: view === "archived" ? "-100%" : "0%" }}
					transition={reduced ? PANE_TRANSITION_REDUCED : PANE_TRANSITION}
					className="flex h-full min-h-0 w-full"
				>
					<div
						aria-hidden={view !== "active"}
						inert={view !== "active" ? true : undefined}
						className="flex h-full min-h-0 w-full shrink-0 flex-col"
					>
						<motion.div
							ref={viewport}
							layoutScroll
							className="scroll-fade min-h-0 flex-1 [--focus-offset:-2px]"
						>
							<SessionRows
								loading={loading}
								total={total}
								hasCreateAction={hasCreateAction}
								empty={empty}
								lobby={lobby}
								onRebuildLobby={onRebuildLobby}
								selectLobby={selectLobby}
								visible={visible}
								actions={actions}
							/>
						</motion.div>
						{!loading && total > 0 && archived && (
							<div className="shrink-0 border-t border-border/70 pt-1 pb-2 dark:border-border/50">
								<ArchiveButton onClick={() => setView("archived")} />
							</div>
						)}
					</div>
					<div
						aria-hidden={view !== "archived"}
						inert={view !== "archived" ? true : undefined}
						className="flex h-full min-h-0 w-full shrink-0 flex-col"
					>
						{archived && (
							<>
								<ArchivedHeader onBack={() => setView("active")} />
								<Group group={archived} {...actions} showHeader={false} full />
							</>
						)}
					</div>
				</motion.div>
			</div>
		</ProjectSidebar>
	);
}
