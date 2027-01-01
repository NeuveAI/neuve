import { atom } from "jotai";

import type { Chunk, TimelineItem } from "../../lib/timeline";
import { buildNeedsPerson } from "../requests/build";
import type { Fold } from "../requests/folding-card";
import { planNeedsPerson } from "../requests/plan";
import { reviewNeedsPerson } from "../requests/review";

/** The cards a person folded or opened, by key, with whether each is open. */
export type Folds = ReadonlyMap<string, boolean>;

/** Every chat's folds, so that a card is as the person left it when they come back to its chat. */
export const foldsAtom = atom<Folds>(new Map());

type CardChunk = Extract<Chunk, { kind: "review-card" | "plan-card" | "build-card" | "canvas-card" }>;

function cardKey(chunk: Chunk): string | undefined {
	switch (chunk.kind) {
		case "review-card":
			return `review-card:${chunk.call}`;
		case "plan-card":
			return `plan-card:${chunk.card.plan}`;
		case "build-card":
			return `build-card:${chunk.card.build}`;
		case "canvas-card":
			return `canvas-card:${chunk.card.canvas}`;
	}
}

function needsPerson(chunk: CardChunk): boolean {
	switch (chunk.kind) {
		case "review-card":
			return reviewNeedsPerson(chunk.card);
		case "plan-card":
			return planNeedsPerson(chunk.card);
		case "build-card":
			return buildNeedsPerson(chunk.card);
		case "canvas-card":
			return false;
	}
}

/** The key of the last card in the chat. */
export function newestCard(timeline: TimelineItem[]): string | undefined {
	for (let item of timeline.toReversed()) {
		if (item.kind !== "event") continue;
		let key = item.row.chunks.map(cardKey).findLast(Boolean);
		if (key) return key;
	}
}

/** How a card stands: as the person left it, else open while it is the newest or needs a person. */
export function cardFold(chunk: CardChunk, folds: Folds, newest: string | undefined): Fold {
	let key = cardKey(chunk)!;
	return { key, open: folds.get(key) ?? (key === newest || needsPerson(chunk)) };
}
