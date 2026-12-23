/**
 * Appends one published review to a repository's Records from its own
 * process, as the worker does: a cycle with one batch of one human-required
 * unit or of the units given, its packet and the request whose run lists it on
 * the Reviews page. Creates the store when there is none. Prints the cycle's ID.
 *
 *   bun land-review.ts [<units, a JSON array of LandedUnit>] <repository>
 */
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer } from "effect"
import {
  Blobs,
  Log,
  Store,
  canonicalJson,
  mintUlid,
  resolveStoreLocation,
  sha256Hex,
} from "@neuve/records-core"

const agent = sha256Hex("neuve-actor/1\u0000test\u0000session")

const event = (
  kind: string,
  idempotencyKey: string,
  attribution: unknown,
  payload: unknown
) => ({
  id: mintUlid(),
  kind,
  idempotencyKey,
  actor: agent,
  occurredAt: new Date().toISOString(),
  ...(attribution === undefined ? {} : { attribution }),
  payload,
})

/** A unit to land: it owns the first `lines` new lines of each file it names. */
export interface LandedUnit {
  title: string
  lane: string
  paths: Array<string>
  lines: number
}

const repository = process.argv.at(-1) ?? "."
const given =
  process.argv.length > 3
    ? (JSON.parse(process.argv[2]) as Array<LandedUnit>)
    : undefined
// The repository's own commits, so the page can read the range from Git.
const commit = (name: string) =>
  Bun.spawnSync(["git", "-C", repository, "rev-parse", name])
    .stdout.toString()
    .trim()
const cycleId = mintUlid()
const batchId = mintUlid()
const runId = mintUlid()
const range = {
  baseRef: "refs/heads/main",
  // The units given are the last commit's changes; the default has none.
  baseOid: commit(given ? "HEAD^" : "HEAD"),
  headOid: commit("HEAD"),
}
const units = (
  given ?? [
    { title: "Unit", lane: "human-required", paths: ["src/a.ts"], lines: 9 },
  ]
).map(({ title, lane, paths, lines }) => {
  const unitId = mintUlid()
  const events = [
    event(
      "unit.recorded@2",
      `unit:${unitId}`,
      { cycleId, batchId, unitIds: [unitId] },
      {
        title,
        ownedRanges: paths.map((path) => ({
          kind: "lines",
          path,
          side: "new",
          startLine: 1,
          endLine: lines,
        })),
        grouping: { gapLines: 20 },
      }
    ),
    event(
      "assessment.recorded@3",
      `assessment:${unitId}`,
      { cycleId, unitIds: [unitId] },
      {
        lane,
        quadrant: "low-easy",
        complexity: { level: "low", factors: [] },
        easeOfValidation: { level: "easy", requirements: [] },
        movement: [],
        gaps: [],
        rationale: "A person decides it.",
      }
    ),
  ]
  return { unitId, events }
})
const manifest = canonicalJson({
  batches: [
    {
      batch: "b1",
      batchId,
      units: units.map(({ unitId, events }, index) => ({
        unit: `b1.u${index + 1}`,
        unitId,
        events: events.map(({ kind, id }) => ({ kind, id })),
      })),
      events: [],
    },
  ],
})

await Effect.runPromise(
  Effect.gen(function* () {
    const location = yield* resolveStoreLocation(repository)
    yield* Effect.gen(function* () {
      yield* Store.prepareForWrite
      const held = yield* (yield* Blobs.BlobStore).put({
        bytes: new TextEncoder().encode(manifest),
        mediaType: "application/json",
        retention: "durable",
      })
      const run = { cycleId, range, runId }
      yield* Log.append([
        event("actor.registered@1", `actor:${agent}`, undefined, {
          actorKind: "agent",
          harness: "neuve",
          sessionId: "browser-test",
        }),
        event("cycle.opened@1", `cycle:${cycleId}`, { cycleId, range }, {}),
        event(
          "batch.recorded@1",
          `batch:${batchId}`,
          { cycleId, batchId },
          { title: `Review ${cycleId}`, focus: "Focus" }
        ),
        ...units.flatMap(({ events }) => events),
        {
          ...event("packet.published@1", `review:${runId}:packet`, run, {
            complete: true,
            counts: {
              batches: 1,
              units: units.length,
              contextReferences: 0,
              assessments: units.length,
              deliveries: 0,
              dispositions: 0,
              comments: 0,
              gaps: 0,
            },
          }),
          refs: [{ ref: `blob:${held.blob.hash}`, role: "manifest" }],
        },
        event(
          "review.requested@1",
          `request:${cycleId}`,
          { cycleId, range },
          {
            runKey: sha256Hex(runId),
            generation: 0,
            pipeline: { version: 1, config: {} },
          }
        ),
      ])
    }).pipe(
      Effect.provide(
        Blobs.layer(location).pipe(
          Layer.provideMerge(Store.layer(location, { create: true }))
        )
      )
    )
  }).pipe(Effect.provide(BunFileSystem.layer))
)
console.log(cycleId)
