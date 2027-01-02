import { Fragment, memo, type RefObject, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { type FileDiff, type FileDiffOptions, holdEdges, Virtualizer } from "@workspace/diffs";
import { atom, type PrimitiveAtom, useAtom } from "jotai";
import { toast } from "@ui-sdk/react/toast";

import { cn } from "../../lib/utils";
import { diffOptions, parseDiff } from "../../lib/highlighter";
import { pressOnce } from "../../lib/press-once";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { CopyButton } from "../../ui/copy-field";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import { Segmented } from "../../ui/segmented";

import { useGitKeyboard } from "../git-action";
import { Counts } from "./counts";
import { DiffActions, PullChip } from "./diff-actions";
import { DiffCode } from "./diff-code";
import { DiffFiles } from "./diff-files";
import { basename, fileKey as id, kindOf, tooltip } from "./file";
import type { DiffViewFile, DiffViewMode, DiffViewPr, DiffViewProps } from "./types";
import { reachesEnd, wholeFiles } from "./whole-file";
import {
	IconCheckMicro,
	IconChevronDown,
	IconFileText,
	IconFolder,
	IconList,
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
	file: DiffViewFile;
	open: boolean;
	onToggle: (file: DiffViewFile, open: boolean) => void;
	onView: (file: DiffViewFile, viewed: boolean) => void;
};

const LAYOUTS = [
	{ value: "unified" as const, label: "Stacked", icon: IconRows },
	{ value: "split" as const, label: "Split", icon: IconSplitView },
];

/** A control of the toolbar that says what it does in quiet words. */
const QUIET = "h-7 gap-1.5 px-2.5 text-xs/5 font-normal text-muted-foreground";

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

function fixed(file: DiffViewFile) {
	return kindOf(file) !== undefined;
}

function filesKey(files: DiffViewFile[]) {
	return files.map(file => `${file.from ?? ""}->${id(file)}`).join("\0");
}

function plural(count: number, one: string, many: string) {
	return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

function text(file: DiffViewFile) {
	if (file.pending) return `Loading diff for ${file.file}...`;
	if (file.error) return file.error;
	if (file.patch === undefined) return `Diff not loaded for ${file.file}.`;
	return "Invalid or empty patch.";
}

/** A 24px line drawing as a mask for a mark that takes its text's colour. */
function glyph(path: string) {
	return `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='${path}'/%3E%3C/svg%3E")`;
}

function option(view: DiffViewMode, wrap: boolean): FileDiffOptions<undefined, undefined> {
	let base = diffOptions(view);
	return {
		...base,
		overflow: wrap ? "wrap" : "scroll",
		diffIndicators: "none",
		unifiedLineNumbers: "both",
		unsafeCSS: `
			${base.unsafeCSS ?? ""}

			:host {
				--diffs-font-family: var(--font-mono);
				--diffs-font-size: 12px;
				--diffs-line-height: 24px;
				--diffs-gap-fallback: 0px;
				--diffs-bg: var(--card);
				--diffs-content-buffer-image: none;
				--diffs-content-buffer-color: var(--nv-expand);
				--diffs-gutter-buffer-color: var(--nv-expand);
				--diffs-bg-separator-override: var(--nv-expand);
				--diffs-bg-context-override: var(--card);
				--diffs-bg-context-gutter-override: var(--card);
				--diffs-bg-addition-override: var(--nv-add-bg);
				--diffs-bg-addition-number-override: var(--nv-add-num);
				--diffs-bg-addition-emphasis-override: var(--nv-add-num);
				--diffs-bg-deletion-override: var(--nv-del-bg);
				--diffs-bg-deletion-number-override: var(--nv-del-num);
				--diffs-bg-deletion-emphasis-override: var(--nv-del-num);
				--diffs-addition-color-override: var(--success);
				--diffs-deletion-color-override: var(--destructive);
				--diffs-fg-number-addition-override: light-dark(#0f4a2e, var(--nv-add-ln));
				--diffs-fg-number-deletion-override: light-dark(#7a2118, var(--nv-del-ln));
			}

			/* Files of any length start their code at one place, up to three digits. The signs stand after the numbers. */
			[data-diff] {
				--number: max(3ch, var(--diffs-min-number-column-width-default));
				--diffs-min-number-column-width: var(--number);
				--diffs-grid-number-column-width: calc(var(--number) + 4.2ch + 2px);
			}

			[data-diff-type='single'] {
				--diffs-grid-number-column-width: calc(2 * var(--number) + 5.7ch + 2px);
			}

			[data-gutter] [data-column-number] {
				padding-inline: 2ch 2.2ch;
			}

			[data-column-number]:is([data-line-type='change-addition'], [data-line-type='change-deletion'])::after {
				content: '+';
				position: absolute;
				inset: 0 0.6ch auto auto;
				color: var(--success);
			}

			[data-column-number][data-line-type='change-deletion']::after {
				content: '−';
				color: var(--destructive);
			}

			/* The row colours are drawn as they are, not mixed into the ground. */
			[data-line], [data-no-newline], [data-gutter-buffer], [data-column-number] {
				--mix-light: 0%;
				--mix-dark: 0%;
			}

			[data-gutter] [data-column-number][data-line-type='context'] {
				color: var(--nv-ink-2);
			}

			[data-content] [data-line] {
				padding-inline-start: 1ch;
				font-size: 12.5px;
			}

			[data-diff-span] {
				padding-block: 2px;
			}

			/* Side by side, the two halves touch. */
			[data-diff-type='split'] > [data-code]:is([data-additions], [data-deletions]),
			[data-diff-type='split'] [data-code] > :is([data-content], [data-gutter]) {
				margin-inline: 0;
				border: 0;
			}

			[data-code] {
				padding-block-start: 0;
				padding-block-end: 0;
			}

			[data-separator='line-info'] {
				font: 12px / 32px var(--font-mono);
			}

			[data-separator='line-info']:has([data-expand-button]) :is([data-separator-wrapper], [data-separator-content], [data-expand-button]) {
				border: 0;
				border-radius: 0;
			}

			[data-separator='line-info']:has([data-expand-button]) [data-unmodified-lines] {
				padding-inline-start: 10px;
			}

			/* The buttons fill the gutter: one, or the lines before and the lines after in two halves. */
			[data-separator-wrapper]:has([data-expand-button]) {
				grid-template: 100% / var(--diffs-grid-number-column-width) auto;
			}

			[data-separator-wrapper][data-separator-multi-button]:has([data-expand-button]) {
				grid-template: 100% / repeat(2, calc(var(--diffs-grid-number-column-width) / 2)) auto;
			}

			[data-separator-multi-button] {
				[data-expand-down] { grid-area: 1 / 1; }
				[data-expand-up] { grid-area: 1 / 2; }
				[data-separator-content] { grid-area: 1 / 3; }
			}

			[data-expand-button]:not([data-expand-all-button]) {
				min-width: 0;

				svg {
					display: none;
				}

				&::before {
					content: '';
					width: 14px;
					height: 14px;
					background: currentColor;
					mask: ${glyph("m7 15 5 5 5-5M7 9l5-5 5 5")};
				}
			}

			[data-separator-multi-button] [data-expand-button]:not([data-expand-all-button])::before {
				mask: ${glyph("m5 12 7-7 7 7M12 19V5")};
			}

			[data-separator-multi-button] [data-expand-down]::before {
				transform: scaleY(-1);
			}

			[data-unmodified-lines][data-hidden-range]::after {
				content: attr(data-hidden-range);
				margin-inline-start: 10px;
			}

			/* Beside the count, over the row's whole height. */
			[data-separator-wrapper]:has([data-expand-all-button]) {
				grid-template-columns: var(--diffs-grid-number-column-width) minmax(0, max-content) 1fr;
			}

			[data-separator-wrapper][data-separator-multi-button]:has([data-expand-all-button]) {
				grid-template-columns: repeat(2, calc(var(--diffs-grid-number-column-width) / 2)) minmax(0, max-content) 1fr;
			}

			[data-separator-wrapper] [data-expand-button][data-expand-all-button] {
				display: flex;
				grid-area: 1 / -2;
				justify-content: flex-start;
				padding-inline: 16px;
				min-width: max-content;
			}

			[data-separator-wrapper]:has([data-expand-all-button]) [data-separator-content] {
				flex: 0 1 auto;
				min-width: 4ch;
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
			}

			/* Side by side, the buttons are in the gutter and the words beside it. */
			[data-diff-type='split'] [data-gutter] [data-unmodified-lines],
			[data-diff-type='split'] [data-gutter] [data-separator-wrapper] [data-expand-button][data-expand-all-button],
			[data-diff-type='split'] [data-additions] [data-separator-wrapper] [data-expand-button][data-expand-all-button] {
				display: none;
			}

			[data-diff-type='split'] [data-deletions] [data-content] [data-separator='line-info'] [data-separator-wrapper] [data-expand-button][data-expand-all-button] {
				display: flex;
				flex: 1 0 auto;
				padding-inline: 10px 0;
			}

			/* Stacked, a row whose count isn't known says so whole, on two lines where it must. */
			[data-diff-type='single'] [data-separator='line-info'] [data-separator-wrapper] [data-unmodified-lines]:not([data-hidden-range]) {
				line-height: 16px;
				white-space: normal;
			}

			/* What a row says stays in its half, however far its code runs on. */
			[data-diff-type='split'][data-overflow='scroll'] [data-content] [data-separator-content] {
				max-inline-size: calc(100cqi - var(--diffs-grid-number-column-width));
			}

			/* Half a phone's width holds the count or the button, so the button goes on the row's other half. */
			:host {
				container: file / inline-size;
			}

			@container file (width < 400px) {
				[data-diff-type='split'] [data-deletions] [data-content] [data-separator='line-info'] [data-separator-wrapper] [data-expand-button][data-expand-all-button] {
					display: none;
				}

				[data-diff-type='split'] [data-additions] [data-content] [data-separator='line-info'] [data-separator-wrapper]:has([data-expand-all-button]) {
					display: flex;
					height: 100%;
				}

				[data-diff-type='split'] [data-additions] [data-content] [data-separator='line-info'] [data-separator-wrapper] > * {
					display: none;

					&[data-expand-all-button] {
						display: flex;
						padding-inline: 0;
					}
				}

				[data-diff-type='split'] [data-additions] [data-gutter] [data-separator='line-info'] [data-separator-wrapper]:has([data-expand-all-button]) {
					width: 100%;
				}
			}
		`,
	};
}

/** A file's line. What doesn't fit beside the name gives way to it. */
function Header({
	file,
	open,
	onToggle,
	onView,
}: HeaderProps) {
	let kind = kindOf(file);
	let before = file.from ? `${basename(file.from)} → ` : file.file.slice(0, -basename(file.file).length);
	return (
		// Its buttons are a finger wide whatever the size of the text, which leaves larger names their room.
		<div className="group/file flex h-full items-center gap-2 pr-2 pl-1.5 [--spacing-touch:44px] touch:gap-0 touch:pr-1.5 touch:pl-0" onKeyDown={pressOnce}>
			{kind
				? (
					<span className="grid size-7 shrink-0 place-items-center text-muted-foreground touch:w-touch">
						{file.note ? <IconFolder className="size-3.5" aria-hidden /> : <IconFileText className="size-3.5" aria-hidden />}
					</span>
				)
				: (
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						className="size-7 rounded-[7px] text-muted-foreground aria-expanded:not-hover:bg-transparent"
						aria-label={open ? `Collapse ${file.file}` : `Expand ${file.file}`}
						aria-expanded={open}
						onClick={() => onToggle(file, open)}
					>
						<IconChevronDown
							className={cn(
								"size-3.5 transition-transform duration-200 ease-in-out motion-reduce:transition-none",
								!open && "-rotate-90",
							)}
							aria-hidden
						/>
					</Button>
				)}
			<button
				type="button"
				// What comes after the name wraps out of sight where there isn't room for it.
				className="flex h-5 min-w-0 flex-wrap overflow-hidden rounded-md text-left font-mono text-diff"
				aria-expanded={kind ? undefined : open}
				title={tooltip(file)}
				onClick={() => onToggle(file, open)}
			>
				{before && (
					// So does the folder, where there isn't room for a letter of it and its …
					<span className="flex h-5 max-w-max min-w-0 flex-1 flex-wrap overflow-hidden before:h-5 before:content-['']">
						<span className="min-w-[2ch] flex-1 overflow-hidden text-ellipsis whitespace-pre text-(--nv-ink-2)">{before}</span>
					</span>
				)}
				<span className={cn("max-w-full shrink-0 truncate font-medium", file.viewed && "text-muted-foreground")}>{basename(file.file)}</span>
				<span className="flex shrink-0 items-center gap-2 pl-2 text-xs">
					{kind ?? <span className="flex gap-2 @max-[340px]:hidden"><Counts adds={file.adds} dels={file.dels} /></span>}
					{file.pending && <Spinner className="text-muted-foreground" />}
				</span>
			</button>
			<CopyButton
				value={file.file}
				name={`Copy path ${file.file}`}
				className="size-7 rounded-[7px] text-muted-foreground opacity-0 transition-[background-color,opacity] group-focus-within/file:opacity-100 group-hover/file:opacity-100 data-copied:opacity-100 touch:opacity-100"
				onResult={(copied) => {
					if (!copied) toast.error("Could not copy the path");
				}}
			/>
			<label className="ml-auto flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[7px] pr-2.5 pl-2 text-diff text-muted-foreground transition-colors duration-120 hover:bg-muted hover:text-foreground has-checked:text-accent-text touch:h-full touch:min-w-touch">
				<span className="relative grid place-items-center">
					<Checkbox
						className="peer appearance-none rounded-[4px] inset-ring-[1.5px] inset-ring-input checked:bg-(--nv-agt) checked:inset-ring-0 forced-colors:appearance-auto"
						aria-label={`Viewed ${file.file}`}
						checked={!!file.viewed}
						disabled={file.pending}
						onChange={(event) => onView(file, event.target.checked)}
					/>
					<IconCheckMicro className="pointer-events-none absolute size-[11px] text-accent-foreground not-peer-checked:hidden forced-colors:hidden" aria-hidden />
				</span>
				<span className="@max-[24rem]:hidden">Viewed</span>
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
			{/* Where the browser can tell, lines that run under the header give it a shadow in place of its line. */}
			<div className="touch:[--focus-offset:-2px] @container supports-[container-type:scroll-state]:[container-type:inline-size_scroll-state] sticky top-0 z-1 h-11">
				<div
					className={cn(
						"h-full overflow-hidden bg-card transition-shadow duration-160 motion-reduce:transition-none",
						lines && "shadow-[inset_0_-1px_var(--nv-line-2)] [@container_scroll-state(stuck:top)]:shadow-[0_1px_var(--border),0_8px_18px_-10px_rgb(28_26_22/0.22)]",
					)}
				>
					<Header
						file={file}
						open={open}
						onToggle={onToggle}
						onView={onView}
					/>
				</div>
			</div>
			{lines}
		</section>
	);
});

/** The widths at which the Diff is laid out another way: fewer actions below 640px and 980px, and the files in a popover below 900px. */
const WIDTHS = [0, 640, 900, 980];

type Kept = {
	/** The files' column, where there is room for one. */
	column: PrimitiveAtom<boolean>;
	/** The files' popover, where there isn't. */
	popover: PrimitiveAtom<boolean>;
	mode: PrimitiveAtom<DiffViewMode>;
	wrap: PrimitiveAtom<boolean>;
	/** The last of `WIDTHS` that the Diff reaches. */
	width: PrimitiveAtom<number>;
};

/** The content remounts when the file list changes, so view choices live out here. */
function DiffView(props: DiffViewProps) {
	let key = useMemo(() => filesKey(props.files), [props.files]);
	let kept = useMemo<Kept>(() => ({ column: atom(true), popover: atom(false), mode: atom<DiffViewMode>("unified"), wrap: atom(true), width: atom(0) }), []);
	let keyboard = useGitKeyboard<HTMLElement>();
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
	let [current, setCurrent] = useAtom(useMemo(() => atom(""), []));
	// What the reader folded or opened. A file they did neither to is folded while it is marked viewed.
	let [folds, setFolds] = useAtom(useMemo(() => atom<ReadonlyMap<string, boolean>>(new Map<string, boolean>()), []));
	let [view, setView] = useAtom(kept.mode);
	let [wrap, setWrap] = useAtom(kept.wrap);
	let scroller = useRef<HTMLElement>(null);
	// The file chosen here, until the parent passes it back as its selection.
	let chosen = useRef<string>(undefined);

	let paths = useMemo(() => files.map(id), [files]);
	let index = useMemo(() => new Map(files.map(file => [id(file), file])), [files]);
	let external = selected && index.has(selected) ? selected : undefined;
	let active = external ?? (index.has(current) || !files[0] ? current : id(files[0]));
	let summary = useMemo(() => total(files), [files]);
	let options = useMemo(() => option(view, wrap), [view, wrap]);
	let expandable = useMemo(() => files.filter(file => !fixed(file)), [files]);
	let isOpen = (file: DiffViewFile) => !fixed(file) && !(folds.get(id(file)) ?? file.viewed);
	let anyOpen = expandable.some(isOpen);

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
		return scroller.current?.getElementsByTagName("section")[paths.indexOf(file)];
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

	/** Goes to a file from the list, and takes the keyboard there with it. */
	function choose(file: string) {
		select(file);
		sectionOf(file)?.querySelector("button")?.focus({ preventScroll: true });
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
		if (!anyOpen) { for (let file of expandable) onFileOpen?.(file); }
		setFolds(new Map(expandable.map(file => [id(file), anyOpen])));
	}

	return {
		summary,
		view,
		setView,
		wrap,
		toggleWrap: () => setWrap(!wrap),
		anyOpen,
		toggleAll,
		expandable,
		active,
		choose,
		attach,
		sections: files.map((file, index) => (
			<Fragment key={id(file)}>
				{file.group && file.group !== files[index - 1]?.group && (
					<h3 className="-mb-3 pl-0.5 text-xs/4 font-medium text-(--nv-ink-2)">{file.group}</h3>
				)}
				<FileSection
					{...file}
					open={isOpen(file)}
					onToggle={onToggle}
					onView={onView}
					options={options}
					virtualizer={virtualizer}
					loadWhole={loadWhole && load}
					onOutdated={outdated}
				/>
			</Fragment>
		)),
	};
}

function DiffViewContent(props: DiffViewProps & { kept: Kept; keyboard: ReturnType<typeof useGitKeyboard<HTMLElement>> }) {
	let {
		files,
		base = "origin/main",
		head = "Changes",
		pr,
		actions = [],
		className,
		kept,
		keyboard,
	} = props;
	let {
		summary,
		view,
		setView,
		wrap,
		toggleWrap,
		anyOpen,
		toggleAll,
		expandable,
		active,
		choose,
		attach,
		sections,
	} = useDiffView(props);
	let [column, setColumn] = useAtom(kept.column);
	let [popover, setPopover] = useAtom(kept.popover);
	let [width, setWidth] = useAtom(kept.width);
	let measure = useCallback((element: HTMLElement | null) => {
		if (!element) return;
		let observer = new ResizeObserver(([entry]) => {
			let { width } = entry!.contentRect;
			// A tab that isn't shown has no width, and comes back as it was.
			if (width) setWidth(WIDTHS.findLast(least => width >= least)!);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [setWidth]);
	let title = `${head} -> ${base}`;
	let wide = width >= 900;
	let list = (
		<Button
			type="button"
			variant="ghost"
			className={QUIET}
			aria-label="Files"
			aria-pressed={wide ? column : popover}
			aria-expanded={wide ? column : popover}
			onClick={wide ? () => setColumn(!column) : undefined}
		>
			<IconList aria-hidden />
			<span className="@max-[560px]/diff:hidden">Files</span>
		</Button>
	);

	return (
		<section
			ref={measure}
			className={cn(
				"@container/diff flex h-full [--merged:light-dark(#7a52b8,var(--nv-merged))] min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground",
				className,
			)}
		>
			<header {...keyboard} tabIndex={files.length ? undefined : -1} className="touch:[--focus-offset:-2px] shrink-0 outline-none">
				{/* Text so large that the buttons would cover the totals leaves each a row of its own. */}
				<div className="flex min-h-10 gap-x-3 border-b border-border pr-3 pl-4 @max-[400px]/diff:gap-x-1.5 @max-[17rem]/diff:flex-wrap">
					{/* The totals join the name on its line only where all of them fit. */}
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 py-2.5 touch:py-1 @max-[17rem]/diff:basis-full">
						<span className="min-w-0 truncate font-mono text-diff/[22px] font-medium touch:leading-(--spacing-touch)" title={title}>{title}</span>
						{files.length > 0 && (
							<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
								{summary.map(sum => (
									<div key={sum.group || ""} className="flex gap-x-2 text-xs/4 font-medium whitespace-nowrap text-(--nv-ink-2) tabular-nums">
										{sum.group}
										{sum.fixed && <span>{plural(sum.files, "file", "files")}</span>}
										{(!sum.fixed || sum.adds > 0 || sum.dels > 0) && <span className="flex gap-2"><Counts adds={sum.adds} dels={sum.dels} all /></span>}
									</div>
								))}
							</div>
						)}
					</div>
					{(actions.length > 0 || pr) && (
						<div className="ml-auto flex max-w-[70%] shrink-0 flex-wrap justify-end gap-1.5 self-start py-1.5 touch:py-1 @max-[17rem]/diff:max-w-full">
							{pr && <PullChip pull={pr} />}
							<DiffActions actions={actions} crowded={width < 640 || (width < 980 && actions.length > 2)} />
						</div>
					)}
				</div>
				{files.length > 0 && (
					<div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 touch:gap-y-1 touch:py-1 @max-[560px]/diff:gap-x-2 @min-[980px]/diff:gap-x-4 @min-[980px]/diff:px-8 @min-[980px]/diff:py-3">
						<Segmented aria-label="Diff layout" value={view} options={LAYOUTS} onValueChange={setView} className="gap-0 @max-[560px]/diff:[&_svg]:hidden" />
						<Button
							type="button"
							variant="ghost"
							className={cn(QUIET, "rounded-[7px]")}
							aria-label="Wrap long lines"
							aria-pressed={wrap}
							onClick={toggleWrap}
						>
							<IconTextWrap className="@max-[560px]/diff:hidden" aria-hidden />
							Wrap
						</Button>
						<span className="font-mono text-xs text-muted-foreground tabular-nums">{files.filter(file => file.viewed).length}/{files.length} viewed</span>
						<div className="ml-auto flex items-center gap-x-[inherit]">
							{expandable.length > 0 && (
								<Button
									type="button"
									variant="ghost"
									className={QUIET}
									aria-label={anyOpen ? "Collapse all diffs" : "Expand all diffs"}
									onClick={toggleAll}
								>
									{anyOpen ? "Collapse all" : "Expand all"}
								</Button>
							)}
							{wide ? list : (
								<Popover open={popover} onOpenChange={setPopover}>
									<PopoverTrigger render={list} />
									<PopoverContent align="end" aria-label="Files" className="max-block-(--available-height) inline-75 max-inline-(--available-width) overflow-y-auto">
										<DiffFiles
											files={files}
											active={active}
											onChoose={(file) => {
												setPopover(false);
												choose(file);
											}}
										/>
									</PopoverContent>
								</Popover>
							)}
						</div>
					</div>
				)}
			</header>

			{files.length === 0 ? <p className="grid flex-1 place-items-center text-ui text-muted-foreground">No file changes</p> : (
				<div className="flex min-h-0 flex-1">
					{wide && column && (
						<nav aria-label="Files" className="w-58 shrink-0 overflow-y-auto overscroll-contain pr-2 pb-5 pl-4 @min-[980px]/diff:w-64 @min-[980px]/diff:pl-8">
							<DiffFiles files={files} active={active} onChoose={choose} />
						</nav>
					)}
					<main className="min-h-0 min-w-0 flex-1 overflow-hidden scheme-light dark:scheme-dark">
						<div
							ref={attach}
							// Focusable, so that a click in the code lets the keyboard scroll it.
							tabIndex={-1}
							className="h-full w-full overflow-x-hidden overflow-y-auto overscroll-contain outline-none [scrollbar-gutter:stable]"
						>
							<div className="flex flex-col gap-5 px-4 pb-24 @min-[980px]/diff:px-8">{sections}</div>
						</div>
					</main>
				</div>
			)}
		</section>
	);
}

export { DiffView };
export type { DiffViewFile, DiffViewMode, DiffViewPr, DiffViewProps };
