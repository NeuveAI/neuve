import { expect, test } from "bun:test";

import { reviewCardPlan } from "../src/components/requests/review";
import type { ReviewCardView } from "../src/types";

// The plan measures text to size the card; any width does for which actions it offers.
Object.assign(globalThis, {
	OffscreenCanvas: class {
		getContext() {
			return { font: "", measureText: (text: string) => ({ width: text.length }) };
		}
	},
});

// Why: the main chat holds a copy of a review another chat requested. A new review requested from
// that copy would come from an agent that never asked for the first, so only the requesting chat's
// card offers it.
test("only the requesting chat's finished card offers a new review after newer commits", () => {
	const card = {
		kind: "review",
		review: "01M67KE42FHX345RCRHW57DRQ5",
		source: "branch",
		label: "feature against main",
		range: { branch: "feature", base: "main", head: "h", commits: 1 },
		recovered: false,
		notify: false,
		phase: "finished",
		stage: null,
		stages: ["understand"],
		finished: {
			units: 2,
			byReviewLane: { humanRequired: 1, humanSuggested: 0, agentic: 1, static: 0 },
			needJudgment: 1,
			complete: true,
			gaps: 0,
			undecoded: 0,
		},
		stopped: null,
		newCommits: { head: "h2", commits: 1 },
		links: { batch: "/review/p/cycles/c", desk: "/review/p/cycles/c/desk" },
		updatedAt: 1,
	} as unknown as ReviewCardView;
	const asks = (view: ReviewCardView) => JSON.stringify(reviewCardPlan(view, 600)).includes("Request a new review");
	expect(asks(card)).toBe(true);
	expect(asks({ ...card, chat: 114 } as ReviewCardView)).toBe(false);
});
