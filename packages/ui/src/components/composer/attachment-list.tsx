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
 * The files waiting to be sent, each a chip that shows a picture or its kind's icon, its whole name, and a button that removes it.
 * Removing one with the keyboard moves focus to the next chip's button. `onEmptied` runs when that was the last.
 */
function AttachmentList({ attachments, onRemove, onEmptied }: {
	attachments: Attachment[];
	onRemove: (id: string) => void;
	onEmptied?: () => void;
}) {
	if (!attachments.length) return null;

	return (
		<ul aria-label="Attachments" className="flex max-h-44 flex-wrap gap-1.5 overflow-y-auto px-2 pt-2">
			{attachments.map(({ id, name, preview }) => {
				let Icon = iconFor(name);
				return (
					<li key={id} className="flex min-h-8 max-w-full items-center rounded-lg border border-edge text-xs font-medium">
						{preview
							? <img src={preview} alt="" className="size-7.5 shrink-0 rounded-[7px] object-cover touch:ml-1.5" />
							: <Icon className="ml-2 size-3.5 shrink-0" aria-hidden />}
						<span className="min-w-0 py-1 pl-2 [overflow-wrap:anywhere]">{name}</span>
						<Button
							variant="ghost"
							size="icon"
							aria-label={`Remove ${name}`}
							onClick={({ detail, currentTarget }) => {
								let chip = currentTarget.closest("li")!;
								let next = chip.nextElementSibling ?? chip.previousElementSibling;
								onRemove(id);
								// A key's click counts no presses.
								if (detail) return;
								if (next) next.querySelector("button")!.focus();
								else onEmptied?.();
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
