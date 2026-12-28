// Why: the Reviews page's "units wait on you", its "Waiting on you" filter, each row's squares and
// "to decide", and "Open next" must count what Records' own closure rule leaves open, and only in
// the review that holds the work now. These run the loader's Records reads (`standingOf`) on real
// temporary stores, so the closure, the carried decision, the lockfile mark and the lineage are
// Records' own, not a hand-written answer.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { PacketManifest } from "@neuve/records-schema"
import { SharedWork } from "@neuve/records-core/shared-work"
import {
  Blobs,
  Computations,
  HumanCommands,
  Lineage,
  Log,
  ReviewList,
  canonicalJson,
  mintUlid,
  sha256Hex,
  storeLocationIn,
} from "@neuve/records-core"
import {
  runWithContent,
  storeContent,
} from "../../../../../../packages/records-core/tests/new-shape-support"
import { newShapeReview } from "../../../../../../packages/records-core/tests/review-fixtures"
import {
  agent,
  envelope,
  freshLocation,
  human,
  removeTemporaryDirectories,
} from "../../../../../../packages/records-core/tests/support"

import { ClientClosed } from "./client-closed"
import { deskRead, successorOf } from "./desk.server"
import { homeLoad } from "./home.server"
import { REPOSITORY_VARIABLE } from "./records.server"
import {
  cycleEntry,
  reviewsRead,
  standingOf,
  summaryOf,
  waitingOf,
} from "./reviews.server"
import type { UnitStanding } from "./reviews.server"

afterAll(removeTemporaryDirectories)

type Location = ReturnType<typeof freshLocation>
type Lane =
  "human-required" | "human-suggested" | "agentic" | "static-automation"
type Verdict = "approve" | "request-changes"

/** Git in `repo`, with a test identity and no config of the owner's. */
const gitIn =
  (repo: string) =>
  (...args: Array<string>) => {
    const run = Bun.spawnSync(["git", "-C", repo, ...args], {
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: repo,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    })
    if (run.exitCode !== 0) throw new Error(run.stderr.toString())
    return run.stdout.toString().trim()
  }

/**
 * A repository at `repo` whose `count` commits each sit on a branch of
 * their own off main's first commit: heads whose work is still live, none
 * holding another.
 */
const liveHeads = (repo: string, count: number) => {
  const git = gitIn(repo)
  git("init", "--quiet", "-b", "main")
  git("commit", "--quiet", "--allow-empty", "-m", "Base")
  return Array.from({ length: count }, (_, index) => {
    git("checkout", "--quiet", "-b", `live-${index}`, "main")
    git("commit", "--quiet", "--allow-empty", "-m", `Live ${index}`)
    return git("rev-parse", "HEAD")
  })
}

const registrations = [
  envelope("actor.registered@1", `actor:${agent}`, agent, undefined, {
    actorKind: "agent",
    harness: "neuve",
    sessionId: "reviews-standing",
  }),
  envelope("actor.registered@1", `actor:${human}`, human, undefined, {
    actorKind: "human",
    harness: "git",
    email: "owner@example.com",
  }),
]

interface UnitSpec {
  readonly lane: Lane
  /** The agent's disposition on it. */
  readonly agent?: Verdict
  /** A person's disposition on it. */
  readonly person?: Verdict
  /** The agent's own retraction of its disposition (`disposition.retracted@1`). */
  readonly agentRetracted?: true
  /** Earlier units whose work this one now holds (`lineage.recorded@1`). */
  readonly from?: ReadonlyArray<{
    readonly unitId: string
    readonly cycleId: string
  }>
}

/** The agent's disposition on a unit, and its own retraction of it when `spec` asks. */
const agentDecision = (
  spec: UnitSpec,
  unitId: string,
  attribution: { readonly cycleId: string; readonly unitIds: Array<string> },
  headOid: string
) => {
  if (!spec.agent) return []
  const decision = envelope(
    "disposition.recorded@2",
    `disposition:${unitId}:agent`,
    agent,
    attribution,
    { verdict: spec.agent, reviewedHeadOid: headOid, restsOn: [], proof: [] }
  )
  return spec.agentRetracted
    ? [
        decision,
        envelope(
          "disposition.retracted@1",
          `retraction:${unitId}:agent`,
          agent,
          attribution,
          {},
          { supersedes: decision.id }
        ),
      ]
    : [decision]
}

/**
 * One review of the old shape: a cycle on `head`, one batch of `units`,
 * each recorded, assessed in its lane and disposed as asked, its lineage,
 * a packet of record whose manifest names them, and the request whose run
 * lists it on the Reviews page.
 */
const oldReview = (
  head: string,
  units: ReadonlyArray<UnitSpec>,
  base = "b".repeat(40)
) => {
  const cycleId = mintUlid()
  const batchId = mintUlid()
  const runId = mintUlid()
  const range = {
    baseRef: "refs/heads/main",
    baseOid: base,
    headOid: head.padEnd(40, "0"),
  }
  const unitIds = units.map(() => mintUlid())
  const on = (unitId: string) => ({ cycleId, unitIds: [unitId] })
  const perUnit = units.map((spec, index) => {
    const unitId = unitIds[index]
    return [
      envelope(
        "unit.recorded@2",
        `unit:${unitId}`,
        agent,
        { cycleId, batchId, unitIds: [unitId] },
        {
          title: `Unit ${index + 1}`,
          ownedRanges: [
            {
              kind: "lines",
              path: `src/${index}.ts`,
              side: "new",
              startLine: 1,
              endLine: 9,
            },
          ],
          grouping: { gapLines: 20 },
        }
      ),
      envelope(
        "assessment.recorded@3",
        `assessment:${unitId}`,
        agent,
        on(unitId),
        {
          lane: spec.lane,
          quadrant: "low-easy",
          complexity: { level: "low", factors: [] },
          easeOfValidation: { level: "easy", requirements: [] },
          movement: [],
          gaps: [],
          rationale: "As the test asks.",
        }
      ),
      ...agentDecision(spec, unitId, on(unitId), range.headOid),
      ...(spec.person
        ? [
            envelope(
              "disposition.recorded@2",
              `disposition:${unitId}:person`,
              human,
              on(unitId),
              {
                verdict: spec.person,
                reviewedHeadOid: range.headOid,
                restsOn: [],
                proof: [],
              }
            ),
          ]
        : []),
      ...(spec.from
        ? [
            envelope(
              "lineage.recorded@1",
              `lineage:${unitId}`,
              agent,
              {
                cycleId,
                unitIds: [unitId, ...spec.from.map((entry) => entry.unitId)],
              },
              {
                from: spec.from.map((entry) => ({
                  ...entry,
                  relation: "changed",
                  unchanged: 0,
                  changed: 1,
                  lane: "human-required",
                })),
              }
            ),
          ]
        : []),
    ]
  })
  const structure = [
    envelope(
      "cycle.opened@1",
      `cycle:${cycleId}`,
      agent,
      { cycleId, range },
      {}
    ),
    envelope(
      "batch.recorded@1",
      `batch:${batchId}`,
      agent,
      { cycleId, batchId },
      {
        title: `Review of ${head}`,
        focus: "Focus",
      }
    ),
    ...perUnit.flat(),
  ]
  const manifest = canonicalJson({
    batches: [
      {
        batch: "b1",
        batchId,
        units: unitIds.map((unitId, index) => ({
          unit: `b1.u${index + 1}`,
          unitId,
          events: perUnit[index].map((event) => ({
            kind: event.kind,
            id: event.id,
          })),
        })),
        events: [],
      },
    ],
  })
  const run = { cycleId, range, runId }
  const packet = (hash: string) => ({
    ...envelope("packet.published@1", `review:${runId}:packet`, agent, run, {
      complete: true,
      counts: {
        batches: 1,
        units: units.length,
        contextReferences: 0,
        assessments: units.length,
        deliveries: 0,
        dispositions: units.filter((unit) => unit.agent).length,
        comments: 0,
        gaps: 0,
      },
    }),
    refs: [{ ref: `blob:${hash}`, role: "manifest" }],
  })
  const request = envelope(
    "review.requested@1",
    `request:${cycleId}`,
    agent,
    { cycleId, range },
    {
      runKey: sha256Hex(runId),
      generation: 0,
      pipeline: { version: 1, config: {} },
    }
  )
  return { cycleId, unitIds, structure, manifest, packet, request }
}

type Review = ReturnType<typeof oldReview>

/** Appends the reviews in order, each published and requested; ULIDs keep the order. */
const seed = async (
  reviews: ReadonlyArray<Review>,
  location: Location = freshLocation()
) => {
  await runWithContent(
    location,
    Effect.gen(function* () {
      const blobs = yield* Blobs.BlobStore
      yield* Log.append(registrations)
      for (const review of reviews) {
        const held = yield* blobs.put({
          bytes: new TextEncoder().encode(review.manifest),
          mediaType: "application/json",
          retention: "durable",
        })
        yield* Log.append([
          ...review.structure,
          review.packet(held.blob.hash),
          review.request,
        ])
      }
    })
  )
  return location
}

/** The loader's Records reads: the listed reviews and Records' word on their units. */
const load = (location: Location) =>
  runWithContent(
    location,
    Effect.gen(function* () {
      const listed = (yield* ReviewList.reviews({ limit: 200 })).reviews
      return { listed, standing: yield* standingOf(listed) }
    })
  )

const row = (
  listed: ReadonlyArray<ReviewList.ListedReview>,
  standing: UnitStanding,
  cycleId: string
) => {
  const review = listed.find((entry) => entry.cycleId === cycleId)
  if (!review) throw new Error(`review ${cycleId} is not listed`)
  return summaryOf(review, standing, new Set(), undefined)
}

test("Records' closure decides what waits: an agent's disposition closes human-suggested work, never human-required", async () => {
  const review = oldReview("1111111", [
    { lane: "human-suggested", agent: "approve" },
    { lane: "human-suggested" },
    { lane: "human-required", agent: "request-changes" },
    { lane: "human-required", person: "approve" },
    { lane: "agentic", agent: "approve" },
  ])
  const { listed, standing } = await load(await seed([review]))
  const summary = row(listed, standing, review.cycleId)
  // The agent's approval stands on the first, as the vocabulary's Human-suggested says.
  expect(summary.gate).toEqual([
    { lane: "human-suggested", mark: "approved" },
    { lane: "human-suggested", mark: "waiting" },
    { lane: "human-required", mark: "waiting" },
    { lane: "human-required", mark: "approved" },
  ])
  expect(summary.batches[0]?.needYou).toBe(2)
  expect(summary.newer).toBeUndefined()
  const across = waitingOf(listed, standing)
  expect(across.units).toBe(2)
  expect(across.waiting.map((entry) => entry.cycleId)).toEqual([review.cycleId])
  // Open next opens the first human-required unit that waits, past the human-suggested one before it.
  expect(across.nextUnitId).toBe(review.unitIds[2])
})

/** A new-shape review from records-core's review fixture, stored with its content. */
const seedNewShape = async (
  options: Parameters<typeof newShapeReview>[0],
  location = freshLocation()
) => {
  const fixture = newShapeReview(options)
  await runWithContent(
    location,
    Effect.gen(function* () {
      yield* storeContent(fixture)
      yield* Log.append([
        ...registrations,
        ...fixture.all.filter((event) => event.kind !== "actor.registered@1"),
        envelope(
          "review.requested@1",
          `request:${fixture.cycleId}`,
          agent,
          {
            cycleId: fixture.cycleId,
            range: {
              baseRef: "refs/heads/main",
              baseOid: "b".repeat(40),
              headOid: "a".repeat(40),
            },
          },
          {
            runKey: sha256Hex(fixture.runId),
            generation: 0,
            pipeline: { version: 1, config: {} },
          }
        ),
      ])
    })
  )
  return { location, fixture }
}

test("a person's carried decision closes a human-required unit no agent decided", async () => {
  const without = await seedNewShape({})
  const before = await load(without.location)
  // Without the carried decision the unit no agent decided waits on a person.
  expect(before.standing.decided.has(without.fixture.units.small)).toBe(false)
  expect(
    waitingOf(before.listed, before.standing).units
  ).toBeGreaterThanOrEqual(1)
  const carried = await seedNewShape({ carried: true })
  const after = await load(carried.location)
  expect(after.standing.decided.get(carried.fixture.units.small)).toBe(
    "approve"
  )
  const summary = row(after.listed, after.standing, carried.fixture.cycleId)
  expect(summary.gate).toContainEqual({
    lane: "human-required",
    mark: "approved",
  })
})

test("a lockfile unit no agent read never waits on a person, and draws no square", async () => {
  const { location, fixture } = await seedNewShape({ excluded: true })
  const lock = fixture.lock!.unitId
  const { listed, standing } = await load(location)
  // Records holds it open (human-suggested with no disposition); the page still never asks for it.
  expect(standing.decided.has(lock)).toBe(false)
  expect(standing.notRead.has(lock)).toBe(true)
  const summary = row(listed, standing, fixture.cycleId)
  const lockBatch = summary.batches.find(
    (batch) => batch.id === fixture.lock!.batchId
  )
  expect(lockBatch).toMatchObject({ unitCount: 1, needYou: 0 })
  const readBatch = summary.batches.find(
    (batch) => batch.id === fixture.batches[0]
  )
  expect(readBatch).toMatchObject({ unitCount: 1, needYou: 1 })
})

/** Two branches: branch one reviewed at two heads, the second holding the first's work; branch two once. */
const twoBranches = () => {
  const first = oldReview("aaaaaaa", [
    { lane: "human-required" },
    { lane: "human-suggested" },
    { lane: "agentic", agent: "approve" },
  ])
  const other = oldReview("ccccccc", [{ lane: "human-required" }])
  const on = (index: number) => ({
    unitId: first.unitIds[index],
    cycleId: first.cycleId,
  })
  const moved = oldReview("bbbbbbb", [
    { lane: "human-required", from: [on(0)] },
    { lane: "human-suggested", agent: "approve", from: [on(1)] },
    { lane: "agentic", agent: "approve", from: [on(2)] },
  ])
  return { first, other, moved }
}

test("an older review of a branch counts nothing; the newer counts its own, and another branch counts too", async () => {
  const { first, other, moved } = twoBranches()
  const { listed, standing } = await load(await seed([first, other, moved]))
  const older = row(listed, standing, first.cycleId)
  // Its row asks for nothing a newer review holds, and says a newer one does.
  expect(older).toMatchObject({ newer: true, gate: [] })
  expect(older.batches.map((batch) => batch.needYou)).toEqual([0])
  // Its lanes stay as published.
  expect(older.lanes).toEqual([
    { lane: "human-required", count: 1 },
    { lane: "human-suggested", count: 1 },
    { lane: "agentic-review", count: 1 },
  ])
  expect(row(listed, standing, moved.cycleId)).toMatchObject({
    gate: [
      { lane: "human-required", mark: "waiting" },
      { lane: "human-suggested", mark: "approved" },
    ],
  })
  const across = waitingOf(listed, standing)
  // The newer review's one undecided unit, and the other branch's: never the older review's two.
  expect(across.units).toBe(2)
  expect(across.waiting.map((entry) => entry.cycleId).sort()).toEqual(
    [moved.cycleId, other.cycleId].sort()
  )
  expect(across.nextUnitId).toBe(moved.unitIds[0])
})

test("a review a later review's range holds counts nothing, even at its own address", async () => {
  // A cycle load still needs later reviews that hold its range, even without lineage.
  const repo = mkdtempSync(join(tmpdir(), "reviews-replaced-"))
  const before = process.env[REPOSITORY_VARIABLE]
  const git = (...args: Array<string>) => {
    const run = Bun.spawnSync([
      "git",
      "-C",
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      ...args,
    ])
    if (run.exitCode !== 0) throw new Error(run.stderr.toString())
    return run.stdout.toString().trim()
  }
  try {
    git("init", "--quiet", "-b", "main")
    git("commit", "--quiet", "--allow-empty", "-m", "Base")
    const base = git("rev-parse", "HEAD")
    git("checkout", "--quiet", "-b", "topic")
    git("commit", "--quiet", "--allow-empty", "-m", "Review this")
    const head = git("rev-parse", "HEAD")
    const first = oldReview(
      head,
      [{ lane: "human-required" }, { lane: "human-suggested" }],
      base
    )
    const later = oldReview(head, [{ lane: "human-required" }], base)
    await seed([first, later], storeLocationIn(join(repo, ".git")))
    process.env[REPOSITORY_VARIABLE] = repo

    const own = await reviewsRead({
      page: 1,
      filter: "all",
      cycle: first.cycleId,
    })
    expect(own).toMatchObject({
      status: "ready",
      data: {
        reviews: [{ id: first.cycleId, newer: true, gate: [] }],
        waiting: { units: 0 },
      },
    })
    const list = await reviewsRead({ page: 1, filter: "waiting" })
    expect(list).toMatchObject({
      status: "ready",
      data: { waiting: { units: 1, nextUnitId: later.unitIds[0] } },
    })
  } finally {
    if (before === undefined) delete process.env[REPOSITORY_VARIABLE]
    else process.env[REPOSITORY_VARIABLE] = before
    rmSync(repo, { recursive: true, force: true })
  }
})

test("a review a newer one took over in part counts the units it still holds", async () => {
  const first = oldReview("ddddddd", [
    { lane: "human-required" },
    { lane: "human-required" },
  ])
  const moved = oldReview("eeeeeee", [
    {
      lane: "human-required",
      person: "approve",
      from: [{ unitId: first.unitIds[0], cycleId: first.cycleId }],
    },
  ])
  const { listed, standing } = await load(await seed([first, moved]))
  const summary = row(listed, standing, first.cycleId)
  expect(summary.newer).toBeUndefined()
  expect(summary.gate).toEqual([{ lane: "human-required", mark: "waiting" }])
  expect(summary.batches[0]?.needYou).toBe(1)
  expect(waitingOf(listed, standing)).toMatchObject({
    units: 1,
    nextUnitId: first.unitIds[1],
  })
})

test("the Reviews page stops counting a unit exactly where its desk page links to a newer review", async () => {
  const { first, other, moved } = twoBranches()
  const location = await seed([first, other, moved])
  const { standing } = await load(location)
  // The human units: the ones the page asks about.
  const units = [
    first.unitIds[0],
    first.unitIds[1],
    other.unitIds[0],
    moved.unitIds[0],
    moved.unitIds[1],
  ]
  // The unit page's own load: its header's "Newer review" link is `newer`.
  const linked = await runWithContent(
    location,
    Effect.forEach(units, (unitId) =>
      Effect.map(
        deskRead(unitId, { viewer: undefined }),
        (found) => "newer" in found && found.newer !== undefined
      )
    )
  )
  // One rule: the desk links a unit to a newer review exactly when the page stops counting it.
  expect(units.map((unitId) => standing.takenOver.has(unitId))).toEqual(linked)
  expect(linked).toEqual([true, true, false, false, false])
})

test("an agent's approval it retracted no longer closes human-suggested work: the unit waits again", async () => {
  const review = oldReview("2222222", [
    { lane: "human-suggested", agent: "approve", agentRetracted: true },
    { lane: "human-suggested", agent: "approve" },
  ])
  const { listed, standing } = await load(await seed([review]))
  // Records' rule for a disposition in force: its author's retraction ends it.
  expect(standing.decided.has(review.unitIds[0])).toBe(false)
  expect(standing.decided.get(review.unitIds[1])).toBe("approve")
  expect(row(listed, standing, review.cycleId).gate).toEqual([
    { lane: "human-suggested", mark: "waiting" },
    { lane: "human-suggested", mark: "approved" },
  ])
  expect(waitingOf(listed, standing)).toMatchObject({
    units: 1,
    nextUnitId: review.unitIds[0],
  })
})

// Why: the Reviews page hands the desk's successor walk the lineage it already read in one batch,
// so the walk skips its own reads; it must give exactly the answers the walk gives reading each
// unit itself, or the page and the "Newer review" link would part ways.
test("the batched lineage gives the desk's successor walk the same answers as its own reads: a chain, a split, no lineage", async () => {
  const unit = { lane: "human-required" as const }
  const first = oldReview("1111111", [unit, unit, unit])
  // A chain: each unit's work moves on, head by head.
  const second = oldReview("2222222", [
    { ...unit, from: [{ unitId: first.unitIds[0], cycleId: first.cycleId }] },
    // A split: one earlier unit's work is held by two later ones.
    { ...unit, from: [{ unitId: first.unitIds[1], cycleId: first.cycleId }] },
    { ...unit, from: [{ unitId: first.unitIds[1], cycleId: first.cycleId }] },
  ])
  const third = oldReview("3333333", [
    { ...unit, from: [{ unitId: second.unitIds[0], cycleId: second.cycleId }] },
  ])
  // No lineage: first.unitIds[2] and another branch's unit.
  const other = oldReview("4444444", [unit])
  const reviews = [first, second, third, other]
  const location = await seed(reviews)
  const all = reviews.flatMap((review) =>
    review.unitIds.map((unitId) => ({ unitId, cycleId: review.cycleId }))
  )
  // Each walk as an older page asks it (later than its review), later than a review the
  // chain passes through (so the walk takes a second step), and with no bound.
  const asks = all.flatMap(({ unitId, cycleId }) => [
    { unitId, laterThan: cycleId },
    { unitId, laterThan: second.cycleId },
    { unitId, laterThan: undefined },
  ])
  const answers = await runWithContent(
    location,
    Effect.gen(function* () {
      const everything = yield* Lineage.successorsMany(
        all.map(({ unitId }) => unitId)
      )
      // Only the first review's units: later steps read their own lineage.
      const part = yield* Lineage.successorsMany(first.unitIds)
      const walk = (
        successors:
          ReadonlyMap<string, ReadonlyArray<Lineage.Successor>> | undefined
      ) =>
        Effect.forEach(asks, ({ unitId, laterThan }) =>
          successorOf(unitId, {
            laterThan,
            ...(successors ? { successors } : {}),
          })
        )
      return {
        own: yield* walk(undefined),
        batched: yield* walk(everything),
        partial: yield* walk(part),
      }
    })
  )
  expect(answers.batched).toEqual(answers.own)
  expect(answers.partial).toEqual(answers.own)
  // The walks found what the store holds: the chain to its newest head, the split's newest unit,
  // the second step past the second review, and nothing for the units no lineage names.
  const of = (unitId: string, laterThan: string | undefined) =>
    answers.own[
      asks.findIndex(
        (ask) => ask.unitId === unitId && ask.laterThan === laterThan
      )
    ]?.unitId
  expect(of(first.unitIds[0], first.cycleId)).toBe(second.unitIds[0])
  expect(of(first.unitIds[0], second.cycleId)).toBe(third.unitIds[0])
  expect([second.unitIds[1], second.unitIds[2]]).toContain(
    of(first.unitIds[1], first.cycleId) ?? "none"
  )
  expect(of(first.unitIds[2], first.cycleId)).toBeUndefined()
  expect(of(other.unitIds[0], other.cycleId)).toBeUndefined()
})

test("a cycle's address reads that one review from Records, and its desk opens on its first human-required unit that waits", async () => {
  // Why: the route tests fake this load; this runs it on a real store in a real repository.
  const repo = mkdtempSync(join(tmpdir(), "reviews-cycle-"))
  const before = process.env[REPOSITORY_VARIABLE]
  try {
    const [otherHead = "", cycleHead = ""] = liveHeads(repo, 2)
    const other = oldReview(otherHead, [{ lane: "human-required" }])
    const cycle = oldReview(cycleHead, [
      { lane: "human-suggested" },
      { lane: "agentic", agent: "approve" },
      { lane: "human-required" },
    ])
    await seed([other, cycle], storeLocationIn(join(repo, ".git")))
    process.env[REPOSITORY_VARIABLE] = repo
    const read = await reviewsRead({
      page: 1,
      filter: "all",
      cycle: cycle.cycleId,
    })
    if (read.status !== "ready") throw new Error("no reviews read")
    expect(read.data.reviews.map((review) => review.id)).toEqual([
      cycle.cycleId,
    ])
    expect(read.data).toMatchObject({
      cycle: cycle.cycleId,
      counts: { all: 1 },
      waiting: { units: 2, nextUnitId: cycle.unitIds[2] },
    })
    // Past the human-suggested unit before it.
    expect(await cycleEntry(cycle.cycleId)).toBe(cycle.unitIds[2])
    const unknown = mintUlid()
    const none = await reviewsRead({ page: 1, filter: "all", cycle: unknown })
    expect(none.status === "ready" && none.data.reviews).toEqual([])
    expect(await cycleEntry(unknown)).toBeUndefined()
  } finally {
    if (before === undefined) delete process.env[REPOSITORY_VARIABLE]
    else process.env[REPOSITORY_VARIABLE] = before
    rmSync(repo, { recursive: true, force: true })
  }
})

test("reviews share one list read only while it runs at the same log position", async () => {
  const repo = mkdtempSync(join(tmpdir(), "reviews-shared-"))
  const before = process.env[REPOSITORY_VARIABLE]
  const listed = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  let runs = 0
  const run = SharedWork.prototype.run
  const spy = spyOn(SharedWork.prototype, "run").mockImplementation(function (
    this: SharedWork<unknown, unknown>,
    options
  ) {
    if (options.scope !== "web.load.reviews" || options.crossProcess)
      return run.call(this, options)
    // Both loads after the clear must overlap the first read to distinguish the two log positions.
    if (++calls === 3) release.resolve()
    return run.call(this, {
      ...options,
      async run(signal) {
        runs++
        const result = await options.run(signal)
        listed.resolve()
        await release.promise
        return result
      },
    })
  })
  try {
    const [head] = liveHeads(repo, 1)
    const location = storeLocationIn(join(repo, ".git"))
    await seed([oldReview(head, [{ lane: "human-required" }])], location)
    process.env[REPOSITORY_VARIABLE] = repo
    const loadReviews = () => reviewsRead({ page: 1, filter: "all" })
    const first = loadReviews()
    await listed.promise
    await runWithContent(
      location,
      HumanCommands.clearReviewList({
        person: { email: "owner@example.com", displayName: "Owner" },
      })
    )
    const [original, cleared, joined] = await Promise.all([
      first,
      loadReviews(),
      loadReviews(),
    ])
    expect(original).toMatchObject({ data: { counts: { all: 1 } } })
    expect(cleared).toMatchObject({ data: { reviews: [], cleared: true } })
    expect(joined).toEqual(cleared)
    expect(runs).toBe(2)

    expect(await loadReviews()).toEqual(cleared)
    expect(runs).toBe(3)
  } finally {
    release.resolve()
    spy.mockRestore()
    if (before === undefined) delete process.env[REPOSITORY_VARIABLE]
    else process.env[REPOSITORY_VARIABLE] = before
    rmSync(repo, { recursive: true, force: true })
  }
})

test("a clear empties both lists and offers Undo only while the list shown is empty; a newer review offers Clear again", async () => {
  // Why: once a newer review is listed after a clear, the page offers Clear again rather than only
  // Undo, so clearing again takes one press. One clear applies to both lists, All included.
  const repo = mkdtempSync(join(tmpdir(), "reviews-cleared-"))
  const before = process.env[REPOSITORY_VARIABLE]
  try {
    const [hiddenHead = "", freshHead = ""] = liveHeads(repo, 2)
    const location = storeLocationIn(join(repo, ".git"))
    const hidden = oldReview(hiddenHead, [{ lane: "human-required" }])
    await seed([hidden], location)
    const clear = await runWithContent(
      location,
      HumanCommands.clearReviewList({
        person: { email: "owner@example.com", displayName: "Owner" },
      })
    )
    process.env[REPOSITORY_VARIABLE] = repo
    const afterClear = await reviewsRead({ page: 1, filter: "waiting" })
    if (afterClear.status !== "ready") throw new Error("no reviews read")
    expect(afterClear.data.reviews).toEqual([])
    expect(afterClear.data.cleared).toBe(true)
    // What waits on you reads the reviews the lists read.
    expect(afterClear.data.waiting).toMatchObject({ units: 0, reviews: 0 })
    expect(afterClear.data.counts).toEqual({ all: 0, waiting: 0 })
    // One clear applies to both lists.
    const allAfterClear = await reviewsRead({ page: 1, filter: "all" })
    if (allAfterClear.status !== "ready") throw new Error("no reviews read")
    expect(allAfterClear.data.reviews).toEqual([])
    expect(allAfterClear.data.cleared).toBe(true)
    expect(allAfterClear.data.counts.all).toBe(0)

    // Requested after the clear, whatever the clock says now.
    const later = new Date(Date.parse(clear.occurredAt) + 1000).toISOString()
    const fresh = oldReview(freshHead, [{ lane: "human-required" }])
    const newer = { ...fresh, request: { ...fresh.request, occurredAt: later } }
    await runWithContent(
      location,
      Effect.gen(function* () {
        const held = yield* (yield* Blobs.BlobStore).put({
          bytes: new TextEncoder().encode(newer.manifest),
          mediaType: "application/json",
          retention: "durable",
        })
        yield* Log.append([
          ...newer.structure,
          newer.packet(held.blob.hash),
          newer.request,
        ])
      })
    )
    const afterNewer = await reviewsRead({ page: 1, filter: "waiting" })
    if (afterNewer.status !== "ready") throw new Error("no reviews read")
    expect(afterNewer.data.reviews.map((review) => review.id)).toEqual([
      newer.cycleId,
    ])
    expect(afterNewer.data.cleared).toBeUndefined()
    expect(afterNewer.data.waiting).toMatchObject({ units: 1, reviews: 1 })

    const all = await reviewsRead({ page: 1, filter: "all" })
    if (all.status !== "ready") throw new Error("no reviews read")
    expect(all.data.reviews.map((review) => review.id)).toEqual([newer.cycleId])
    expect(all.data.cleared).toBeUndefined()
    expect(all.data.counts.all).toBe(1)
  } finally {
    if (before === undefined) delete process.env[REPOSITORY_VARIABLE]
    else process.env[REPOSITORY_VARIABLE] = before
    rmSync(repo, { recursive: true, force: true })
  }
})

test("past the newest 200 reviews, All, Waiting on you and what waits read every review after the clear, and a review's own address counts what of it waits", async () => {
  // Why: the tabs and the count of what waits must read one set of reviews: every review run after
  // the clear, past the newest 200 too, or a review the tabs count is missing from what waits. A
  // review's own address past those 200 must say what of it waits. Reproducing needs more than 200
  // reviews, so this seeds a real store.
  const repo = mkdtempSync(join(tmpdir(), "reviews-window-"))
  const before = process.env[REPOSITORY_VARIABLE]
  try {
    const heads = liveHeads(repo, 202)
    const location = storeLocationIn(join(repo, ".git"))
    const hidden = oldReview(heads[201] ?? "", [{ lane: "human-required" }])
    await seed([hidden], location)
    const clear = await runWithContent(
      location,
      HumanCommands.clearReviewList({
        person: { email: "owner@example.com", displayName: "Owner" },
      })
    )
    // Requested after the clear, whatever the clock says now; the oldest has a person's approval.
    const later = new Date(Date.parse(clear.occurredAt) + 1000).toISOString()
    const ran = Array.from({ length: 201 }, (_, index) => {
      const review = oldReview(heads[index] ?? "", [
        {
          lane: "human-required",
          ...(index === 0 ? { person: "approve" as const } : {}),
        },
      ])
      return { ...review, request: { ...review.request, occurredAt: later } }
    })
    await runWithContent(
      location,
      Effect.gen(function* () {
        const blobs = yield* Blobs.BlobStore
        for (const review of ran) {
          const held = yield* blobs.put({
            bytes: new TextEncoder().encode(review.manifest),
            mediaType: "application/json",
            retention: "durable",
          })
          yield* Log.append([
            ...review.structure,
            review.packet(held.blob.hash),
            review.request,
          ])
        }
      })
    )
    process.env[REPOSITORY_VARIABLE] = repo

    const all = await reviewsRead({ page: 21, filter: "all" })
    if (all.status !== "ready") throw new Error("no reviews read")
    expect(all.data.counts.all).toBe(201)
    expect(all.data).toMatchObject({ page: 21, total: 201 })
    // The oldest review run after the clear, with Records' word on it.
    expect(all.data.reviews).toMatchObject([
      {
        id: ran[0]?.cycleId,
        gate: [{ lane: "human-required", mark: "approved" }],
      },
    ])
    // Every review after the clear but the approved one waits, the oldest past the newest 200.
    expect(all.data.counts.waiting).toBe(200)
    expect(all.data.waiting).toMatchObject({ units: 200, reviews: 200 })
    const waiting = await reviewsRead({ page: 20, filter: "waiting" })
    if (waiting.status !== "ready") throw new Error("no reviews read")
    expect(waiting.data.reviews.map((review) => review.id)).toContain(
      ran[1]?.cycleId
    )

    const own = await reviewsRead({
      page: 1,
      filter: "all",
      cycle: hidden.cycleId,
    })
    if (own.status !== "ready") throw new Error("no reviews read")
    expect(own.data.counts).toEqual({ all: 1, waiting: 1 })
  } finally {
    if (before === undefined) delete process.env[REPOSITORY_VARIABLE]
    else process.env[REPOSITORY_VARIABLE] = before
    rmSync(repo, { recursive: true, force: true })
  }
}, 120_000)

test("a rebased review a later one carries says a newer one replaced it, even beside a review whose commits the repository no longer holds", async () => {
  // Why: an older review says a newer one exists, and one unreadable range must not cost the
  // rebase rule its answers.
  const repo = mkdtempSync(join(tmpdir(), "reviews-rebased-"))
  const before = process.env[REPOSITORY_VARIABLE]
  const git = (...args: Array<string>) => {
    const run = Bun.spawnSync(["git", "-C", repo, ...args], {
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: repo,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    })
    if (run.exitCode !== 0) throw new Error(run.stderr.toString())
    return run.stdout.toString().trim()
  }
  const commit = (file: string) => {
    writeFileSync(join(repo, file), file)
    git("add", file)
    git("commit", "--quiet", "-m", file)
    return git("rev-parse", "HEAD")
  }
  try {
    git("init", "--quiet", "-b", "main")
    const base = commit("base")
    // Reviewed once, then rebased onto a moved main and reviewed again; the first branch is gone.
    git("checkout", "--quiet", "-b", "first")
    commit("one")
    const firstHead = commit("two")
    git("checkout", "--quiet", "main")
    const moved = commit("elsewhere")
    git("checkout", "--quiet", "-b", "second")
    git("cherry-pick", "--quiet", `${base}..${firstHead}`)
    const secondHead = git("rev-parse", "HEAD")
    git("checkout", "--quiet", "main")
    git("branch", "--quiet", "-D", "first")

    const rebased = oldReview(firstHead, [{ lane: "human-required" }], base)
    // A review of commits this repository never held.
    const missing = oldReview("ddddddd", [{ lane: "human-required" }])
    const replay = oldReview(secondHead, [{ lane: "human-required" }], moved)
    await seed([rebased, missing, replay], storeLocationIn(join(repo, ".git")))
    process.env[REPOSITORY_VARIABLE] = repo

    const read = await reviewsRead({ page: 1, filter: "waiting" })
    if (read.status !== "ready") throw new Error("no reviews read")
    // The missing review's work is gone too: it waits no more.
    expect(read.data.reviews.map((review) => review.id)).toEqual([
      replay.cycleId,
    ])
    expect(read.data.waiting.units).toBe(1)
    // Under All, the rebased review says a newer one holds it.
    const all = await reviewsRead({ page: 1, filter: "all" })
    if (all.status !== "ready") throw new Error("no reviews read")
    expect(
      all.data.reviews.find((review) => review.id === rebased.cycleId)
    ).toMatchObject({ newer: true, gate: [] })
  } finally {
    if (before === undefined) delete process.env[REPOSITORY_VARIABLE]
    else process.env[REPOSITORY_VARIABLE] = before
    rmSync(repo, { recursive: true, force: true })
  }
})

test("a unit waits only while its review's work is live: merged, squash-merged, rebased or missing work waits no more", async () => {
  // Why: a human-required unit stops waiting once its work is merged or rewritten. A squash merge
  // leaves the reviewed head off main while its branch may stay on origin, and a rebase that changes
  // a commit leaves the older review's head on no branch; a branch closed unmerged but still pushed
  // keeps its work live. Only git decides this, so it runs on a real repository.
  const repo = mkdtempSync(join(tmpdir(), "reviews-ended-"))
  const spawn = spyOn(Bun, "spawn")
  const before = process.env[REPOSITORY_VARIABLE]
  const git = gitIn(repo)
  const commit = (file: string, text = file) => {
    writeFileSync(join(repo, file), text)
    git("add", file)
    git("commit", "--quiet", "-m", file)
    return git("rev-parse", "HEAD")
  }
  try {
    git("init", "--quiet", "-b", "main")
    const base = commit("base")
    // Squash-merged, its branch still on origin.
    git("checkout", "--quiet", "-b", "squashed")
    const squashed = commit("squashed")
    git("update-ref", "refs/remotes/origin/squashed", "squashed")
    git("checkout", "--quiet", "main")
    git("merge", "--quiet", "--squash", "squashed")
    git("commit", "--quiet", "-m", "squashed (#1)")
    const merged = git("rev-parse", "HEAD")
    // Reviewed, then rebased onto the moved main with a commit changed, and reviewed again.
    git("checkout", "--quiet", "-b", "topic", base)
    commit("one")
    const firstHead = commit("two")
    git("checkout", "--quiet", "-B", "topic", merged)
    commit("one")
    const secondHead = commit("two", "changed")
    // Closed unmerged; its branch is still on origin.
    git("checkout", "--quiet", "-b", "closed", merged)
    const closed = commit("closed")
    git("update-ref", "refs/remotes/origin/closed", "closed")
    git("checkout", "--quiet", "main")
    git("branch", "--quiet", "-D", "closed", "squashed")
    git("update-ref", "refs/remotes/origin/main", "main")
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")

    const ofSquash = oldReview(squashed, [{ lane: "human-required" }], base)
    const rebased = oldReview(firstHead, [{ lane: "human-required" }], base)
    // A review of commits this repository never held.
    const missing = oldReview("ddddddd", [{ lane: "human-required" }])
    const replay = oldReview(secondHead, [{ lane: "human-required" }], merged)
    const ofClosed = oldReview(closed, [{ lane: "human-required" }], merged)
    await seed(
      [ofSquash, rebased, missing, replay, ofClosed],
      storeLocationIn(join(repo, ".git"))
    )
    process.env[REPOSITORY_VARIABLE] = repo

    const waiting = () => reviewsRead({ page: 1, filter: "waiting" })
    const [read, joined] = await Promise.all([waiting(), waiting()])
    expect(joined).toEqual(read)
    if (read.status !== "ready") throw new Error("no reviews read")
    expect(read.data.reviews.map((review) => review.id).sort()).toEqual(
      [replay.cycleId, ofClosed.cycleId].sort()
    )
    expect(read.data.counts).toEqual({ all: 5, waiting: 2 })
    expect(read.data.waiting).toMatchObject({ units: 2, reviews: 2 })
    // Under All, a review whose work ended asks for nothing.
    const all = await reviewsRead({ page: 1, filter: "all" })
    if (all.status !== "ready") throw new Error("no reviews read")
    expect(
      spawn.mock.calls.filter(
        ([args]) =>
          Array.isArray(args) &&
          args[0] === "git" &&
          args[2] === repo &&
          args[3] === "rev-list"
      )
    ).toHaveLength(1)
    for (const ended of [ofSquash, rebased, missing])
      expect(
        all.data.reviews.find((review) => review.id === ended.cycleId)
      ).toMatchObject({ gate: [], batches: [{ needYou: 0 }] })
  } finally {
    spawn.mockRestore()
    if (before === undefined) delete process.env[REPOSITORY_VARIABLE]
    else process.env[REPOSITORY_VARIABLE] = before
    rmSync(repo, { recursive: true, force: true })
  }
})

// Several tabs open the home page at once, so its conditions are read once for them all; and the
// list is the page's work, so it must still show when the conditions can't be read.
test("home loads share one conditions read, skip it when none are named, and keep the list when it fails", async () => {
  const repo = mkdtempSync(join(tmpdir(), "home-conditions-"))
  const before = process.env[REPOSITORY_VARIABLE]
  const joined = Promise.withResolvers<void>()
  let calls = 0
  let runs = 0
  let failure: Error | undefined
  const run = SharedWork.prototype.run
  const spy = spyOn(SharedWork.prototype, "run").mockImplementation(function (
    this: SharedWork<unknown, unknown>,
    options
  ) {
    if (options.scope !== "web.load.home.conditions" || options.crossProcess)
      return run.call(this, options)
    if (++calls === 2) joined.resolve()
    return run.call(this, {
      ...options,
      async run(signal) {
        runs++
        if (failure) throw failure
        // Both loads must ask before the first read ends, or neither could share it.
        await joined.promise
        return options.run(signal)
      },
    })
  })
  const warn = spyOn(console, "warn").mockImplementation(() => {})
  try {
    const [plainHead, namedHead] = liveHeads(repo, 2)
    const location = storeLocationIn(join(repo, ".git"))
    const plain = {
      ...oldReview(plainHead, []),
      manifest: canonicalJson({ batches: [] }),
    }
    await seed([plain], location)
    process.env[REPOSITORY_VARIABLE] = repo
    const listed = async () => {
      const read = await homeLoad({ page: 1 })
      if (read.status !== "ready") throw new Error("no reviews read")
      return read.data.lists.all.reviews.map((review) => [
        review.id,
        review.conditions?.rows[0].text,
      ])
    }
    expect(await listed()).toEqual([[plain.cycleId, undefined]])
    expect(calls).toBe(0)

    const named = {
      ...oldReview(namedHead, []),
      manifest: canonicalJson({
        batches: [],
        conditions: {
          inferred: false,
          omitted: 0,
          rows: [
            {
              conditionId: "c1",
              text: "One.",
              proofIds: [],
              skipped: "past-the-limit",
            },
          ],
        },
      }),
    }
    await seed([named], location)
    const both = [
      [named.cycleId, "One."],
      [plain.cycleId, undefined],
    ]
    expect(await Promise.all([listed(), listed()])).toEqual([both, both])
    expect(calls).toBe(2)
    expect(runs).toBe(1)

    failure = new Error("the store would not open")
    expect(await listed()).toEqual([
      [named.cycleId, undefined],
      [plain.cycleId, undefined],
    ])
    failure = new ClientClosed()
    await expect(listed()).rejects.toBe(failure)
  } finally {
    joined.resolve()
    spy.mockRestore()
    warn.mockRestore()
    if (before === undefined) delete process.env[REPOSITORY_VARIABLE]
    else process.env[REPOSITORY_VARIABLE] = before
    rmSync(repo, { recursive: true, force: true })
  }
})

// Concurrent home loads must pair each digest and removal with its own listed batch and see a later clear.
// The page switches filters from the one load, so both lists must match their filtered reads, and
// the waiting page, holding reviews All's page does not, must still pair each review with its own.
test("home reads both packet shapes together, holds both lists as each filter reads them, and refreshes after a change", async () => {
  const repo = mkdtempSync(join(tmpdir(), "home-digests-"))
  const before = process.env[REPOSITORY_VARIABLE]
  try {
    const [head, ...newer] = liveHeads(repo, 11)
    const location = storeLocationIn(join(repo, ".git"))
    const { fixture } = await seedNewShape({}, location)
    const review = oldReview(head, [{ lane: "human-required" }])
    const manifest = PacketManifest.parse(JSON.parse(review.manifest))
    const batch = manifest.batches[0]
    const spec = {
      op: "test.digest",
      opVersion: 1,
      inputs: { label: batch.batchId },
    }
    const digest = {
      ...envelope(
        "delivery.recorded@1",
        `delivery:${batch.batchId}:digest`,
        agent,
        { cycleId: review.cycleId, batchId: batch.batchId },
        { content: "batch-digest" }
      ),
      refs: [
        {
          ref: `computation:${Computations.computationKey(spec).key}`,
          role: "content",
        },
      ],
    }
    await runWithContent(
      location,
      storeContent({
        blobs: [],
        computations: [
          {
            label: "digest",
            spec,
            text: canonicalJson({
              digest: "Check the [retry](b1.u1).",
              verification: "Run the test.",
            }),
          },
        ],
      })
    )
    batch.events.push({ kind: digest.kind, id: digest.id })
    await seed(
      [
        {
          ...review,
          structure: [...review.structure, digest],
          manifest: canonicalJson(manifest),
        },
      ],
      location
    )
    // Ten newer reviews that wait on no one fill All's first page, so the
    // waiting page holds reviews All's page does not, in its own order.
    const fillers = newer.map((at) => oldReview(at, [{ lane: "agentic" }]))
    await seed(fillers, location)
    process.env[REPOSITORY_VARIABLE] = repo
    const loadHome = () => homeLoad({ page: 1 })
    const [first, second] = await Promise.all([loadHome(), loadHome()])
    expect(first).toEqual(second)
    if (first.status !== "ready") throw new Error("no reviews read")
    const { all, waiting } = first.data.lists
    expect(all.reviews.map((r) => r.id)).toEqual(
      fillers.map((filler) => filler.cycleId).reverse()
    )
    expect(waiting.reviews.map((r) => r.id)).toEqual([review.cycleId])
    expect(waiting.reviews[0].batches[0]).toMatchObject({
      digest: "Check the retry.",
      toCheck: "Run the test.",
    })
    const older = await homeLoad({ page: 2 })
    if (older.status !== "ready") throw new Error("no reviews read")
    expect(older.data.lists.all.reviews.map((r) => r.id)).toEqual([
      review.cycleId,
      fixture.cycleId,
    ])
    expect(older.data.lists.all.reviews[1].batches[0].removes).toEqual([
      "Retries stop after two attempts instead of five.",
    ])
    // One load holds both lists, so the page switches with no load: each
    // list keeps its filter's reviews, order, page and counts through the
    // home assembly, and a review on both pages carries the same batches.
    expect(waiting.reviews.length).toBeGreaterThan(0)
    for (const filter of ["all", "waiting"] as const) {
      const alone = await reviewsRead({ page: 1, filter })
      if (alone.status !== "ready") throw new Error("no reviews read")
      const { reviews, ...list } = alone.data
      const held = first.data.lists[filter]
      expect(held.reviews.map(({ batches: _, ...facts }) => facts)).toEqual(
        reviews.map(({ batches: _, ...facts }) => facts)
      )
      expect({ page: held.page, total: held.total }).toEqual({
        page: list.page,
        total: list.total,
      })
      expect(first.data.counts).toEqual(list.counts)
      expect(first.data.waiting).toEqual(list.waiting)
    }
    // Clear and its undo reach both lists the page holds.
    const owner = { email: "owner@example.com", displayName: "Owner" }
    await runWithContent(
      location,
      HumanCommands.clearReviewList({ person: owner })
    )
    const cleared = { reviews: [], page: 1, total: 0, cleared: true }
    expect(await loadHome()).toMatchObject({
      status: "ready",
      data: {
        lists: { all: cleared, waiting: cleared },
        counts: { all: 0, waiting: 0 },
      },
    })
    await runWithContent(
      location,
      HumanCommands.clearReviewList({ person: owner, restore: true })
    )
    expect(await loadHome()).toEqual(first)
  } finally {
    if (before === undefined) delete process.env[REPOSITORY_VARIABLE]
    else process.env[REPOSITORY_VARIABLE] = before
    rmSync(repo, { recursive: true, force: true })
  }
})
