import { expect, test } from "bun:test";
import type { Event } from "@ace/ui";
import type { ReviewCard } from "@ace/channel/review-cards";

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

// Why: the Review tab comes forward by itself for what `waitingReviews` returns. A review with no
// unit waiting on a person must not be there, and the main chat's copy of a build chat's review must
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
  expect(cards.waitingReviews(held).map(({ review }) => review)).toEqual([own, copy]);
  expect(cards.waitingReviews(held).at(-1)!.path).toBe(`${base}/cycles/${copy}`);
  expect(cards.newestReview(held)?.review).toBe(none);
  // A build chat holds neither card; the main chat's cards it is sent still wait, each review once.
  expect(cards.waitingReviews(held, { [`request:${own}`]: card(own, 1, 5) }).map(({ review }) => review)).toEqual([own, copy]);
  expect(cards.waitingReviews({}, held).map(({ review }) => review)).toEqual([own, copy]);
});

// Why: the Review tab must show the person every review that waits on them. Opening each at once
// would replace the one just shown, and marking a review shown without opening it would hide it.
test("waiting reviews bring the tab forward one at a time, newest first", () => {
  const [older, newer] = ["5", "6"].map((end) => `01M67KE42FHX345RCRHW57DRQ${end}`) as [string, string];
  const at = (review: string) => ({ review, path: `${base}/cycles/${review}`, range: "b..h" });
  const waiting = [at(older), at(newer)];
  // A layout saved before the list was kept reads as an empty list, so the newest opens.
  expect(cards.nextRaised(waiting, [], undefined, false)).toEqual(at(newer));
  // Not while the person is working inside a review.
  expect(cards.nextRaised(waiting, [], undefined, true)).toBeUndefined();
  // The tab now shows the newest, anywhere in it: the older one holds.
  expect(cards.nextRaised(waiting, [newer], at(newer).path, false)).toBeUndefined();
  expect(cards.nextRaised(waiting, [newer], `${at(newer).path}/desk?unit=u1`, false)).toBeUndefined();
  // The tab closed, or the shown review no longer waits: the older one comes forward.
  expect(cards.nextRaised(waiting, [newer], undefined, false)).toEqual(at(older));
  expect(cards.nextRaised([at(older)], [newer], at(newer).path, false)).toEqual(at(older));
  // Once each has come forward, nothing opens again, closed tab or not.
  expect(cards.nextRaised(waiting, [newer, older], undefined, false)).toBeUndefined();
  // A route that only shares a prefix is another page.
  expect(cards.nextRaised([at(older)], [], `${at(older).path}X`, false)).toEqual(at(older));
});

// Why: two requests of one range share one run and one page. Closing the tab on that page must not
// bring it straight back for the other request, while a new head in the same cycle still opens it.
test("requests that share one run's page come forward once", () => {
  const [first, joined, later, elsewhere] = ["5", "6", "7", "8"].map((end) => `01M67KE42FHX345RCRHW57DRQ${end}`) as [string, string, string, string];
  const page = `${base}/cycles/${first}`;
  const run = (review: string, range = "b..h", path = page) => ({ review, path, range });
  const shared = [run(first), run(joined)];
  expect(cards.nextRaised(shared, [], undefined, false)).toEqual(run(joined));
  // The tab closed: the other request of the same run opens nothing.
  expect(cards.nextRaised(shared, [joined], undefined, false)).toBeUndefined();
  // A request that joins the run after the close opens nothing either.
  expect(cards.nextRaised([...shared, run(later)], [joined], undefined, false)).toBeUndefined();
  // Another page, or another range in the same cycle, still comes forward: a new head, or the same
  // head from an earlier base.
  const other = run(elsewhere, "b..h", `${base}/cycles/${elsewhere}`);
  expect(cards.nextRaised([run(first), other, run(joined)], [joined], undefined, false)).toEqual(other);
  expect(cards.nextRaised([...shared, run(later, "b..h2")], [joined], undefined, false)).toEqual(run(later, "b..h2"));
  expect(cards.nextRaised([...shared, run(later, "a..h")], [joined], undefined, false)).toEqual(run(later, "a..h"));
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
