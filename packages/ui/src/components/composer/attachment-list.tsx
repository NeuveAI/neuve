import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar";

import { IconXMicro } from "../../icons";
import { iconFor } from "../../lib/file-icon";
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
 * They scroll once they take a quarter of the window that a phone's keyboard leaves, so that the text and Send stay in it.
 * Removing one with a key moves focus to the next chip's button. `onDone` runs after a press, or when that was the last, to take the focus back.
 */
function AttachmentList({ attachments, onRemove, onDone }: {
	attachments: Attachment[];
	onRemove: (id: string) => void;
	onDone?: () => void;
}) {
	if (!attachments.length) return null;

	return (
		<ul aria-label="Attachments" className="flex max-h-[min(--spacing(44),calc(var(--viewport-height,100dvh)/4))] shrink-0 flex-wrap gap-1.5 overflow-y-auto px-2 pt-2 pb-1">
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
