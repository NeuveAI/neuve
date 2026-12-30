import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar";

import { IconXMicro } from "../../icons";
import { iconFor } from "../../lib/file-icon";
import { pressOnce } from "../../lib/press-once";
import { Button } from "../../ui/button";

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

/**
 * The files waiting to be sent, each a chip that shows its picture, or its kind's icon when there is none to show, its whole name, and a button that removes it.
 * They scroll once they take a quarter of the size container the box is in, so that the text and Send stay in it.
 * Removing one with a key moves focus to the next chip's button, or to the one before when it was the last in the row. `onDone` runs after a press, or when no chip is left, to take the focus back.
 */
function AttachmentList({ attachments, onRemove, onDone }: {
	attachments: Attachment[];
	onRemove: (id: string) => void;
	onDone?: () => void;
}) {
	if (!attachments.length) return null;

	return (
		<ul aria-label="Attachments" className="row-start-1 flex max-h-[min(--spacing(44),25cqh)] shrink-0 flex-wrap gap-1.5 overflow-y-auto px-2 pt-2 pb-1">
			{attachments.map(({ id, name, preview }) => {
				let Icon = iconFor(name);
				return (
					<li key={id} className="flex min-h-8 max-w-full items-center rounded-lg border border-edge text-xs font-medium">
						<Avatar className="relative shrink-0">
							{preview && <AvatarImage src={preview} alt="" className="size-7.5 rounded-[7px] object-cover touch:ml-1.5" />}
							<AvatarFallback aria-hidden><Icon className="ml-2 size-3.5" /></AvatarFallback>
						</Avatar>
						<span className="min-w-0 py-1 pl-2 [overflow-wrap:anywhere]">{name}</span>
						<Button
							variant="ghost"
							size="icon"
							aria-label={`Remove ${name}`}
							onKeyDown={pressOnce}
							onClick={({ detail, currentTarget }) => {
								let chip = currentTarget.closest("li")!;
								// A key's click counts no presses.
								let next = detail ? null : chip.nextElementSibling ?? chip.previousElementSibling;
								onRemove(id);
								if (next) next.querySelector("button")!.focus();
								else onDone?.();
							}}
						>
							<IconXMicro />
						</Button>
					</li>
				);
			})}
		</ul>
	);
}

export { type Attachment, AttachmentList };
