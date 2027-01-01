import "./canvas";

import { expect, test } from "bun:test";

import { reviewCardPlan } from "../src/components/requests/review";
import type { ReviewCardView } from "../src/types";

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

// Why: the main chat holds a copy of a review another chat requested. A new review requested from
// that copy would come from an agent that never asked for the first, so only the requesting chat's
// card offers it.
test("only the requesting chat's finished card offers a new review after newer commits", () => {
	const asks = (view: ReviewCardView) => JSON.stringify(reviewCardPlan(view, 600, true)).includes("Request a new review");
	expect(asks(card)).toBe(true);
	expect(asks({ ...card, chat: 114 } as ReviewCardView)).toBe(false);
});

// Why: green tells a person there is nothing for them to do, which a review that left something out, or
// that newer commits have passed, does not know.
test("a finished review is green only when it is complete and covers the branch's newest commit", () => {
	const tone = (patch: object) => reviewCardPlan({ ...card, newCommits: null, ...patch } as ReviewCardView, 600, true).head.pill?.tone;
	const finished = { ...(card as Extract<ReviewCardView, { kind: "review" }>).finished!, needJudgment: 0 };
	expect(tone({ finished })).toBe("success");
	expect(tone({ finished: { ...finished, complete: false } })).toBe("muted");
	expect(tone({ finished, newCommits: { head: "h2" } })).toBe("muted");
	expect(tone({ finished: null })).toBe("muted");
	expect(tone({ finished: { ...finished, needJudgment: 1, complete: false } })).toBe("person");
});
