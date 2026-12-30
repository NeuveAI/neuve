import { useId, useMemo } from "react";

import type { ChannelAccess as Access, ChannelPermissions } from "@ace/channel/protocol";
import type { Listing, People } from "@ace/host/protocol";
import {
	Button,
	ChoiceCards,
	ConfirmDialog,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Textarea,
	toast,
} from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";

import { host } from "./host";
import { placement } from "./placement";
import { samePermissions } from "./transcript";

/** The host's limits on each list. */
const MAX_PATTERNS = 100;
const MAX_LENGTH = 512;

const LISTS = [
	{ key: "allow", label: "Allow", example: "git status *\nbun test *" },
	{ key: "ask", label: "Ask", example: "git push *\ngh pr merge *" },
	{ key: "deny", label: "Deny", example: "curl *\nnpm publish *" },
] as const;

type List = (typeof LISTS)[number]["key"];

export const ASK_FIRST = "Ask before running unmatched commands";

function patterns(text: string): string[] {
	return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function problem(list: string[]): string | undefined {
	if (list.length > MAX_PATTERNS) return `Up to ${MAX_PATTERNS} patterns.`;
	if (list.some((pattern) => pattern.length > MAX_LENGTH)) {
		return `Each pattern can be up to ${MAX_LENGTH} characters.`;
	}
}

export function sameAccess(a: Access, b: Access): boolean {
	return a.shared === b.shared && a.isolated === b.isolated && samePermissions(a.permissions, b.permissions);
}

/** Where Full access lets the channel's agents act, and as whom. */
export function fullAccessReach(
	channel: Listing,
	isolated: boolean | undefined,
	owner: boolean,
	people: People,
): string {
	if (isolated) return "inside this channel's sandbox";
	const place = placement(channel);
	if (place.kind === "workspace") return `on ${place.host}, which your team shares`;
	if (place.kind === "cloud") return `in this channel's cloud container on ${place.service}`;
	if (owner) return "on this machine as you, with your files, credentials and network";
	const name = people[channel.owner] || channel.owner.split("@")[0];
	const machine = place.kind === "local" ? place.host : place.workspace;
	return `on ${machine} as ${name}, with ${name}'s files, credentials and network`;
}

/**
 * The channel's permissions, editable by its owner and read-only for everyone else. The form keeps
 * what it was opened with, and every save names that access, so the host refuses a save made over
 * settings changed elsewhere, even one confirmed after they changed.
 */
export function PermissionsDialog({ channel, user, owner, access, people, onClose, onReopen }: {
	channel: Listing;
	user: string;
	owner: boolean;
	/** The access the watch reports now. */
	access: Access;
	people: People;
	onClose: () => void;
	onReopen: () => void;
}) {
	const id = useId();
	const opened = useMemo(() => access, []);
	const [mode, setMode] = useLocalAtom(() => opened.permissions.mode);
	const [text, setText] = useLocalAtom<Record<List, string>>(() => ({
		allow: opened.permissions.allow.join("\n"),
		ask: opened.permissions.ask.join("\n"),
		deny: opened.permissions.deny.join("\n"),
	}));
	const [confirming, setConfirming] = useLocalAtom(() => false);
	const [saving, setSaving] = useLocalAtom(() => false);

	const next: ChannelPermissions = {
		mode,
		allow: patterns(text.allow),
		ask: patterns(text.ask),
		deny: patterns(text.deny),
	};
	const problems = { allow: problem(next.allow), ask: problem(next.ask), deny: problem(next.deny) };
	const valid = !problems.allow && !problems.ask && !problems.deny;
	const changed = !samePermissions(next, opened.permissions);
	const stale = !sameAccess(opened, access);
	const reach = fullAccessReach(channel, opened.isolated, owner, people);
	const ready = owner && changed && valid && !stale && !saving;

	// Render only watch-confirmed values: the dialog closes once the host accepts the change.
	function send() {
		setConfirming(false);
		setSaving(true);
		host.channel(channel.id, { op: "permissions", author: user, permissions: next, previous: opened }).then(
			onClose,
			(error: Error) => toast.error("Could not change permissions", { description: error.message }),
		).finally(() => setSaving(false));
	}

	function save() {
		if (mode === "full-access" && opened.permissions.mode !== "full-access") setConfirming(true);
		else send();
	}

	const staleNotice = (
		<p role="alert" className="text-xs text-destructive">
			This channel's access changed since you opened Permissions. Reopen to edit the current settings.
		</p>
	);

	return (
		<Dialog open onOpenChange={(value) => value || saving || onClose()}>
			<DialogContent className="scroll-pb-20 gap-3 sm:max-w-md" initialFocus={owner ? undefined : "content"}>
				<DialogHeader>
					<DialogTitle>Permissions</DialogTitle>
					{!owner && <DialogDescription className="text-foreground">Only the channel owner can change this.</DialogDescription>}
				</DialogHeader>
				<form
					id={id}
					className="flex min-w-0 flex-col gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (ready) save();
					}}
				>
					<ChoiceCards
						label="Mode"
						value={mode}
						disabled={!owner || saving}
						onValueChange={setMode}
						choices={[
							{
								value: "default",
								title: "Default",
								detail: "Run routine work within each runtime's usual limits. Ask before actions like discarding changes.",
							},
							{ value: "ask", title: ASK_FIRST },
							{
								value: "full-access",
								title: "Full access",
								detail: `Run commands and file changes without asking, ${reach}, except where Ask and Deny rules apply.`,
							},
						]}
					/>
					<fieldset className="flex flex-col gap-2">
						<legend className="mb-1 text-xs font-medium">Shell command rules</legend>
						{LISTS.map(({ key, label, example }) => (
							<div key={key} className="flex flex-col gap-1">
								<label htmlFor={`${id}-${key}`} className="text-xs font-medium">
									{label}
								</label>
								<Textarea
									id={`${id}-${key}`}
									value={text[key]}
									readOnly={!owner || saving}
									spellCheck={false}
									autoCapitalize="off"
									autoCorrect="off"
									placeholder={owner ? example : "None"}
									aria-invalid={!!problems[key] || undefined}
									aria-describedby={problems[key] && `${id}-${key}-problem`}
									className="min-h-12 font-mono text-xs/relaxed"
									onChange={(event) => setText({ ...text, [key]: event.target.value })}
								/>
								{problems[key] && (
									<p id={`${id}-${key}-problem`} role="alert" className="text-xs text-destructive">
										{problems[key]}
									</p>
								)}
							</div>
						))}
					</fieldset>
				</form>
				{owner && stale && staleNotice}
				{/* Stays in view while the rules scroll under it, clear of the outline high contrast draws inside the dialog. */}
				<DialogFooter className="sticky -bottom-4 -mx-4 -mb-4 flex-row items-center justify-end border-t bg-popover px-4 py-3 forced-colors:[clip-path:inset(0_1px_1px_round_0_0_13px_13px)]">
					{!owner
						? <Button type="button" variant="outline" onClick={onClose}>Close</Button>
						: (
							<>
								<Button type="button" variant="outline" disabled={saving} onClick={onClose}>
									Cancel
								</Button>
								{stale
									? <Button type="button" onClick={onReopen}>Reopen</Button>
									: (
										<Button type="submit" form={id} disabled={!ready}>
											{saving ? "Saving…" : "Save"}
										</Button>
									)}
							</>
						)}
				</DialogFooter>
				<ConfirmDialog
					open={confirming}
					title="Turn on Full access?"
					description={
						<>
							Agents in this channel will run commands and change files without asking, {reach}, except where Ask and Deny rules apply.
							{opened.shared && " Teammates' runs in this channel get the same access."}
						</>
					}
					action="Turn on Full access"
					variant={opened.isolated ? "default" : "destructive"}
					disabled={stale}
					onConfirm={send}
					onCancel={() => setConfirming(false)}
				>
					{stale && staleNotice}
				</ConfirmDialog>
			</DialogContent>
		</Dialog>
	);
}
