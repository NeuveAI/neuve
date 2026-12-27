import { useLocalAtom } from "../../hooks/use-local-atom";
import { type ActionProps, canTogglePin } from "./actions";
import type { MouseEvent, ReactNode } from "react";
import { useRef } from "react";

import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuGroup,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "../../ui/context-menu";

import type { MoveTarget, SidebarRow } from "./session-item.types";
import {
	IconArchive as ArchiveContent2,
	IconArchiveRestore as Unarchive,
	IconCloud as Cloud,
	IconExit as Leave,
	IconFork as Fork,
	IconHash as Hash,
	IconInfo as Info,
	IconPencil as Pencil,
	IconPin as Pin,
	IconPinOff as PinSlash,
	IconPlay as Play,
	IconRotate as Rebuild,
	IconStop as Stop,
	IconTrash as Trash,
} from "../../icons";

type RowMenuProps = ActionProps & {
	data: SidebarRow;
	onRename?: (data: SidebarRow) => void;
	onFork?: (data: SidebarRow) => void;
	onInfo?: (data: SidebarRow) => void;
	onLeave?: (data: SidebarRow) => void;
	onArchive?: (data: SidebarRow) => void;
	onDelete?: (data: SidebarRow) => void;
	onRebuild?: (data: SidebarRow) => void;
	onMoveTargets?: (data: SidebarRow) => Promise<MoveTarget[]>;
	onMove?: (data: SidebarRow, target: MoveTarget) => Promise<void>;
	onCompute?: (data: SidebarRow, action: "start" | "stop") => void;
	children: ReactNode;
};

const PLACES = { local: Hash, hosted: Cloud, cloud: Cloud };
// "Cloud" and "cloud workspace" alone don't say what moves, so each item says where tools run.
const HINTS = {
	local: "Chat and tools run on this Mac",
	hosted: "Chat moves; tools stay on this Mac",
	cloud: "Chat and tools move to a cloud container",
};

type Destinations =
	| { state: "loading" }
	| { state: "ready"; targets: MoveTarget[] }
	| { state: "error" };

function stop(event: MouseEvent<HTMLElement>) {
	event.stopPropagation();
}

function MoveSection(
	{ destinations, moving, onMove }: {
		destinations: Destinations;
		moving?: string;
		onMove: (target: MoveTarget) => void;
	},
) {
	return (
		<>
			<ContextMenuSeparator />
			<ContextMenuGroup>
				{destinations.state === "loading" && (
					<ContextMenuItem disabled>Loading destinations…</ContextMenuItem>
				)}
				{destinations.state === "error" && (
					<ContextMenuItem disabled>
						Couldn't load destinations
					</ContextMenuItem>
				)}
				{destinations.state === "ready" && destinations.targets.length === 0 && (
					<ContextMenuItem disabled>
						<span className="flex min-w-0 flex-1 flex-col">
							<span className="truncate">Move to… no available destinations</span>
							<span className="text-muted-foreground">
								Cloud compute and a GitHub repository let a channel move
							</span>
						</span>
					</ContextMenuItem>
				)}
				{destinations.state === "ready" && destinations.targets.map((target) => {
					const Icon = PLACES[target.place];
					return (
						<ContextMenuItem
							key={target.target}
							disabled={Boolean(moving)}
							onClick={(event) => {
								stop(event);
								onMove(target);
							}}
						>
							<Icon className="size-3.5 self-start mt-0.5" />
							<span className="flex min-w-0 flex-1 flex-col">
								<span className="truncate">Move to {target.label}</span>
								<span className="truncate text-muted-foreground">{HINTS[target.place]}</span>
							</span>
							{moving === target.target && (
								<span className="shrink-0 text-muted-foreground">Moving…</span>
							)}
						</ContextMenuItem>
					);
				})}
			</ContextMenuGroup>
			<ContextMenuSeparator />
		</>
	);
}

export function RowMenu(
	{
		data,
		pinned,
		onPin,
		onUnpin,
		onRename,
		onFork,
		onInfo,
		onLeave,
		onArchive,
		onDelete,
		onRebuild,
		onMoveTargets,
		onMove,
		onCompute,
		children,
	}: RowMenuProps,
) {
	let anchor = useRef<HTMLDivElement>(null);
	let request = useRef(0);
	let [open, setOpen] = useLocalAtom(() => false);
	let [primary, setPrimary] = useLocalAtom(() => true);
	let [destinations, setDestinations] = useLocalAtom<Destinations>(() => ({ state: "loading" }));
	let [moving, setMoving] = useLocalAtom<string | undefined>(() => undefined);
	let lobby = data.kind === "lobby";
	let archived = data.lifecycle === "archived";
	let movable = onMoveTargets && onMove;

	let leave = data.member ? onLeave : undefined;
	let canPin = canTogglePin({ pinned, onPin, onUnpin });
	// Actions that can't succeed on this row are hidden, so a row may be left with none to offer.
	let offered = lobby
		? Boolean(onRebuild)
		: archived
		? Boolean(onArchive || onDelete)
		: Boolean(canPin || onRename || onFork || onInfo || leave || movable || onCompute || onArchive);

	function pin(event: MouseEvent<HTMLElement>) {
		stop(event);
		if (pinned) onUnpin?.(data);
		else onPin?.(data);
	}

	function rename(event: MouseEvent<HTMLElement>) {
		stop(event);
		onRename?.(data);
	}

	function fork(event: MouseEvent<HTMLElement>) {
		stop(event);
		onFork?.(data);
	}

	function info(event: MouseEvent<HTMLElement>) {
		stop(event);
		onInfo?.(data);
	}

	function exit(event: MouseEvent<HTMLElement>) {
		stop(event);
		leave?.(data);
	}

	function archive(event: MouseEvent<HTMLElement>) {
		stop(event);
		onArchive?.(data);
	}

	function del(event: MouseEvent<HTMLElement>) {
		stop(event);
		onDelete?.(data);
	}

	function compute(event: MouseEvent<HTMLElement>, action: "start" | "stop") {
		stop(event);
		onCompute?.(data, action);
	}

	function rebuild(event: MouseEvent<HTMLElement>) {
		stop(event);
		onRebuild?.(data);
	}

	// Destinations depend on live services and idleness, so each opening asks again.
	function change(next: boolean) {
		setOpen(next);
		if (!next || !onMoveTargets) return;
		let id = ++request.current;
		setDestinations({ state: "loading" });
		onMoveTargets(data).then(
			(targets) => {
				if (id === request.current) setDestinations({ state: "ready", targets });
			},
			() => {
				if (id === request.current) setDestinations({ state: "error" });
			},
		);
	}

	function move(target: MoveTarget) {
		if (moving || !onMove) return;
		setMoving(target.target);
		onMove(data, target).finally(() => setMoving(undefined));
	}

	return (
		<ContextMenu disabled={!offered} onOpenChange={change}>
			<ContextMenuTrigger
				render={
					<div
						ref={anchor}
						data-menu-open={open ? "true" : undefined}
						data-primary={primary}
						onPointerDownCapture={event => setPrimary(event.button === 0 && !event.ctrlKey)}
						onKeyDownCapture={() => setPrimary(true)}
						className="group/menu"
					/>
				}
			>
				{children}
			</ContextMenuTrigger>
			<ContextMenuContent anchor={anchor} align="end">
				{!lobby && !archived && (
					<>
						<ContextMenuGroup>
							{canPin && (
								<ContextMenuItem onClick={pin}>
									{pinned ? <PinSlash className="size-3.5" /> : <Pin className="size-3.5" />}
									{pinned ? "Unpin channel" : "Pin channel"}
								</ContextMenuItem>
							)}
							{onRename && (
								<ContextMenuItem onClick={rename}>
									<Pencil className="size-3.5" />
									Rename channel
								</ContextMenuItem>
							)}
							{onFork && (
								<ContextMenuItem onClick={fork}>
									<Fork className="size-3.5" />
									Fork channel
								</ContextMenuItem>
							)}
							{onInfo && (
								<ContextMenuItem onClick={info}>
									<Info className="size-3.5" />
									Channel info
								</ContextMenuItem>
							)}
							{leave && (
								<ContextMenuItem onClick={exit}>
									<Leave className="size-3.5" />
									Leave channel
								</ContextMenuItem>
							)}
						</ContextMenuGroup>
						{movable && (
							<MoveSection destinations={destinations} moving={moving} onMove={move} />
						)}
						{onCompute && (
							<>
								<ContextMenuSeparator />
								<ContextMenuGroup>
									{data.stopped
										? (
											<ContextMenuItem
												onClick={(event) => compute(event, "start")}
											>
												<Play className="size-3.5" />
												Start compute
											</ContextMenuItem>
										)
										: (
											<ContextMenuItem
												onClick={(event) => compute(event, "stop")}
											>
												<Stop className="size-3.5" />
												Stop compute
											</ContextMenuItem>
										)}
								</ContextMenuGroup>
								<ContextMenuSeparator />
							</>
						)}
						{onArchive && (
							<ContextMenuItem variant="destructive" onClick={archive}>
								<ArchiveContent2 className="size-3.5" />
								Archive channel
							</ContextMenuItem>
						)}
						{onDelete && (
							<ContextMenuItem variant="destructive" disabled>
								<Trash className="size-3.5" />
								Delete channel
								<span className="ml-auto pl-3 text-muted-foreground">Archive first</span>
							</ContextMenuItem>
						)}
					</>
				)}
				{!lobby && archived && (
					<>
						{onArchive && (
							<ContextMenuItem onClick={archive}>
								<Unarchive className="size-3.5" />
								Unarchive channel
							</ContextMenuItem>
						)}
						{onDelete && (
							<ContextMenuItem variant="destructive" onClick={del}>
								<Trash className="size-3.5" />
								Delete channel
							</ContextMenuItem>
						)}
					</>
				)}
				{lobby && onRebuild && (
					<ContextMenuItem variant="destructive" onClick={rebuild}>
						<Rebuild className="size-3.5" />
						Rebuild Lobby
					</ContextMenuItem>
				)}
			</ContextMenuContent>
		</ContextMenu>
	);
}
