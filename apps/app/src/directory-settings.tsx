import { atom, useAtom } from "jotai";
import { type ReactNode, useMemo } from "react";

import { Button, Input } from "@ace/ui";
import { recordTime } from "@ace/ui/time";
import { type Diagnostics, type Share, TEAM } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { desktop } from "./desktop";
import { FolderRow } from "./folder-chooser";
import { host } from "./host";
import { useDiagnostics } from "./host-settings";
import { parse } from "./invite";
import { CREATE_DIRECTORY, People, useRoster } from "./onboarding";
import { Confirm, Group, Page, Problem, Row, Status, Value } from "./settings-layout";
import { DirectoryHosts, OpenTeamLink, TEAM_SETUP } from "./team-setup";

const SETUP = "https://github.com/githubnext/ace/blob/main/docs/setup.md#team-directory";

/** What each service the directory can name offers, since an unnamed one leaves no trace elsewhere. */
const services = [
	{ key: "hosted", label: "Hosted channels", offers: "Move to cloud in a channel's menu" },
	{ key: "app", label: "Web app", offers: "Neuve in a browser on other devices" },
	{ key: "compute", label: "Cloud compute", offers: "Run in cloud for new channels" },
] as const;

const secrets = {
	keychain: "Saved in Keychain",
	environment: "From the environment",
	missing: "Not set",
	unavailable: "Keychain access needed",
};

const tailnet = {
	missing: "Not installed",
	offline: "Disconnected",
	running: "Connected",
	error: "Couldn't check",
};

export function TeamSettings({ active }: { active: boolean }) {
	const checks = useDiagnostics(active);
	const checked = checks.value;
	const [restart, setRestart] = useLocalAtom<{ busy?: boolean; error?: string }>(() => ({}));

	async function restartHelper() {
		if (!desktop) return;
		setRestart({ busy: true });
		try {
			await desktop.helper("restart");
			setRestart({});
		} catch (error) {
			setRestart({ error: (error as Error).message });
		}
		checks.refresh();
	}

	return (
		<Page>
			<Group>
				<OpenTeamLink />
			</Group>
			<Group
				title="On your tailnet"
				action={
					<Button
						variant="ghost"
						size="sm"
						disabled={!checks.open}
						onClick={() => checks.refresh(true)}
					>
						Refresh
					</Button>
				}
			>
				{checked && (
					<>
						<Row
							label="Tailscale"
							description={checked.tailscale.loopback
								? "Loopback only, so teammates can't reach this host"
								: checked.tailscale.restart
								? `${checked.tailscale.name}. Neuve Helper started before this tailnet was connected; restart it to use the tailnet.`
								: checked.tailscale.name}
							footer={
								<>
									{checked.tailscale.error && <Problem>{checked.tailscale.error}</Problem>}
									{restart.busy && <Status>Restarting Neuve Helper…</Status>}
									{restart.error && <Problem>{restart.error}</Problem>}
								</>
							}
						>
							<Value>
								{checked.tailscale.restart ? "Restart needed" : tailnet[checked.tailscale.state]}
							</Value>
							{checked.tailscale.restart && desktop && (
								<Button
									variant="outline"
									disabled={restart.busy}
									onClick={() => void restartHelper()}
								>
									Restart
								</Button>
							)}
						</Row>
						<TeamDirectory directory={checked.directory} onChange={() => checks.refresh()} />
						<Row
							label="Team setup"
							description="Ask a teammate's host to let you in, or deploy a directory to Cloudflare or Fly.io."
						>
							<Button
								variant="outline"
								onClick={() =>
									window.dispatchEvent(new CustomEvent(TEAM_SETUP, { detail: "team" }))}
							>
								Set up…
							</Button>
						</Row>
					</>
				)}
			</Group>
			{checked?.directory.url && (
				<Group title="In the directory">
					<DirectoryHosts directory={checked.directory} self={checked.tailscale.name} />
				</Group>
			)}
			{checks.open && <TeamPeople />}
			{checked?.directory.url && checked.directory.synced && !served(checked.directory) && (
				<TeamServices services={checked.directory.services} />
			)}
			{!checks.open
				? <Status>Waiting for Neuve Helper…</Status>
				: !checked && !checks.error && <Status>Checking…</Status>}
			{checks.error && checks.open && <Problem>{checks.error}</Problem>}
		</Page>
	);
}

function Setup({ children }: { children: ReactNode }) {
	return (
		<a
			href={SETUP}
			target="_blank"
			rel="noopener noreferrer"
			className="rounded-sm underline hover:text-foreground"
		>
			{children}
		</a>
	);
}

/** Which services the joined directory names; whoever deployed it sets the rest up. */
function TeamServices({ services: named }: { services: Diagnostics["directory"]["services"] }) {
	return (
		<Group title="Team services">
			{services.map(({ key, label, offers }) => (
				<Row key={key} label={label} description={offers}>
					<Value>{named[key] ? URL.parse(named[key])?.host || named[key] : "Not set up"}</Value>
				</Row>
			))}
			{services.some(({ key }) => !named[key]) && (
				<div className="py-3">
					<Status>
						Whoever deployed the directory can add the rest. <Setup>Set up team services</Setup>
					</Status>
				</div>
			)}
		</Group>
	);
}

/** Everyone running Ace on the tailnet; adding someone means adding them to the tailnet. */
function TeamPeople() {
	const roster = useRoster();
	return (
		<Group
			title="People"
			action={
				<Button
					size="sm"
					variant="outline"
					onClick={() => window.dispatchEvent(new Event("ace:add-teammate"))}
				>
					Add a teammate
				</Button>
			}
		>
			<div className="py-3">
				<People roster={roster} />
			</div>
		</Group>
	);
}

/** A directory a host serves on the tailnet needs no secret, and so has no invite. */
function served(directory: Diagnostics["directory"]): boolean {
	return directory.serving || URL.parse(directory.url || "")?.pathname === "/directory";
}

/** Each shared project and who it is shared with, as "b-sandbox with the team; ace with rivera". */
function shared(shares: Share[]): string {
	const projects = new Map<string, string[]>();
	for (const { project, person } of shares) {
		const name = project.startsWith("github:")
			? project.slice("github:".length)
			: (JSON.parse(project) as [string, string])[1].replace(/\/+$/, "").split("/").pop()!;
		const people = projects.get(name) || [];
		people.push(person === TEAM ? "the team" : person);
		projects.set(name, people);
	}
	return [...projects].map(([name, people]) => `${name} with ${people.join(", ")}`).join("; ");
}

/**
 * `row` keeps each result beside the control that caused it. `joined` is whether `message` says
 * this host is in a directory, so a join or leave made elsewhere, as with `ace directory`, hides it.
 */
type Action = {
	row?: "directory" | "storage" | "secret";
	busy?: string;
	error?: string;
	message?: string;
	joined?: boolean;
};

/** One Team page's own question about its directory, and the last move of it. */
const directoryState = () => ({
	/** The one question being asked. */
	confirm: atom<"leave" | "forget" | "stop" | "disconnect" | undefined>(undefined),
	/** Where the last move put the directory, shown until the host reports again. */
	moved: atom<{ from: Diagnostics["directory"]; folder: string | null } | undefined>(undefined),
});

const link =
	"rounded-sm underline hover:text-foreground";

/** Join, change, move, or leave the team's directory, and save or remove the team's shared secret. */
function TeamDirectory(
	{ directory, onChange }: { directory: Diagnostics["directory"]; onChange: () => void },
) {
	const state = useMemo(directoryState, []);
	const [editing, setEditing] = useLocalAtom(() => false);
	const [url, setUrl] = useLocalAtom(() => "");
	const [secret, setSecret] = useLocalAtom(() => "");
	const [confirm, setConfirm] = useAtom(state.confirm);
	/** Stopping deletes the shares, or leaves them on a missing drive. A question about one never answers the other. */
	const stop = directory.storageMissing ? "disconnect" : "stop";
	const tailnet = served(directory);
	const [action, setAction] = useLocalAtom<Action>(() => ({}));
	const saved = directory.secret.source === "keychain" || directory.secret.source === "environment";
	const movable = directory.serving && directory.storageFolder !== undefined;
	const [moved, setMoved] = useAtom(state.moved);
	const folder = moved?.from === directory ? moved.folder : directory.storageFolder;

	async function run(
		row: Action["row"],
		busy: string,
		message: string,
		request: () => Promise<unknown>,
		joined?: boolean,
	) {
		setAction({ row, busy });
		try {
			await request();
			setEditing(false);
			setSecret("");
			setConfirm(undefined);
			setAction({ row, message, joined });
		} catch (error) {
			setAction({ row, error: (error as Error).message });
		}
		onChange();
	}

	/** Moves the directory this host serves to `folder`, or to the default when null. Rejects if the host refuses. */
	async function move(folder: string | null) {
		setAction({ row: "storage", busy: "Moving the directory…" });
		try {
			await host.request({ op: "directory-storage", folder });
			setMoved({ from: directory, folder });
		} finally {
			setAction({});
		}
		onChange();
	}

	function results(row: Action["row"]) {
		if (action.row !== row) return;
		return (
			<>
				{action.busy && <Status>{action.busy}</Status>}
				{action.error && <Problem>{action.error}</Problem>}
				{action.message && (action.joined === undefined || action.joined === !!directory.url) && (
					<Status>{action.message}</Status>
				)}
			</>
		);
	}

	function close() {
		setEditing(false);
		setSecret("");
	}

	return (
		<>
			<Row
				id="directory-label"
				label="Directory"
				description={directory.serving
					// `ace directory off` leaves the directory this Mac still serves.
					? directory.url
						? `Served by this Mac at ${directory.url}`
						: "Served by this Mac, which isn't in it"
					: directory.url || (
						<>
							None yet. Teammates see channels only while their Mac is online.{" "}
							<button
								type="button"
								onClick={() => window.dispatchEvent(new Event(CREATE_DIRECTORY))}
								className={link}
							>
								Create directory
							</button>
						</>
					)}
				footer={
					<>
						{editing && (
							<form
								className="flex flex-col gap-2"
								onSubmit={(event) => {
									event.preventDefault();
									void run(
										"directory",
										"Checking the directory…",
										"Directory checked and joined.",
										() =>
											host.request({
												op: "directory-set",
												url,
												...(secret.trim() ? { secret } : {}),
											}),
										true,
									);
								}}
								onKeyDown={(event) => {
									if (event.key !== "Escape" || action.busy) return;
									// Escape cancels the form before it reaches the dialog.
									event.stopPropagation();
									close();
								}}
							>
								<Input
									autoFocus
									type="url"
									spellCheck={false}
									aria-label="Directory URL or invite link"
									placeholder="Directory URL or invite link"
									value={url}
									disabled={!!action.busy}
									onChange={(event) => {
										const invite = parse(event.target.value);
										setUrl(invite?.url || event.target.value);
										if (invite) setSecret(invite.secret);
									}}
								/>
								<Input
									type="password"
									autoComplete="new-password"
									spellCheck={false}
									aria-label="Team secret"
									maxLength={4096}
									placeholder={saved
										? "Team secret (blank keeps the saved one)"
										: "Team secret, for a deployed directory"}
									value={secret}
									disabled={!!action.busy}
									onChange={(event) => setSecret(event.target.value)}
								/>
								<div className="flex gap-2">
									<Button
										type="submit"
										disabled={!!action.busy || !url.trim()}
									>
										Check and join
									</Button>
									<Button type="button" variant="ghost" disabled={!!action.busy} onClick={close}>
										Cancel
									</Button>
								</div>
							</form>
						)}
						{confirm === "disconnect" && stop === "disconnect" && (
							<Confirm
								action="Stop serving"
								busy={!!action.busy}
								onConfirm={() =>
									void run(
										"directory",
										"Stopping the directory…",
										"Stopped serving the directory.",
										() => host.request({ op: "directory-serve", serve: false, forgetMissing: true }),
									)}
								onCancel={() => setConfirm(undefined)}
							>
								Stop serving without the drive? This disconnects the directory. Its files stay on the
								missing drive, its shares stop working, and teammates stop seeing channels on offline Macs.
								To keep using it, cancel and reconnect the drive.
							</Confirm>
						)}
						{confirm === "stop" && stop === "stop" && (
							<Confirm
								action="Stop serving"
								busy={!!action.busy}
								onConfirm={() =>
									void run(
										"directory",
										"Stopping the directory…",
										"Stopped serving the directory.",
										() => host.request({ op: "directory-serve", serve: false }),
									)}
								onCancel={() => setConfirm(undefined)}
							>
								Stop serving the directory? Teammates stop seeing channels on offline Macs
								{directory.shares.length
									? `, and these shares are deleted, ending the access they give: ${
										shared(directory.shares)
									}.`
									: directory.storageError
									? ", and its shares are deleted, ending the access they give."
									: "."}
							</Confirm>
						)}
						{confirm === "leave" && (
							<Confirm
								action="Leave"
								busy={!!action.busy}
								onConfirm={() =>
									void run(
										"directory",
										"Leaving the directory…",
										"Left the directory.",
										() => host.request({ op: "directory-set", url: null }),
										false,
									)}
								onCancel={() => setConfirm(undefined)}
							>
								Leave the directory? Teammates stop seeing this host's channels while it's offline.
							</Confirm>
						)}
						{directory.error && (
							<Problem>
								{directory.failed ? `Sync failed on ${recordTime(directory.failed)}: ` : ""}
								{directory.error}
							</Problem>
						)}
						{!movable && directory.storageError && <Problem>{directory.storageError}</Problem>}
						{results("directory")}
					</>
				}
			>
				{directory.url && (
					<Value>
						{directory.synced
							? `Synced ${recordTime(directory.synced)}`
							: directory.error
							? "Not synced"
							: "Syncing…"}
					</Value>
				)}
				{directory.url && saved && !tailnet && !editing && (
					<Button
						variant="outline"
						disabled={!!action.busy}
						onClick={() => window.dispatchEvent(new Event("ace:team-invite"))}
					>
						Invite…
					</Button>
				)}
				{!editing && !directory.serving && (
					<Button
						variant="outline"
						disabled={!!action.busy}
						onClick={() => {
							setConfirm(undefined);
							setUrl(directory.url || "");
							setEditing(true);
						}}
					>
						{directory.url ? "Change…" : "Join…"}
					</Button>
				)}
				{directory.serving && confirm !== stop && (
					<Button
						variant="ghost"
						disabled={!!action.busy}
						onClick={() => setConfirm(stop)}
					>
						Stop serving…
					</Button>
				)}
				{directory.url && !directory.serving && confirm !== "leave" && (
					<Button
						variant="ghost"
						disabled={!!action.busy}
						onClick={() => {
							close();
							setConfirm("leave");
						}}
					>
						Leave…
					</Button>
				)}
			</Row>
			{movable && (
				<FolderRow
					label="Directory storage folder"
					description="Listings and shares move with it."
					placeholder="Default"
					reset
					saved={folder ?? ""}
					disabled={!!action.busy}
					onSave={(value) => move(value || null)}
					footer={
						<>
							{directory.storageError && <Problem>{directory.storageError}</Problem>}
							{results("storage")}
						</>
					}
				/>
			)}
			{(directory.secret.stored || (directory.url && !tailnet)) && (
				<Row
					label="Team secret"
					description={directory.secret.override
						? `${directory.secret.override} overrides Keychain`
						: secrets[directory.secret.source]}
					footer={
						<>
							{confirm === "forget" && (
								<Confirm
									action="Remove secret"
									busy={!!action.busy}
									onConfirm={() =>
										void run(
											"secret",
											"Removing the secret…",
											"Secret removed.",
											() => host.request({ op: "key-forget", name: "ACE_SECRET" }),
										)}
									onCancel={() => setConfirm(undefined)}
								>
									Remove the team secret? This host loses access to the directory and hosted
									channels.
								</Confirm>
							)}
							{directory.secret.waiting && <Status>{directory.secret.waiting}…</Status>}
							{directory.secret.error && <Problem>{directory.secret.error}</Problem>}
							{results("secret")}
						</>
					}
				>
					{directory.secret.stored && confirm !== "forget" && (
						<Button
							variant="ghost"
							disabled={!!action.busy}
							onClick={() => {
								close();
								setConfirm("forget");
							}}
						>
							Remove…
						</Button>
					)}
				</Row>
			)}
		</>
	);
}
