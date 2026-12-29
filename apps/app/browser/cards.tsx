import { createRoot } from "react-dom/client";

// The cards alone, as the whole library is slow to bundle.
import { buildCard } from "../../../packages/ui/src/components/blocks/build";
import { canvasCard } from "../../../packages/ui/src/components/blocks/canvas";
import { SANS } from "../../../packages/ui/src/components/blocks/constants";
import { planCard } from "../../../packages/ui/src/components/blocks/plan";
import { reviewCard } from "../../../packages/ui/src/components/blocks/review";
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
	pull: { number: 128, url: "https://example.com/128", state: "open", checks: [{ name: "test", state: "passed" }], conflicts: false },
	...patch,
});
const reviewed = { phase: "finished", humanRequired: 12, desk: LINKS.desk, stale: false } as const;
const BUILDS: Record<string, BuildCardView> = {
	running: build({}),
	paused: build({ title: "Paused", meta: "Can resume with Agent access off", review: reviewed, mergeable: true }),
	"newer commits": build({ review: { ...reviewed, stale: true } }),
	"review running": build({ review: { phase: "running", desk: null, stale: true } }),
	failed: build({ title: "Could not start", meta: `fatal: could not create work tree dir ${PATH}: No space left on device`, tone: "error", agents: [], pull: undefined }),
};

const CARDS = Object.entries({
	review: Object.entries(REVIEWS).map(([name, view]) => [name, reviewCard(name, view)] as const),
	plan: Object.entries(PLANS).map(([name, view]) => [name, planCard(view)] as const),
	build: Object.entries(BUILDS).map(([name, view]) => [name, buildCard(view)] as const),
	canvas: [["made", canvasCard({ canvas: "c", title: TITLE, meta: "Neuve · Thu 2:16 PM" })] as const],
}).flatMap(([kind, cards]) => cards.map(([name, block]) => ({ name: `${kind}, ${name}`, block })));

const element = document.createElement("main");
element.style.cssText = "position: fixed; inset: 0; overflow: auto; display: flex; flex-wrap: wrap; align-items: flex-start; gap: 16px; padding: 16px";
document.body.replaceChildren(element);
/** Every state of the chat's cards, in place of Ace, at a phone's widths and at the widest, each with the height counted for it. */
const draw = () => createRoot(element).render([240, 300, 310, 600].flatMap((width) => CARDS.map(({ name, block }) => (
	<div key={`${name} ${width}`} data-card={`${name}, at ${width}`} data-counted={block.measure(width).height}>{block.render(width)}</div>
))));
// Heights are counted from the font's own letters.
void Promise.all([400, 500].map((weight) => document.fonts.load(`${weight} 12px ${SANS}`))).then(draw);
