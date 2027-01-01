import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";

// The cards alone, as the whole library is slow to bundle.
import { buildCard } from "../../../packages/ui/src/components/blocks/build";
import { canvasCard } from "../../../packages/ui/src/components/blocks/canvas";
import { SANS } from "../../../packages/ui/src/components/blocks/constants";
import { planCard } from "../../../packages/ui/src/components/blocks/plan";
import { reviewCard } from "../../../packages/ui/src/components/blocks/review";
import { QuestionView } from "../../../packages/ui/src/components/requests/question";
import { Button } from "../../../packages/ui/src/ui/button";
import { ApprovalCard } from "../src/approval";
import { approvalView } from "../src/approval-card";
import { fixture, KINDS } from "../src/approval.fixtures";
import type { BuildCardView, PlanCardView, ReviewCardView } from "../../../packages/ui/src/types";

const TITLE = "Redraw the conversation, its cards and the work log in the new design, without losing a control";
const PATH = "/Volumes/work/exports/packages/ui/src/components/requests/review-of-one-branch.tsx";
const LOCKED = "SQLITE_BUSY: database is locked (records.sqlite-wal, records.sqlite-shm) after 5000ms";
const LONG_NAME = "exports/every_state_of_the_review_card_at_every_width_it_takes.tsx";
const LINKS = { batch: "/review/x/cycles/y", desk: "/review/x/cycles/y/desk" };
const STAGES = ["Understand", "Investigate", "Assemble", "Dispose", "Publish"];

const review = (patch: Partial<Extract<ReviewCardView, { kind: "review" }>>): ReviewCardView => ({
	kind: "review",
	review: "r",
	source: "branch",
	label: "exports/redraw-the-cards against main",
	range: { branch: "exports/redraw-the-cards", base: "main", head: "a3f9c2e81d", commits: 41 },
	recovered: false,
	phase: "queued",
	stage: null,
	stages: STAGES,
	finished: null,
	stopped: null,
	newCommits: null,
	links: null,
	...patch,
});
const finished = (needJudgment: number, complete = true) => ({
	units: 97,
	byReviewLane: { humanRequired: needJudgment, humanSuggested: 23, agentic: 47, static: 12 },
	needJudgment,
	complete,
	gaps: complete ? 0 : 3,
	undecoded: 0,
});
const REVIEWS: Record<string, ReviewCardView> = {
	asked: { kind: "asked", label: "This branch against main" },
	refused: { kind: "refused", title: "Records identity mismatch", detail: `Uncommitted: ${LONG_NAME}`, fix: "Commit or remove it, then ask again" },
	queued: review({}),
	recovered: review({ recovered: true }),
	running: review({ phase: "running", stage: { done: 1, of: 5, name: "Investigate" } }),
	finished: review({ phase: "finished", finished: finished(0), links: LINKS }),
	incomplete: review({ phase: "finished", finished: finished(0, false), links: LINKS }),
	"newer commits": review({ phase: "finished", finished: finished(12), links: LINKS, newCommits: { head: "b71d004c2a" } }),
	stopped: review({ phase: "stopped", stage: { done: 1, of: 5, name: "Investigate" }, stopped: { reason: `Could not read ${PATH}` }, links: LINKS }),
	locked: review({ phase: "stopped", stage: { done: 1, of: 5, name: "Investigate" }, stopped: { reason: LOCKED } }),
	reconnecting: review({ phase: "connection_lost", stage: { done: 1, of: 5, name: "Investigate" } }),
};

const plan = (patch: Partial<PlanCardView>): PlanCardView => ({ plan: "p", hash: "h", title: TITLE, state: "draft", ...patch });
const PLANS: Record<string, PlanCardView> = {
	draft: plan({}),
	approved: plan({ state: "approved", meta: "you · Thu 2:16 PM" }),
	"not started": plan({ state: "approved", startable: true, meta: "you · Thu 2:16 PM" }),
	replaced: plan({ state: "replaced" }),
};

const build = (patch: Partial<BuildCardView>): BuildCardView => ({
	build: "b",
	agents: [{ chat: 2, name: "Implementer", role: "implementer", caption: "Reading the plan", state: "running" }],
	stoppable: true,
	mergeable: false,
	pull: { number: 128, title: "Export review units as JSON", url: "https://example.com/128", state: "open", checks: [{ name: "test", state: "passed" }], conflicts: false },
	...patch,
});
const reviewed = { phase: "finished", humanRequired: 12, desk: LINKS.desk, stale: false } as const;
const BUILDS: Record<string, BuildCardView> = {
	running: build({}),
	paused: build({ state: "Paused", meta: "Can resume with Agent access off", review: reviewed, mergeable: true }),
	"newer commits": build({ review: { ...reviewed, stale: true } }),
	"newer commits, stopped": build({ settled: "stopped", meta: "you", review: { ...reviewed, desk: null, stale: true } }),
	"newer commits alone": build({ agents: [], review: { ...reviewed, humanRequired: 0, stale: true } }),
	waiting: build({ state: "Waiting for an answer", tone: "person", agents: [{ chat: 2, name: "Implementer", role: "implementer", state: "waiting" }] }),
	"paused, waiting": build({ state: "Paused, waiting for an answer", meta: "Can resume with Agent access off", agents: [{ chat: 2, name: "Implementer", role: "implementer", state: "waiting" }] }),
	merged: build({ settled: "merged", meta: "#128 · Thu 2:16 PM", stoppable: false }),
	"review running": build({ review: { phase: "running", desk: null, stale: true } }),
	failed: build({ state: "Could not start", meta: `fatal: could not create work tree dir ${PATH}: No space left on device`, tone: "error", agents: [], pull: undefined }),
};

const CARDS = [true, false].flatMap((open) =>
	Object.entries({
		review: Object.entries(REVIEWS).map(([name, view]) => [name, reviewCard(view, { key: name, open })] as const),
		plan: Object.entries(PLANS).map(([name, view]) => [name, planCard(view, { key: name, open })] as const),
		build: Object.entries(BUILDS).map(([name, view]) => [name, buildCard(view, { key: name, open })] as const),
		canvas: [["made", canvasCard({ canvas: "c", title: TITLE, meta: "Neuve · Thu 2:16 PM" }, { key: "c", open })] as const],
	}).flatMap(([kind, cards]) => cards.map(([name, block]) => ({ name: `${kind}, ${name}${open ? "" : ", folded"}`, block })))
);

const NOT_STORED = "The channel could not store the answer";
const AGENT = "Implementer · timeline/use-chat-keys.ts";
const question = (count: number, patch: Partial<ComponentProps<typeof QuestionView>["form"]>) => (
	<QuestionView
		id={`${count} ${JSON.stringify(patch)}`}
		count={1}
		requester={AGENT}
		form={{
			definition: {
				questions: Array.from({ length: count }, (_, index) => ({
					id: `${index}`,
					header: "Where the exports go",
					question: "Which folder should the exports be written to?",
					multiple: false,
					options: [{ id: "own", label: "A folder of their own", description: "Shared by every channel" }],
				})),
			},
			disabled: false,
			submitting: false,
			actions: <Button variant="ghost">Skip</Button>,
			choose: () => {},
			submit: () => {},
			...patch,
		}}
	/>
);
const approval = (patch: Partial<ComponentProps<typeof ApprovalCard>>) => (
	<ApprovalCard view={approvalView(fixture(KINDS[0]!))} mayAnswer owner="someone@example.com" requester={AGENT} answer={() => {}} {...patch} />
);
/** The cards over the message box, which take the height they need. */
const ASKED = Object.entries({
	"question, one of several": question(3, {}),
	"question, refused": question(3, { error: NOT_STORED, retry: () => {} }),
	"question, refused over a path": question(3, { error: `Could not read ${PATH}` }),
	"question, only one": question(1, { error: NOT_STORED }),
	"question, on its way": question(3, { submitting: true, disabled: true }),
	"question, someone else's": question(3, { status: "Only the channel owner can answer here", disabled: true }),
	"approval": approval({}),
	"approval, refused": approval({ error: "This request closed when its turn ended." }),
	"approval, refused over a path": approval({ error: `Could not read ${PATH}` }),
	"approval, on its way": approval({ sending: "allow" }),
	"approval, someone else's": approval({ mayAnswer: false }),
});

const element = document.createElement("main");
element.style.cssText = "position: fixed; inset: 0; overflow: auto; display: flex; flex-wrap: wrap; align-items: flex-start; gap: 16px; padding: 16px";
document.body.replaceChildren(element);
const root = createRoot(element);
/** Every state of the chat's cards, in place of Ace, at a phone's widths and at the widest, each with the height counted for it, then those over the message box. The page's "narrow" event makes the widest as narrow as a phone. */
const draw = (widest: number) => root.render([
	...[240, 300, 310, widest].flatMap((width, column) => CARDS.map(({ name, block }) => (
		<div key={`${name} ${column}`} data-card={`${name}, at ${width}`} data-counted={block.measure(width).height}>{block.render(width)}</div>
	))),
	...[276, 345, 600].flatMap((width) => ASKED.map(([name, card]) => (
		<div key={`${name} ${width}`} data-card={`${name}, at ${width}`} style={{ inlineSize: width }}>{card}</div>
	))),
]);
// Heights are counted from the font's own letters.
void Promise.all([400, 500].map((weight) => document.fonts.load(`${weight} 12px ${SANS}`))).then(() => draw(600));
addEventListener("narrow", () => draw(240));
