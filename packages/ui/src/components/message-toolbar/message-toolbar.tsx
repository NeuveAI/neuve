import { useLocalAtom } from "../../hooks/use-local-atom";
import { pick } from "../../lib/emoji";
import { type ComponentPropsWithRef, useEffect, useEffectEvent, useRef } from "react";

import { MessageToolbarButton } from "./message-toolbar-button";
import { cn } from "../../lib/utils";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import { EmojiPicker } from "../../ui/emoji-picker";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "../../ui/popover";
import { IconCopy, IconDots, IconLinkMicro, IconPencil, IconReact, IconTrash } from "../../icons";

type MessageToolbarProps = Omit<ComponentPropsWithRef<"div">, "onSelect"> & {
	/** Which edge the overflow menu should align to. */
	align?: "left" | "right";
	/** Whether the active message belongs to the current user — controls edit/delete visibility. */
	mine?: boolean;
	/** Whether the active message may be edited. Defaults to `mine`. */
	canEdit?: boolean;
	/** Disable unavailable actions while retaining the existing toolbar and menu. */
	actions?: Partial<Record<MessageToolbarAction["type"], boolean>>;
	/** Called when the user picks a toolbar action. */
	onAction: (action: MessageToolbarAction) => void;
	/** Reports picker/menu open state to the parent so it can keep the toolbar mounted. */
	onOpenChange?: (open: boolean) => void;
};

type MessageToolbarAction =
	| { type: "copy" }
	| { type: "delete" }
	| { type: "edit" }
	| { type: "permalink" }
	| { type: "react"; emoji: string };

/**
 * Compact message action strip shown in the timeline action row.
 */
function MessageToolbar(
	{
		align = "right",
		className,
		mine,
		canEdit = mine,
		actions,
		onAction,
		onOpenChange,
		...props
	}: MessageToolbarProps,
) {
	let [open, setOpen] = useLocalAtom(() => false);
	let [menu, setMenu] = useLocalAtom(() => false);
	let [popup, setPopup] = useLocalAtom(() => false);
	let button = useRef<HTMLButtonElement | null>(null);
	let edit = mine && canEdit;
	// A deleted message, or one in an archived channel, can't be deleted, so More drops Delete.
	let remove = mine && actions?.delete !== false;

	let shown = open || menu;
	// A popup removed while open does not report that it closed.
	let report = useEffectEvent((o: boolean) => onOpenChange?.(o));
	useEffect(() => {
		if (!shown) return;
		report(true);
		return () => report(false);
	}, [shown]);

	/** Opens the picker by the More button, once the menu has closed. */
	function showPicker() {
		setPopup(true);
		setOpen(true);
	}

	return (
		<div
			className={cn(
				"inline-flex shrink-0 items-center gap-0.5 rounded-full border border-border/70 bg-popover/95 p-0.5 text-popover-foreground shadow-[0_1px_2px_rgb(0_0_0/.08),0_4px_10px_-6px_rgb(0_0_0/.28)] backdrop-blur-md pointer-events-auto dark:shadow-[0_1px_2px_rgb(0_0_0/.28),0_6px_14px_-8px_rgb(0_0_0/.65)]",
				align === "left" && "flex-row-reverse",
				className,
			)}
			{...props}
		>
			<Popover
				open={open}
				onOpenChange={(next, details) => {
					// The menu that opens the picker gives focus back to its own button as it closes.
					if (details.reason === "focus-out" && details.event?.target === button.current) details.cancel();
					else setOpen(next);
				}}
			>
				<PopoverTrigger
					render={
						<MessageToolbarButton
							aria-label="Add reaction"
							disabled={actions?.react === false}
							className="hidden notouch:flex"
							icon={<IconReact className="size-3.5" />}
							onClick={() => setPopup(false)}
						/>
					}
				/>
				<PopoverContent
					anchor={popup ? button.current ?? undefined : undefined}
					side="top"
					align={align === "right" ? "end" : "start"}
					sideOffset={8}
					className="flex max-h-(--available-height) flex-col overflow-hidden p-0"
					initialFocus="none"
				>
					<EmojiPicker
						onSelect={(e) => {
							onAction({ type: "react", emoji: pick(e) });
							setOpen(false);
						}}
					/>
				</PopoverContent>
			</Popover>
			<MessageToolbarButton
				onClick={() => {
					onAction({ type: "copy" });
				}}
				aria-label="Copy"
				disabled={actions?.copy === false}
				className="hidden notouch:flex"
				icon={<IconCopy className="size-3.5" />}
			/>
			<MessageToolbarButton
				onClick={() => {
					onAction({ type: "permalink" });
				}}
				aria-label="Copy message link"
				disabled={actions?.permalink === false}
				className="hidden notouch:flex"
				icon={<IconLinkMicro className="size-3.5" />}
			/>
			<DropdownMenu open={menu} onOpenChange={(next) => setMenu(next)}>
				<DropdownMenuTrigger
					render={
						<MessageToolbarButton
							ref={button}
							active={menu}
							aria-label="More"
							className={!edit && !remove ? "notouch:hidden" : undefined}
							icon={<IconDots className="size-3.5" />}
						/>
					}
				/>
				<DropdownMenuContent
					align={align === "right" ? "end" : "start"}
					side="bottom"
					sideOffset={6}
					className="inline-40"
				>
					<DropdownMenuGroup>
						<DropdownMenuItem
							className="notouch:hidden"
							onClick={() => queueMicrotask(showPicker)}
							disabled={actions?.react === false}
						>
							<IconReact className="size-3.5" />
							Add reaction
						</DropdownMenuItem>
						<DropdownMenuItem
							className="notouch:hidden"
							onClick={() => {
								onAction({ type: "copy" });
							}}
							disabled={actions?.copy === false}
						>
							<IconCopy className="size-3.5" />
							Copy
						</DropdownMenuItem>
						<DropdownMenuItem
							className="notouch:hidden"
							onClick={() => {
								onAction({ type: "permalink" });
							}}
							disabled={actions?.permalink === false}
						>
							<IconLinkMicro className="size-3.5" />
							Copy link
						</DropdownMenuItem>
						{(edit || remove) && <DropdownMenuSeparator className="notouch:hidden" />}
						{edit && (
							<DropdownMenuItem
								onClick={() => {
									onAction({ type: "edit" });
								}}
								disabled={actions?.edit === false}
							>
								<IconPencil className="size-3.5" />
								Edit
							</DropdownMenuItem>
						)}
						{edit && remove && <DropdownMenuSeparator />}
						{remove && (
							<DropdownMenuItem
								variant="destructive"
								onClick={() => {
									onAction({ type: "delete" });
								}}
							>
								<IconTrash className="size-3.5" />
								Delete
							</DropdownMenuItem>
						)}
					</DropdownMenuGroup>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

export { MessageToolbar };
export type { MessageToolbarAction, MessageToolbarProps };
