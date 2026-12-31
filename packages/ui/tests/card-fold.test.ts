import "./canvas";

import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { buildCard } from "../src/components/blocks/build";
import { canvasCard } from "../src/components/blocks/canvas";
import { planCard } from "../src/components/blocks/plan";
import { reviewCard } from "../src/components/blocks/review";
import { buildCardHeight } from "../src/components/requests/build";
import { canvasCardHeight } from "../src/components/requests/canvas";
import { planCardHeight } from "../src/components/requests/plan";
import { reviewCardPlan } from "../src/components/requests/review";
import { cardFold, type Folds, newestCard } from "../src/components/timeline/card-fold";
import type { Chunk, TimelineItem } from "../src/lib/timeline";
import type { BuildCardView, PlanCardView, ReviewCardView } from "../src/types";

type CardChunk = Parameters<typeof cardFold>[0];
type Review = Extract<ReviewCardView, { kind: "review" }>;

const plan = (id: string, patch: Partial<PlanCardView> = {}): CardChunk => ({ kind: "plan-card", card: { plan: id, hash: "h", title: id, state: "approved", meta: "you · 2:16 PM", ...patch } });
const build = (patch: Partial<BuildCardView> = {}): Extract<Chunk, { kind: "build-card" }> => ({
	kind: "build-card",
	card: { build: "b", agents: [{ chat: 2, name: "Implementer", state: "running", caption: "Reading" }], stoppable: true, mergeable: false, ...patch },
});
const FINISHED = { units: 2, byReviewLane: { humanRequired: 0, humanSuggested: 0, agentic: 2, static: 0 }, needJudgment: 0, complete: true, gaps: 0, undecoded: 0 };
const review = (patch: Partial<Review> = {}): Extract<Chunk, { kind: "review-card" }> => ({
	kind: "review-card",
	call: "c",
	card: {
		kind: "review",
		review: "r",
		source: "branch",
		label: "feature against main",
		range: { branch: "feature", base: "main", head: "a3f9c2e", commits: 1 },
		recovered: false,
		phase: "finished",
		stage: null,
		stages: ["Understand"],
		finished: FINISHED,
		stopped: null,
		newCommits: null,
		links: { batch: "/b", desk: "/d" },
		...patch,
	},
});
const canvas: CardChunk = { kind: "canvas-card", card: { canvas: "c", title: "Lanes", meta: "Built by Neuve, 2:16 PM" } };
const chat = (...cards: Chunk[]) =>
	cards.map((chunk, index) => ({ kind: "event", row: { uid: `${index}`, chunks: [chunk] } }) as unknown as TimelineItem);
const NONE: Folds = new Map();
const open = (chunk: CardChunk, folds = NONE, newest?: string) => cardFold(chunk, folds, newest).open;

// Why: a chat with many cards is read past them, so only the one that just came takes its whole height.
test("the newest card is open and the ones before it are folded, whatever comes after it that is no card", () => {
	const cards = [plan("first"), canvas, plan("last")];
	const newest = newestCard(chat(...cards, { kind: "review-told", review: "r", phase: null }));
	expect(cards.map((card) => open(card, NONE, newest))).toEqual([false, false, true]);
});

// Why: a card that waits on a person must not hide what it waits for behind a newer one.
test("an older card stays open while it needs a person", () => {
	const reviewed = { phase: "finished", humanRequired: 2, desk: null, stale: false } as const;
	const waiting = { chat: 2, name: "Implementer", state: "waiting" } as const;
	const needs = {
		"a draft": plan("p", { state: "draft" }),
		"a plan to start": plan("p", { startable: true }),
		"an agent's question": build({ agents: [waiting] }),
		"units to decide": build({ review: reviewed }),
		"commits the review has not seen": build({ review: { ...reviewed, humanRequired: 0, stale: true } }),
		"a merge": build({ mergeable: true }),
		"a review's units": review({ finished: { ...FINISHED, needJudgment: 1 } }),
		"a review's newer commits": review({ newCommits: { head: "b" } }),
		"a stopped review": review({ phase: "stopped" }),
		"a running review": review({ phase: "running" }),
		"a refused review": { ...review(), card: { kind: "refused", title: "", detail: "", fix: "" } } as CardChunk,
	};
	expect(Object.entries(needs).filter(([, card]) => !open(card)).map(([name]) => name)).toEqual([]);
	const done = { "a settled plan": plan("p"), "a build at work": build(), "a merged build": build({ settled: "merged", review: { ...reviewed, stale: true } }), "a review with nothing to decide": review(), "a canvas": canvas };
	expect(Object.entries(done).filter(([, card]) => open(card)).map(([name]) => name)).toEqual([]);
});

// Why: what a person folded or opened must not change under them when another card comes or its state does.
test("a card stays as the person left it", () => {
	const draft = plan("p", { state: "draft" });
	const { key } = cardFold(draft, NONE, undefined);
	expect(open(draft, new Map([[key, false]]), key)).toBe(false);
	expect(open(plan("p"), new Map([[key, true]]), "another")).toBe(true);
});

// Why: the chat places what follows a card by the height counted for it, folded as well as open.
test("a folded card is one line at the chat's width, and shorter than itself open at any", () => {
	const one = 46;
	const heights = (width: number, opened: boolean) => [
		planCardHeight((plan("p") as Extract<CardChunk, { kind: "plan-card" }>).card, width, opened),
		buildCardHeight(build().card, width, opened),
		reviewCardPlan(review().card, width, opened).height,
		canvasCardHeight((canvas as Extract<CardChunk, { kind: "canvas-card" }>).card, width, opened),
	];
	expect(heights(600, false)).toEqual([one, one, one, one]);
	for (const width of [240, 600]) heights(width, false).forEach((height, index) => expect(height).toBeLessThan(heights(width, true)[index]!));
});

// Why: folding by hand must not put away the one thing a card asks for.
test("a folded card keeps the button for what it waits on", () => {
	const pins = (card: ReviewCardView) => reviewCardPlan(card, 600, false).head.pins.map(({ label }) => label);
	const units = { ...FINISHED, needJudgment: 3 };
	expect(pins(review({ finished: units }).card)).toEqual(["Open review desk"]);
	expect(pins(review({ finished: units, newCommits: { head: "b" } }).card)).toEqual(["Request a new review"]);
	expect(pins(review({ phase: "running" }).card)).toEqual([]);
});

/** What a card says while it is folded, its buttons included. */
function folded(chunk: CardChunk) {
	const fold = { key: "c", open: false };
	const block = chunk.kind === "build-card" ? buildCard(chunk.card, fold) : chunk.kind === "plan-card" ? planCard(chunk.card, fold) : chunk.kind === "canvas-card" ? canvasCard(chunk.card, fold) : reviewCard(chunk.card, fold);
	return renderToStaticMarkup(createElement("div", null, block.render(600))).replace(/<p role="status".*?<\/p>/, "").replace(/<[^>]+>/g, "|");
}

// Why: a card folded by hand is all the person sees of what waits on them, whatever else the card has to say.
test("a folded card says what needs the person, in every state that does", () => {
	const reviews = [0, 2].flatMap((humanRequired) => [null, "/d"].flatMap((desk) => [false, true].map((stale) => ({ phase: "finished" as const, humanRequired, desk, stale }))));
	const waiting = { chat: 2, name: "Implementer", state: "waiting" } as const;
	const states: Partial<BuildCardView>[] = [
		{},
		{ agents: [{ ...waiting, state: "done" }], pull: { number: 128, url: "", state: "open", checks: [], conflicts: false } },
		{ state: "Waiting for an answer", tone: "person", agents: [waiting] },
		{ state: "Paused", meta: "Can resume" },
		{ state: "Paused, waiting for an answer", meta: "Can resume", agents: [waiting] },
		{ state: "Not started", meta: "Access was on", agents: [] },
		{ state: "Could not start", meta: "No space", tone: "error", agents: [] },
		{ settled: "stopped", meta: "you" },
		{ settled: "merged", meta: "#128" },
	];
	const hidden = states.flatMap((state) => [undefined, { phase: "running" as const, desk: null, stale: true }, ...reviews].flatMap((review) => [false, true].flatMap((mergeable) => {
		const card = build({ ...state, review, mergeable: mergeable && review?.stale === false && state.settled !== "merged" });
		const { card: view } = card, live = view.settled !== "merged", said = folded(card);
		const judged = live && review?.phase === "finished" && !!review.humanRequired;
		const needs: [boolean | undefined, RegExp][] = [
			[judged, /2 units need a person|Open review desk/],
			[live && review?.stale, /Newer commits/],
			[view.agents.includes(waiting), /waiting for an answer/i],
			// One button is kept, and units are decided before a merge.
			[view.mergeable && !(judged && review.desk), /Merge/],
		];
		return needs.flatMap(([needed, words]) => needed && !words.test(said) ? [`${JSON.stringify(view)} hides ${words}: ${said}`] : []);
	})));
	expect(hidden).toEqual([]);
	expect(folded(plan("p", { state: "draft" }))).toContain("Approve and implement");
	expect(folded(plan("p", { startable: true }))).toContain("Start work");
	// A canvas never waits on anyone: its card keeps the way into it.
	expect(folded(canvas)).toContain("Open");
	const stage = { done: 1, of: 5, name: "Investigate" };
	const of = (card: ReviewCardView) => folded({ ...review(), card } as CardChunk);
	expect(of({ kind: "asked", label: "" })).toContain("Starting");
	expect(of({ kind: "refused", title: "Uncommitted changes", detail: "", fix: "" })).toContain("Uncommitted changes");
	expect(folded(review({ phase: "queued" }))).toContain("Queued");
	expect(folded(review({ phase: "running", stage }))).toContain("Stage 2 of 5: Investigate");
	expect(folded(review({ phase: "connection_lost", stage }))).toContain("Stage 2 of 5: Investigate");
	expect(folded(review({ phase: "connection_lost" }))).toContain("Reconnecting to Neuve");
	expect(folded(review({ phase: "stopped", stage }))).toContain("Stopped during Investigate");
	const both = folded(review({ finished: { ...FINISHED, needJudgment: 3 }, newCommits: { head: "b" } }));
	for (const words of ["3 units need a person", "Newer commits", "Request a new review"]) expect(both).toContain(words);
	expect(folded(review({ newCommits: { head: "b" }, chat: 4 }))).toContain("Newer commits");
});
