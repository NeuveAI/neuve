import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar";

import { IconX } from "../../icons";
import { iconFor } from "../../lib/file-icon";
import { pressOnce } from "../../lib/press-once";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";

type Attachment = {
	/** Unique identifier. */
	id: string;
	/** Display name. */
	name: string;
	/** MIME type. */
	type: string;
	/** File size in bytes. */
	size?: number;
	/** Preview URL for a picture. */
	preview?: string;
	/** The added file, for reading contents that have no preview. */
	file?: File;
};

/** How far each tile of a run leans, in degrees. */
const LEAN = [-2, 1.5, -1, 2, -1.5];

/**
 * The files waiting to be sent, each a tile tucked behind the box that shows its picture, or its kind when there is none to show, its name as a hint that a press shows too, and a button that removes it.
 * The tiles rise while the pointer or the keyboard is on them, stand risen for a finger, and scroll sideways once they fill the row.
 * Removing one with a key moves focus to the next tile's button, or to the one before when it was the last in the row. `onDone` runs after a press, or when no tile is left, to take the focus back.
 */
function AttachmentList({ attachments, onRemove, onDone }: {
	attachments: Attachment[];
	onRemove: (id: string) => void;
	onDone?: () => void;
}) {
	if (!attachments.length) return null;

	return (
		<ul
			aria-label="Attachments"
			className="group/tray pointer-events-none row-start-1 -mt-9 touch:-mt-2.5 flex h-19.5 min-w-0 scrollbar-none gap-2 overflow-x-auto overflow-y-hidden px-3.5 pt-9"
		>
			{attachments.map(({ id, name, preview }, index) => {
				let Icon = iconFor(name);
				let kind = /\.(\w{1,5})$/.exec(name)?.[1];
				return (
					<Tooltip key={id} toggleable>
						<TooltipTrigger
							render={
								<li
									className="group/tile pointer-events-auto relative size-16 shrink-0 rotate-(--lean) rounded-lg bg-card shadow-[0_0_0_1px_rgb(28_26_22/0.14),0_2px_6px_-1px_rgb(28_26_22/0.2)] transition-[translate,rotate] duration-180 ease-[cubic-bezier(0.2,0,0,1)] fill-mode-backwards group-hover/tray:-translate-y-6.5 group-hover/tray:rotate-0 group-hover/tray:delay-150 touch:-translate-y-6.5 touch:rotate-0 group-focus-within/tray:-translate-y-6.5 group-focus-within/tray:rotate-0 group-focus-within/tray:delay-0 after:absolute after:inset-x-0 after:top-0 after:-bottom-7.5 after:-z-1 hover:z-2 motion-reduce:transition-none motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-4 dark:shadow-[0_0_0_1px_var(--edge)]"
									style={{ "--lean": `${LEAN[index % LEAN.length]}deg`, animationDelay: `${index * 50}ms` } as React.CSSProperties}
								/>
							}
						>
							<Avatar className="size-full">
								{preview && <AvatarImage src={preview} alt={name} className="size-16 rounded-lg object-cover" />}
								<AvatarFallback className="grid size-16 place-items-center rounded-lg bg-muted pb-5 text-ui font-semibold group-hover/tray:pb-0 group-focus-within/tray:pb-0 touch:pb-0">
									{kind ?? <Icon className="size-4" />}
								</AvatarFallback>
							</Avatar>
							<button
								type="button"
								aria-label={`Remove ${name}`}
								className="absolute -top-2 -right-2 grid size-6 place-items-center rounded-full opacity-0 transition-opacity duration-120 ease-out group-hover/tile:opacity-100 focus-visible:opacity-100 touch:-top-4.5 touch:-right-4.5 touch:size-touch touch:opacity-100"
								onKeyDown={pressOnce}
								onClick={({ detail, currentTarget }) => {
									let tile = currentTarget.closest("li")!;
									// A key's click counts no presses.
									let next = detail ? null : tile.nextElementSibling ?? tile.previousElementSibling;
									onRemove(id);
									if (next) next.querySelector("button")!.focus();
									else onDone?.();
								}}
							>
								<span className="grid size-6 place-items-center rounded-full border-2 border-card bg-foreground text-background"><IconX className="size-3" /></span>
							</button>
						</TooltipTrigger>
						<TooltipContent>{name}</TooltipContent>
					</Tooltip>
				);
			})}
		</ul>
	);
}

export { type Attachment, AttachmentList };
