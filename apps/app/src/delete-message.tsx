import { ConfirmDialog } from "@ace/ui";

type Props = {
	onDelete: () => void;
	onCancel: () => void;
};

/** Deleting can't be undone, and agents that already read the message keep what they read. */
export function DeleteMessage({ onDelete, onCancel }: Props) {
	return (
		<ConfirmDialog
			className="sm:max-w-90"
			title="Delete message?"
			description="Everyone in the channel sees that it was deleted. Agents won’t read it again, but runs that already read it keep what they learned."
			action="Delete message"
			variant="destructive"
			onConfirm={onDelete}
			onCancel={onCancel}
		/>
	);
}
