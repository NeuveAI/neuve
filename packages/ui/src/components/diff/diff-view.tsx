import { memo, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { type FileDiffOptions, holdEdges, Virtualizer } from "@workspace/diffs";
import { atom, type PrimitiveAtom, useAtom } from "jotai";
import { toast } from "@ui-sdk/react/toast";

import { cn } from "../../lib/utils";
import { diffOptions, parseDiff } from "../../lib/highlighter";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { CopyButton } from "../../ui/copy-field";

import { NumberedSource } from "../code/numbered-source";
import { FileTree } from "../file-tree/file-tree";
import { GitActionButton, useGitKeyboard } from "../git-action";
import { PullChip, ToolButton } from "./diff-actions";
import { DiffCode } from "./diff-code";
import { FileTreeShell } from "./diff-file-tree";
import type { DiffViewFile, DiffViewMode, DiffViewPr, DiffViewProps } from "./types";
import { reachesEnd, wholeFiles } from "./whole-file";
import {
	IconChevronRight,
	IconCollapseVertical,
	IconExpandVertical,
	IconFileDiff,
	IconListTree,
	IconRows,
	IconSplitView,
	IconTextWrap,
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
	onView: (file: DiffViewFile, viewed: boolean) => void;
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

function option(view: DiffViewMode, wrap: boolean): FileDiffOptions<undefined, undefined> {
	let base = diffOptions(view);
	return {
		...base,
		overflow: wrap ? "wrap" : "scroll",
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

			[data-unmodified-lines][data-hidden-range]::after {
				content: attr(data-hidden-range);
				margin-inline-start: 10px;
			}

			/* Beside the count, over the row's whole height. */
			[data-separator-wrapper]:has([data-expand-all-button]) {
				grid-template-columns: 34px minmax(0, max-content) 1fr;
			}

			[data-separator-wrapper] [data-expand-button][data-expand-all-button] {
				display: flex;
				grid-column: 3;
				grid-row: 1 / -1;
				justify-content: flex-start;
				padding-inline: 16px;
				min-width: max-content;
				border: 0;
			}

			[data-separator-wrapper]:has([data-expand-all-button]) [data-separator-content] {
				flex: 0 1 auto;
				min-width: 4ch;
				border-radius: 0;
			}

			@media (pointer: coarse) {
				[data-separator='line-info'] {
					height: var(--spacing-touch);
				}

				[data-separator-wrapper]:has([data-expand-button]) {
					grid-template-columns: 44px auto;
				}

				[data-separator-wrapper]:has([data-expand-all-button]) {
					grid-template-columns: 44px minmax(0, max-content) 1fr;
				}

				[data-separator-wrapper][data-separator-multi-button]:has([data-expand-all-button]) {
					grid-template-columns: 44px 44px minmax(0, max-content) 1fr;
				}

				[data-separator-wrapper][data-separator-multi-button] [data-expand-button][data-expand-all-button] {
					grid-column: 4;
				}
			}

			/* Side by side, the buttons are in the gutter and the words beside it. */
			[data-diff-type='split'] [data-gutter] [data-separator-wrapper] [data-expand-button][data-expand-all-button],
			[data-diff-type='split'] [data-additions] [data-separator-wrapper] [data-expand-button][data-expand-all-button] {
				display: none;
			}

			[data-diff-type='split'] [data-deletions] [data-content] [data-separator='line-info'] [data-separator-wrapper] [data-expand-button][data-expand-all-button] {
				display: flex;
				flex: 1 0 auto;
				padding-inline: 10px 0;
			}

			/* Half a phone's width still holds the whole number. */
			[data-diff-type='split'] [data-content] [data-separator-wrapper]:has([data-expand-all-button]) [data-unmodified-lines] {
				padding-inline-start: clamp(2px, 10cqi - 32px, 16px);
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
	onView,
}: HeaderProps) {
	let name = basename(file.file);
	let from = file.from ? basename(file.from) : undefined;
	let dir = !from && subtitle ? dirname(file.file) : undefined;
	return (
		<div
			className={cn(
				"group/file flex h-full items-center gap-1.5 bg-popover/55 py-0 pr-1.5 pl-3 text-foreground transition-[background-color] duration-150 ease-out motion-reduce:transition-none",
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
							<span className="flex shrink-0 items-center gap-1 tabular-nums @max-[340px]:hidden">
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
			<CopyButton
				value={file.file}
				name={`Copy path ${file.file}`}
				className="size-5.5 opacity-0 transition-[background-color,opacity] group-focus-within/file:opacity-100 group-hover/file:opacity-100 data-copied:opacity-100 touch:opacity-100"
				onResult={(copied) => {
					if (!copied) toast.error("Could not copy the path");
				}}
			/>
			<label className="ml-auto flex h-full shrink-0 cursor-pointer items-center gap-1.5 px-1.5 text-xs">
				<Checkbox
					className="accent-accent"
					aria-label={`Viewed ${file.file}`}
					checked={!!file.viewed}
					disabled={file.pending}
					onChange={(event) => onView(file, event.target.checked)}
				/>
				Viewed
			</label>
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
	/** Reads the file's patch with every unchanged line in it. Without one, those lines stay hidden. */
	loadWhole?: (file: DiffViewFile) => Promise<string>;
	onOutdated: (file: DiffViewFile) => void;
};

/** One file: its header, which stays at the top while its lines scroll by, then its lines. The
 *  file's fields are props of their own, so a file listed again unchanged isn't drawn again. */
const FileSection = memo(function FileSection({
	active,
	open,
	subtitle,
	label,
	onToggle,
	onView,
	options,
	virtualizer,
	loadWhole,
	onOutdated,
	...file
}: FileSectionProps) {
	let { patch } = file;
	let diff = useMemo(() => {
		let parsed = patch === undefined ? null : parseDiff(patch);
		return parsed && { ...parsed, reachesEnd: reachesEnd(parsed) };
	}, [patch]);
	let section = useRef(file);
	useLayoutEffect(() => {
		section.current = file;
	});
	let expandable = useMemo<typeof options>(() => loadWhole
		? {
			...options,
			async loadDiffFiles(shown) {
				let files = wholeFiles(shown, await loadWhole(section.current));
				if (files) return files;
				onOutdated(section.current);
				throw new Error(`${shown.name} changed after its diff was read`);
			},
		}
		: options, [options, loadWhole, onOutdated]);
	return (
		<section className="isolate">
			<div className="touch:[--focus-offset:-2px] @container sticky top-0 z-1 h-8 touch:h-touch overflow-hidden bg-[color-mix(in_oklch,var(--popover),transparent_4%)] shadow-[inset_0_-1px_var(--border)]">
				<Header
					active={active}
					file={file}
					open={open}
					subtitle={subtitle}
					label={label}
					onToggle={onToggle}
					onView={onView}
				/>
			</div>
			{!open
				? null
				: !diff
				? <NumberedSource source={text(file)} className="bg-code font-mono text-xs/5" />
				: diff.hunks.length
				? <DiffCode file={diff} options={expandable} virtualizer={virtualizer} />
				: null}
		</section>
	);
});

type Kept = {
	tree: PrimitiveAtom<boolean>;
	mode: PrimitiveAtom<DiffViewMode>;
	wrap: PrimitiveAtom<boolean>;
};

/** The content remounts when the file list changes, so view choices live out here. */
function DiffView(props: DiffViewProps) {
	let key = useMemo(() => filesKey(props.files), [props.files]);
	let kept = useMemo<Kept>(() => ({ tree: atom(false), mode: atom<DiffViewMode>("unified"), wrap: atom(true) }), []);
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
	onViewed,
	loadWhole,
	onOutdated,
}: DiffViewProps & { kept: Kept }) {
	let [current, setCurrent] = useAtom(useMemo(() => atom(files[0]?.file ?? ""), []));
	// What the reader folded or opened. A file they did neither to is folded while it is marked viewed.
	let [folds, setFolds] = useAtom(useMemo(() => atom<ReadonlyMap<string, boolean>>(new Map<string, boolean>()), []));
	let [view, setView] = useAtom(kept.mode);
	let [wrap, setWrap] = useAtom(kept.wrap);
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
					text: `${file.viewed ? "✓ " : ""}${fixed(file) ? file.note || "Binary" : `+${file.adds} -${file.dels}`}`,
					title: `${file.viewed ? "Viewed, " : ""}${fixed(file)
						? file.note || "Binary file"
						: `${plural(file.adds, "addition", "additions")}, ${
							plural(file.dels, "deletion", "deletions")
						}`}`,
				}]),
			),
		[files],
	);
	let options = useMemo(() => option(view, wrap), [view, wrap]);
	let expandable = useMemo(() => files.filter(file => !fixed(file)), [files]);
	let isOpen = (file: DiffViewFile) => !fixed(file) && !(folds.get(id(file)) ?? file.viewed);
	let allExpanded = expandable.length > 0 && expandable.every(isOpen);

	let virtualizer = useMemo(() => new Virtualizer({ overscrollSize: BUFFER }), []);
	let attach = useCallback((element: HTMLElement | null) => {
		if (!element) return;
		scroller.current = element;
		virtualizer.setup(element);
		let letGo = holdEdges(element, virtualizer);
		return () => {
			letGo();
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
		setFolds(previous => new Map(previous).set(external, false));
		onFileOpen?.(index.get(external)!);
		scrollTo(external);
	}, [external, selectedKey]);

	function toggleFile(file: DiffViewFile, open: boolean) {
		select(id(file));
		if (fixed(file)) return;
		if (!open) onFileOpen?.(file);
		// Closing a file from inside it would leave the view on whatever comes after it.
		else if (distance(sectionOf(id(file))!) < 0) scrollTo(id(file), "instant");
		setFolds(previous => new Map(previous).set(id(file), open));
	}

	function viewFile(file: DiffViewFile, viewed: boolean) {
		toggleFile(file, viewed);
		// It follows its mark again, so it opens by itself if it changes.
		setFolds(previous => {
			let next = new Map(previous);
			next.delete(id(file));
			return next;
		});
		onViewed?.(file, viewed);
	}

	// Sections keep one handler of each kind, so a parent drawn again doesn't draw them all.
	let handlers = useRef({ toggleFile, viewFile, loadWhole, onOutdated });
	useLayoutEffect(() => {
		handlers.current = { toggleFile, viewFile, loadWhole, onOutdated };
	});
	let onToggle = useCallback<HeaderProps["onToggle"]>((file, open) => handlers.current.toggleFile(file, open), []);
	let onView = useCallback<HeaderProps["onView"]>((file, viewed) => handlers.current.viewFile(file, viewed), []);
	let load = useCallback((file: DiffViewFile) => handlers.current.loadWhole!(file), []);
	let outdated = useCallback((file: DiffViewFile) => handlers.current.onOutdated?.(file), []);

	function toggleAll() {
		if (!allExpanded) { for (let file of expandable) onFileOpen?.(file); }
		setFolds(new Map(expandable.map(file => [id(file), allExpanded])));
	}

	return {
		summary,
		view,
		toggleMode: () => setView(view === "unified" ? "split" : "unified"),
		wrap,
		toggleWrap: () => setWrap(!wrap),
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
				open={isOpen(file)}
				subtitle={context(file, duplicates)}
				label={repeated.has(file.file) ? file.group : undefined}
				onToggle={onToggle}
				onView={onView}
				options={options}
				virtualizer={virtualizer}
				loadWhole={loadWhole && load}
				onOutdated={outdated}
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
		wrap,
		toggleWrap,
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
					<span className="text-xs text-muted-foreground tabular-nums">{files.filter(file => file.viewed).length}/{files.length} viewed</span>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						aria-label="Wrap long lines"
						aria-pressed={wrap}
						onClick={toggleWrap}
					>
						<IconTextWrap aria-hidden />
						Wrap
					</Button>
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
