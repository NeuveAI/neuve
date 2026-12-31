import type { GitAction } from "../git-action";
import type { PullState } from "../pull-state";

type DiffViewFile = {
	file: string;
	from?: string;
	binary?: boolean;
	patch?: string;
	adds: number;
	dels: number;
	pending?: boolean;
	error?: string;
	/** Files sharing a group are listed together, under its name, and totaled apart from other groups. */
	group?: string;
	/** Shown instead of line counts for an entry without a diff, such as a summarized directory. */
	note?: string;
	/** How many files the entry stands for, such as a summarized directory's; 1 otherwise. */
	count?: number;
	/** The reader has marked it viewed, and it hasn't changed since. */
	viewed?: boolean;
};

type DiffViewMode = "unified" | "split";

type DiffViewPr = {
	state: PullState;
	number: number;
	url: string;
	title: string;
};

type DiffViewProps = {
	files: DiffViewFile[];
	base?: string;
	head?: string;
	pr?: DiffViewPr;
	selected?: string;
	selectedKey?: string | number;
	onSelectedChange?: (file: string) => void;
	/** Git and pull request actions for the branch, each offered only while it can be taken. */
	actions?: GitAction[];
	onFileOpen?: (file: DiffViewFile) => void;
	onViewed?: (file: DiffViewFile, viewed: boolean) => void;
	/** The file's patch with every unchanged line in it, asked for when the reader opens some of them. */
	loadWhole?: (file: DiffViewFile) => Promise<string>;
	/** The file changed after its patch was read, so the patch on screen needs reading again. */
	onOutdated?: (file: DiffViewFile) => void;
	className?: string;
};

export type { DiffViewFile, DiffViewMode, DiffViewPr, DiffViewProps };
