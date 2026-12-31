export type CommandPaletteCommandItem = {
	kind: "command";
	id: string;
	label: string;
	group: string;
	/** The command's keys, as `mod+shift+b`, shown for the person's own system. */
	shortcut?: string;
	keywords?: string[];
	disabled?: boolean;
	hiddenUntilSearch?: boolean;
};

type CommandPaletteSessionStatus = "idle" | "busy" | "unread" | "mention";

type CommandPaletteSessionItem = {
	kind: "session";
	id: string;
	label: string;
	group: string;
	keywords?: string[];
	archived?: boolean;
	/** What the channel needs this person for, shown in place of its status. */
	need?: string;
	status?: CommandPaletteSessionStatus;
	disabled?: boolean;
	hiddenUntilSearch?: boolean;
};

export type CommandPaletteItem = CommandPaletteCommandItem | CommandPaletteSessionItem;

export type CommandPaletteResult = {
	item: CommandPaletteItem;
	value: string;
};
