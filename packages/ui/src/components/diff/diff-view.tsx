import { memo, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { type FileDiffOptions, Virtualizer } from "@workspace/diffs";
import { atom, type PrimitiveAtom, useAtom } from "jotai";

import { cn } from "../../lib/utils";
import { diffOptions, parseDiff } from "../../lib/highlighter";
import { Button } from "../../ui/button";

import { NumberedSource } from "../code/numbered-source";
import { FileTree } from "../file-tree/file-tree";
import { GitActionButton, useGitKeyboard } from "../git-action";
import { PullChip, ToolButton } from "./diff-actions";
import { DiffCode } from "./diff-code";
import { FileTreeShell } from "./diff-file-tree";
import type { DiffViewFile, DiffViewMode, DiffViewPr, DiffViewProps } from "./types";
import {
	IconChevronRight,
	IconCollapseVertical,
	IconExpandVertical,
	IconFileDiff,
	IconListTree,
	IconRows,
	IconSplitView,
} from "../../icons";
import { Spinner } from "../../ui/spinner";

type Totals = {
	group?: string;
	adds: number;
	dels: number;
	files: number;
	/** Binary files and summarized directories, which have no line counts. */
	fixed: boolean;
};

type HeaderProps = {
	active: boolean;
	file: DiffViewFile;
	open: boolean;
	subtitle?: string;
	/** Its group, shown when the file is listed in more than one, so its headers differ. */
	label?: string;
	onToggle: (file: DiffViewFile, open: boolean) => void;
};

/** Lines drawn above and below the view, in pixels, so that a fast scroll meets no blank ones. */
const BUFFER = 1600;

/** One total per group, in the order groups first appear, so groups' counts never merge. */
function total(files: DiffViewFile[]): Totals[] {
	let groups = new Map<string | undefined, Totals>();
	for (let file of files) {
		let sum = groups.get(file.group);
		if (!sum) {
			groups.set(file.group, sum = { group: file.group, adds: 0, dels: 0, files: 0, fixed: false });
		}
		sum.adds += file.adds;
		sum.dels += file.dels;
		sum.files += file.count ?? 1;
		sum.fixed ||= fixed(file);
	}
	return [...groups.values()];
}

/** Grouped files can repeat a path, so their identity, and tree path, includes the group. */
function id(file: DiffViewFile) {
	return file.group ? `${file.group}/${file.file}` : file.file;
}

function fixed(file: DiffViewFile) {
	return file.binary || !!file.note;
}

function basename(path: string) {
	let index = path.lastIndexOf("/");
	return index === -1 ? path : path.slice(index + 1);
}

function dirname(path: string) {
	let index = path.lastIndexOf("/");
	return index === -1 ? "" : path.slice(0, index);
}

function filesKey(files: DiffViewFile[]) {
	return files.map(file => `${file.from ?? ""}->${id(file)}`).join("\0");
}

function plural(count: number, one: string, many: string) {
	return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

/** Paths listed in more than one group, such as a file both committed and edited since. */
function regrouped(files: DiffViewFile[]) {
	let seen = new Set<string>();
	let repeated = new Set<string>();
	for (let file of files) {
		if (seen.has(file.file)) repeated.add(file.file);
		seen.add(file.file);
	}
	return repeated;
}

function duplicateNames(files: DiffViewFile[]) {
	let counts = new Map<string, number>();
	for (let file of files) {
		let name = basename(file.file);
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
}

function context(file: DiffViewFile, duplicates: Set<string>) {
	if (file.from) return `${file.from} -> ${file.file}`;
	if (duplicates.has(basename(file.file))) return dirname(file.file);
}

function text(file: DiffViewFile) {
	if (file.pending) return `Loading diff for ${file.file}...`;
	if (file.error) return file.error;
	if (file.patch === undefined) return `Diff not loaded for ${file.file}.`;
	return "Invalid or empty patch.";
}

function option(view: DiffViewMode): FileDiffOptions<undefined, undefined> {
	let base = diffOptions(view);
	return {
		...base,
		overflow: "scroll",
		unsafeCSS: `
			${base.unsafeCSS ?? ""}

			:host {
				--diffs-light-bg: transparent;
				--diffs-dark-bg: transparent;
				--diffs-header-font-family: var(--font-sans);
				--diffs-font-family: var(--font-mono);
				--diffs-font-size: 12px;
				--diffs-line-height: 20px;
				--diffs-gap-fallback: 0px;
				--diffs-bg-buffer-override: transparent;
				--diffs-bg-separator-override: var(--background);
				--diffs-bg-context-override: color-mix(in oklch, var(--code), transparent 18%);
				--diffs-bg-context-gutter-override: color-mix(in oklch, var(--code), transparent 8%);
				--diffs-bg-addition-override: color-mix(in oklch, var(--accent), transparent 82%);
				--diffs-bg-deletion-override: color-mix(in oklch, var(--destructive), transparent 84%);
				--diffs-addition-color-override: var(--accent);
				--diffs-deletion-color-override: var(--destructive);
			}

			[data-code] {
				padding-block-start: 0;
				padding-block-end: 0;
			}
		`,
	};
}

function Header({
	active,
	file,
	open,
	subtitle,
	label,
	onToggle,
}: HeaderProps) {
	let name = basename(file.file);
	let from = file.from ? basename(file.from) : undefined;
	let dir = !from && subtitle ? dirname(file.file) : undefined;
	return (
		<div
			className={cn(
				"grid h-full grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5 bg-popover/55 py-0 pr-1.5 pl-3 text-foreground transition-[background-color] duration-150 ease-out motion-reduce:transition-none",
				active && "bg-background",
			)}
		>
			<button
				type="button"
				className="min-w-0 rounded-md text-left transition-[color] duration-150 ease-out motion-reduce:transition-none"
				aria-expanded={fixed(file) ? undefined : open}
				title={label ? `${subtitle ?? file.file} (${label})` : subtitle ?? file.file}
				onClick={() => onToggle(file, open)}
			>
				<span className="flex min-w-0 items-baseline gap-3 text-xs font-medium">
					<span className="min-w-0 truncate">
						{from
							? (
								<>
									<span className="text-muted-foreground">{from} →</span>
									{" "}
								</>
							)
							: null}
						{name}
						{dir
							? (
								<>
									{" "}
									<span className="text-muted-foreground">{dir}</span>
								</>
							)
							: null}
					</span>
					{label ? <span className="shrink-0 text-muted-foreground">{label}</span> : null}
					{fixed(file)
						? <span className="shrink-0 text-muted-foreground">{file.note || "Binary"}</span>
						: (
							<span className="flex shrink-0 items-center gap-1 tabular-nums">
								<span className="text-accent">+{file.adds}</span>
								<span className="text-destructive">-{file.dels}</span>
							</span>
						)}
					{file.pending
						? (
							<Spinner className="text-muted-foreground" />
						)
						: null}
				</span>
			</button>
			{fixed(file)
				? null
				: (
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						className="size-5.5 aria-expanded:bg-transparent aria-expanded:hover:bg-muted dark:aria-expanded:hover:bg-muted/50"
						aria-label={open ? `Collapse ${file.file}` : `Expand ${file.file}`}
						aria-expanded={open}
						onClick={() => onToggle(file, open)}
					>
						<IconChevronRight
							className={cn(
								"size-3 transition-transform duration-150 ease-in-out motion-reduce:transition-none",
								open && "rotate-90",
							)}
							aria-hidden
						/>
					</Button>
				)}
		</div>
	);
}

type FileSectionProps = Omit<HeaderProps, "file"> & DiffViewFile & {
	options: FileDiffOptions<undefined, undefined>;
	virtualizer: Virtualizer;
};

/** One file: its header, which stays at the top while its lines scroll by, then its lines. The
 *  file's fields are props of their own, so a file listed again unchanged isn't drawn again. */
const FileSection = memo(function FileSection({
	active,
	open,
	subtitle,
	label,
	onToggle,
	options,
	virtualizer,
	...file
}: FileSectionProps) {
	let { patch } = file;
	let diff = useMemo(() => patch === undefined ? null : parseDiff(patch), [patch]);
	return (
		<section className="isolate">
			<div className="touch:[--focus-offset:-2px] sticky top-0 z-1 h-8 touch:h-touch overflow-hidden bg-[color-mix(in_oklch,var(--popover),transparent_4%)] shadow-[inset_0_-1px_var(--border)]">
				<Header
					active={active}
					file={file}
					open={open}
					subtitle={subtitle}
					label={label}
					onToggle={onToggle}
				/>
			</div>
			{!open
				? null
				: !diff
				? <NumberedSource source={text(file)} className="bg-code font-mono text-xs/5" />
				: diff.hunks.length
				? <DiffCode file={diff} options={options} virtualizer={virtualizer} />
				: null}
		</section>
	);
});

type Kept = {
	tree: PrimitiveAtom<boolean>;
	mode: PrimitiveAtom<DiffViewMode>;
};

/** The content remounts when the file list changes, so view choices live out here. */
function DiffView(props: DiffViewProps) {
	let key = useMemo(() => filesKey(props.files), [props.files]);
	let kept = useMemo<Kept>(() => ({ tree: atom(false), mode: atom<DiffViewMode>("unified") }), []);
	let keyboard = useGitKeyboard<HTMLDivElement>();
	return <DiffViewContent key={key} {...props} kept={kept} keyboard={keyboard} />;
}

function useDiffView({
	kept,
	files,
	selected,
	selectedKey,
	onSelectedChange,
	onFileOpen,
}: DiffViewProps & { kept: Kept }) {
	let [current, setCurrent] = useAtom(useMemo(() => atom(files[0]?.file ?? ""), []));
	let [collapsed, setCollapsed] = useAtom(useMemo(() => atom<ReadonlySet<string>>(new Set<string>()), []));
	let [view, setView] = useAtom(kept.mode);
	let [treeOpen, setTreeOpen] = useAtom(kept.tree);
	let scroller = useRef<HTMLElement>(null);
	// The file chosen here, until the parent passes it back as its selection.
	let chosen = useRef<string>(undefined);

	let paths = useMemo(() => files.map(id), [files]);
	let index = useMemo(() => new Map(files.map(file => [id(file), file])), [files]);
	let external = selected && index.has(selected) ? selected : undefined;
	let active = external ?? (index.has(current) ? current : files[0]?.file ?? "");
	let summary = useMemo(() => total(files), [files]);
	let duplicates = useMemo(() => duplicateNames(files), [files]);
	let repeated = useMemo(() => regrouped(files), [files]);
	let decorations = useMemo(
		() =>
			new Map(
				files.map(file => [id(file), {
					text: fixed(file) ? file.note || "Binary" : `+${file.adds} -${file.dels}`,
					title: fixed(file)
						? file.note || "Binary file"
						: `${plural(file.adds, "addition", "additions")}, ${
							plural(file.dels, "deletion", "deletions")
						}`,
				}]),
			),
		[files],
	);
	let options = useMemo(() => option(view), [view]);
	let expandable = useMemo(() => files.filter(file => !fixed(file)), [files]);
	let allExpanded = expandable.length > 0 && expandable.every(file => !collapsed.has(id(file)));

	let virtualizer = useMemo(() => new Virtualizer({ overscrollSize: BUFFER }), []);
	let attach = useCallback((element: HTMLElement | null) => {
		if (!element) return;
		scroller.current = element;
		virtualizer.setup(element);
		return () => {
			scroller.current = null;
			virtualizer.cleanUp();
		};
	}, [virtualizer]);

	function sectionOf(file: string) {
		return scroller.current?.firstElementChild?.children[paths.indexOf(file)] as HTMLElement | undefined;
	}

	/** How far a file's section starts below the top of the view, in pixels. */
	function distance(section: HTMLElement) {
		return section.getBoundingClientRect().top - scroller.current!.getBoundingClientRect().top;
	}

	/** Brings a file's header to the top: smoothly when it is near, unless told otherwise, and at once when it is far. */
	function scrollTo(file: string, near: ScrollBehavior = "smooth") {
		requestAnimationFrame(() => {
			let section = sectionOf(file);
			if (!section) return;
			let smooth = Math.abs(distance(section)) <= scroller.current!.clientHeight * 10
				&& !matchMedia("(prefers-reduced-motion: reduce)").matches;
			virtualizer.scrollToElement(section, smooth ? near : "instant");
		});
	}

	function select(file: string) {
		setCurrent(file);
		chosen.current = file;
		onSelectedChange?.(file);
	}

	function choose(file: string) {
		select(file);
		scrollTo(file);
	}

	// A selectedKey is a navigation intent, including re-opening an already selected file.
	// Preserve user collapse actions when the parent acknowledges their selection.
	useLayoutEffect(() => {
		let acknowledged = external !== undefined && external === chosen.current
			&& selectedKey === undefined;
		chosen.current = undefined;
		if (external === undefined) return;
		setCurrent(external);
		if (acknowledged) return;
		setCollapsed(previous => {
			let next = new Set(previous);
			return next.delete(external) ? next : previous;
		});
		onFileOpen?.(index.get(external)!);
		scrollTo(external);
	}, [external, selectedKey]);

	function toggleFile(file: DiffViewFile, open: boolean) {
		select(id(file));
		if (fixed(file)) return;
		if (!open) onFileOpen?.(file);
		// Closing a file from inside it would leave the view on whatever comes after it.
		else if (distance(sectionOf(id(file))!) < 0) scrollTo(id(file), "instant");
		setCollapsed(previous => {
			let next = new Set(previous);
			if (open) next.add(id(file));
			else next.delete(id(file));
			return next;
		});
	}

	// Sections keep one handler, so a parent drawn again doesn't draw them all.
	let toggle = useRef(toggleFile);
	useLayoutEffect(() => {
		toggle.current = toggleFile;
	});
	let onToggle = useCallback<HeaderProps["onToggle"]>((file, open) => toggle.current(file, open), []);

	function toggleAll() {
		if (!allExpanded) { for (let file of expandable) onFileOpen?.(file); }
		setCollapsed(allExpanded ? new Set(expandable.map(id)) : new Set());
	}

	return {
		summary,
		view,
		toggleMode: () => setView(view === "unified" ? "split" : "unified"),
		allExpanded,
		toggleAll,
		expandable,
		treeOpen,
		setTreeOpen,
		paths,
		active,
		choose,
		decorations,
		attach,
		sections: files.map(file => (
			<FileSection
				key={id(file)}
				{...file}
				active={id(file) === active}
				open={!fixed(file) && !collapsed.has(id(file))}
				subtitle={context(file, duplicates)}
				label={repeated.has(file.file) ? file.group : undefined}
				onToggle={onToggle}
				options={options}
				virtualizer={virtualizer}
			/>
		)),
	};
}

function DiffViewContent(props: DiffViewProps & { kept: Kept; keyboard: ReturnType<typeof useGitKeyboard<HTMLDivElement>> }) {
	let {
		files,
		base = "origin/main",
		head = "Changes",
		pr,
		actions,
		className,
		keyboard,
	} = props;
	let {
		summary,
		view,
		toggleMode,
		allExpanded,
		toggleAll,
		expandable,
		treeOpen,
		setTreeOpen,
		paths,
		active,
		choose,
		decorations,
		attach,
		sections,
	} = useDiffView(props);
	if (files.length === 0) {
		return (
			<div
				{...keyboard}
				tabIndex={-1}
				className={cn(
					"grid h-full min-h-0 place-items-center rounded-lg border border-border bg-background text-sm text-muted-foreground outline-none",
					className,
				)}
			>
				No file changes
			</div>
		);
	}

	return (
		<section
			className={cn(
				"@container/diff flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground",
				className,
			)}
		>
			<header className="touch:[--focus-offset:-2px] flex min-h-9 shrink-0 flex-wrap items-center gap-x-3 border-b border-border py-0.5 pr-1 pl-3">
				{/* The names take a line of their own once they would have less than this beside the buttons. */}
				<div className="flex min-h-7 min-w-0 flex-1 touch:min-h-8 basis-56 items-center">
					<div className="flex min-w-0 items-center gap-2 text-xs font-medium">
						<IconFileDiff className="size-4 shrink-0 text-muted-foreground" aria-hidden />
						<span className="min-w-0 truncate">{head}</span>
						<span className="shrink-0 text-muted-foreground">-&gt;</span>
						<span className="min-w-0 truncate text-muted-foreground">{base}</span>
					</div>
					{/* One line tall, so totals that don't fit wrap out of sight; the empty first item lets the first of them wrap too. */}
					<div className="flex h-4 min-w-0 flex-1 basis-0 flex-wrap items-center gap-x-4 overflow-hidden before:h-4">
						{summary.map(sum => (
							<div
								key={sum.group || ""}
								className="flex shrink-0 items-center gap-2 text-xs font-medium tabular-nums"
							>
								{sum.group ? <span className="text-muted-foreground">{sum.group}</span> : null}
								{sum.fixed
									? (
										<span className="font-normal text-muted-foreground">
											{plural(sum.files, "file", "files")}
										</span>
									)
									: null}
								{sum.fixed && !sum.adds && !sum.dels ? null : (
									<>
										<span className="text-accent">+{sum.adds}</span>
										<span className="text-destructive">-{sum.dels}</span>
									</>
								)}
							</div>
						))}
					</div>
				</div>
				<div {...keyboard} className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5">
					{actions?.map((action) => (
						<GitActionButton key={action.id} action={action} variant="outline" />
					))}
					{pr && <PullChip pull={pr} />}
					<ToolButton
						label={view === "unified" ? "Switch to split diff" : "Switch to unified diff"}
						pressed={view === "split"}
						onClick={toggleMode}
					>
						{view === "unified"
							? <IconSplitView aria-hidden />
							: <IconRows aria-hidden />}
					</ToolButton>
					{expandable.length
						? (
							<ToolButton
								label={allExpanded ? "Collapse all diffs" : "Expand all diffs"}
								pressed={allExpanded}
								onClick={toggleAll}
							>
								{allExpanded
									? <IconCollapseVertical aria-hidden />
									: <IconExpandVertical aria-hidden />}
							</ToolButton>
						)
						: null}
					<ToolButton
						label={treeOpen ? "Hide file tree" : "Show file tree"}
						pressed={treeOpen}
						onClick={() => setTreeOpen(open => !open)}
					>
						<IconListTree aria-hidden />
					</ToolButton>
				</div>
			</header>

			<div
				className={cn(
					"grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_0rem] @max-[46rem]/diff:grid-cols-1 @max-[46rem]/diff:grid-rows-[minmax(0,1fr)_0rem]",
					treeOpen
						&& "grid-cols-[minmax(0,1fr)_16rem] @max-[46rem]/diff:grid-rows-[minmax(0,1fr)_16rem]",
				)}
			>
				<main className="min-h-0 min-w-0 overflow-hidden scheme-light dark:scheme-dark">
					<div
						ref={attach}
						// Focusable, so that a click in the code lets the keyboard scroll it.
						tabIndex={-1}
						className="h-full w-full overflow-x-hidden overflow-y-auto overscroll-contain outline-none"
					>
						<div>{sections}</div>
					</div>
				</main>

				<FileTreeShell open={treeOpen}>
					{treeOpen
						? (
							<FileTree
								paths={paths}
								selected={active}
								expand="all"
								decorations={decorations}
								onSelect={choose}
							/>
						)
						: null}
				</FileTreeShell>
			</div>
		</section>
	);
}

export { DiffView };
export type { DiffViewFile, DiffViewMode, DiffViewPr, DiffViewProps };
