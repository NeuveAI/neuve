import { ConfirmDialog, type MoveTarget } from "@ace/ui";

const OUTCOMES = {
	local: "The channel runs on this host again. It keeps its chats, messages, and lanes.",
	hosted:
		"The channel becomes a hosted channel there, with this host as its workspace. It keeps its chats, messages, and lanes.",
	cloud:
		"Its tools then run in a container on the team's compute service, which starts from a fresh clone with the channel's lanes. Its agent first pushes any lane with unpushed work; untracked files stay on this Mac. It keeps its chats and messages, and can't move back yet.",
};

type Props = {
	name: string;
	place: MoveTarget["place"];
	label: string;
	onMove: () => void;
	onCancel: () => void;
};

/** A move changes where a channel runs and closes it until the move finishes, so it asks first. */
export function MoveChannel({ name, place, label, onMove, onCancel }: Props) {
	return (
		<ConfirmDialog
			title={`Move #${name} to ${label}?`}
			description={`${OUTCOMES[place]} Nobody can open it while it moves.`}
			action="Move channel"
			onConfirm={onMove}
			onCancel={onCancel}
		/>
	);
}
