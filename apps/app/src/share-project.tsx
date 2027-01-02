import { useEffect, useId } from "react";

import { type Listing, type Person as Teammate, type ProjectAccess, TEAM } from "@ace/host/protocol";
import {
	Button,
	ConfirmDialog,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Switch,
	toast,
} from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";

import { host } from "./host";
import { DIALOG_LIST, Person, Status } from "./settings-layout";

/** Whether this host's owner can share `project`, which only direct access allows. */
export function useCanShare(project: string | undefined, connected: boolean): boolean {
	const [direct, setDirect] = useLocalAtom<{ project: string; direct: boolean } | undefined>(() => undefined);
	useEffect(() => {
		if (!project || !connected) return;
		let current = true;
		host.request<ProjectAccess>({ op: "project-access", project }).then(
			(access) => current && setDirect({ project, direct: access.direct }),
			() => current && setDirect({ project, direct: false }),
		);
		return () => {
			current = false;
		};
	}, [project, connected]);
	return direct?.project === project && direct?.direct === true;
}

const VIA: Record<NonNullable<Teammate["via"]>, string> = {
	github: "Reads it on GitHub",
	folder: "Their folder",
	team: "Shared with the team",
	share: "Shared with them",
};

function list(names: string[]): string {
	if (names.length < 2) return names.join("");
	return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

type Props = {
	project: string;
	name: string;
	/** This host owner's Tailscale login. */
	user: string;
	/** The project's channels, whose owners a share exposes. */
	channels: Listing[];
	onClose: () => void;
};

/**
 * A share opens the whole project: every person's channels in it, now and later (docs/terms.md),
 * so granting one always says whose channels it exposes first.
 */
export function ShareProject({ project, name, user, channels, onClose }: Props) {
	const [access, setAccess] = useLocalAtom<ProjectAccess | undefined>(() => undefined);
	const [pending, setPending] = useLocalAtom<{ person: string; name: string } | undefined>(() => undefined);
	/** Whose access is being changed. */
	const [busy, setBusy] = useLocalAtom(() => "");
	const everyone = useId();

	async function load() {
		try {
			setAccess(await host.request<ProjectAccess>({ op: "project-access", project }));
		} catch (error) {
			toast.error("Could not read who can see this project", {
				description: (error as Error).message,
			});
			onClose();
		}
	}

	useEffect(() => {
		void load();
	}, [project]);

	async function change(person: string, shared: boolean) {
		setBusy(person);
		try {
			await host.request({ op: "project-share", project, person, shared });
			await load();
			// Closes as the buttons come back on, so the one that asked can take the keyboard.
			setPending(undefined);
		} catch (error) {
			toast.error(shared ? "Could not share the project" : "Could not unshare the project", {
				description: (error as Error).message,
			});
		} finally {
			setBusy("");
		}
	}

	const shared = new Set(access?.shares.map((share) => share.person));
	const github = (login: string) =>
		access?.people.find((value) => value.person === login)?.github || login;
	const others = access?.people.filter((value) => value.person !== user) || [];

	function exposed(person: string): string {
		const owners = new Set(channels.map((channel) => channel.owner));
		owners.delete(person);
		const names = [...owners].filter((owner) => owner !== user).map((owner) =>
			`${github(owner)}’s`
		);
		if (owners.has(user)) names.unshift("yours");
		return names.length ? `, including ${list(names)},` : "";
	}

	return (
		<Dialog open onOpenChange={(next) => next || busy ? undefined : onClose()}>
			{/* What it asks takes its place, and gives it back. */}
			<DialogContent
				className={`sm:max-w-110 ${pending ? "opacity-0" : ""}`}
			>
				<DialogHeader>
					<DialogTitle className="break-all">Share {name}</DialogTitle>
					<DialogDescription>
						People with access see every channel in this project, everyone’s, and can post in them.
						People who can read it on GitHub always have access.
					</DialogDescription>
				</DialogHeader>
				{!access
					? <p className="text-xs/4.5 text-muted-foreground">Checking who can see it…</p>
					: (
						<div className="flex min-w-0 flex-col gap-3.5 text-sm/5.5">
							{!access.direct && (
								<p className="text-ui/5 text-pretty text-(--nv-ink-2)">
									Only people who can read it on GitHub, or whose folder it is, can share it.
								</p>
							)}
							<div className="flex min-h-6 items-center gap-3">
								<label htmlFor={everyone} className="flex-1">Everyone on the team</label>
								{busy === TEAM && <Status>Saving…</Status>}
								<Switch
									id={everyone}
									checked={shared.has(TEAM)}
									disabled={!access.direct}
									readOnly={!!busy}
									onCheckedChange={(next) =>
										next
											? setPending({ person: TEAM, name: "the team" })
											: void change(TEAM, false)}
								/>
							</div>
							<ul className={`${DIALOG_LIST} empty:hidden`}>
								{others.map((value) => {
									const login = value.github || value.person;
									return (
										<li key={value.person}>
											<Person name={login.split("@")[0]!} github={value.github} />
											<span className="min-w-0 flex-1 truncate font-medium">{login}</span>
											<span className="text-xs text-muted-foreground">
												{value.via ? VIA[value.via] : "No access"}
											</span>
											{access.direct && (value.via === "share" || !value.via) && (
												<Button
													type="button"
													size="sm"
													variant="outline"
													disabled={!!busy}
													onClick={() =>
														value.via
															? void change(value.person, false)
															: setPending({ person: value.person, name: login })}
												>
													{value.via ? "Unshare" : "Share"}
												</Button>
											)}
										</li>
									);
								})}
							</ul>
							{!others.length && (
								<p className="text-ui/5 text-pretty text-(--nv-ink-2)">
									No teammates found yet. They appear once their Neuve is running on the tailnet.
								</p>
							)}
						</div>
					)}
				<DialogFooter showCloseButton />
				{/* Inside this dialog, so the keyboard returns to what asked, and then to what opened this. */}
				{pending && (
					<ConfirmDialog
						className="w-100"
						title={`Share ${name} with ${pending.person === TEAM ? "the whole team" : pending.name}?`}
						description={
							<>
								{pending.person === TEAM ? "Everyone on the team" : pending.name} will see every channel in it
								{exposed(pending.person)}{" "}
								and any created later, and can post in them. Whether they can invoke a channel’s agent
								stays that channel’s agent access setting.
							</>
						}
						action="Share"
						busy={!!busy && "Sharing…"}
						onConfirm={() => change(pending.person, true)}
						onCancel={() => setPending(undefined)}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}
