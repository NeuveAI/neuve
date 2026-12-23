import type { ComponentPropsWithRef } from "react";

import { Facepile } from "../facepile/facepile";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";

import { RowMenu } from "./session-item-actions";
import { RowGlyph } from "./session-item-glyph";
import type { MoveTarget, SidebarRow } from "./session-item.types";

const PRESENCE_CAP = 3;
const PRESENCE_SIZE = 20;

export type SessionItemProps = ComponentPropsWithRef<"button"> & {
	data: SidebarRow;
	selected?: boolean;
	pinned?: boolean;
	onPin?: (data: SidebarRow) => void;
	onUnpin?: (data: SidebarRow) => void;
	onArchive?: (data: SidebarRow) => void;
	onFork?: (data: SidebarRow) => void;
	onInfo?: (data: SidebarRow) => void;
	onLeave?: (data: SidebarRow) => void;
	onDelete?: (data: SidebarRow) => void;
	onRebuild?: (data: SidebarRow) => void;
	onRename?: (data: SidebarRow) => void;
	onMoveTargets?: (data: SidebarRow) => Promise<MoveTarget[]>;
	onMove?: (data: SidebarRow, target: MoveTarget) => Promise<void>;
	/** Offered on rows whose capabilities include `compute`. */
	onCompute?: (data: SidebarRow, action: "start" | "stop") => void;
};

function avatar(member: SidebarRow["online"][number]) {
	return {
		src: member.avatar || `https://github.com/${member.id}.png?size=40`,
		alt: member.away ? `${member.name} (away)` : member.name,
		dimmed: member.away,
	};
}

/** People here in a channel or project; away people are dimmed, and the tooltip names everyone. */
export function Presence({ members }: { members: SidebarRow["online"] }) {
	if (members.length === 0) return null;

	let visible = members.map(avatar);

	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<span
						aria-label={`Here: ${visible.map((member) => member.alt).join(", ")}`}
						// The facepile sits inside the row's button; an empty title keeps the row's summary
						// tooltip from covering this one.
						title=""
						className="shrink-0 rounded-full"
					/>
				}
			>
				<Facepile avatars={visible} max={PRESENCE_CAP} size={PRESENCE_SIZE} />
			</TooltipTrigger>
			<TooltipContent side="right" sideOffset={8}>
				<span className="flex flex-col">
					{members.map((member) => (
						<span key={member.id}>
							{member.name}
							{member.away && <span className="text-background/60">{" "}away</span>}
						</span>
					))}
				</span>
			</TooltipContent>
		</Tooltip>
	);
}

type RowActions = Pick<
	SessionItemProps,
	| "onPin"
	| "onUnpin"
	| "onFork"
	| "onInfo"
	| "onLeave"
	| "onDelete"
	| "onArchive"
	| "onRename"
	| "onRebuild"
	| "onMoveTargets"
	| "onMove"
	| "onCompute"
>;

function actions(data: SidebarRow, props: RowActions): RowActions {
	if (data.kind === "lobby") return { onRebuild: props.onRebuild };
	let pins = { onPin: props.onPin, onUnpin: props.onUnpin };
	// Archived channels leave every group but Archived, so a pin would never show.
	let remove = {
		onArchive: data.capabilities?.archive === false ? undefined : props.onArchive,
		// A live channel's menu shows Delete disabled, with Archive first, so the path is findable.
		onDelete: data.capabilities?.delete === false ? undefined : props.onDelete,
	};
	if (data.lifecycle === "archived") return remove;
	return {
		...pins,
		...remove,
		onFork: data.capabilities?.fork === false ? undefined : props.onFork,
		onInfo: props.onInfo,
		onLeave: props.onLeave,
		onRename: data.capabilities?.rename === false ? undefined : props.onRename,
		...(data.capabilities?.move
			? { onMoveTargets: props.onMoveTargets, onMove: props.onMove }
			: {}),
		...(data.capabilities?.compute ? { onCompute: props.onCompute } : {}),
	};
}

/**
 * A single session row in the sidebar.
 */
export function SessionItem(
	{
		data,
		selected,
		pinned,
		onPin,
		onUnpin,
		onArchive,
		onFork,
		onInfo,
		onLeave,
		onDelete,
		onRebuild,
		onRename,
		onMoveTargets,
		onMove,
		onCompute,
		className,
		ref,
		...props
	}: SessionItemProps,
) {
	let menu = actions(data, {
		onPin,
		onUnpin,
		onFork,
		onInfo,
		onLeave,
		onDelete,
		onArchive,
		onRename,
		onRebuild,
		onMoveTargets,
		onMove,
		onCompute,
	});
	let status = selected ? "active" : undefined;
	let preview = data.summary && data.summary.length > 180
		? `${data.summary.slice(0, 177).trimEnd()}…`
		: data.summary;
	return (
		<RowMenu data={data} pinned={pinned} {...menu}>
			<div
				data-status={status}
				data-lifecycle={data.lifecycle}
				className={cn(
					"group/row relative z-0 w-full text-sm data-[status=active]:z-1",
					"-my-0.5 rounded-lg squircle",
					"not-data-[status=active]:hover:bg-background/50",
					"not-data-[status=active]:hover:backdrop-blur-[1px]",
					"group-data-[menu-open=true]/menu:not-data-[status=active]:bg-background/50",
					"group-data-[menu-open=true]/menu:not-data-[status=active]:backdrop-blur-[1px]",
				)}
			>
				<button
					ref={ref}
					type="button"
					data-status={status}
					data-lifecycle={data.lifecycle}
					aria-current={selected ? "page" : undefined}
					aria-description={preview}
					title={preview}
					className={cn(
						"relative flex h-[calc(var(--spacing)*8-2px)] w-full items-center gap-1.5 px-1 text-left",
						"rounded-lg squircle border border-transparent bg-clip-padding",
						"data-[status=active]:z-1 data-[status=active]:bg-popover/35 dark:data-[status=active]:bg-black/32",
						"data-[status=active]:backdrop-blur-[1px]",
						"data-[status=active]:selected-surface",
						"data-[status=active]:text-accent-text data-[status=active]:font-medium",
						"group-data-[primary=true]/menu:active:translate-y-px group-data-[primary=true]/menu:active:brightness-95",
						"outline-2 outline-offset-0 outline-transparent focus-visible:outline-ring/50",
						className,
					)}
					{...props}
				>
					<span className="@container grid size-6 place-items-center shrink-0 text-muted-foreground group-data-[status=active]/row:text-current/80 [&_svg]:size-4.5 [&_svg]:shrink-0">
						<RowGlyph data={data} selected={selected} />
					</span>
					<span className="min-w-0 truncate">{data.name}</span>
					<Presence members={data.online} />
				</button>
			</div>
		</RowMenu>
	);
}
