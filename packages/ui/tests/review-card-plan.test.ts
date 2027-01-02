import "./canvas";

import { expect, test } from "bun:test";

import { reviewCardPlan } from "../src/components/requests/review";
import { IconCircleDot } from "../src/icons";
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

// Why: a mark that says a person is waited on, over a review nobody has to act on, sends them to read it for nothing, and
// one without it hides the units that are theirs to decide. Newer commits have to show whichever it is.
test("a finished review is marked for a person only while its units wait on one", () => {
	const says = (patch: object) => {
		const { icon, head } = reviewCardPlan({ ...card, newCommits: null, ...patch } as ReviewCardView, 600, false);
		return [icon[0] === IconCircleDot, head.words?.[0]?.text, head.words?.[0]?.tone, head.pill?.label];
	};
	const finished = { ...(card as Extract<ReviewCardView, { kind: "review" }>).finished!, needJudgment: 0 };
	const done = "Finished · nothing needs your judgment";
	expect(says({ finished })).toEqual([false, done, undefined, undefined]);
	expect(says({ finished, newCommits: { head: "h2" } })).toEqual([false, done, undefined, "Newer commits"]);
	expect(says({ finished: null })).toEqual([false, "Finished", undefined, undefined]);
	expect(says({ finished: { ...finished, needJudgment: 1, complete: false } })).toEqual([true, "1 need your judgment", "person", undefined]);
});
