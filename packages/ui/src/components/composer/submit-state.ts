/** What the submit button does now, and its one name. `busyLabel` names what submission waits on. */
export function submitState(
	{ busy, busyLabel = "Starting channel", editing, empty, plan, recording }: {
		busy: boolean;
		busyLabel?: string;
		editing: boolean;
		empty: boolean;
		plan: boolean;
		recording: boolean;
	},
) {
	let mode: "loading" | "stop" | "edit" | "mic" | "plan" | "send" = busy
		? "loading"
		: recording
		? "stop"
		: editing
		? "edit"
		: empty
		? "mic"
		: plan
		? "plan"
		: "send";
	let label = mode === "loading"
		? busyLabel
		: mode === "mic"
		? "Record"
		: mode === "stop"
		? "Stop recording"
		: mode === "edit"
		? "Save edit"
		: "Send";

	return { label, mode };
}
