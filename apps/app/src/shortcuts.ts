import type { CommandPaletteCommandItem } from "@ace/ui";

import { desktop } from "./desktop";
import { hosted } from "./hosted";

/** Something the window does when it hears `ace:<id>`, from the command palette, the rail or its keys. */
type Action = CommandPaletteCommandItem & {
	/** Offered only where the current project has a GitHub repository. Its keys always work, and the app says why it can't open. */
	github?: boolean;
};

const PALETTE = { id: "palette", shortcut: "mod+k" };

export const ACTIONS: Action[] = [
	{ kind: "command", id: "dashboard", label: "Dashboard", group: "Go to", shortcut: "mod+1" },
	{ kind: "command", id: "channels", label: "Channels", group: "Go to", shortcut: "mod+2" },
	{ kind: "command", id: "issues", label: "Issues", group: "Go to", shortcut: "mod+3", github: true },
	{ kind: "command", id: "prs", label: "Pull requests", group: "Go to", shortcut: "mod+4", github: true },
	...(hosted ? [] : [
		{ kind: "command", id: "project-open", label: "Open folder…", group: "Project", shortcut: "mod+o" },
		{ kind: "command", id: "project-clone", label: "Clone from URL…", group: "Project" },
	] satisfies Action[]),
	{ kind: "command", id: "settings", label: "Settings", group: "Neuve", shortcut: "mod+," },
	...(desktop ? [{ kind: "command", id: "updates", label: "Check for updates…", group: "Neuve" }] satisfies Action[] : []),
	{ kind: "command", id: "nav-toggle", label: "Toggle navigation", group: "View", shortcut: "mod+b" },
	{ kind: "command", id: "channels-toggle", label: "Toggle channels sidebar", group: "View", shortcut: "mod+shift+b" },
];

/** The desktop app's own menu has every other key. */
const KEYED = desktop ? [PALETTE] : [PALETTE, ...ACTIONS];

export const actionFor = (id: string) => ACTIONS.find((action) => action.id === id);

/**
 * The id of the action the page runs for these keys. Command and Control both count on every system.
 * Shift counts with a letter only, since some keyboards need it to type a digit.
 */
export function pressed({ key, metaKey, ctrlKey, altKey, shiftKey }: KeyboardEvent) {
	if ((!metaKey && !ctrlKey) || altKey) return;
	const typed = key.toLowerCase();
	const keys = `mod+${shiftKey && /^[a-z]$/.test(typed) ? "shift+" : ""}${typed}`;
	return KEYED.find(({ shortcut }) => shortcut === keys)?.id;
}
