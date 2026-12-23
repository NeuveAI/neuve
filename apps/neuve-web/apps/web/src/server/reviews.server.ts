import { Effect } from "effect"
import {
  Dispositions,
  Lineage,
  Log,
  PublishedPackets,
  ReviewList,
  ReviewProgress,
} from "@neuve/records-core"
import type {
  ReviewBatch,
  ReviewGateMark,
  ReviewHumanLane,
  ReviewLane,
  ReviewSummary,
  ReviewsData,
  ReviewsFilter,
  ReviewsLoad,
} from "@workspace/ui/neuve/types"

import { batchesByUnit, successorOf } from "./desk.server"
import type { OpensCache } from "./desk.server"
import { repositoryName } from "./git-source.server"
import { git } from "./git.server"
import { excludedSections, LANE_FACTS } from "./lane-facts"
import type { LaneFacts } from "./lane-facts"
import { rangeReads } from "./range-done.server"
import type { RangeEnd } from "./range-done.server"
import {
  NoStore,
  readRecords,
  repository,
  sharedRecordsRead,
} from "./records.server"

/**
 * The Reviews page's load (`/`): every review of the repository, newest run
 * first, ten to a page, through records-core's `ReviewList`. Both lists, All
 * and "Waiting on you", hold the reviews run since the last clear
 * (`afterClear`), and what waits on a person counts over the same reviews.
 *
 * A unit waits on a person while Records' closure rule
 * (`Dispositions.judgeDispositions`) still needs a person's act on it: a
 * human-required unit until a person decides it (a carried decision
 * included), a human-suggested one until anyone does, the agent's
 * disposition included. A unit marked excluded in its newest assessment
 * (a lockfile or a generated file) never waits. Nor does a unit a later
 * review took over: the desk's `successorOf`, with the "Newer review"
 * link's `laterThan`, leads from it to a unit that opens, which counts in
 * its own review instead. Nor does any unit of a review a later published
 * review's range holds (`replacedOf`): that review reviewed the same
 * changes, so only the newest review per branch counts. Nor does any unit
 * of a review whose work ended (`RangeEnd`) while something of it waited:
 * merged, or rewritten so its head is on no branch or tag, a rebased
 * branch's older review among them; it asks for nothing more. A gone review
 * a later review carries commit for commit (`rebasedOf`) is taken over too.
 * A review whose every human unit is taken over is older: its row asks for
 * nothing and says a newer review replaced it. The BFF decides nothing:
 * Records says each review's state, lanes, lineage and dispositions, and git
 * says how the ranges relate and whether one ended.
 *
 * "Waiting on you", the default list, holds the reviews with a unit that
 * waits, human-required work first (`defaultListOf`). The header's counts
 * and "Open next" count over it. A cycle's own address (`cycle`) lists that
 * one review, wherever it stands.
 */

export const PAGE_SIZE = 10

type Listed = ReviewList.ListedReview
type RecordedLane = ReviewList.ListedUnit["lane"]
type Verdict = "approve" | "request-changes"

const LANE: Record<NonNullable<RecordedLane>, ReviewLane> = {
  "static-automation": "static-automation",
  agentic: "agentic-review",
  "human-suggested": "human-suggested",
  "human-required": "human-required",
}

export const LANE_ORDER: ReadonlyArray<ReviewLane> = [
  "human-required",
  "human-suggested",
  "agentic-review",
  "static-automation",
]

/** A unit the review never assessed reads as human-suggested. */
export const laneOf = (lane: RecordedLane) =>
  lane === null ? "human-suggested" : LANE[lane]

const short = (oid: string) => oid.slice(0, 7)

/** A commit's subject line, the title a review reads by (`summaryOf`). */
const subjectOf = async (at: string, oid: string) =>
  (await git(at, ["log", "-1", "--format=%s", oid, "--"])).out.trim()

/** What Records says of the listed reviews' units, read once per load. */
export interface UnitStanding {
  /**
   * Units whose work a later review holds: lineage leads to a unit that
   * opens, or a later review's range holds their review's (`replacedOf`).
   */
  readonly takenOver: ReadonlySet<string>
  /** Human units Records' judgement closes, with the verdict that stands. */
  readonly decided: ReadonlyMap<string, Verdict>
  /** Units no agent read: a lockfile or a generated file. */
  readonly notRead: ReadonlySet<string>
  /**
   * Units of a review whose work was merged or rewritten (`RangeEnd`) while
   * something of it waited: it asks for nothing more.
   */
  readonly ended: ReadonlySet<string>
}

export const NO_STANDING: UnitStanding = {
  takenOver: new Set(),
  decided: new Map(),
  notRead: new Set(),
  ended: new Set(),
}

export const markOf = (
  standing: UnitStanding,
  unitId: string
): ReviewGateMark => {
  const verdict = standing.decided.get(unitId)
  if (verdict === "approve") return "approved"
  if (verdict === "request-changes") return "changes-requested"
  return "waiting"
}

/** The lane a unit is a person's to decide in, if it is: an unassessed unit is human-suggested. */
const humanLane = (
  unit: ReviewList.ListedUnit
): ReviewHumanLane | undefined => {
  const lane = laneOf(unit.lane)
  return lane === "human-required" || lane === "human-suggested"
    ? lane
    : undefined
}

/** A human unit this review asks about: not taken over, read by an agent, and of work still live. */
export const asks = (standing: UnitStanding) => (unit: ReviewList.ListedUnit) =>
  humanLane(unit) !== undefined &&
  !standing.takenOver.has(unit.unitId) &&
  !standing.notRead.has(unit.unitId) &&
  !standing.ended.has(unit.unitId)

const units = (review: Listed) => review.batches.flatMap((batch) => batch.units)

const askedUnits = (review: Listed, standing: UnitStanding) =>
  units(review).filter(asks(standing))

const waitingUnits = (review: Listed, standing: UnitStanding) =>
  askedUnits(review, standing).filter(
    (unit) => markOf(standing, unit.unitId) === "waiting"
  )

const requiredWaiting = (review: Listed, standing: UnitStanding) =>
  waitingUnits(review, standing).filter(
    (unit) => laneOf(unit.lane) === "human-required"
  )

/**
 * The unit a desk opens on among `candidates` (a review's units, or a
 * batch's): the first human-required unit that waits, else the first unit
 * that waits. A caller with nothing waiting opens the first unit.
 */
export const entryUnitOf = (
  candidates: ReadonlyArray<ReviewList.ListedUnit>,
  standing: UnitStanding
) => {
  const waiting = candidates.filter(
    (unit) =>
      asks(standing)(unit) && markOf(standing, unit.unitId) === "waiting"
  )
  return (
    waiting.find((unit) => laneOf(unit.lane) === "human-required") ??
    waiting.at(0)
  )?.unitId
}

/** A review that published every batch: it holds what it reviewed. */
const wholeOf = (review: Listed, facts: LaneFacts = LANE_FACTS) =>
  review.batches.length > 0 && facts.listedPendingBatches(review) === 0

/**
 * The gone reviews (`ends`) a later whole review carries: every commit of
 * the gone range has a commit of the later range with the same patch-id,
 * git's rebase equivalence (`git cherry`). A rebased pull request reviewed
 * again counts once. A gone review with a commit no later review carries
 * stays.
 */
export const rebasedOf = (
  reviews: ReadonlyArray<Listed>,
  ends: ReadonlyMap<string, RangeEnd>,
  patchesOf: (review: Listed) => ReadonlyArray<string> | undefined,
  facts: LaneFacts = LANE_FACTS
): ReadonlySet<string> =>
  new Set(
    reviews
      .filter((earlier) => {
        if (ends.get(earlier.cycleId) !== "gone") return false
        const own = patchesOf(earlier) ?? []
        if (own.length === 0) return false
        return reviews.some((later) => {
          if (later.cycleId <= earlier.cycleId || !wholeOf(later, facts))
            return false
          const carried = new Set(patchesOf(later) ?? [])
          return own.every((patch) => carried.has(patch))
        })
      })
      .map((review) => review.cycleId)
  )

/**
 * The reviews a later review replaces: one opened later, with every batch
 * published, whose base is at or before the earlier base and whose head is
 * at or past the earlier head. It reviewed the same changes, and decisions
 * carry to the units that didn't change. A later review that
 * published nothing, or stopped short of its batches, may not hold what the
 * earlier one asks.
 */
export const replacedOf = (
  reviews: ReadonlyArray<Listed>,
  descends: (ancestor: string, descendant: string) => boolean,
  facts: LaneFacts = LANE_FACTS
): ReadonlySet<string> =>
  new Set(
    reviews
      .filter((earlier) =>
        reviews.some(
          (later) =>
            later.cycleId > earlier.cycleId &&
            wholeOf(later, facts) &&
            descends(later.range.baseOid, earlier.range.baseOid) &&
            descends(earlier.range.headOid, later.range.headOid)
        )
      )
      .map((review) => review.cycleId)
  )

/**
 * "Waiting on you": the reviews with a unit that waits, newest run first
 * within each group: those with a human-required unit that waits, then the
 * rest.
 */
export const defaultListOf = (
  reviews: ReadonlyArray<Listed>,
  standing: UnitStanding
): ReadonlyArray<Listed> =>
  reviews
    .filter((review) => waitingUnits(review, standing).length > 0)
    .map((review, index) => ({
      review,
      index,
      rank: requiredWaiting(review, standing).length > 0 ? 0 : 1,
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ review }) => review)

/**
 * What a list ("Waiting on you" or All) holds after a clear ("Clear"): the
 * reviews run after it.
 */
export const afterClear = (
  reviews: ReadonlyArray<Listed>,
  cleared: string | undefined
): ReadonlyArray<Listed> =>
  cleared === undefined
    ? reviews
    : reviews.filter((review) => Date.parse(review.at) > Date.parse(cleared))

/** Every human unit of the review is held by a later review: it asks for nothing. */
const isOlder = (review: Listed, standing: UnitStanding) => {
  const human = units(review).filter((unit) => humanLane(unit) !== undefined)
  return (
    human.length > 0 &&
    human.every((unit) => standing.takenOver.has(unit.unitId))
  )
}

/**
 * One review as the page shows it; `title` is its head commit's `subject`,
 * else its first batch's, else its range. Its batches are those its standing packet publishes: a batch
 * not published yet has no units in Records, so none of it is counted as
 * waiting on a person, only as pending. An older review (`isOlder`) shows
 * no square and no unit to decide: a newer review holds them.
 */
export const summaryOf = (
  review: Listed,
  /** Records' word on its units (`standingOf`). */
  standing: UnitStanding,
  feedback: ReadonlySet<string>,
  subject: string | undefined,
  facts: LaneFacts = LANE_FACTS
): ReviewSummary => {
  const pending = facts.listedPendingBatches(review)
  const older = isOlder(review, standing)
  const counts = new Map<ReviewLane, number>()
  for (const unit of units(review)) {
    const lane = laneOf(unit.lane)
    counts.set(lane, (counts.get(lane) ?? 0) + 1)
  }
  const batches: Array<ReviewBatch> = review.batches.map((batch, index) => ({
    id: batch.batchId,
    title: batch.title ?? `Batch ${index + 1}`,
    unitCount: batch.units.length,
    needYou: batch.units.filter(
      (unit) =>
        asks(standing)(unit) && markOf(standing, unit.unitId) === "waiting"
    ).length,
  }))
  return {
    id: review.cycleId,
    title:
      subject ||
      batches[0]?.title ||
      `${short(review.range.baseOid)}..${short(review.range.headOid)}`,
    range: `${short(review.range.baseOid)}..${short(review.range.headOid)}`,
    at: review.at,
    // The cycle's newest run's state: a follow-on run is a newer run, and a
    // review that stopped with batches unpublished says so by its pending
    // count, whatever the state.
    state: review.state,
    lanes: LANE_ORDER.flatMap((lane) => {
      const count = counts.get(lane) ?? 0
      return count > 0 ? [{ lane, count }] : []
    }),
    gate: askedUnits(review, standing).flatMap((unit) => {
      const lane = humanLane(unit)
      return lane ? [{ lane, mark: markOf(standing, unit.unitId) }] : []
    }),
    feedback: feedback.has(review.cycleId),
    batches,
    ...(pending > 0 ? { pendingBatches: pending } : {}),
    ...(older ? { newer: true as const } : {}),
  }
}

/**
 * What Records says of `reviews`' human units:
 * - taken over: the desk's own `successorOf` with `laterThan` (the rule the
 *   "Newer review" link follows) for each human unit lineage names as an
 *   earlier unit (`Lineage.successorsMany`, one batched read), each later
 *   review's manifest and range read once for the whole load (`opensAt`'s
 *   cache);
 * - decided: Records' judgement (`judgeDispositions`) over each unit's
 *   dispositions in force, of any actor, carried ones included
 *   (`Dispositions.currentMany`, by unit ID through the index); a person's
 *   kind read once per actor;
 * - not read: the exclusion rule on the newest assessment's judgements,
 *   read only for assessed human-suggested units nobody decided.
 */
export const standingOf = (
  reviews: ReadonlyArray<Listed>,
  /** Reviews a later review's range holds (`replacedOf`): every unit of theirs is taken over. */
  replaced: ReadonlySet<string> = new Set()
) =>
  Effect.gen(function* () {
    const taken = new Set<string>()
    // One batched lineage read: only a unit lineage names as an earlier one
    // can have a successor, so only those walk the desk's rule.
    const human = reviews.flatMap((review) =>
      units(review)
        .filter((unit) => humanLane(unit) !== undefined)
        .map((unit) => ({ review, unit }))
    )
    const named = yield* Lineage.successorsMany(
      human.map(({ unit }) => unit.unitId)
    )
    const cycles = yield* PublishedPackets.openedUnitCycles(
      [...named.values()].flatMap((links) => links.map((link) => link.unitId))
    )
    const laterCycles = new Set(cycles.values())
    const cache: OpensCache = new Map()
    for (const review of reviews) {
      if (!laterCycles.has(review.cycleId)) continue
      cache.set(review.cycleId, batchesByUnit(review.batches))
    }
    let walks = 0
    for (const { review, unit } of human) {
      if (replaced.has(review.cycleId)) {
        taken.add(unit.unitId)
        continue
      }
      if ((named.get(unit.unitId) ?? []).length === 0) continue
      walks += 1
      // The batched read already holds each listed unit's lineage: the
      // walk reads only units past them.
      const later = yield* successorOf(unit.unitId, {
        laterThan: review.cycleId,
        cache,
        successors: named,
        cycles,
      })
      if (later !== undefined) taken.add(unit.unitId)
    }
    const partial: UnitStanding = { ...NO_STANDING, takenOver: taken }
    const asked = reviews.flatMap((review) =>
      askedUnits(review, partial).map((unit) => ({
        review,
        unit,
      }))
    )
    // Each asked unit's dispositions in force, of any actor (Records'
    // `liveDisposition`), judged against its lane: a person's decision on
    // human-required work, anyone's on human-suggested work.
    const dispositions = yield* Dispositions.currentMany(
      asked.map(({ unit }) => unit.unitId)
    )
    const own = asked.map(({ review, unit }) => ({
      review,
      unit,
      rows: (dispositions.get(unit.unitId) ?? []).filter(
        (row) => row.cycleId === review.cycleId
      ),
    }))
    const people = yield* ReviewList.people(
      own.flatMap(({ rows }) => rows.map((row) => row.actorId))
    )
    const decided = new Map<string, Verdict>()
    for (const { review, unit, rows } of own) {
      const judgement = Dispositions.judgeDispositions(
        {
          unitId: unit.unitId,
          cycleId: review.cycleId,
          lane: unit.lane,
          assessmentEventId: null,
        },
        rows.map((row) => ({
          ...row,
          actorKind: people.has(row.actorId) ? "human" : "agent",
          beforeAssessment: true,
        }))
      )
      if (judgement.closed && judgement.standing)
        decided.set(unit.unitId, judgement.standing.verdict)
    }
    const open = asked.flatMap(({ unit }) =>
      unit.lane === "human-suggested" && !decided.has(unit.unitId)
        ? [unit.unitId]
        : []
    )
    const judgements = yield* PublishedPackets.latestJudgements(open)
    const notRead = new Set<string>()
    for (const [unitId, sections] of judgements)
      if (excludedSections(sections) !== undefined) notRead.add(unitId)
    // What this load read, for the span.
    yield* Effect.annotateCurrentSpan({
      "neuve.reviews.successor-walks": walks,
      "neuve.reviews.successor-reviews": cache.size,
      "neuve.reviews.asked-units": asked.length,
      "neuve.reviews.judgement-units": judgements.size,
      "neuve.reviews.taken-over": taken.size,
      "neuve.reviews.replaced": replaced.size,
    })
    return {
      takenOver: taken,
      decided,
      notRead,
      ended: new Set(),
    } satisfies UnitStanding
  }).pipe(Effect.withSpan("web.reviews.standing"))

/**
 * What waits on a person across `reviews`, in their order: the reviews with
 * a unit waiting, how many units, and the unit "Open next" opens, the first
 * human-required unit that waits before any other.
 */
export const waitingOf = (
  reviews: ReadonlyArray<Listed>,
  standing: UnitStanding
) => {
  const waiting = reviews.filter(
    (review) => waitingUnits(review, standing).length > 0
  )
  const required = waiting.find(
    (review) => requiredWaiting(review, standing).length > 0
  )
  const next = required ?? waiting.at(0)
  return {
    waiting,
    units: waiting.reduce(
      (sum, review) => sum + waitingUnits(review, standing).length,
      0
    ),
    nextUnitId: next ? entryUnitOf(units(next), standing) : undefined,
  }
}

/** Records' word on `reviews`' units, and where anyone gave feedback. */
const answers = (
  reviews: ReadonlyArray<Listed>,
  replaced?: ReadonlySet<string>
) =>
  Effect.gen(function* () {
    return {
      standing: yield* standingOf(reviews, replaced),
      feedback: yield* ReviewList.feedbackGiven(
        reviews.map((review) => review.cycleId)
      ),
    }
  })

/**
 * The page the Reviews load reads, with what it read it from: the page's
 * reviews as Records lists them and Records' word on their units, for a
 * page that shows more of each review (the home page's batches).
 */
export type ReviewsRead =
  | { readonly status: "empty" }
  | ({ readonly status: "ready"; readonly standing: UnitStanding } & ListRead)

/** One filter's page: what the page shows, and the reviews it read them from. */
interface ListRead {
  readonly data: ReviewsData
  readonly onPage: ReadonlyArray<Listed>
}

/**
 * The same page of both lists, All and "Waiting on you", from one read:
 * a page holds both, so switching between them needs no load.
 */
export type ReviewsLists =
  | { readonly status: "empty" }
  | {
      readonly status: "ready"
      readonly standing: UnitStanding
      readonly lists: Readonly<Record<ReviewsFilter, ListRead>>
    }

export async function reviewsLoad(options: {
  readonly page: number
  readonly filter: ReviewsFilter
}): Promise<ReviewsLoad> {
  const read = await reviewsRead(options)
  return read.status === "empty" ? read : { status: "ready", data: read.data }
}

/** Git's word, or none when git can't say: nothing replaced, nothing ended. */
export const orNone = <T>(read: Promise<T>, none: T, what: string) =>
  read.catch((error: unknown) => {
    console.warn(`the Reviews load could not read ${what} from git`, error)
    return none
  })

/** Every review, newest run first: Records' pages read to the last. */
const everyReview = Effect.gen(function* () {
  const all: Array<Listed> = []
  let before: number | undefined
  do {
    const page = yield* ReviewList.reviews({
      includePublication: true,
      limit: ReviewList.LIMIT_MAX,
      before,
    })
    all.push(...page.reviews)
    before = page.next
  } while (before !== undefined)
  return all
}).pipe(Effect.withSpan("web.reviews.every-review"))

const readReviewsAndStanding = sharedRecordsRead(
  "web.load.reviews",
  ({ at, cycle }: { at: string; cycle: string | undefined }) =>
    Effect.gen(function* () {
      // A cycle's address reads the newest reviews, with the cycle on its
      // own when it is past them: the later ones hold what replaced it.
      const reviews =
        cycle === undefined
          ? yield* everyReview
          : yield* Effect.gen(function* () {
              const recent = (yield* ReviewList.reviews({
                includePublication: true,
                limit: ReviewList.LIMIT_MAX,
              })).reviews.filter((review) => review.cycleId >= cycle)
              return recent.some((review) => review.cycleId === cycle)
                ? recent
                : [
                    ...recent,
                    ...(yield* ReviewList.reviews({
                      includePublication: true,
                      limit: 1,
                      cycleId: cycle,
                    })).reviews,
                  ]
            })
      yield* Effect.annotateCurrentSpan("neuve.reviews.read", reviews.length)
      const ranges = rangeReads()
      const descends = yield* Effect.promise(() =>
        orNone(
          ranges.ancestryOf(
            at,
            reviews.flatMap((review) => [
              review.range.baseOid,
              review.range.headOid,
            ])
          ),
          () => false,
          "the reviewed history"
        )
      )
      return {
        reviews,
        ranges,
        cleared: yield* ReviewList.cleared,
        ...(yield* answers(reviews, replacedOf(reviews, descends))),
      }
    })
)

export async function reviewsLists(options: {
  readonly page: number
  /** A cycle's own address: that one review, wherever it stands. */
  readonly cycle?: string | undefined
}): Promise<ReviewsLists> {
  const at = repository()
  const cycle = options.cycle
  // A new event or a job changing state must start a fresh read, even during another load.
  const read = await readRecords("web.reviews.position", () =>
    Effect.all([Log.currentSequence, ReviewProgress.openReviewJobs(-1)])
  )
    .then((position) =>
      readReviewsAndStanding({ at, cycle }, [cycle, position])
    )
    .catch((error: unknown) => {
      if (error instanceof NoStore) return undefined
      throw error
    })
  if (!cycle && (!read || read.reviews.length === 0)) return { status: "empty" }
  const { rangeEnds, rangePatchesOf } = read?.ranges ?? rangeReads()
  const reviews = read?.reviews ?? []
  const feedback = new Set(read?.feedback)
  let standing = read?.standing ?? NO_STANDING
  // How a range ended matters only to a review with a unit that waits.
  const ends = await orNone(
    rangeEnds(
      at,
      reviews
        .filter((review) => waitingUnits(review, standing).length > 0)
        .map((review) => ({
          cycleId: review.cycleId,
          baseRef: review.range.baseRef,
          headOid: review.range.headOid,
        }))
    ),
    new Map<string, RangeEnd>(),
    "how the ranges ended"
  )
  const unitsOf = (cycles: ReadonlySet<string>) =>
    reviews
      .filter((review) => cycles.has(review.cycleId))
      .flatMap((review) => units(review).map((unit) => unit.unitId))
  // A gone review a later review carries, commit for commit, is replaced
  // like one whose range a later review holds: its row says so.
  const gone = reviews.filter((review) => ends.get(review.cycleId) === "gone")
  if (gone.length > 0) {
    const first = gone.reduce(
      (earliest, review) =>
        review.cycleId < earliest ? review.cycleId : earliest,
      gone[0]?.cycleId ?? ""
    )
    const asked = reviews.filter(
      (review) =>
        ends.get(review.cycleId) === "gone" ||
        (review.cycleId > first && wholeOf(review))
    )
    const patches = await orNone(
      rangePatchesOf(
        at,
        asked.map((review) => review.range)
      ),
      new Map<string, ReadonlyArray<string>>(),
      "the reviewed commits"
    )
    const rebased = rebasedOf(reviews, ends, (review) =>
      patches.get(`${review.range.baseOid}..${review.range.headOid}`)
    )
    if (rebased.size > 0)
      standing = {
        ...standing,
        takenOver: new Set([...standing.takenOver, ...unitsOf(rebased)]),
      }
  }
  standing = { ...standing, ended: new Set(unitsOf(new Set(ends.keys()))) }
  const own = reviews.filter((review) => review.cycleId === cycle)
  const shown = cycle ? own : afterClear(reviews, read?.cleared)
  const waiting = defaultListOf(shown, standing)
  // What waits on a person counts over the reviews the lists hold (`shown`),
  // so the headline and the tabs agree; whether a clear also reaches it is
  // this one choice.
  const across = waitingOf(waiting, standing)
  const pageOf = (listed: ReadonlyArray<Listed>) => {
    const pageCount = Math.max(1, Math.ceil(listed.length / PAGE_SIZE))
    const page = Math.min(Math.max(1, Math.trunc(options.page) || 1), pageCount)
    const offset = (page - 1) * PAGE_SIZE
    return { listed, page, onPage: listed.slice(offset, offset + PAGE_SIZE) }
  }
  // A cycle's address lists its one review under either filter.
  const pages = {
    all: pageOf(shown),
    waiting: pageOf(cycle ? shown : waiting),
  }
  // The two pages may share reviews: each review's subject is read once.
  const onEither = [
    ...new Map(
      [...pages.all.onPage, ...pages.waiting.onPage].map((review) => [
        review.cycleId,
        review,
      ])
    ).values(),
  ]
  const [subjects, repo] = await Promise.all([
    Promise.all(
      onEither.map(
        async (review) =>
          [review.cycleId, await subjectOf(at, review.range.headOid)] as const
      )
    ).then((pairs) => new Map(pairs)),
    repositoryName(at),
  ])
  const dataOf = (filter: ReviewsFilter): ReviewsData => {
    const { listed, page, onPage } = pages[filter]
    return {
      ...(cycle ? { cycle } : {}),
      repo,
      reviews: onPage.map((review) =>
        summaryOf(review, standing, feedback, subjects.get(review.cycleId))
      ),
      filter: cycle ? "all" : filter,
      // Undo stays offered only while the clear still empties the list;
      // once it lists a newer review, Clear clears it.
      ...(read?.cleared && !cycle && listed.length === 0
        ? { cleared: true as const }
        : {}),
      page,
      pageSize: PAGE_SIZE,
      total: listed.length,
      counts: { all: shown.length, waiting: waiting.length },
      waiting: {
        units: across.units,
        reviews: across.waiting.length,
        nextUnitId: across.nextUnitId,
      },
      // A failed or running review reviewed nothing yet: new work counts from
      // the newest review that finished, cleared or not. A cycle's address
      // offers none.
      newestHead: cycle
        ? undefined
        : reviews.find(
            (review) =>
              review.state === "completed" || review.state === "timed-out"
          )?.range.headOid,
    }
  }
  return {
    status: "ready",
    standing,
    lists: {
      all: { data: dataOf("all"), onPage: pages.all.onPage },
      waiting: { data: dataOf("waiting"), onPage: pages.waiting.onPage },
    },
  }
}

/** One filter's page of the Reviews load, with what it read it from (`reviewsLists`). */
export async function reviewsRead(options: {
  readonly page: number
  readonly filter: ReviewsFilter
  /** A cycle's own address: that one review, wherever it stands. */
  readonly cycle?: string | undefined
}): Promise<ReviewsRead> {
  const read = await reviewsLists(options)
  return read.status === "empty"
    ? read
    : {
        status: "ready",
        ...read.lists[options.filter],
        standing: read.standing,
      }
}

/**
 * The unit a cycle's desk address opens on, across all its batches: the
 * first human-required unit that waits, else the first unit that waits,
 * else its first unit. None while it has no unit.
 */
export async function cycleEntry(cycle: string): Promise<string | undefined> {
  const read = await reviewsRead({ page: 1, filter: "all", cycle })
  const review = read.status === "ready" ? read.onPage[0] : undefined
  if (!review || read.status !== "ready") return undefined
  return entryUnitOf(units(review), read.standing) ?? units(review)[0]?.unitId
}
