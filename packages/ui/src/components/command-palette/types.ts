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

type CommandPaletteSessionStatus = "idle" | "busy" | "unread" | "mention" | "waiting" | "failed";

type CommandPaletteSessionItem = {
	kind: "session";
	id: string;
	label: string;
	group: string;
	keywords?: string[];
	archived?: boolean;
	status?: CommandPaletteSessionStatus;
	disabled?: boolean;
	hiddenUntilSearch?: boolean;
};

export type CommandPaletteItem = CommandPaletteCommandItem | CommandPaletteSessionItem;

export type CommandPaletteResult = {
	item: CommandPaletteItem;
	value: string;
};
