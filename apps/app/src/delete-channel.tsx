import { CodeChip, ConfirmDialog } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";

type Props = {
	name: string;
	onDelete: () => Promise<void>;
	onCancel: () => void;
};

/** Deleting removes the channel's data for good (docs/data.md), so it always asks first. */
export function DeleteChannel({ name, onDelete, onCancel }: Props) {
	const [busy, setBusy] = useLocalAtom(() => false);

	async function confirm() {
		setBusy(true);
		try {
			await onDelete();
		} finally {
			setBusy(false);
		}
	}

	return (
		<ConfirmDialog
			title={`Delete #${name}?`}
			description={
				<>
					This permanently removes the channel’s messages, runs, chats, and tool results. Run{" "}
					<CodeChip>ace backup</CodeChip> first to keep a copy.
				</>
			}
			action="Delete channel"
			variant="destructive"
			busy={busy && "Deleting…"}
			onConfirm={confirm}
			onCancel={onCancel}
		/>
	);
}
