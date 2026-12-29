import { useEffect } from "react";
import { flushSync } from "react-dom";

import {
	CommandPalette,
	type CommandPaletteCommandItem,
	type CommandPaletteItem,
} from "@ace/ui";
import { channelProject, type Listing, type WindowState } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import type { Attention } from "./attention";
import { switcher } from "./layout/layout";
import { type AppProject, label } from "./projects";
import { wants } from "./row";
import { ACTIONS } from "./shortcuts";

const CREATE = "channel-new";
const TEAM: CommandPaletteCommandItem = {
	kind: "command",
	id: "team",
	label: "Team settings",
	group: "Neuve",
	keywords: ["Open your hosted team link"],
};

function channelItems(
	channels: Listing[],
	projects: AppProject[],
	host: string,
	current: string | undefined,
	attention: Map<string, Attention>,
): CommandPaletteItem[] {
	const names = new Map(projects.map((project) => [project.id, label(project, host)]));
	return channels.map((channel) => {
		const project = channelProject(channel);
		const mine = attention.get(channel.id);
		const { waiting, failed } = wants(channel, mine);
		return {
			kind: "session",
			id: `channel:${channel.id}`,
			label: channel.host === host ? channel.name : `${channel.name} · ${channel.host}`,
			group: names.get(project)!,
			keywords: channel.summary ? [channel.summary] : undefined,
			archived: channel.state === "archived",
			// Other projects' channels wait for a search so the current project's stay in reach.
			hiddenUntilSearch: project !== current,
			// A run waiting on a question is still busy, but it waits on them, as in the sidebar.
			status: waiting
				? "waiting"
				: failed
				? "failed"
				: mine?.mentions
				? "mention"
				: channel.state === "running" && channel.busy
				? "busy"
				: mine?.mark
				? "unread"
				: undefined,
		};
	});
}

function tabItems(window: WindowState): CommandPaletteItem[] {
	return window.tabs.filter((tab) => !tab.active).map((tab) => ({
		kind: "command",
		id: `tab:${tab.id}`,
		// The Chat tab carries the channel's name, which the channel's own item already shows.
		label: tab.type === "chat" ? "Chat" : tab.name,
		group: "Tab",
	}));
}

/** Searches channels in every project, the open channel's tabs, and window actions. `ace:palette` opens and closes it. */
export function Palette(
	{ channels, projects, host, project, github, attention, onChannel, onCreate, onTeam }: {
		channels: Listing[];
		projects: AppProject[];
		host: string;
		/** The current project's id. */
		project?: string;
		/** Whether the current project has a GitHub repository for Issues and Pull requests. */
		github: boolean;
		attention: Map<string, Attention>;
		onChannel: (channel: Listing) => void;
		/** Starts a channel in the current project, when one can start there. */
		onCreate?: { name: string; run: () => void };
		/** Opens Settings › Team, on a person's own host. */
		onTeam?: () => void;
	},
) {
	const [open, setOpen] = useLocalAtom(() => false);
	// Tabs are read once on open: they only change through the window the palette covers.
	const [tabs, setTabs] = useLocalAtom<CommandPaletteItem[]>(() => []);

	useEffect(() => {
		function toggle() {
			const state = switcher.current?.window();
			setTabs(state ? tabItems(state) : []);
			setOpen((value) => !value);
		}
		window.addEventListener("ace:palette", toggle);
		return () => window.removeEventListener("ace:palette", toggle);
	}, []);

	if (!open) return null;
	const items: CommandPaletteItem[] = [
		...(onCreate
			? [{ kind: "command" as const, id: CREATE, label: `New channel in ${onCreate.name}`, group: "Channel" }]
			: []),
		...ACTIONS.filter((action) => github || !action.github),
		...(onTeam ? [TEAM] : []),
		...tabs,
		...channelItems(channels, projects, host, project, attention),
	];
	const listings = new Map(channels.map((channel) => [`channel:${channel.id}`, channel]));

	function select(item: CommandPaletteItem) {
		const channel = listings.get(item.id);
		if (channel) return onChannel(channel);
		if (item.id.startsWith("tab:")) return switcher.current?.show(item.id.slice("tab:".length));
		if (item.id === CREATE) return onCreate?.run();
		if (item.id === TEAM.id) return onTeam?.();
		window.dispatchEvent(new Event(`ace:${item.id}`));
	}

	return (
		<CommandPalette
			items={items}
			onOpenChange={setOpen}
			onSelect={(item) => {
				// The palette gives focus back a microtask after it goes. A dialog opened before that would return to its search field.
				flushSync(() => setOpen(false));
				queueMicrotask(() => select(item));
			}}
			placeholder="Search channels, tabs, and actions…"
			emptyLabel="Nothing matches"
			description="Search channels, tabs, and actions"
		/>
	);
}
