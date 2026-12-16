import { expect, test } from "bun:test";
import type { Event } from "@ace/ui";
import type { ReviewCard } from "@ace/channel/review-cards";
import * as Split from "@ace/split-tabs";

import type { Item } from "../src/transcript";

const origin = "http://127.0.0.1:4141";
const cycle = "01M67KE42FHX345RCRHW57DRQ5";
const base = `/review/${"a".repeat(64)}`;
const batch = `${base}/cycles/${cycle}`;

// openReview checks routes against the page it runs in.
Object.assign(globalThis, { location: new URL(`${origin}/`) });

const { register } = await import("../src/review-destination");
const cards = await import("../src/review-card");

// Why: cards and the new-commit row must reach the channel's Review tab and nothing else, never a
// second browser tab.
test("card links open the channel's Review tab, never a browser tab", () => {
  const windows: unknown[] = [];
  Object.assign(globalThis, {
    window: { open: (...args: unknown[]) => windows.push(args) },
  });
  try {
    const opened: string[] = [];
    const release = register("one", (path) => opened.push(path));
    const actions = cards.reviewActions(
      {},
      true,
      async () => {},
      cards.reviewTab("one"),
    );
    actions.open(`${batch}/desk`);
    actions.open(`${base}/api/events`);
    // Another channel's links don't reach this window's tab.
    cards.reviewActions({}, true, async () => {}, cards.reviewTab("two")).open(
      batch,
    );
    release();
    expect(opened).toEqual([`${batch}/desk`]);
    expect(windows).toEqual([]);
    // The cards module has no opener of its own to import.
    expect("openReview" in cards).toBe(false);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});

// Why: the Review tab opens on its own for the chat's newest review. `updatedAt` moves with every
// progress update, so picking by it would jump back to an older review; and a link that isn't a
// review entry route must never be framed.
test("the newest review is the greatest review id whose batch overview is a review route", () => {
  const card = (review: string, updatedAt: number, links: { batch: string; desk: string } | null) => ({
    kind: "review" as const,
    review,
    source: "branch" as const,
    label: "main",
    range: { branch: "b", base: "main", head: "h", commits: 1 },
    recovered: false,
    notify: false,
    phase: "running" as const,
    stage: null,
    stages: [],
    finished: null,
    stopped: null,
    newCommits: null,
    links,
    updatedAt,
  });
  const older = "01M67KE42FHX345RCRHW57DRQ5";
  const newer = "01M67KE42FHX345RCRHW57DRQ6";
  const newest = "01M67KE42FHX345RCRHW57DRQ7";
  const at = (review: string) => ({ batch: `${base}/cycles/${review}`, desk: `${base}/cycles/${review}/desk` });
  expect(cards.newestReview({})).toBeNull();
  expect(cards.newestReview({
    a: card(older, 300, at(older)),
    b: card(newer, 100, at(newer)),
    // Admitted but not linked yet, and a link that isn't a review route: neither is chosen.
    c: card(newest, 50, null),
    d: { ...card("01M67KE42FHX345RCRHW57DRQ8", 10, null), links: { batch: `${base}/api/events`, desk: "/" } },
    e: { kind: "refused", reason: "uncommitted_changes", title: "t", detail: "d", fix: "f" },
  } as never)).toEqual({ review: newer, path: `${base}/cycles/${newer}` });
});

// Why: the Review tab comes forward by itself for what `finishedReviews` marks as waiting. A review
// with no unit waiting on a person must not wait, and the main chat's copy of a build chat's review must
// be, though that copy doesn't open the tab when the review starts.
test("only finished reviews that need a person wait, whichever chat requested them", () => {
  const at = (review: string) => ({ batch: `${base}/cycles/${review}`, desk: `${base}/cycles/${review}/desk` });
  const card = (review: string, needJudgment: number | undefined, chat?: number): ReviewCard => ({
    kind: "review",
    review,
    ...(chat === undefined ? {} : { chat }),
    source: "branch",
    label: "b against main",
    range: { branch: "b", base: "main", head: "h", commits: 1 },
    recovered: false,
    notify: false,
    phase: needJudgment === undefined ? "running" : "finished",
    stage: null,
    stages: [],
    finished: needJudgment === undefined ? null : {
      units: 4,
      byReviewLane: { humanRequired: needJudgment, humanSuggested: 0, agentic: 4 - needJudgment, static: 0 },
      needJudgment,
      complete: true,
      gaps: 0,
      undecoded: 0,
    },
    stopped: null,
    newCommits: null,
    links: at(review),
    updatedAt: 1,
  });
  const [own, none, copy, running] = ["5", "6", "7", "8"].map((end) => `01M67KE42FHX345RCRHW57DRQ${end}`) as [string, string, string, string];
  const held = { d: card(running, undefined, 5), c: card(copy, 2, 5), b: card(none, 0), a: card(own, 1) };
  const waiting = (...held: Record<string, ReviewCard>[]) => cards.finishedReviews(...held).filter(({ waits }) => waits).map(({ review }) => review);
  expect(waiting(held)).toEqual([own, copy]);
  expect(cards.finishedReviews(held).at(-1)!.path).toBe(`${base}/cycles/${copy}`);
  // A complete review with nothing waiting is kept, so the page it showed counts as shown.
  expect(cards.finishedReviews(held).map(({ review, waits }) => [review, waits])).toEqual([[own, true], [none, false], [copy, true]]);
  expect(cards.newestReview(held)?.review).toBe(none);
  // A build chat holds neither card; the main chat's cards it is sent still wait, each review once.
  expect(waiting(held, { [`request:${own}`]: card(own, 1, 5) })).toEqual([own, copy]);
  expect(waiting({}, held)).toEqual([own, copy]);
});

// Why: the Review tab must show the person every review that waits on them. Opening each at once
// would replace the one just shown, and marking a review shown without opening it would hide it.
test("waiting reviews bring the tab forward one at a time, newest first", () => {
  const [older, newer] = ["5", "6"].map((end) => `01M67KE42FHX345RCRHW57DRQ${end}`) as [string, string];
  const at = (review: string) => ({ review, path: `${base}/cycles/${review}`, range: "b..h", waits: true });
  const forward = (review: string) => ({ review: at(review), forward: true });
  const waiting = [at(older), at(newer)];
  // A layout saved before the list was kept reads as an empty list, so the newest opens.
  expect(cards.nextRaised(waiting, [], undefined, false)).toEqual(forward(newer));
  // Not while the person is working inside a review.
  expect(cards.nextRaised(waiting, [], undefined, true)).toBeUndefined();
  // The tab now shows the newest, anywhere in it: the older one holds.
  expect(cards.nextRaised(waiting, [newer], at(newer).path, false)).toBeUndefined();
  expect(cards.nextRaised(waiting, [newer], `${at(newer).path}/desk?unit=u1`, false)).toBeUndefined();
  // The tab closed, or the shown review no longer waits: the older one comes forward.
  expect(cards.nextRaised(waiting, [newer], undefined, false)).toEqual(forward(older));
  expect(cards.nextRaised([at(older)], [newer], at(newer).path, false)).toEqual(forward(older));
  // Once each has come forward, nothing opens again, closed tab or not.
  expect(cards.nextRaised(waiting, [newer, older], undefined, false)).toBeUndefined();
  // A route that only shares a prefix is another page.
  expect(cards.nextRaised([at(older)], [], `${at(older).path}X`, false)).toEqual(forward(older));
});

// Why: two requests of one range share one run and one page. Closing the tab on that page must not
// bring it straight back for the other request, also once the run's units are decided, while a new
// head in the same cycle still opens it.
test("requests that share one run's page come forward once", () => {
  const [first, joined, later, elsewhere] = ["5", "6", "7", "8"].map((end) => `01M67KE42FHX345RCRHW57DRQ${end}`) as [string, string, string, string];
  const page = `${base}/cycles/${first}`;
  const run = (review: string, range = "b..h", path = page, waits = true) => ({ review, path, range, waits });
  const forward = (review: ReturnType<typeof run>) => ({ review, forward: true });
  const shared = [run(first), run(joined)];
  expect(cards.nextRaised(shared, [], undefined, false)).toEqual(forward(run(joined)));
  // The tab closed: the other request of the same run opens nothing.
  expect(cards.nextRaised(shared, [joined], undefined, false)).toBeUndefined();
  // A request that joins the run after the close opens nothing either.
  expect(cards.nextRaised([...shared, run(later)], [joined], undefined, false)).toBeUndefined();
  // The raised request's units are decided while the other's card still counts them: its page is
  // decided, and it doesn't open.
  expect(cards.nextRaised([run(first), run(joined, "b..h", page, false)], [joined], undefined, false)).toBeUndefined();
  // Another page, or another range in the same cycle, still comes forward: a new head, or the same
  // head from an earlier base, even with the shown review decided.
  const other = run(elsewhere, "b..h", `${base}/cycles/${elsewhere}`);
  expect(cards.nextRaised([run(first), other, run(joined)], [joined], undefined, false)).toEqual(forward(other));
  expect(cards.nextRaised([...shared, run(later, "b..h2")], [joined], undefined, false)).toEqual(forward(run(later, "b..h2")));
  expect(cards.nextRaised([...shared, run(later, "a..h")], [joined], undefined, false)).toEqual(forward(run(later, "a..h")));
  expect(cards.nextRaised([run(joined, "b..h", page, false), run(later, "b..h2")], [joined], undefined, false)).toEqual(forward(run(later, "b..h2")));
});

// Why: a decided review that was incomplete is a run Records doesn't join; a new request of its
// range starts another run with its own units, which must still come forward.
test("a decided incomplete review doesn't hide a new run of its range", () => {
  const [incomplete, again] = ["5", "6"].map((end) => `01M67KE42FHX345RCRHW57DRQ${end}`) as [string, string];
  const card = (review: string, needJudgment: number, complete: boolean): ReviewCard => ({
    kind: "review",
    review,
    source: "branch",
    label: "b against main",
    range: { branch: "b", base: "main", head: "h", commits: 1 },
    recovered: false,
    notify: false,
    phase: "finished",
    stage: null,
    stages: [],
    finished: { units: 2, byReviewLane: { humanRequired: 2, humanSuggested: 0, agentic: 0, static: 0 }, needJudgment, complete, gaps: complete ? 0 : 1, undecoded: 0 },
    stopped: null,
    newCommits: null,
    links: { batch, desk: `${batch}/desk` },
    updatedAt: 1,
  });
  const finished = cards.finishedReviews({ a: card(incomplete, 0, false), b: card(again, 2, true) });
  expect(cards.nextRaised(finished, [incomplete], undefined, false)?.review.review).toBe(again);
});

// Why: the Review tab comes forward only when the person can't see it. A tab behind another, in its
// own pane or in the narrow layout, hides the review, and a review already in view when it finishes
// is shown: switching away from it must not bring it back.
test("only a Review tab a pane shows in front counts as open", () => {
  const review = `${base}/cycles/${cycle}`;
  const page = (tab: string) => tab === "review" ? review : undefined;
  const fit = { width: 1600, height: 900 };
  const api = Split.create(Split.initial("chat"));
  api.open({ tab: "review", to: { pane: Split.host(api.get(), "chat")!.uid, side: "right" } });
  const beside = api.get();
  expect(beside.panes).toHaveLength(2);
  expect(cards.reviewInView(Split.view(beside, fit).panes, page)).toBe(review);
  // The narrow layout shows only the focused pane's tab.
  api.focus({ pane: Split.host(beside, "chat")!.uid });
  expect(cards.reviewInView(Split.view(api.get(), { ...fit, flat: true }).panes, page)).toBeUndefined();
  expect(cards.reviewInView(Split.view(api.get(), fit).panes, page)).toBe(review);
  // Behind another tab in its pane.
  api.open({ tab: "plan", to: { pane: Split.host(api.get(), "review")!.uid } });
  expect(cards.reviewInView(Split.view(api.get(), fit).panes, page)).toBeUndefined();
  api.select({ tab: "review" });
  expect(cards.reviewInView(Split.view(api.get(), { ...fit, flat: true }).panes, page)).toBe(review);

  const waits = { review: cycle, path: review, range: "b..h", waits: true };
  // Hidden on its page, the review that finished waiting comes forward.
  expect(cards.nextRaised([waits], [], undefined, false)).toEqual({ review: waits, forward: true });
  // In view when it finished: marked raised without moving the tab, and nothing more once marked.
  expect(cards.nextRaised([waits], [], `${review}/desk`, false)).toEqual({ review: waits, forward: false });
  expect(cards.nextRaised([waits], [cycle], undefined, false)).toBeUndefined();
  // The tab shows another review: this one comes forward.
  expect(cards.nextRaised([waits], [], `${base}/cycles/01M67KE42FHX345RCRHW57DRQ9`, false)).toEqual({ review: waits, forward: true });
});

// Why: only a review with units waiting on the person may pull the tab forward; a decided one is
// weighed only so that a joined request of its run stays shown.
test("a decided review never brings the tab forward", () => {
  const decided = { review: cycle, path: `${base}/cycles/${cycle}`, range: "b..h", waits: false };
  expect(cards.nextRaised([decided], [], undefined, false)).toBeUndefined();
  expect(cards.nextRaised([decided], [], `${base}/cycles/01M67KE42FHX345RCRHW57DRQ9`, false)).toBeUndefined();
});

// Why: the person typing in a pane must not lose keystrokes to the Review tab coming forward over
// it; it waits, unshown, until the keyboard leaves that pane. A screen showing one pane, narrow or
// not, has nowhere else for the keyboard to go, so there it comes forward at once.
test("a finished review waits while the keyboard is in the pane it would change", () => {
  const wide = { width: 1600, height: 900, min: 500 };
  const medium = { width: 1000, height: 900, min: 500 };
  const pane = (api: Split.Api, tab: string) => Split.host(api.get(), tab)!.uid;
  const holds = (api: Split.Api, tab: string | undefined, fit: Split.Fit, typing: string | undefined, flat = false) => {
    const state = api.get();
    const to: Split.Target = { pane: Split.host(state, "chat")?.uid, side: "right" };
    const beside = Split.can(state, { ...fit, ...(tab ? { move: { tab, to } } : { open: { to } }) });
    const single = Split.view(state, { ...fit, flat }).panes.length < 2;
    return cards.held(state, { tab, chat: "chat", beside, single, typing });
  };

  // The Review tab behind a terminal in its own pane, beside the chat.
  const split = Split.create(Split.initial("chat"));
  split.open({ tab: "review", to: { pane: pane(split, "chat"), side: "right" } });
  split.open({ tab: "terminal", to: { pane: pane(split, "review") } });
  expect(holds(split, "review", wide, pane(split, "terminal"))).toBe(true);
  // The composer beside it, or no pane at all: it comes forward at once.
  expect(holds(split, "review", wide, pane(split, "chat"))).toBe(false);
  expect(holds(split, "review", wide, undefined)).toBe(false);
  // The narrow layout's one pane: at once, over whatever is typed in.
  expect(holds(split, "review", wide, pane(split, "terminal"), true)).toBe(false);

  // A window wider than the narrow layout with room for one pane: also at once.
  const one = Split.create(Split.initial("chat"));
  one.open({ tab: "review", to: { pane: pane(one, "chat") }, background: true });
  expect(holds(one, "review", medium, pane(one, "chat"))).toBe(false);
  expect(holds(one, "review", wide, pane(one, "chat"))).toBe(false);
  const none = Split.create(Split.initial("chat"));
  expect(holds(none, undefined, medium, pane(none, "chat"))).toBe(false);

  // Two panes and no room for a third: the Review tab behind the chat, or a new one, comes in front
  // of the chat, so it waits while the keyboard is in the chat's pane; with room it opens beside.
  const two = Split.create(Split.initial("chat"));
  two.open({ tab: "terminal", to: { pane: pane(two, "chat"), side: "right" } });
  expect(holds(two, undefined, medium, pane(two, "chat"))).toBe(true);
  expect(holds(two, undefined, medium, pane(two, "terminal"))).toBe(false);
  expect(holds(two, undefined, wide, pane(two, "chat"))).toBe(false);
  expect(holds(two, undefined, wide, undefined)).toBe(false);
  two.open({ tab: "review", to: { pane: pane(two, "chat") }, background: true });
  expect(holds(two, "review", medium, pane(two, "chat"))).toBe(true);
  expect(holds(two, "review", wide, pane(two, "chat"))).toBe(false);

  // Held, the review isn't marked shown; once the keyboard leaves the pane it comes forward, and it
  // is marked only once the tab shows its page, also if the keyboard then goes back into that pane.
  const waits = { review: cycle, path: `${base}/cycles/${cycle}`, range: "b..h", waits: true };
  const typing = pane(split, "terminal");
  expect(cards.nextRaised([waits], [], undefined, holds(split, "review", wide, typing))).toBeUndefined();
  expect(cards.nextRaised([waits], [], undefined, holds(split, "review", wide, pane(split, "chat")))).toEqual({ review: waits, forward: true });
  expect(cards.nextRaised([waits], [], waits.path, true)).toEqual({ review: waits, forward: false });
});

// Why: `withCards` reads one event per item and then the draft, so a request whose card hasn't
// arrived must leave nothing at its entry without shifting the draft or the rows after it.
test("a command-line request's card shows at its entry once the host writes it", () => {
  const review = "01M67KE42FHX345RCRHW57DRQ5";
  const items: Item[] = [
    { kind: "message", key: "e1", at: 0, author: "a", text: "", invoked: true },
    { kind: "review-requested", key: "e2", at: 1000, text: "", review },
    { kind: "message", key: "e3", at: 2000, author: "a", text: "", invoked: true },
  ];
  const events = [...items, { key: "draft" }].map(({ key }) => ({ uid: key }) as Event);
  const card: ReviewCard = {
    kind: "review",
    review,
    source: "branch",
    label: "b against main",
    range: { branch: "b", base: "main", head: "h", commits: 1 },
    recovered: false,
    notify: false,
    phase: "running",
    stage: null,
    stages: [],
    finished: null,
    stopped: null,
    newCommits: null,
    links: null,
    updatedAt: 1000,
  };
  const shown = (held: Record<string, ReviewCard>) =>
    cards.withCards(events, items, held, new Map(), "t", false, false);
  expect(shown({}).map((event) => event.uid)).toEqual(["e1", "e3", "draft"]);
  const placed = shown({ [`request:${review}`]: card });
  expect(placed.map((event) => event.uid)).toEqual(["e1", "e2", "e3", "draft"]);
  expect(placed[1]).toMatchObject({ card: { phase: "connection_lost" } });
});
