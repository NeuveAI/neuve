import { useId } from "react";

import { ConfirmDialog } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";

/**
 * Removing only forgets the folder, so a person may turn the question off. The host refuses while
 * the project has channels, so then this says how to delete them instead of offering to remove.
 */
export function RemoveProject({ name, path, channels, onRemove, onCancel }: {
	name: string;
	path: string;
	/** This host's channels in it, counting archived ones. */
	channels: number;
	onRemove: (ask: boolean) => Promise<void>;
	onCancel: () => void;
}) {
	const id = useId();
	const [busy, setBusy] = useLocalAtom(() => false);
	const [skip, setSkip] = useLocalAtom(() => false);

	async function confirm() {
		setBusy(true);
		try {
			await onRemove(!skip);
		} finally {
			setBusy(false);
		}
	}

	if (channels) {
		const one = channels === 1;
		return (
			<ConfirmDialog
				title={`${name} still has ${one ? "a channel" : "channels"}`}
				description={`It has ${one ? "a channel" : `${channels} channels`}, counting archived ones. Archive ${
					one ? "it" : "each"
				} from its ⋯ menu, delete it from the Archived group, then remove the project.`}
				onCancel={onCancel}
			/>
		);
	}

	return (
		<ConfirmDialog
			title={`Remove ${name}?`}
			description={`Neuve forgets the project. Its files and lanes stay in ${path}, and opening the folder adds it back.`}
			action="Remove project"
			variant="destructive"
			busy={busy && "Removing…"}
			onConfirm={confirm}
			onCancel={onCancel}
		>
			<label htmlFor={id} className="flex w-fit items-center gap-2 text-xs touch:min-h-touch">
				<input
					id={id}
					type="checkbox"
					checked={skip}
					disabled={busy}
					onChange={(event) => setSkip(event.target.checked)}
				/>
				Don't ask again
			</label>
		</ConfirmDialog>
	);
}
