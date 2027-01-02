import { useEffect, useMemo, useSyncExternalStore } from "react";
import { clearCache } from "@chenglou/pretext";

import { useLocalAtom } from "../../hooks/use-local-atom";
import {
	buildCard as buildCardBlock,
	code as codeBlock,
	diff as diffBlock,
	file as fileBlock,
	grid as gridBlock,
	image as imageBlock,
	type Mention,
	canvasCard as canvasCardBlock,
	note as noteBlock,
	planCard as planCardBlock,
	reviewCard as reviewCardBlock,
	reviewNewCommits as reviewNewCommitsBlock,
	text as textBlock,
	tool as toolBlock,
	words,
} from "../blocks";
import { type FontConfig, fonts, parseSegments, VERSION } from "../blocks/parse";
import { detailsId, LOG_ROW, type ToolData } from "../blocks/tool-layout";
import { controlHeight, touchScreen } from "../../lib/control-height";
import { BLOCK_GAP, EMOJI_SIZE, MEDIUM, SANS, SMALL_CODE_FONT, UI_FONT, UI_LINE_HEIGHT } from "../blocks/constants";
import { recordTime } from "../../lib/time";
import { measureReactions } from "../reactions/measure";
import { textWidth } from "../requests/card";
import { cardFold, type Folds, newestCard } from "./card-fold";
import { TURN_SUMMARY_CARD_GAP, turnSummaryHeight } from "../turn-summary/layout";
import type { Block, Measurement } from "../../lib/block";
import { turnKey } from "../../lib/timeline";
import type { AgentTurn, Chunk, Group, TimelineItem, ToolNode, WorkingItem } from "../../lib/timeline";

// -- Layout constants --

const PAD = 12;
/** The space over a row, and over the first of what happened in a row. */
const GAP = 12;
const SYSTEM_GAP = 8;
const LINE = 22;
const BYLINE_HEIGHT = 16;
const BYLINE_GAP = 6;
const BYLINE_PAD = 4;
const AVATAR = 28;
const AVATAR_GAP = 8;
// Avatar has a 2px (mt-0.5) baseline nudge — included so the floor doesn't clip it.
const AVATAR_NUDGE = 2;
const CONTENT_GAP = 4;
const BUBBLE_GAP = 2;
const BUBBLE_PAD_X = 12;
const BUBBLE_PAD_Y = 5;
/** The widest a bubble gets, and the room beside one that has a time or its state there. */
const BUBBLE_MAX = 720;
const STAMP = 64;
/** Reactions lie over the end of their bubble, which is this much taller for them. */
const REACTION_PAD = 6;
/** A group of steps: its own row, and the steps under it, which in a log are in a box of their own. */
const GROUP = { row: 28, gap: 2, padTop: 4, padEnd: 2, indent: 16, outset: 0 };
const LOG_GROUP: typeof GROUP = { row: LOG_ROW.row, gap: 1, padTop: 6, padEnd: 10, indent: 12, outset: 10 };
/** The card a turn's work is in: its border, its head and the steps under it. */
const WORK_BORDER = 1;
const WORK_PAD_X = 12;
const WORK_HEAD_PAD_Y = 8;
const WORK_HEAD_GAP = 6;
const WORK_RECAP_GAP = 2;
const WORK_BODY_PAD_TOP = 8;
const WORK_BODY_PAD_END = 10;
const WORK_GAP = 8;
/** The space above and below words between steps. */
const WORK_TEXT_PAD_Y = 2;
const DAY_HEIGHT = 40;
const LANE = 52 * 16;
const TAIL = 40;
/** A log's row: the line over it, the space above and below what it says, after it and at the ends of its group, its time's lines, and its icon with what it says. */
const LOG_BORDER = 1;
const LOG_PAD_Y = 3;
const LOG_PAD_END = 6;
const { padX: LOG_PAD_X, icon: LOG_ICON, gap: LOG_ICON_GAP } = LOG_ROW;
const LOG_TIME_LINE = 16;
const LOG_LINE = 20;
const LOG_NAME_FONT = `${MEDIUM} 13.5px ${SANS}`;
const LOG_SUMMARY_SIZE = 12.5;
const LOG_MARK = 14;
const CHEVRON = 12;

function summaryId(group: string, kind: "artifacts" | "files"): string {
	return `${group}:summary:${kind}`;
}

// -- Chunk → Block conversion --

/** LRU cap — bounds memory while staying generous for long sessions. */
const CACHE_MAX = 2000;
const PARSE_MAX = 1000;

/** Content-keyed LRU so unchanged chunks don't re-parse markdown on every render. */
let cache = new Map<string, Block[]>();
let parsed = new Map<string, { blocks?: Block[]; promise?: Promise<Block[]>; failed?: boolean }>();
let stream = new Map<string, Promise<Block[]>>();

// Pretext keeps the glyph widths it measured with whichever font was loaded at the time, so text
// measured while a web font is still loading keeps fallback widths until every cache drops them.
let fontEpoch = 0;
/** The web fonts that text has been measured with. */
let measuredFonts: Set<string> | undefined;
let measureListeners = new Set<() => void>();

/** Drops every height worked out so far, for when text or controls start to draw at another size. */
function remeasure() {
	clearCache();
	cache.clear();
	parsed.clear();
	stream.clear();
	measureCache = new WeakMap();
	headCache = new WeakMap();
	fontEpoch++;
	for (let listener of measureListeners) listener();
}

function loadedFonts(): Set<string> {
	return new Set(
		[...document.fonts].filter(font => font.status === "loaded")
			.map(font => `${font.family} ${font.style} ${font.weight} ${font.unicodeRange}`),
	);
}

/** Measures again if a font has loaded since. Chrome reports every loaded font anew, as a new object, when any stylesheet changes. */
function remeasureFonts() {
	let known = measuredFonts!;
	let loaded = loadedFonts();
	if ([...loaded].every(font => known.has(font))) return;
	measuredFonts = new Set([...known, ...loaded]);
	remeasure();
}

/** Call before measuring. From the first call on, a font that loads or another pointer drops what was measured, also while no timeline shows. */
function keepMeasured() {
	if (measuredFonts) return;
	measuredFonts = loadedFonts();
	document.fonts.addEventListener("loadingdone", remeasureFonts);
	touchScreen()?.addEventListener("change", remeasure);
}

function onRemeasure(listener: () => void): () => void {
	measureListeners.add(listener);
	return () => void measureListeners.delete(listener);
}

type Payload = Exclude<Chunk, { kind: "text" }>;

type Slot = {
	raw: string;
	sig: string;
	blocks: Block[];
	parsed: boolean;
};

type KeyPart = boolean | number | string | null | undefined;

function joinKey(kind: string, mode: string, ...parts: KeyPart[]): string {
	return [
		kind,
		mode,
		...parts.map(part => {
			if (part == null) return "";
			if (typeof part === "boolean") return part ? "1" : "0";
			return String(part);
		}),
	].join("\0");
}

/** Derive a cache key for a chunk. */
function key(
	chunk: Payload,
	expanded: Set<string>,
	expandedResults: Set<string>,
	streaming: boolean,
	folds: Folds,
	newest: string | undefined,
): string {
	let mode = streaming ? "stream" : "settled";
	switch (chunk.kind) {
		case "code":
			return joinKey("code", mode, chunk.language, chunk.source);
		case "diff":
			return joinKey("diff", mode, chunk.patch);
		case "image":
			return joinKey("image", mode, chunk.src, chunk.width, chunk.height, chunk.alt);
		case "image-grid":
			return joinKey(
				"grid",
				mode,
				...chunk.images.flatMap(img => [img.src, img.width, img.height, img.alt]),
			);
		case "file":
			return joinKey("file", mode, chunk.name, chunk.text);
		case "tool-group":
			return joinKey(
				"tools",
				mode,
				...chunk.tools.flatMap(t => [
					t.id,
					t.name,
					t.status,
					t.args,
					t.result,
					...(t.images || []),
					expanded.has(t.id),
					expandedResults.has(t.id),
				]),
			);
		case "review-card":
		case "plan-card":
		case "build-card":
		case "canvas-card": {
			let { key, open } = cardFold(chunk, folds, newest);
			return joinKey(chunk.kind, mode, key, open, JSON.stringify(chunk.card));
		}
		case "review-new-commits":
			return joinKey("reviewnc", mode, chunk.review, chunk.branch, chunk.head, chunk.label);
		case "note":
			return joinKey("note", mode, chunk.text);
	}
}

function sync(blocks: Block[], streaming: boolean) {
	for (let block of blocks) (block as Block & { streaming?: boolean }).streaming = streaming;
}

function tools(
	items: ToolNode[],
	expanded: Set<string>,
	expandedResults: Set<string>,
	log?: ToolData["log"],
): Block[] {
	return items.map(t =>
		toolBlock(
			{
				id: t.id,
				name: t.name,
				status: t.status,
				agent: t.agent,
				args: t.args,
				result: t.result,
				images: t.images,
				at: t.at,
				unrun: t.unrun,
				log,
				requests: t.requests?.map((request, index) => ({
					...request,
					open: expandedResults.has(detailsId(t.id, index)) !== request.partial,
				})),
			},
			expanded.has(t.id),
			expandedResults.has(t.id),
		)
	);
}

/** Build Block[] for a structured chunk. */
function build(
	chunk: Payload,
	expanded: Set<string>,
	expandedResults: Set<string>,
	streaming: boolean,
	folds: Folds,
	newest: string | undefined,
): Block[] {
	switch (chunk.kind) {
		case "code":
			return [codeBlock(chunk.source, chunk.language, streaming)];
		case "diff":
			return [diffBlock(chunk.patch, streaming)];
		case "image":
			return [imageBlock(chunk.src, chunk.width, chunk.height, chunk.alt)];
		case "image-grid":
			return [gridBlock(chunk.images)];
		case "file":
			return [fileBlock(chunk.name, chunk.text)];
		case "tool-group":
			return tools(chunk.tools, expanded, expandedResults);
		case "review-card":
			return [reviewCardBlock(chunk.card, cardFold(chunk, folds, newest))];
		case "plan-card":
			return [planCardBlock(chunk.card, cardFold(chunk, folds, newest))];
		case "build-card":
			return [buildCardBlock(chunk.card, cardFold(chunk, folds, newest))];
		case "canvas-card":
			return [canvasCardBlock(chunk.card, cardFold(chunk, folds, newest))];
		case "review-new-commits":
			return [reviewNewCommitsBlock(chunk.review, chunk.branch, chunk.head, chunk.label)];
		case "note":
			return [noteBlock(chunk.text)];
	}
}

type Request = {
	key: string;
	raw: string;
	sig: string;
	mentions?: Mention[];
	named?: string[];
	fonts: FontConfig;
	plan: boolean;
	streaming: boolean;
	slot?: string;
};

function parseKey(raw: string, sig: string, streaming: boolean): string {
	return [
		"comark",
		VERSION,
		streaming ? "stream" : "settled",
		sig,
		raw,
	]
		.join("\0");
}

function bump<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
	if (map.has(key)) map.delete(key);
	while (map.size >= max) map.delete(map.keys().next().value!);
	map.set(key, value);
}

async function parse(req: Request): Promise<Block[]> {
	let parts = await parseSegments(
		req.raw,
		req.mentions,
		req.fonts,
		req.streaming,
		req.plan,
		req.named,
	);
	let blocks: Block[] = [];
	for (let part of parts) {
		if (part.kind === "text") {
			blocks.push(
				textBlock(part.raw, req.mentions, req.streaming, part.blocks, req.plan, req.named, req.fonts),
			);
		} else if (part.kind === "diff") {
			blocks.push(diffBlock(part.patch, req.streaming));
		} else {
			blocks.push(codeBlock(part.source, part.language, req.streaming));
		}
	}
	return blocks;
}

function start(req: Request): Promise<Block[]> {
	if (req.streaming && req.slot) {
		let hit = stream.get(req.slot);
		if (hit) return hit;
	}

	let hit = parsed.get(req.key);
	if (hit?.promise) return hit.promise;

	let entry = hit || {};
	let epoch = fontEpoch;
	entry.promise = parse(req).then(
		blocks => {
			// Blocks prepared before fonts changed are stale; the next render parses again.
			if (epoch !== fontEpoch) return blocks;
			entry.blocks = blocks;
			entry.promise = undefined;
			bump(parsed, req.key, entry, PARSE_MAX);
			return blocks;
		},
		error => {
			// A failed parse must settle, not disappear. Deleting the cache entry here
			// let the render loop re-queue the same chunk every tick — a single poison
			// input (e.g. an imported issue/PR body that trips the parser) would spin
			// forever, pegging the CPU and thrashing memory until the app froze.
			// Instead, fall back to the raw-text placeholder and cache it as settled so
			// the offending message renders as plain text and the loop converges.
			console.error("timeline: markdown parse failed; rendering raw text", error);
			let fallback = placeholder(
				req.raw,
				req.mentions,
				req.plan,
				req.sig,
				req.streaming,
				req.named,
				req.fonts,
			);
			entry.blocks = fallback;
			entry.promise = undefined;
			entry.failed = true;
			bump(parsed, req.key, entry, PARSE_MAX);
			return fallback;
		},
	);
	if (req.streaming && req.slot) {
		let promise = entry.promise;
		stream.set(req.slot, promise);
		promise.then(
			() => {
				if (stream.get(req.slot!) === promise) stream.delete(req.slot!);
			},
			() => {
				if (stream.get(req.slot!) === promise) stream.delete(req.slot!);
			},
		);
	}
	bump(parsed, req.key, entry, PARSE_MAX);
	return entry.promise;
}

function placeholder(
	raw: string,
	mentions: Mention[] | undefined,
	plan: boolean,
	sig: string,
	streaming: boolean,
	named: string[] | undefined,
	font: FontConfig,
): Block[] {
	let k = "placeholder\0" + parseKey(raw, sig, streaming);
	let hit = cache.get(k);
	if (hit) {
		sync(hit, streaming);
		bump(cache, k, hit, CACHE_MAX);
		return hit;
	}
	let blocks = [textBlock(raw, mentions, streaming, undefined, plan, named, font)];
	bump(cache, k, blocks, CACHE_MAX);
	return blocks;
}

function textBlocks(
	chunk: Extract<Chunk, { kind: "text" }>,
	mentions: Mention[] | undefined,
	sig: string,
	streaming: boolean,
	slot: string,
	prev: Map<string, Slot>,
	next: Map<string, Slot>,
	jobs: Request[],
	seen: Set<string>,
	plan = false,
	label = false,
): Block[] {
	let named = chunk.mentions;
	let font = label ? { ...fonts(), font: LOG_NAME_FONT, lineHeight: LOG_LINE } : fonts();
	if (label) sig += "\0label";
	if (named) sig = `${sig}\0@${named.join(" ")}`;
	let k = parseKey(chunk.raw, sig, streaming);
	let old = prev.get(slot);
	if (!streaming && old?.parsed && old.raw === chunk.raw && old.sig === sig) {
		sync(old.blocks, streaming);
		next.set(slot, old);
		return old.blocks;
	}

	let hit = parsed.get(k)?.blocks;
	if (hit) {
		sync(hit, streaming);
		next.set(slot, { raw: chunk.raw, sig, blocks: hit, parsed: true });
		return hit;
	}

	// Queue in-flight parses too: start() reuses their promise, and this render's tick must not
	// depend on an earlier render whose effect may already have been cancelled.
	if (!seen.has(k)) {
		jobs.push({ key: k, raw: chunk.raw, sig, mentions, named, fonts: font, plan, streaming, slot });
		seen.add(k);
	}

	let keep = old;
	let blocks = keep?.blocks || placeholder(chunk.raw, mentions, plan, sig, streaming, named, font);
	sync(blocks, streaming);
	next.set(slot, {
		raw: chunk.raw,
		sig,
		blocks,
		parsed: !!keep && keep.raw === chunk.raw && keep.sig === sig && keep.parsed,
	});
	return blocks;
}

const NO_FOLDS: Folds = new Map();

/** Convert a timeline content chunk into Block instances, memoized by content (LRU). */
function toBlocks(
	chunk: Payload,
	expanded: Set<string>,
	expandedResults: Set<string>,
	streaming = false,
	folds: Folds = NO_FOLDS,
	newest?: string,
): Block[] {
	let k = key(chunk, expanded, expandedResults, streaming, folds, newest);
	let hit = cache.get(k);
	if (hit) {
		sync(hit, streaming);
		bump(cache, k, hit, CACHE_MAX);
		return hit;
	}
	let blocks = build(chunk, expanded, expandedResults, streaming, folds, newest);
	bump(cache, k, blocks, CACHE_MAX);
	return blocks;
}

/**
 * Per-block measurement cache keyed by width.
 * Block instances come from the LRU-cached `toBlocks` so references are stable —
 * a WeakMap keeps us free of the GC bookkeeping. Frame-build populates; render reads.
 */
let measureCache = new WeakMap<Block, Map<number, Measurement>>();

/** Memoized single-pass measurement: one Pretext walk covers both height and fit. */
function measureBlock(block: Block, width: number): Measurement {
	let byWidth = measureCache.get(block);
	if (!byWidth) {
		byWidth = new Map();
		measureCache.set(block, byWidth);
	}
	let hit = byWidth.get(width);
	if (hit) return hit;
	let m = block.measure(width);
	byWidth.set(width, m);
	return m;
}

/** Aggregate measurement across a row's blocks: summed height, max fit. */
function measureRow(blocks: Block[], width: number): Measurement {
	let h = 0, f = 0;
	for (let b of blocks) {
		let m = measureBlock(b, width);
		h += m.height;
		if (m.fit > f) f = m.fit;
	}
	return { height: h, fit: f };
}

/** The space above each of the blocks of what was said, and below the last. */
function spaces(blocks: Block[]): number[] {
	if (!blocks.length) return [];
	return Array.from({ length: blocks.length + 1 }, (_, i) => {
		let above = blocks[i - 1]?.pad?.[1];
		let below = blocks[i]?.pad?.[0];
		if (!i || i === blocks.length) return above ?? below ?? 0;
		return above === undefined && below === undefined ? BLOCK_GAP : Math.max(above ?? 0, below ?? 0);
	});
}

/** What `measureRow` gives for blocks of words, with the space around them. */
function measureWords(blocks: Block[], width: number): Measurement {
	let { height, fit } = measureRow(blocks, width);
	return { height: spaces(blocks).reduce((sum, space) => sum + space, height), fit };
}

/** Stable signature for a mentions list — used to key the text-block cache. */
function mentionsSig(mentions?: Mention[]): string {
	if (!mentions?.length) return "";
	let s = "";
	for (let m of mentions) s += m.name + "\0" + (m.avatar || "") + "\0" + (m.own ? "own" : m.person ? "person" : "") + "\0";
	return s;
}

function useBlockMap(
	timeline: TimelineItem[],
	mentions?: Mention[],
	expanded: Set<string> = new Set(),
	expandedResults: Set<string> = new Set(),
	plan = false,
	folds: Folds = NO_FOLDS,
): Map<string, Block[]> {
	let [tick, setTick] = useLocalAtom(() => 0);
	let epoch = useSyncExternalStore(onRemeasure, () => fontEpoch);
	let prev = useMemo(() => ({ current: new Map<string, Slot>() }), [epoch]);
	let sig = mentionsSig(mentions) + (plan ? "\0plan" : "");
	let memo = useMemo(() => {
		keepMeasured();
		let map = new Map<string, Block[]>();
		let next = new Map<string, Slot>();
		let jobs: Request[] = [];
		let seen = new Set<string>();
		let newest = newestCard(timeline);

		let convert = (
			chunks: Chunk[],
			id: string,
			streaming = false,
			label = false,
		): Block[] => {
			let out: Block[] = [];
			for (let i = 0; i < chunks.length; i++) {
				let chunk = chunks[i]!;
				if (chunk.kind === "text") {
					out.push(...textBlocks(
						chunk,
						mentions,
						sig,
						streaming,
						`${id}:${i}`,
						prev.current,
						next,
						jobs,
						seen,
						plan,
						label && !i,
					));
				} else {
					out.push(...toBlocks(chunk, expanded, expandedResults, streaming, folds, newest));
				}
			}
			return out;
		};
		let work = (w: WorkingItem) =>
			map.set(w.id, w.type === "text" ? convert(w.chunks, w.id, false, !!w.note) : tools(w.tools, expanded, expandedResults, w.log && (isGroup(w) ? "step" : "row")));

		for (let item of timeline) {
			if (item.kind === "day" || item.kind === "new") continue;
			if (item.kind === "event") {
				map.set(item.row.uid, convert(item.row.chunks, item.row.uid));
				continue;
			}
			if (item.kind === "step") {
				work(item.step);
				continue;
			}

			let { group, turn } = item;
			if (turn) {
				for (let w of turn.working) work(w);
				if (turn.final) {
					map.set(
						turn.final.uid,
						convert(turn.final.chunks, turn.final.uid, !!turn.final.streaming),
					);
				}
			} else {
				for (let row of group.rows) map.set(row.uid, convert(row.chunks, row.uid));
			}
		}

		return { jobs, map, next };
	}, [expanded, expandedResults, folds, sig, tick, timeline, mentions, plan, prev]);

	// Publish the parse cache after commit so interrupted renders do not become the next baseline.
	useEffect(() => {
		prev.current = memo.next;
	}, [memo]);

	// Missing markdown parses finish outside React; tick once they settle so measurement rebuilds.
	useEffect(() => {
		if (!memo.jobs.length) return;
		let cancelled = false;
		Promise.all(memo.jobs.map(start)).then(
			() => {
				if (!cancelled) setTick(tick => tick + 1);
			},
			() => {
				if (!cancelled) setTick(tick => tick + 1);
			},
		);
		return () => {
			cancelled = true;
		};
	}, [memo.jobs]);

	return memo.map;
}

// -- Height computation --

/** The space over a row, which depends on what stands above it. */
function spaceAbove(items: TimelineItem[], index: number): number {
	let item = items[index]!;
	if (!index || item.kind === "day" || item.kind === "new") return 0;
	if (!isSystem(item)) return GAP;
	return isSystem(items[index - 1]!) ? 0 : SYSTEM_GAP;
}

/** Whether a row says what happened in a line, without a card. */
function isSystem(item: TimelineItem): boolean {
	let kind = item.kind === "event" && item.row.chunks[0]?.kind;
	return kind === "note" || kind === "review-new-commits";
}

/** The widest the words of a bubble get in `content`. */
function bubbleWords(content: number, stamped = false): number {
	return Math.min(BUBBLE_MAX, stamped ? content - STAMP : content) - BUBBLE_PAD_X * 2;
}

/** The times beside a group's earlier messages. The byline shows the last one's, so each of them shows its own where it changes. */
function stamps(group: Group): (string | undefined)[] {
	let times = group.rows.map(row => recordTime(row.ts * 1000, group.ts * 1000));
	return times.map((time, i) => time !== times[i - 1] && time !== times.at(-1) ? time : undefined);
}

/** Exact pixel height for a timeline item at a given container width; `noted` holds the messages with their state beside them. */
function itemHeight(
	item: TimelineItem,
	blocks: Map<string, Block[]>,
	width: number,
	open: Set<string> = new Set(),
	openWorking: Set<string> = new Set(),
	noted: ReadonlySet<string> = new Set(),
): number {
	if (item.kind === "day" || item.kind === "new") return DAY_HEIGHT;
	if (item.kind === "step") return workingHeight(item.step, blocks, width, open, item.live);
	if (item.kind === "event") {
		let b = blocks.get(item.row.uid);
		let content = width - PAD * 2 - AVATAR - AVATAR_GAP;
		if (!b) return AVATAR + AVATAR_NUDGE;
		let height = measureWords(b, content).height;
		return Math.max(height, AVATAR + AVATAR_NUDGE);
	}

	let { group, turn } = item;
	let content = width - PAD * 2 - AVATAR - AVATAR_GAP;
	let h = 0;
	let hasByline = group.rows.length > 0;
	if (hasByline) h += BYLINE_HEIGHT;

	if (turn) {
		let height = turnHeight(group, turn, blocks, content, false, open, openWorking);
		h = height || hasByline ? h + (hasByline ? CONTENT_GAP : 0) + height : LINE * 2;
	} else {
		let isBubble = group.role === "user" || group.role === "assistant";
		let times = stamps(group);
		for (let [i, row] of group.rows.entries()) {
			let w = isBubble ? bubbleWords(content, !!times[i] || noted.has(row.uid)) : content;
			let b = blocks.get(row.uid);
			if (b) h += measureWords(b, w).height;
			if (isBubble) h += BUBBLE_PAD_Y * 2;
			if (row.reactions?.length) h += REACTION_PAD + measureReactions(row.reactions, content);
		}
		if (hasByline) h += CONTENT_GAP;
		let rowGap = group.role === "user" ? BUBBLE_GAP : CONTENT_GAP;
		if (group.rows.length > 1) h += (group.rows.length - 1) * rowGap;
	}

	return Math.max(h, AVATAR + AVATAR_NUDGE);
}

/** The space between the parts of a turn. A finger's message buttons stand higher than a one-line reply, so there it also keeps them clear of the work row. */
function turnGap(): number {
	return touchScreen()?.matches ? 18 : TURN_SUMMARY_CARD_GAP;
}

/** The height of a turn's work, its answer, in a bubble except in a log, and what it left behind. */
function turnHeight(
	group: Group,
	turn: AgentTurn,
	blocks: Map<string, Block[]>,
	content: number,
	log: boolean,
	open: Set<string>,
	openWorking: Set<string> = new Set(),
): number {
	let id = turnKey(group, turn);
	let parts: number[] = [];
	if (turn.working.length) parts.push(workHeight(turn, blocks, content, open, turn.live || openWorking.has(id)));
	if (turn.final) {
		let { uid, reactions } = turn.final;
		let words = measureWords(blocks.get(uid) || [], log ? content : bubbleWords(content)).height + (log ? 0 : BUBBLE_PAD_Y * 2);
		parts.push(words + (reactions?.length ? REACTION_PAD + measureReactions(reactions, content) : 0));
	}
	if (turn.artifacts.length || turn.files.length) {
		parts.push(turnSummaryHeight(turn.artifacts, turn.files, open.has(summaryId(id, "artifacts")), open.has(summaryId(id, "files"))));
	}
	return parts.reduce((sum, part) => sum + part, Math.max(0, parts.length - 1) * turnGap());
}

/** The local day a log's row is of, where that is not the day of the row before it. The first one's is, unless it is today. */
function logDay(timeline: TimelineItem[], index: number): Date | undefined {
	let of = (item?: TimelineItem) => item ? new Date(logTime(item) * 1000) : new Date();
	let day = of(timeline[index]);
	return day.toDateString() === of(timeline[index - 1]).toDateString() ? undefined : day;
}

/** When what a log's row says happened, in unix seconds. */
function logTime(item: TimelineItem): number {
	switch (item.kind) {
		case "event":
			return item.row.ts;
		case "group":
			return item.group.ts;
		case "step":
		case "day":
			return item.ts;
		case "new":
			return 0;
	}
}

/** The width of the times at the left of a log, which holds the widest clock. */
function logTimeWidth(width: number): number {
	return width < 560 ? 66 : 78;
}

/** The height of a group's own row. */
function groupRowHeight(log: boolean): number {
	return controlHeight((log ? LOG_GROUP : GROUP).row);
}

/** The space over a line of `line` px that centers it on a log's row. */
function logInset(line: number): number {
	return (groupRowHeight(true) - line) / 2;
}

/** The width of a step in a log `width` wide. */
function logWidth(width: number): number {
	return width - logTimeWidth(width) - LOG_PAD_END;
}

/** The width of what is written in a log, beside its icon. */
function logWordsWidth(width: number): number {
	return logWidth(width) - LOG_PAD_X - LOG_ICON - LOG_ICON_GAP - LOG_PAD_END;
}

/** The height of a line of what a log's row says: a note's is a name's, the agent's own words are a message's. */
function logLine(item: TimelineItem): number {
	return item.kind === "step" && item.step.type === "text" && item.step.note ? LOG_LINE : LINE;
}

/** Exact pixel height for a row of a log at a given container width. */
function logHeight(timeline: TimelineItem[], index: number, blocks: Map<string, Block[]>, width: number, open: Set<string>): number {
	let item = timeline[index]!;
	let content = logWordsWidth(width);
	let said = (id: string) => {
		return measureWords(blocks.get(id) || [], content).height;
	};
	let height = 0;
	if (item.kind === "step" && item.step.type === "tools") height = workingHeight(item.step, blocks, logWidth(width), open, item.live);
	else if (item.kind === "step") height = said(item.step.id);
	else if (item.kind === "event") height = said(item.row.uid);
	else if (item.kind === "group" && item.turn) height = turnHeight(item.group, item.turn, blocks, content, true, open);
	if (item.kind !== "step" || item.step.type !== "tools") height += logInset(logLine(item)) * 2;
	let time = logInset(LOG_TIME_LINE) + LOG_TIME_LINE * (logDay(timeline, index) ? 2 : 1);
	return LOG_BORDER + LOG_PAD_Y * 2 + Math.max(groupRowHeight(true), height, time);
}

/** The height of the card a turn's work is in: its head once the turn is done, and its steps while `expanded`. */
function workHeight(
	turn: AgentTurn,
	blocks: Map<string, Block[]>,
	content: number,
	open: Set<string>,
	expanded: boolean,
): number {
	let { live, working } = turn;
	let h = WORK_BORDER * 2 + (live ? 0 : workHeadHeight(turn, content));
	if (!expanded) return h;
	if (!live) h += WORK_BORDER;
	h += WORK_BODY_PAD_TOP + WORK_BODY_PAD_END;
	for (let [i, item] of working.entries()) h += workGap(working, i) + workingHeight(item, blocks, workWidth(content), open, live);
	return h;
}

/** The space over a part of a turn's work: words are closer to the steps they introduce. */
function workGap(working: WorkingItem[], index: number): number {
	if (!index) return 0;
	return working[index - 1]!.type === "text" && working[index]!.type === "tools" ? CONTENT_GAP : WORK_GAP;
}

/** The width of the steps in a turn's card. */
function workWidth(content: number): number {
	return content - (WORK_BORDER + WORK_PAD_X) * 2;
}

let headCache = new WeakMap<AgentTurn, { recap?: Block; summary: Block }>();

/** The words over a finished turn's work: its recap when it has one, and what it did. */
function workHead(turn: AgentTurn): { recap?: Block; summary: Block } {
	let hit = headCache.get(turn);
	if (hit) return hit;
	let label = [turn.summary, turn.answers].filter(Boolean).join(", ");
	let head = {
		...(turn.recap ? { recap: words(turn.recap, fonts()) } : {}),
		summary: words(label, { font: UI_FONT, codeFont: SMALL_CODE_FONT, lineHeight: UI_LINE_HEIGHT, emojiSize: EMOJI_SIZE }),
	};
	headCache.set(turn, head);
	return head;
}

/** The width of what the work did, before the card's chevron. */
function workSummaryWidth(content: number): number {
	return workWidth(content) - WORK_HEAD_GAP - CHEVRON;
}

function workHeadHeight(turn: AgentTurn, content: number): number {
	let { recap, summary } = workHead(turn);
	let h = (recap ? measureBlock(recap, workWidth(content)).height + WORK_RECAP_GAP : 0)
		+ measureBlock(summary, workSummaryWidth(content)).height;
	return Math.max(controlHeight(36), h + WORK_HEAD_PAD_Y * 2);
}

/** Whether a row of its own stands over the steps. Where none ran, each step says by itself what became of it, whatever the group's name. */
function isGroup(item: WorkingItem): item is Extract<WorkingItem, { type: "tools" }> {
	return item.type === "tools" && !!(item.summary || asks(item) || (item.caption && item.log?.failed));
}

/** Whether a step waits for a person: to be let run, or for what it asked them. */
function asks(item: Extract<WorkingItem, { type: "tools" }>): boolean {
	return item.tools.some(tool => (tool.name === "question" && tool.status === "start") || tool.requests?.some(request => request.waiting));
}

/** A group's name, what its steps did where that is not its name, and whether a step of it is under way. */
function groupHead(item: Extract<WorkingItem, { type: "tools" }>) {
	let waiting = asks(item);
	let running = !waiting && item.tools.some(tool => !tool.unrun && (tool.status === "start" || tool.status === "pending"));
	let name = waiting ? "Waiting for an answer" : item.caption || item.summary;
	return { name: waiting || (running && !item.log) ? `${name}…` : name, counts: waiting || !item.caption ? "" : item.summary, running };
}

/** Whether a log's row, `width` wide, has room for its group's counts beside the name. */
function countsFit({ name, counts }: ReturnType<typeof groupHead>, width: number, marks: number): boolean {
	let rest = LOG_ICON + CHEVRON + marks * LOG_MARK + LOG_PAD_X * 2 + LOG_ICON_GAP * (4 + marks);
	return textWidth(name, 13.5, 500) + textWidth(counts, LOG_SUMMARY_SIZE) + rest <= width;
}

/**
 * While a turn runs, its tool groups are open so the work stays visible; once it finishes they
 * fold. `open` holds the groups someone toggled away from that default, keyed by toolGroupKey.
 */
function toolGroupOpen(id: string, open: ReadonlySet<string>, live: boolean): boolean {
	return open.has(toolGroupKey(id, live)) !== live;
}

/** A separate key while live, so closing a running group doesn't open it once the turn folds. */
function toolGroupKey(id: string, live: boolean): string {
	return live ? id + ":live" : id;
}

function workingHeight(
	item: WorkingItem,
	blocks: Map<string, Block[]>,
	width: number,
	open: Set<string>,
	live: boolean,
): number {
	let b = blocks.get(item.id) || [];
	if (item.type === "text") {
		return measureWords(b, width).height + WORK_TEXT_PAD_Y * 2;
	}
	let { gap, padTop, padEnd } = item.log ? LOG_GROUP : GROUP;
	let gaps = Math.max(0, b.length - 1) * gap;
	if (!isGroup(item)) return measureRow(b, width).height + gaps;
	let head = groupRowHeight(!!item.log);
	if (!toolGroupOpen(item.id, open, live) || !b.length) return head;
	return head + padTop + measureRow(b, groupWidth(item, width)).height + gaps + padEnd;
}

/** The width of the steps under a group's row. */
function groupWidth(item: Extract<WorkingItem, { type: "tools" }>, width: number): number {
	let { indent, outset } = item.log ? LOG_GROUP : GROUP;
	return width - indent - outset;
}

export {
	AVATAR,
	AVATAR_GAP,
	AVATAR_NUDGE,
	BUBBLE_GAP,
	BUBBLE_PAD_X,
	BUBBLE_PAD_Y,
	bubbleWords,
	BYLINE_GAP,
	BYLINE_HEIGHT,
	BYLINE_PAD,
	CONTENT_GAP,
	countsFit,
	DAY_HEIGHT,
	GROUP,
	groupHead,
	groupRowHeight,
	groupWidth,
	isGroup,
	itemHeight,
	LANE,
	LINE,
	LOG_BORDER,
	LOG_GROUP,
	LOG_ICON,
	LOG_ICON_GAP,
	LOG_LINE,
	LOG_PAD_END,
	LOG_PAD_X,
	LOG_PAD_Y,
	LOG_TIME_LINE,
	logDay,
	logHeight,
	logInset,
	logLine,
	logTime,
	logTimeWidth,
	logWidth,
	logWordsWidth,
	measureRow,
	measureWords,
	spaces,
	PAD,
	REACTION_PAD,
	spaceAbove,
	stamps,
	summaryId,
	TAIL,
	toBlocks,
	toolGroupKey,
	toolGroupOpen,
	turnGap,
	useBlockMap,
	WORK_BODY_PAD_END,
	WORK_BODY_PAD_TOP,
	WORK_BORDER,
	WORK_HEAD_GAP,
	WORK_HEAD_PAD_Y,
	WORK_PAD_X,
	WORK_RECAP_GAP,
	WORK_TEXT_PAD_Y,
	workGap,
	workHead,
	workHeadHeight,
	workSummaryWidth,
	workWidth,
};
