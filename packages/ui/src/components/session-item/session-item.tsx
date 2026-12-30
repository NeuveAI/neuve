import type { ComponentPropsWithRef } from "react";

import { cn } from "../../lib/utils";

import { RowMenu } from "./session-item-actions";
import { SessionRow } from "./session-row";
import type { MoveTarget, SidebarRow } from "./session-item.types";

type SessionItemProps = ComponentPropsWithRef<"button"> & {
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
	return (
		<RowMenu data={data} pinned={pinned} {...menu}>
			{(open) => (
				<div
					data-status={status}
					data-lifecycle={data.lifecycle}
					className={cn(
						"group/row relative z-0 w-full text-sm data-[status=active]:z-1",
						"-my-0.5 touch:my-0 rounded-lg",
						"not-data-[status=active]:hover:bg-background/50",
						"not-data-[status=active]:hover:backdrop-blur-[1px]",
						"group-data-[menu-open=true]/menu:not-data-[status=active]:bg-background/50",
						"group-data-[menu-open=true]/menu:not-data-[status=active]:backdrop-blur-[1px]",
					)}
				>
					<SessionRow
						ref={ref}
						data={data}
						selected={selected}
						quiet={open}
						data-status={status}
						data-lifecycle={data.lifecycle}
						className={cn(
							"relative touch:min-h-touch touch:justify-center px-2 py-1",
							"rounded-lg border border-transparent bg-clip-padding",
							"data-[status=active]:z-1 data-[status=active]:bg-background",
							"data-[status=active]:selected-surface",
							"data-[status=active]:text-accent-text data-[status=active]:font-medium",
							"-outline-offset-2 motion-safe:group-data-[primary=true]/menu:active:translate-y-px group-data-[primary=true]/menu:active:brightness-95",
							className,
						)}
						{...props}
					/>
				</div>
			)}
		</RowMenu>
	);
}
