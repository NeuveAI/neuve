import { type ReactNode, useSyncExternalStore } from "react";

import type { ChannelAccess as Access, ChannelPermissions } from "@ace/channel/protocol";
import { channelProject, type Listing, type People } from "@ace/host/protocol";
import {
	Button,
	ConfirmDialog,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
	Presence,
	type SidebarRow,
	toast,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@ace/ui";
import { IconBot, IconCloud, IconCopy, IconDots, IconLaptop, IconLock, IconMonitor } from "@ace/ui/icons";
import { useLocalAtom } from "@ace/ui/local-atom";

import { ASK_FIRST, PermissionsDialog, sameAccess } from "./channel-permissions";
import { useDetails } from "./details";
import { host } from "./host";
import { githubNames, githubPicture, hosted, unnamed } from "./hosted";
import { placement } from "./placement";
import { BAR_BUTTON } from "./layout/bar";
import { present } from "./presence";
import { teamLink } from "./team-link";

/**
 * What teammates' runs can reach. A cloud container has no desktop tools and no macOS
 * permissions, so its copy names neither. An isolated channel's shell runs in its sandbox, and only
 * desktop tools reach the host. A guest reads whose account and machine they would use. A hosted
 * service runs agents on its own machine with the team's model account, and has no desktop.
 */
function reach(
	channel: Listing,
	owner: boolean,
	people: People,
	isolated: boolean | undefined,
): { agents: string; confirm: string; desktop: boolean; desktopTools: string } {
	const place = placement(channel);
	if (place.kind === "workspace") {
		const runs = `run commands on ${place.host} with the team's model account`;
		return {
			agents: owner
				? `Let teammates invoke this channel's agents, which ${runs}. Turning this off leaves chat available and active runs continue.`
				: `Teammates can invoke this channel's agents, which ${runs}.`,
			confirm: `Teammates can ${runs}.`,
			desktop: false,
			desktopTools: "",
		};
	}
	if (place.kind === "cloud") {
		return {
			agents:
				`Let teammates invoke this channel's agents, which run commands in this channel's cloud container on ${place.service}, with its GitHub access to the repository. No macOS permissions apply. Turning this off leaves chat available and active runs continue.`,
			confirm:
				"Teammates can run commands in this channel's cloud container, with its GitHub access to the repository. No macOS permissions apply.",
			desktop: false,
			desktopTools: "",
		};
	}
	const name = people[channel.owner] || channel.owner.split("@")[0];
	const machine = place.kind === "local" ? place.host : place.workspace;
	const mac = owner ? "your Mac" : `${name}'s Mac`;
	if (isolated) {
		return {
			agents: owner
				? "Let teammates invoke this channel's agents, whose commands run inside this channel's sandbox. Desktop tools, when on and available, operate your Mac. Turning this off leaves chat available and active runs continue."
				: `Teammates can invoke this channel's agents, whose commands run inside this channel's sandbox, with ${name}'s model keys. Desktop tools, when on and available, operate ${mac}.`,
			confirm: "Teammates can run commands inside this channel's sandbox.",
			desktop: true,
			desktopTools:
				`Allow native computer use in this channel, including the owner's and teammates' runs. It operates ${mac}, outside the sandbox. Turning this off refuses new desktop calls only.`,
		};
	}
	return {
		desktopTools:
			"Allow native computer use in this channel, including the owner's and teammates' runs. Turning this off refuses new desktop calls only. Shell commands keep Neuve's macOS permissions, such as Screen Recording, so this isn't a security boundary.",
		agents: owner
			? "Let teammates invoke this channel's agents, which run commands as you on this machine with Neuve's macOS permissions, such as Screen Recording. Turning this off leaves chat available and active runs continue."
			: `Teammates can invoke this channel's agents, which run commands as ${name} on ${machine}, with ${name}'s model keys and Neuve's macOS permissions there, such as Screen Recording.`,
		confirm:
			"Teammates can run commands as you on this machine, with Neuve's macOS permissions such as Screen Recording.",
		desktop: true,
	};
}

/** What else the owner's turning agent access off can do, read while it is on. */
const TURNING_OFF = "Paused work may resume, and plans you approved may start.";

/** What a guest reads about agent access: `on` only while the channel is known to allow it. */
function guestAgents(shared: boolean | undefined, on: string): string {
	if (shared) return on;
	return shared === false
		? "Only the channel owner can invoke this channel's agents. Chat stays available."
		: "Whether teammates can invoke this channel's agents isn't known yet.";
}

/** Where the channel runs: a cloud unless that is a person's own host. */
function machine(channel: Listing) {
	const place = placement(channel);
	return place.kind === "workspace"
		? { Icon: IconCloud, name: place.host, detail: `Runs on ${place.host}, which your team shares.` }
		: place.kind === "cloud"
		? { Icon: IconCloud, name: "Cloud", detail: `Tools run in a container on ${place.service}.` }
		: place.kind === "hosted"
		? { Icon: IconCloud, name: place.workspace, detail: `Hosted on ${place.service}. Tools run on ${place.workspace}.` }
		: { Icon: IconLaptop, name: place.host, detail: `Runs on ${place.host}.` };
}

/** A word beside an icon of the title bar: out of sight where the bar folds to icons, and still there to be measured. */
const WORD = "in-data-[fold=icons]:absolute in-data-[fold=icons]:w-0 in-data-[fold=icons]:overflow-hidden";

function Machine({ channel }: { channel: Listing }) {
	const { Icon, name, detail } = machine(channel);
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<span className="mr-2 in-data-[fold=icons]:mr-0.5 inline-flex shrink-0 items-center gap-1.25 text-xs font-medium text-muted-foreground" />
				}
			>
				<Icon className="size-3.5 shrink-0" aria-hidden />
				<span data-bar-label className={`max-w-35 truncate ${WORD}`}>{name}</span>
			</TooltipTrigger>
			<TooltipContent>{detail}</TooltipContent>
		</Tooltip>
	);
}

/** One thing the channel's owner turns on or off, and what a person reads about it. */
type Toggle = {
	label: string;
	icon: ReactNode;
	value?: boolean;
	pending: boolean;
	description: string;
	/** Why this person can't change it now. */
	refusal?: string;
	onClick: () => void;
};

const stateOf = ({ value }: Toggle) => value === undefined ? "Unknown" : value ? "On" : "Off";

function AccessToggle({ toggle }: { toggle: Toggle }) {
	const { label, icon, value, pending, description, refusal, onClick } = toggle;
	const state = stateOf(toggle);
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<span
						className="inline-flex shrink-0 rounded-md"
						// A disabled button takes no focus, so its reason opens from here by keyboard.
						{...(refusal && { tabIndex: 0, role: "group", "aria-label": `${label}: ${state}` })}
					>
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label={label}
							aria-description={description}
							aria-pressed={value === undefined ? "mixed" : value}
							disabled={!!refusal || pending}
							className={BAR_BUTTON}
							onClick={onClick}
						>
							{icon}
						</Button>
					</span>
				}
			/>
			<TooltipContent className="max-w-72 flex-col items-start gap-0">
				<p className="font-medium">{label}: {state}</p>
				<p>{description}</p>
				{refusal && <p>{refusal}</p>}
			</TooltipContent>
		</Tooltip>
	);
}

const MODE_NAMES = { default: "Default", ask: ASK_FIRST, "full-access": "Full access" } as const;

/** Copies the channel's team link; whoever opens it signs in, so it carries no secret. */
const copyLink = (channel: string) =>
	void navigator.clipboard.writeText(teamLink(location.origin, channel)).then(
		() => toast.success("Copied the channel's link", {
			description: `Your team signs in with ${githubNames ? "GitHub" : "a company account"} to open it.`,
		}),
		(error: Error) => toast.error("Could not copy the link", { description: error.message }),
	);

function CopyLink({ channel }: { channel: string }) {
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label="Copy channel link"
						className={BAR_BUTTON}
						onClick={() => copyLink(channel)}
					/>
				}
			>
				<IconCopy aria-hidden />
			</TooltipTrigger>
			<TooltipContent>Copy channel link</TooltipContent>
		</Tooltip>
	);
}

/** Opens the channel's permissions once the watch reports them; older hosts don't. */
function PermissionsButton({ mode, onClick }: {
	mode?: ChannelPermissions["mode"];
	onClick: () => void;
}) {
	const state = mode ? MODE_NAMES[mode] : "Unknown";
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<span className="inline-flex min-w-7 shrink-0">
						<Button
							type="button"
							variant="ghost"
							aria-label={`Permissions: ${state}`}
							aria-haspopup="dialog"
							disabled={!mode}
							data-full={mode === "full-access" || undefined}
							className={`${BAR_BUTTON} px-2 in-data-[fold=icons]:px-0 data-full:bg-border data-full:text-foreground data-full:hover:bg-sidebar-edge`}
							onClick={onClick}
						>
							<IconLock aria-hidden />
							<span data-bar-label className={WORD}>{state}</span>
						</Button>
					</span>
				}
			/>
			<TooltipContent>Permissions: {state}</TooltipContent>
		</Tooltip>
	);
}

/** Who else is here in `channel` now, for `user`. */
export function useHere(channel: Listing, user: string): SidebarRow["online"] {
	const presence = useSyncExternalStore(host.subscribe, () => host.presence);
	const people = useSyncExternalStore(host.subscribe, () => host.people);
	return present(presence[channelProject(channel)], people[user], channel.id);
}

/** One button in place of the access controls, tinted as they are and named for what is on; its menu has one line for each. */
function AccessMenu({ here, channel, link, toggles, mode, onPermissions }: {
	here: SidebarRow["online"];
	channel: Listing;
	link?: string;
	toggles: Toggle[];
	mode?: ChannelPermissions["mode"];
	onPermissions: () => void;
}) {
	const { Icon, name, detail } = machine(channel);
	const state = mode ? MODE_NAMES[mode] : "Unknown";
	const on = [...toggles.filter(({ value }) => value).map(({ label }) => `${label} on`), ...(mode === "full-access" ? [MODE_NAMES[mode]] : [])];
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={["Channel access", ...on].join(", ")}
						data-on={on.length > 0 || undefined}
						className={`${BAR_BUTTON} data-on:bg-border data-on:text-foreground data-on:hover:bg-sidebar-edge`}
					/>
				}
			>
				<IconDots aria-hidden />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" sideOffset={4} className="inline-[max-content] min-inline-52 max-inline-(--available-width)">
				<DropdownMenuGroup className="*:not-first:mt-0.5!">
					<DropdownMenuLabel className="flex h-7 items-center py-0">
						<Presence members={here} each />
					</DropdownMenuLabel>
					<DropdownMenuLabel className="flex h-7 items-center gap-2 py-0 text-ui/4 font-medium">
						<Icon className="size-3.5 shrink-0" aria-hidden />
						<span className="min-w-0 truncate" aria-hidden>{name}</span>
						<span className="sr-only">{detail}</span>
					</DropdownMenuLabel>
					{link && (
						<DropdownMenuItem className="font-medium" onClick={() => copyLink(link)}>
							<IconCopy aria-hidden />
							Copy channel link
						</DropdownMenuItem>
					)}
					{toggles.map((toggle) => (
						<DropdownMenuItem
							key={toggle.label}
							disabled={!!toggle.refusal || toggle.pending}
							data-on={toggle.value || undefined}
							className="text-ui/4 font-medium text-muted-foreground data-on:bg-border data-on:text-foreground data-on:[&_svg]:text-foreground!"
							aria-label={`${toggle.label}: ${stateOf(toggle)}`}
							aria-description={`${toggle.description} ${toggle.refusal ?? ""}`.trim()}
							onClick={toggle.onClick}
						>
							{toggle.icon}
							<span className="min-w-0 grow">
								{toggle.label}: {stateOf(toggle)}
								{toggle.refusal && <span className="block w-0 min-w-full font-normal">{toggle.refusal}</span>}
							</span>
						</DropdownMenuItem>
					))}
					<DropdownMenuItem disabled={!mode} className="font-medium text-muted-foreground" aria-label={`Permissions: ${state}`} onClick={onPermissions}>
						<IconLock aria-hidden />
						{state}
					</DropdownMenuItem>
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** What stands at the end of a channel's tab bar: who is here, then its access controls, or one menu of them all where it is `tight`. */
export function ChannelAccess({ channel, user, tight }: { channel: Listing; user: string; tight: boolean }) {
	const { shared, sharedLive, desktop, desktopLive, permissions, permissionsLive, isolated } = useDetails(
		channel.id,
	);
	const [sharing, setSharing] = useLocalAtom(() => false);
	/** The access the agent access confirmation was opened with; none from a host without permissions. */
	const [confirming, setConfirming] = useLocalAtom<{ access?: Access } | undefined>(() => undefined);
	const [changingDesktop, setChangingDesktop] = useLocalAtom(() => false);
	/** Counts each opening, so reopening starts the form from the current settings. */
	const [editing, setEditing] = useLocalAtom(() => 0);
	const people = useSyncExternalStore(host.subscribe, () => host.people);
	const login = people[user];
	const owner = channel.owner === user;
	// Its owner first, then the person here, then everyone else.
	const here = [{ id: user, name: login ?? unnamed(user), avatar: (login && githubPicture(login, 40)) ?? "" }, ...useHere(channel, user)]
		.sort((a, b) => Number(b.id === people[channel.owner]) - Number(a.id === people[channel.owner]));
	const connected = useSyncExternalStore(host.subscribe, () => host.status === "open");
	const copy = reach(channel, owner, people, isolated);
	// A save names the access it replaces, so the dialog opens only once all of it is known.
	const access: Access | undefined =
		permissionsLive && sharedLive && permissions && isolated !== undefined && shared !== undefined
			? { permissions, shared, isolated }
			: undefined;
	// Turning sharing on names the access the person confirmed, so nothing changed meanwhile is granted.
	const shareStale = !!confirming && (!connected || (confirming.access
		? !access || !sameAccess(confirming.access, access)
		: !!access));

	// Render only watch-confirmed values, never an optimistic permission grant.
	function share(confirmed?: { access?: Access }) {
		setConfirming(undefined);
		setSharing(true);
		host.channel(channel.id, {
			op: "share",
			author: user,
			shared: !shared,
			...(confirmed?.access && { previous: confirmed.access }),
		}).catch(
			(error: Error) =>
				toast.error("Could not change agent access", { description: error.message }),
		).finally(() => setSharing(false));
	}

	function computer() {
		setChangingDesktop(true);
		host.channel(channel.id, { op: "desktop", author: user, enabled: !desktop }).catch(
			(error: Error) =>
				toast.error("Could not change desktop tools access", { description: error.message }),
		).finally(() => setChangingDesktop(false));
	}

	const refusal = (live?: boolean) =>
		!owner ? "Only the channel owner can change this." : live ? undefined : "Waiting for live settings. Older hosts need a Neuve update.";
	const toggles: Toggle[] = [
		{
			label: "Agent access",
			icon: <IconBot aria-hidden />,
			value: shared,
			pending: sharing,
			description: owner ? `${copy.agents}${shared ? ` ${TURNING_OFF}` : ""}` : guestAgents(shared, copy.agents),
			refusal: refusal(sharedLive),
			onClick: () => shared ? share() : setConfirming({ access }),
		},
		...(copy.desktop
			? [{
				label: "Channel desktop tools",
				icon: <IconMonitor aria-hidden />,
				value: desktop,
				pending: changingDesktop,
				description: copy.desktopTools,
				refusal: refusal(desktopLive),
				onClick: computer,
			}]
			: []),
	];
	const mode = access?.permissions.mode;
	const edit = () => setEditing((count) => count + 1);

	return (
		<div
			{...(!tight && { role: "group", "aria-label": "Channel access" })}
			className="flex min-w-0 items-center electrobun-webkit-app-region-no-drag"
		>
			{tight
				? (
					<AccessMenu
						here={here}
						channel={channel}
						link={hosted ? channel.id : undefined}
						toggles={toggles}
						mode={mode}
						onPermissions={edit}
					/>
				)
				: (
					<>
						{/* The faces wrap out of sight where they don't fit, so nobody's arrival takes a button away. */}
						<span data-bar-faces className="ml-1.5 flex h-[20px] min-w-0 flex-wrap overflow-hidden before:h-full after:w-1.5">
							<Presence members={here} />
						</span>
						<Machine channel={channel} />
						{hosted && <CopyLink channel={channel.id} />}
						{toggles.map((toggle) => <AccessToggle key={toggle.label} toggle={toggle} />)}
						<PermissionsButton mode={mode} onClick={edit} />
					</>
				)}
			{editing > 0 && access && (
				<PermissionsDialog
					key={editing}
					channel={channel}
					user={user}
					owner={owner}
					access={access}
					people={people}
					onClose={() => setEditing(0)}
					onReopen={edit}
				/>
			)}
			{confirming && (
				<ConfirmDialog
					title="Let teammates invoke agents?"
					description={
						<>
							{copy.confirm}
							{copy.desktop && desktop
								&& " Desktop tools are on, so they can also operate your apps."}
							{confirming.access?.permissions.mode === "full-access"
								&& ` Full access is on. Commands and file changes run without asking${
									copy.desktop && !confirming.access.isolated
										? ", with your files, credentials and network"
										: ""
								}, except where Ask and Deny rules apply.`}
						</>
					}
					action="Turn on"
					disabled={shareStale}
					onConfirm={() => share(confirming)}
					onCancel={() => setConfirming(undefined)}
				>
					{shareStale && (
						<p role="alert" className="text-xs text-destructive">
							This channel's access changed. Cancel and check it before turning this on.
						</p>
					)}
				</ConfirmDialog>
			)}
		</div>
	);
}
