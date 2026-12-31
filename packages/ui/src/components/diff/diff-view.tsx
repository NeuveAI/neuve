import { memo, type RefObject, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { type FileDiff, type FileDiffOptions, holdEdges, Virtualizer } from "@workspace/diffs";
import { atom, type PrimitiveAtom, useAtom } from "jotai";
import { toast } from "@ui-sdk/react/toast";

import { cn } from "../../lib/utils";
import { diffOptions, parseDiff } from "../../lib/highlighter";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { CopyButton } from "../../ui/copy-field";
import { Segmented } from "../../ui/segmented";

import { FileTree } from "../file-tree/file-tree";
import { GitActionButton, useGitKeyboard } from "../git-action";
import { PullChip, ToolButton } from "./diff-actions";
import { DiffCode } from "./diff-code";
import { FileTreeShell } from "./diff-file-tree";
import type { DiffViewFile, DiffViewMode, DiffViewPr, DiffViewProps } from "./types";
import { reachesEnd, wholeFiles } from "./whole-file";
import {
	IconChevronRight,
	IconFileDiff,
	IconListTree,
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
	file: DiffViewFile;
	open: boolean;
	/** Its group, shown when the file is listed in more than one, so its headers differ. */
	label?: string;
	onToggle: (file: DiffViewFile, open: boolean) => void;
	onView: (file: DiffViewFile, viewed: boolean) => void;
};

const LAYOUTS: { value: DiffViewMode; label: string }[] = [
	{ value: "unified", label: "Stacked" },
	{ value: "split", label: "Split" },
];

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
		unifiedLineNumbers: "both",
		unsafeCSS: `
			${base.unsafeCSS ?? ""}

			:host {
				--diffs-font-family: var(--font-mono);
				--diffs-font-size: 12px;
				--diffs-line-height: 24px;
				--diffs-gap-fallback: 0px;
				--diffs-bg: var(--card);
				--diffs-bg-buffer-override: var(--nv-expand);
				--diffs-bg-separator-override: var(--nv-expand);
				--diffs-bg-context-override: var(--card);
				--diffs-bg-context-gutter-override: var(--card);
				--diffs-bg-addition-override: var(--nv-add-bg);
				--diffs-bg-addition-number-override: var(--nv-add-num);
				--diffs-bg-addition-emphasis-override: var(--nv-add-num);
				--diffs-bg-deletion-override: var(--nv-del-bg);
				--diffs-bg-deletion-number-override: var(--nv-del-num);
				--diffs-bg-deletion-emphasis-override: var(--nv-del-num);
				--diffs-addition-color-override: var(--nv-add-fg);
				--diffs-deletion-color-override: var(--nv-del-fg);
				--diffs-fg-number-addition-override: var(--nv-add-ln);
				--diffs-fg-number-deletion-override: var(--nv-del-ln);
			}

			/* Files of any length start their code at one place, up to three digits. */
			[data-diff-type='single'] {
				--diffs-min-number-column-width: max(3ch, var(--diffs-min-number-column-width-default));
				--diffs-grid-number-column-width: calc(2 * var(--diffs-min-number-column-width) + 1.5ch + 24px);
			}

			/* The row colours are drawn as they are, not mixed into the ground. */
			[data-line], [data-no-newline], [data-gutter-buffer], [data-column-number] {
				--mix-light: 0%;
				--mix-dark: 0%;
			}

			[data-gutter] [data-column-number][data-line-type='context'] {
				color: var(--nv-ink-2);
			}

			/* A changed line's code starts where the unchanged code does. */
			[data-content] :is([data-line-type='change-addition'], [data-line-type='change-deletion']) {
				padding-inline-start: 2ch;
			}

			[data-code] {
				padding-block-start: 0;
				padding-block-end: 0;
			}

			[data-separator='line-info'] {
				font-size: 12px;
			}

			[data-separator='line-info']:has([data-expand-button]) [data-separator-wrapper] {
				border-radius: 0;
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

			/* A row whose count isn't known says so whole, on two lines where it must. */
			:is([data-diff-type='single'], [data-content]) [data-separator='line-info'] [data-separator-wrapper] [data-unmodified-lines]:not([data-hidden-range]) {
				line-height: 16px;
				white-space: normal;
			}

			/* What a row says stays in its half, however far its code runs on. */
			[data-diff-type='split'][data-overflow='scroll'] [data-content] [data-separator-content] {
				max-inline-size: calc(100cqi - var(--diffs-grid-number-column-width));
			}

			/* Half a phone's width doesn't hold all a row says, so its other half goes on with it. */
			:host {
				container: file / inline-size;
			}

			@container file (width < 400px) {
				[data-diff-type='split'] [data-deletions] [data-content] [data-separator='line-info'] [data-separator-wrapper] [data-expand-button][data-expand-all-button] {
					display: none;
				}

				[data-diff-type='split'] [data-additions] [data-content] [data-separator='line-info'] [data-separator-wrapper] {
					display: flex;
					height: 100%;
				}

				[data-diff-type='split'] [data-additions] [data-content] [data-separator='line-info'] [data-separator-wrapper] [data-expand-button] {
					display: none;

					&[data-expand-all-button] {
						display: flex;
					}
				}

				[data-diff-type='split'] [data-additions] [data-gutter] [data-separator='line-info'] [data-separator-wrapper] {
					width: 100%;
				}

				[data-diff-type='split'] [data-additions] [data-content] [data-separator='line-info'] [data-separator-wrapper] [data-separator-content] {
					display: flex;

					&:has([data-hidden-range]) {
						display: none;
					}
				}

				[data-diff-type='split'] [data-content] [data-separator='line-info'] [data-unmodified-lines]:not([data-hidden-range]) {
					block-size: 32px;
					padding-inline-start: 2px;
					align-content: start;
				}

				[data-diff-type='split'] [data-additions] [data-content] [data-separator='line-info'] [data-unmodified-lines]:not([data-hidden-range])::before {
					content: "";
					display: block;
					margin-block-start: -32px;
				}
			}
		`,
	};
}

function Header({
	file,
	open,
	label,
	onToggle,
	onView,
}: HeaderProps) {
	let path = file.from ? `${file.from} -> ${file.file}` : file.file;
	let before = file.from ? `${basename(file.from)} → ` : file.file.slice(0, -basename(file.file).length);
	return (
		<div className="group/file flex h-full items-center gap-1.5 pr-1.5 pl-1.5 touch:gap-0 touch:pl-0">
			{fixed(file)
				? <span className="w-7 shrink-0 touch:w-touch" />
				: (
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						className="aria-expanded:bg-transparent aria-expanded:hover:bg-muted dark:aria-expanded:hover:bg-muted/50"
						aria-label={open ? `Collapse ${file.file}` : `Expand ${file.file}`}
						aria-expanded={open}
						onClick={() => onToggle(file, open)}
					>
						<IconChevronRight
							className={cn(
								"size-3.5 transition-transform duration-150 ease-in-out motion-reduce:transition-none",
								open && "rotate-90",
							)}
							aria-hidden
						/>
					</Button>
				)}
			<button
				type="button"
				className="min-w-0 rounded-md text-left"
				aria-expanded={fixed(file) ? undefined : open}
				title={label ? `${path} (${label})` : path}
				onClick={() => onToggle(file, open)}
			>
				<span className="flex min-w-0 items-baseline gap-2 font-mono text-xs/5">
					<span className="flex min-w-0">
						{/* It gives way to the name, which is cut short only where it is wider than the line. */}
						{before && <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre text-(--nv-ink-2)">{before}</span>}
						<span className="max-w-full shrink-0 truncate font-semibold">{basename(file.file)}</span>
					</span>
					{label ? <span className="shrink-0 text-(--nv-ink-2)">{label}</span> : null}
					{fixed(file)
						? <span className="shrink-0 text-(--nv-ink-2)">{file.note || "Binary"}</span>
						: (
							<span className="flex shrink-0 items-center gap-2 tabular-nums @max-[340px]:hidden">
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
			<label className="ml-auto flex h-full shrink-0 cursor-pointer items-center justify-center gap-1.5 px-1.5 text-xs touch:min-w-touch">
				<Checkbox
					className="accent-accent"
					aria-label={`Viewed ${file.file}`}
					checked={!!file.viewed}
					disabled={file.pending}
					onChange={(event) => onView(file, event.target.checked)}
				/>
				{/* Where a phone's text is larger, the file's name needs its room. */}
				<span className="@max-[15rem]:hidden">Viewed</span>
			</label>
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

/** One file on a card: its header, which stays at the top while its lines scroll by, then its lines. The
 *  file's fields are props of their own, so a file listed again unchanged isn't drawn again. */
const FileSection = memo(function FileSection({
	open,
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
	// Kept while the file is folded, and with it the unchanged lines opened in it. A changed file starts anew.
	let drawn = useMemo<RefObject<FileDiff | null>>(() => ({ current: null }), [diff]);
	let lines = !open
		? null
		: !diff
		? <p className={cn("px-4 py-3 text-xs [overflow-wrap:anywhere]", file.error && !file.pending && "text-destructive")}>{text(file)}</p>
		: diff.hunks.length
		? <DiffCode file={diff} options={expandable} virtualizer={virtualizer} drawn={drawn} />
		: null;
	return (
		<section className="isolate overflow-clip rounded-lg border border-border bg-card">
			<div className={cn("touch:[--focus-offset:-2px] @container sticky top-0 z-1 h-11 overflow-hidden bg-card", lines && "shadow-[inset_0_-1px_var(--border)]")}>
				<Header
					file={file}
					open={open}
					label={label}
					onToggle={onToggle}
					onView={onView}
				/>
			</div>
			{lines}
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
		setView,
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
				open={isOpen(file)}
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
		setView,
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
			<header {...keyboard} className="touch:[--focus-offset:-2px] shrink-0">
				<div className="flex min-h-10 gap-x-3 border-b border-border pr-1.5 pl-4">
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 py-2.5 text-xs font-medium">
						<div className="flex min-w-0 items-center gap-2">
							<IconFileDiff className="size-4 shrink-0 text-muted-foreground" aria-hidden />
							<span className="min-w-0 truncate">{head}</span>
							<span className="shrink-0 text-muted-foreground">-&gt;</span>
							<span className="min-w-0 truncate text-muted-foreground">{base}</span>
						</div>
						{summary.map(sum => (
							<div key={sum.group || ""} className="flex items-center gap-2 tabular-nums">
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
					{(actions?.length || pr) && (
						<div className="flex max-w-[70%] shrink-0 flex-wrap items-center touch:py-1 justify-end gap-1.5 self-start py-2">
							{actions?.map((action) => (
								<GitActionButton key={action.id} action={action} variant="outline" />
							))}
							{pr && <PullChip pull={pr} />}
						</div>
					)}
				</div>
				<div className="touch:gap-y-1 touch:py-1 flex flex-wrap items-center gap-2 px-4 py-2.5">
					<Segmented aria-label="Diff layout" value={view} options={LAYOUTS} onValueChange={setView} />
					<Button
						type="button"
						variant="ghost"
						size="sm"
						aria-label="Wrap long lines"
						aria-pressed={wrap}
						onClick={toggleWrap}
					>
						<IconTextWrap className="@max-[560px]/diff:hidden" aria-hidden />
						Wrap
					</Button>
					<span className="text-xs text-muted-foreground tabular-nums">{files.filter(file => file.viewed).length}/{files.length} viewed</span>
					<div className="ml-auto flex items-center gap-2">
						{expandable.length
							? (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									aria-label={allExpanded ? "Collapse all diffs" : "Expand all diffs"}
									onClick={toggleAll}
								>
									{allExpanded ? "Collapse all" : "Expand all"}
								</Button>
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
						<div className="flex flex-col gap-5 px-4 pb-24">{sections}</div>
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
