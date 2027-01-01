import {
	codeToHtml,
	createCSSVariablesTheme,
	type FileDiffMetadata,
	type FileDiffOptions,
	getSharedHighlighter,
	parsePatchFiles,
	registerCustomTheme,
} from "@workspace/diffs";
import { bundledLanguagesInfo } from "shiki";

/** Shared Shiki theme. Token colors resolve to `--syntax-*` CSS variables
 *  declared in `src/styles/syntax.css`, so light/dark switch with `.dark`. */
const theme = createCSSVariablesTheme({
	name: "ace",
	variablePrefix: "--syntax-",
	variableDefaults: {},
	fontStyle: false,
});

// Shiki's rules give these the keyword, constant, function and string colors.
theme.tokenColors!.push(
	{
		scope: ["keyword.operator", "storage.type.function.arrow", "punctuation", "meta.brace", "punctuation.separator.key-value", "support.variable", "variable.other", "variable.other.object", "variable.object.property", "variable.parameter", "entity.other.attribute-name", "entity.name.tag"],
		settings: { foreground: "var(--syntax-token-punctuation)" },
	},
	{
		scope: ["keyword.operator.new", "keyword.operator.expression"],
		settings: { foreground: "var(--syntax-token-keyword)" },
	},
	{
		scope: ["entity.name.type", "entity.other.inherited-class", "support.type", "support.class", "variable.other.readwrite.alias"],
		settings: { foreground: "var(--syntax-foreground)" },
	},
	// A name given by `const` is a name like any other. Written in capitals, it is a constant where it is used.
	{
		scope: "variable.other.constant",
		settings: { foreground: "var(--syntax-token-constant)" },
	},
	{
		scope: ["meta.definition.variable variable.other.constant", "meta.object-binding-pattern-variable variable.other.constant", "meta.array-binding-pattern-variable variable.other.constant"],
		settings: { foreground: "var(--syntax-token-punctuation)" },
	},
	{
		scope: "punctuation.definition.string",
		settings: { foreground: "var(--syntax-token-string)" },
	},
);

registerCustomTheme("ace", () => Promise.resolve(theme));

/** Languages preloaded into the shared diffs highlighter. Consumers that route
 *  through `codeToHtml` (Code, CodeView, ToolResult) lazy-load any bundled
 *  language on demand via Shiki's own singleton, so this list only needs to
 *  cover the rich-text editor preload path. */
const langs = [
	"bash",
	"css",
	"diff",
	"html",
	"js",
	"json",
	"jsx",
	"markdown",
	"rust",
	"shell",
	"ts",
	"tsx",
];

/** Maps every Shiki language id and alias to its canonical id. Built once
 *  from `bundledLanguagesInfo` so new Shiki languages are picked up
 *  automatically without touching this file. */
const languages = new Map<string, string>();
for (let info of bundledLanguagesInfo) {
	languages.set(info.id, info.id);
	for (let alias of info.aliases || []) languages.set(alias, info.id);
}

const LIMIT = 512;

type Entry = {
	promise: Promise<string>;
	html?: string;
};

let cache = new Map<string, Entry>();

const options = {
	diffStyle: "unified",
	disableFileHeader: true,
	hunkSeparators: "line-info",
	diffIndicators: "classic",
	expansionLineCount: 20,
	expandInPlace: true,
	/** The height held for lines still to be drawn is let go once they are, as a row that goes makes them shorter. */
	onPostRender(host) {
		host.style.minBlockSize = "";
	},
	theme: "ace",
	unsafeCSS: `
		/* The ace theme is a CSS-variables theme Shiki types as dark, so pierre
		   pins color-scheme: dark and untokenized text resolves to --diffs-dark. */
		:host {
			color-scheme: inherit;
		}

		[data-diff] {
			--diffs-grid-number-column-width: calc(3ch + 24px);
			--diffs-bg-separator-override: var(--background);
		}

		[data-gutter] [data-column-number] {
			padding-inline: 0.5rem;
			padding-inline-start: 1rem;
		}

		[data-gutter] [data-column-number][data-line-type='context'] {
			color: color-mix(in oklch, var(--muted-foreground), transparent 25%);
		}

		[data-code] {
			padding-block: 6px 0;
		}

		[data-diff-type='split'][data-overflow='scroll'] > [data-code] {
			min-width: 0;
		}

		[data-diff-type='split'] > [data-code][data-additions] {
			margin-inline-start: -1px;
		}

		[data-diff-type='split'] [data-content] {
			margin-inline-start: -1px;
		}

		[data-content] :is(
			[data-line-type='change-addition'],
			[data-line-type='change-deletion']
		) {
			padding-inline-start: calc(1.2em + 4px);
		}

		[data-content] :is(
			[data-line-type='change-addition'],
			[data-line-type='change-deletion']
		)::before {
			inset-inline-start: 4px;
		}

		/* A changed word's tint is painted once, by the word and not again by its tokens. */
		[data-diff-span] span {
			background-color: transparent;
		}

		[data-unmodified-lines][data-hidden-range]::after {
			content: none;
		}

		[data-separator='line-info'] {
			background-color: var(--diffs-bg-separator);
			color: var(--muted-foreground);
		}

		[data-separator='line-info'] [data-separator-content],
		[data-separator='line-info'] [data-expand-button] {
			background-color: var(--diffs-bg-separator);
			color: var(--muted-foreground);
		}

		[data-separator='line-info'] [data-separator-content] {
			padding-inline: 0.65rem;
		}

		[data-separator='line-info']:has([data-expand-button]) {
			background-color: transparent;
		}

		[data-separator='line-info']:has([data-expand-button]) [data-separator-wrapper] {
			cursor: pointer;
			margin-inline: 0;
			overflow: hidden;
			border-radius: 6px;
		}

		[data-separator='line-info']:has([data-expand-button]) [data-separator-content] {
			padding-inline: 0;
			transition:
				color 150ms ease-out;
		}

		[data-separator='line-info']:has([data-expand-button]) [data-unmodified-lines] {
			box-sizing: border-box;
			inline-size: 100%;
			block-size: 100%;
			padding-inline-start: 16px;
			align-content: center;
		}

		[data-separator='line-info']:has([data-expand-button]) [data-expand-button] svg {
			transition:
				transform 150ms ease-out;
		}

		[data-separator='line-info']:has([data-expand-button]) [data-separator-content]:hover,
		[data-separator='line-info']:has([data-expand-button]) [data-unmodified-lines] {
			text-decoration-line: none;
		}

		[data-separator='line-info']:has([data-expand-button]):hover {
			background-color: transparent;
		}

		[data-separator='line-info']:has([data-expand-button]):hover [data-separator-content],
		[data-separator='line-info']:has([data-expand-button]):hover [data-expand-button] {
			background-color: var(--muted);
			color: var(--muted-foreground);
		}

		[data-separator='line-info']:has([data-expand-button]) [data-expand-button]:active svg {
			transform: translateY(1px) scale(0.96);
		}

		[data-diff-type='split'] [data-deletions] [data-content] [data-separator='line-info']:has([data-expand-button]) [data-separator-wrapper] {
			display: flex;
			height: 100%;
			margin-inline: 0;
			border-radius: 0;
			background-color: var(--diffs-bg-separator);
		}

		[data-diff-type='split'] [data-deletions] [data-content] [data-separator='line-info']:has([data-expand-button]) [data-expand-button] {
			display: none;
		}

		[data-diff-type='split'] [data-deletions] [data-content] [data-separator='line-info']:has([data-expand-button]) [data-separator-content] {
			min-width: 0;
			border-radius: 0;
		}

	`,
} satisfies FileDiffOptions<undefined, undefined>;

type DiffStyle = NonNullable<FileDiffOptions<undefined, undefined>["diffStyle"]>;
type DiffOptionsOverride = Partial<Pick<FileDiffOptions<undefined, undefined>, "hunkSeparators" | "overflow">>;

function diffOptions(
	style: DiffStyle = "unified",
	overrides?: DiffOptionsOverride,
): FileDiffOptions<undefined, undefined> {
	return { ...options, ...overrides, diffStyle: style };
}

function lang(value: string | undefined) {
	return (value && languages.get(value)) || "text";
}

function key(language: string | undefined, source: string) {
	return lang(language) + "\0" + source;
}

function get(key: string) {
	let hit = cache.get(key);
	if (!hit) return;
	cache.delete(key);
	cache.set(key, hit);
	return hit;
}

function set(key: string, entry: Entry) {
	if (cache.has(key)) cache.delete(key);
	while (cache.size >= LIMIT) cache.delete(cache.keys().next().value!);
	cache.set(key, entry);
}

function render(key: string, fn: () => string | Promise<string>) {
	let hit = get(key);
	if (hit) return hit;

	let entry = {} as Entry;
	entry.promise = Promise.resolve(fn()).then(
		html => {
			entry.html = html;
			return html;
		},
		error => {
			if (cache.get(key) === entry) cache.delete(key);
			throw error;
		},
	);
	set(key, entry);
	return entry;
}

/** Lazily returns a shared Shiki highlighter loaded with the "ace" theme and common languages. */
function getHighlighter() {
	return getSharedHighlighter({ themes: ["ace"], langs });
}

function cached(source: string, language?: string) {
	return get(key(language, source))?.html;
}

/** Render `source` as highlighted HTML. Unknown languages fall back to `text`. */
function highlight(source: string, language?: string) {
	return render(
		key(language, source),
		() => codeToHtml(source, { lang: lang(language), theme }),
	)
		.promise;
}

function complete(patch: string) {
	return (
		/^diff --git\s+\S+\s+\S+/m.test(patch)
		|| (
			/^---\s+\S+/m.test(patch)
			&& /^\+\+\+\s+\S+/m.test(patch)
			&& /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?/m.test(patch)
		)
	);
}

function parseDiff(patch: string): FileDiffMetadata | null {
	if (!complete(patch)) return null;
	let patches = parsePatchFiles(patch);
	let files = patches.flatMap(({ files }) => files);
	return patches.length === 1 && files.length === 1 ? files[0]! : null;
}

/** The patch's only file diff, or null when the text has anything the diff
 *  renderer would drop: other files, or text before, between, or after hunks. */
function patchFile(text: string): FileDiffMetadata | null {
	if (!complete(text) || !isHunksOnly(text)) return null;
	let [patch, other] = parsePatchFiles(text);
	if (!patch || other || patch.patchMetadata) return null;
	let [file, rest] = patch.files;
	return file && !rest ? file : null;
}

/** Walks every line from the first hunk, consuming exactly the line counts each
 *  hunk header declares, so trailing or interleaved output is caught. */
function isHunksOnly(text: string) {
	let start = text.search(/^@@ /m);
	if (start < 0) return false;
	let old = 0;
	let next = 0;
	for (let line of text.slice(start).replace(/\n$/, "").split("\n")) {
		if (line.startsWith("\\")) continue;
		if (old === 0 && next === 0) {
			let header = line.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
			if (!header) return false;
			old = Number(header[1] || 1);
			next = Number(header[2] || 1);
			continue;
		}
		let mark = line[0];
		if (mark === " " || mark === undefined) {
			old--;
			next--;
		} else if (mark === "-") old--;
		else if (mark === "+") next--;
		else return false;
		if (old < 0 || next < 0) return false;
	}
	return old === 0 && next === 0;
}

export { cached, diffOptions, getHighlighter, highlight, languages, parseDiff, patchFile, theme };
export type { DiffOptionsOverride };
