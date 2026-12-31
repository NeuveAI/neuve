import { CodeChip, ConfirmDialog } from "@ace/ui";

type Props = {
	name: string;
	/** Commands in progress in the channel's terminals. */
	commands: string[];
	onArchive: () => void;
	onCancel: () => void;
};

/** Archiving hangs up the channel's terminals, so it asks first while one is running a command. */
export function ArchiveChannel({ name, commands, onArchive, onCancel }: Props) {
	const list = [...new Set(commands)].join(", ");
	const count = commands.length === 1 ? "A terminal is" : `${commands.length} terminals are`;
	return (
		<ConfirmDialog
			title={`Archive #${name}?`}
			description={
				<>
					{count} still running <CodeChip>{list}</CodeChip>. Archiving ends {commands.length === 1
						? "it"
						: "them"}.
				</>
			}
			action="Archive channel"
			variant="destructive"
			onConfirm={onArchive}
			onCancel={onCancel}
		/>
	);
}
