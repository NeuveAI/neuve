import { atom, useAtom } from "jotai";
import { type ReactNode, useEffect, useEffectEvent, useMemo, useRef } from "react";

import {
	Button,
	channelsNeedPerson,
	DropdownMenuItem,
	Nav,
	NavList,
	NavListLink,
	NeuveMark,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	useLayoutLeft,
	useLayoutNav,
	useMedia,
	UserMenu,
} from "@ace/ui";
import { IconHash, IconHome, IconIssue, IconPullRequest, IconSearch } from "@ace/ui/icons";

import { desktop } from "./desktop";
import { teamOwner } from "./hosted";
import { actionFor, pressed } from "./shortcuts";
import { InviteTeammate } from "./team-members";
import { share } from "./window-storage";

export type Page = "dashboard" | "channels" | "issues" | "prs";
export type PageNavigationOrigin = "startup" | "user";

/** The pages a person goes between, as the navigation names them. */
export const RAIL: { to: Page; label: string; icon: ReactNode }[] = [
	{ to: "dashboard", label: "Dashboard", icon: <IconHome /> },
	{ to: "channels", label: "Channels", icon: <IconHash /> },
	{ to: "issues", label: "Issues", icon: <IconIssue className="size-4" /> },
	{ to: "prs", label: "PRs", icon: <IconPullRequest className="size-4" /> },
];

const SEARCH = "Search channels, tabs, and actions";

export function Navigation({ page, user, github, repo, channel, needy, onPage, onSettings, onSignOut }: {
	/** Nothing on a page that isn't one of these, such as Settings. */
	page?: Page;
	user: string;
	/** Shows the owner's GitHub avatar; initials without one. Null where people don't have GitHub logins here. */
	github?: string | null;
	/** Whether the current project has a GitHub repository for Issues and Pull requests. */
	repo: boolean;
	/** The open channel's ID on a hosted service, for the link its team's owner shares. */
	channel?: string;
	/** How many channels need a person, in every project. */
	needy: number;
	onPage: (page: Page) => void;
	onSettings: () => void;
	/** Ends the browser's session on a hosted service; a person's own host has none to end. */
	onSignOut?: () => void;
}) {
	const menu = useRef<HTMLButtonElement>(null);
	const [inviting, setInviting] = useAtom(useMemo(() => atom(false), []));
	return (
		<Nav
			header={<NeuveMark size={22} className="ml-1 touch:ml-2.75" />}
			footer={
				<>
					<Tooltip>
						<TooltipTrigger
							render={
								<Button
									variant="ghost"
									size="icon-lg"
									className="text-muted-foreground -outline-offset-2 hover:bg-background/50"
									aria-label={SEARCH}
									// WebKit leaves the keyboard where it was when a button is pressed, and the palette gives it back there.
									onClick={(event) => {
										event.currentTarget.focus();
										window.dispatchEvent(new Event("ace:palette"));
									}}
								>
									<IconSearch aria-hidden />
								</Button>
							}
						/>
						{/* Across a narrow window it would cover the bar's links. */}
						<TooltipContent side="right" className="max-sm:hidden">{SEARCH}</TooltipContent>
					</Tooltip>
					{/* Until the host names its user, any initials would be a placeholder's, so Neuve's mark holds the place. A phone has no other. */}
					{user
						? (
							<UserMenu ref={menu} name={user} handle={github} side="right" onSettings={onSettings}>
								{teamOwner && <DropdownMenuItem onClick={() => setInviting(true)}>Invite teammate…</DropdownMenuItem>}
								{onSignOut && <DropdownMenuItem onClick={onSignOut}>Sign out</DropdownMenuItem>}
							</UserMenu>
						)
						: (
							<span role="img" aria-label="Neuve" className="grid size-8 touch:size-touch place-items-center text-(--nv-muted) sm:*:invisible">
								<NeuveMark size={20} />
							</span>
						)}
				</>
			}
		>
			<NavList aria-label="Pages">
				{RAIL.filter(({ to }) => repo || !actionFor(to)?.github).map(({ to, label, icon }) => (
					<NavListLink
						key={to}
						href={`#${to}`}
						icon={icon}
						active={page === to}
						shortcut={actionFor(to)?.shortcut}
						badge={to === "channels" && needy ? { count: needy, says: channelsNeedPerson(needy) } : undefined}
						onClick={(event) => {
							event.preventDefault();
							onPage(to);
						}}
					>
						{label}
					</NavListLink>
				))}
			</NavList>
			{inviting && <InviteTeammate channel={channel} opener={menu} onClose={() => setInviting(false)} />}
		</Nav>
	);
}

const ACTIONS = [
	"new-window",
	"project-open",
	"project-clone",
	"settings",
	"dashboard",
	"channels",
	"issues",
	"prs",
	"nav-toggle",
	"channels-toggle",
];

export function WindowControls({ onOpen, onClone, onSettings, onPage, connected }: {
	onOpen: () => void;
	onClone: () => void;
	onSettings: () => void;
	onPage: (page: Page, origin: PageNavigationOrigin) => void;
	connected: boolean;
}) {
	const nav = useLayoutNav();
	const left = useLayoutLeft();
	const wide = useMedia("(width >= 48rem)");
	const run = useEffectEvent((action: string, origin: PageNavigationOrigin = "user") => {
		switch (action) {
			case "new-window":
				share();
				return void desktop?.window();
			case "project-open":
				return onOpen();
			case "project-clone":
				return onClone();
			case "settings":
				return onSettings();
			case "dashboard":
				return onPage("dashboard", origin);
			case "channels":
				return onPage("channels", origin);
			case "issues":
				return onPage("issues", origin);
			case "prs":
				return onPage("prs", origin);
			case "nav-toggle":
				return nav.setOpen((value) => !value);
			case "channels-toggle":
				return left.setOpen((value) => !value);
		}
	});

	useEffect(() => {
		void desktop?.lights(nav.open && wide);
	}, [nav.open, wide]);

	useEffect(() => {
		const receive = (event: Event) => run(event.type.slice("ace:".length));
		for (const action of ACTIONS) window.addEventListener(`ace:${action}`, receive);
		return () => {
			for (const action of ACTIONS) window.removeEventListener(`ace:${action}`, receive);
		};
	}, []);

	useEffect(() => {
		function key(event: KeyboardEvent) {
			const action = pressed(event);
			// Whatever has the focus may take the same keys first, as the message box does to add a link.
			if (!action || event.defaultPrevented) return;
			event.preventDefault();
			if (!event.repeat) window.dispatchEvent(new Event(`ace:${action}`));
		}
		window.addEventListener("keydown", key);
		return () => window.removeEventListener("keydown", key);
	}, []);

	useEffect(() => {
		if (!connected) return;
		const action = location.hash.slice(1);
		// Settings keeps its address.
		if (action === "settings" || !ACTIONS.includes(action)) return;
		history.replaceState(null, "", location.pathname + location.search);
		run(action, "startup");
	}, [connected]);
	return null;
}
