import { useId, useState } from "react";

import type { ChannelPermissions } from "@ace/channel/protocol";
import type { Listing, People } from "@ace/host/protocol";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	toast,
} from "@ace/ui";

import { host } from "./host";
import { placement } from "./placement";
import { samePermissions } from "./transcript";

/** The host's limits on each list. */
const MAX_PATTERNS = 100;
const MAX_LENGTH = 512;

const LISTS = [
	{ key: "allow", label: "Allow", hint: "Run when every command matches.", example: "git status *\nbun test *" },
	{ key: "ask", label: "Ask", hint: "Ask every time. Unattended chats skip the command.", example: "git push *" },
	{ key: "deny", label: "Deny", hint: "Block even in Full access.", example: "curl *\nnpm publish *" },
] as const;

type List = (typeof LISTS)[number]["key"];

export const ASK_FIRST = "Ask before running unmatched commands";

/** What the host checks a change against: the access the person saw when they opened the dialog. */
export type Access = { permissions: ChannelPermissions; shared: boolean; isolated: boolean };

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
	const [opened] = useState(access);
	const [mode, setMode] = useState(opened.permissions.mode);
	const [text, setText] = useState<Record<List, string>>(() => ({
		allow: opened.permissions.allow.join("\n"),
		ask: opened.permissions.ask.join("\n"),
		deny: opened.permissions.deny.join("\n"),
	}));
	const [confirming, setConfirming] = useState(false);
	const [saving, setSaving] = useState(false);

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
	/** An allowed command reaches beyond the chat's folder on the host, which needs saying before saving. */
	const outside = !opened.isolated && next.allow.length > 0;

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
			<DialogContent className="max-h-[calc(100dvh-2rem)] gap-3 overflow-y-auto sm:max-w-md">
				<DialogHeader>
					<DialogTitle>Permissions</DialogTitle>
					<DialogDescription>
						For tasks and approved plans in this channel. Plan mode stays a separate, read-only session.
						Questions, plan approval and human-required review always go to a person.
					</DialogDescription>
				</DialogHeader>
				<form
					id={id}
					className="flex min-w-0 flex-col gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (ready) save();
					}}
				>
					<fieldset className="flex flex-col gap-1">
						<legend className="mb-1 text-xs font-medium">Mode</legend>
						<Mode
							name={`${id}-mode`}
							value="default"
							checked={mode === "default"}
							title="Default"
							detail="Use each runtime's usual permissions."
							disabled={!owner || saving}
							onChange={() => setMode("default")}
						/>
						<Mode
							name={`${id}-mode`}
							value="ask"
							checked={mode === "ask"}
							title={ASK_FIRST}
							disabled={!owner || saving}
							onChange={() => setMode("ask")}
						/>
						<Mode
							name={`${id}-mode`}
							value="full-access"
							checked={mode === "full-access"}
							title="Full access"
							detail={`Run commands and file changes without asking, ${reach}.`}
							disabled={!owner || saving}
							onChange={() => setMode("full-access")}
						/>
					</fieldset>
					<fieldset className="flex flex-col gap-2" aria-describedby={`${id}-rules`}>
						<legend className="text-xs font-medium">Shell command rules</legend>
						<p className="text-xs">
							One pattern per line. Use <code>*</code> for any text.
						</p>
						{LISTS.map(({ key, label, hint, example }) => (
							<div key={key} className="flex flex-col gap-1">
								<label htmlFor={`${id}-${key}`} className="text-xs">
									<span className="font-medium">{label}.</span> {hint}
								</label>
								<textarea
									id={`${id}-${key}`}
									rows={2}
									value={text[key]}
									readOnly={!owner || saving}
									spellCheck={false}
									autoCapitalize="off"
									autoCorrect="off"
									placeholder={owner ? example : "None"}
									aria-invalid={!!problems[key] || undefined}
									aria-describedby={[
										problems[key] && `${id}-${key}-problem`,
										key === "allow" && outside && `${id}-outside`,
									].filter(Boolean).join(" ") || undefined}
									className="min-h-10 w-full resize-y rounded-md squircle border border-input bg-input/20 px-2 py-1 font-mono text-xs/relaxed outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 read-only:bg-transparent aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:bg-input/30 dark:read-only:bg-transparent"
									onChange={(event) => setText({ ...text, [key]: event.target.value })}
								/>
								{problems[key] && (
									<p id={`${id}-${key}-problem`} role="alert" className="text-xs text-destructive">
										{problems[key]}
									</p>
								)}
								{key === "allow" && outside && (
									<p id={`${id}-outside`} className="text-xs">
										Codex can run allowed commands outside the chat's folder, {reach}.
									</p>
								)}
							</div>
						))}
						<details id={`${id}-rules`} className="text-xs">
							<summary className="cursor-pointer font-medium">How rules match</summary>
							<ul className="mt-1 flex list-disc flex-col gap-1 pl-4">
								<li>
									<code>git status *</code> also matches <code>git status</code>.
								</li>
								<li>
									Deny wins over Ask, and Ask over Allow. Neuve's built-in blocks on destructive
									commands always apply.
								</li>
								<li>An Allow covers only that command, not a separate permission for another action.</li>
								<li>Rules check the command an agent runs, not what a script it starts does.</li>
								<li>Save while the channel is idle.</li>
							</ul>
						</details>
					</fieldset>
				</form>
				{owner && stale && staleNotice}
				<DialogFooter className="items-center">
					{!owner
						? (
							<>
								<p className="mr-auto text-xs">Only the channel owner can change these.</p>
								<Button type="button" variant="outline" onClick={onClose}>Close</Button>
							</>
						)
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
				<Dialog open={confirming} onOpenChange={setConfirming}>
					<DialogContent className="gap-3 sm:max-w-80" showCloseButton={false}>
						<DialogHeader>
							<DialogTitle>Turn on Full access?</DialogTitle>
							<DialogDescription>
								Agents in this channel will run commands and change files without asking, {reach}.
								{opened.shared && " Teammates' runs in this channel get the same access."}
							</DialogDescription>
						</DialogHeader>
						{stale && staleNotice}
						<DialogFooter>
							<Button type="button" variant="outline" onClick={() => setConfirming(false)}>
								Cancel
							</Button>
							<Button
								type="button"
								variant={opened.isolated ? "default" : "destructive"}
								disabled={stale}
								onClick={send}
							>
								Turn on Full access
							</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>
			</DialogContent>
		</Dialog>
	);
}

function Mode({ name, value, checked, disabled, title, detail, onChange }: {
	name: string;
	value: ChannelPermissions["mode"];
	checked: boolean;
	disabled: boolean;
	title: string;
	detail?: string;
	onChange: () => void;
}) {
	return (
		<label className="flex cursor-pointer items-start gap-2 rounded-md squircle border border-border px-2 py-1.5 transition-colors has-checked:border-primary has-checked:bg-primary/5 has-disabled:cursor-default has-focus-visible:ring-2 has-focus-visible:ring-ring/30 dark:has-checked:bg-primary/10">
			<input
				type="radio"
				name={name}
				value={value}
				checked={checked}
				disabled={disabled}
				onChange={onChange}
				className="mt-0.5 accent-primary"
			/>
			<span className="min-w-0 text-xs wrap-anywhere">
				<span className="font-medium">{title}.</span>
				{detail && ` ${detail}`}
			</span>
		</label>
	);
}
