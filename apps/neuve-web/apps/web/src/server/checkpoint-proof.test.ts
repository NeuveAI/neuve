import { afterAll, expect, test } from "bun:test"
import { dirname } from "node:path"
import { Effect, Option } from "effect"
import { CurrentTransformer } from "effect/sql/Statement"
import * as TestClock from "effect/testing/TestClock"
import {
  Blobs,
  Identity,
  Log,
  Proofs,
  Retention,
  mintUlid,
  sha256Hex,
} from "@neuve/records-core"
import {
  contentLayer,
  storeContent,
} from "../../../../../../packages/records-core/tests/new-shape-support"
import { newShapeReview } from "../../../../../../packages/records-core/tests/review-fixtures"
import {
  envelope,
  freshLocation,
  headOid,
  removeTemporaryDirectories,
  runOn,
} from "../../../../../../packages/records-core/tests/support"

import { deskRead, deskReady } from "./desk.server"
import { artefactResponse, proofArtefact } from "./proof-artefact.server"

afterAll(removeTemporaryDirectories)

const mediaType = "text/plain; charset=utf-8"
const range = { baseRef: "main", baseOid: "b".repeat(40), headOid }
const codex = Identity.agentRegistration({
  harness: "codex",
  sessionId: "private",
})
const reviewer = Identity.actorRegistration(sha256Hex("reviewer"), {
  actorKind: "agent",
  harness: "claude-code",
  sessionId: "private",
  subagentId: "private-agent",
  agentType: "reviewer",
})

const seed = async () => {
  const location = freshLocation()
  const review = newShapeReview()
  const other = newShapeReview()
  const current = review.namedProof
  const stale = mintUlid()
  const pruned = mintUlid()
  const ids = [current, mintUlid(), stale, pruned]
  const computations = review.computations.map((item) => ({
    ...item,
    text: item.text.replaceAll(JSON.stringify([current]), JSON.stringify(ids)),
  }))
  await runOn(
    location,
    Effect.gen(function* () {
      const blobs = yield* Blobs.BlobStore
      yield* storeContent({ ...review, computations })
      yield* storeContent(other)
      yield* Log.append([codex, reviewer])
      for (const [id, text] of [
        [stale, "old"],
        [pruned, "expired"],
        [current, "passed"],
      ]) {
        const bytes = new TextEncoder().encode(text)
        const revision = id === stale ? range.baseOid : headOid
        const { blob } = yield* blobs.put({
          bytes,
          mediaType,
          retention: id === pruned ? "raw-capture" : "durable",
        })
        yield* Log.append([
          {
            ...envelope(
              "proof.recorded@1",
              "proof:" + id,
              id === stale ? reviewer.actor : codex.actor,
              { range, sessionId: "private" },
              {
                kind: "log",
                revision,
                claim: text + " (p1.e4).",
                requirement: { text: "Retries stop." },
                worktree: {
                  head: revision,
                  scope: "tracked-tree",
                  dirty: id === stale,
                },
                artefact: { mediaType, bytes: bytes.length },
              }
            ),
            id,
            refs: [{ ref: "blob:" + blob.hash, role: "artefact" }],
          },
        ])
      }
      // Publication keeps live citations. Only a proof that already expired can be unavailable.
      yield* TestClock.adjust("31 days")
      yield* Retention.prune
      yield* Log.append([
        ...review.all,
        ...other.all.filter((e) => e.kind !== "actor.registered@1"),
      ])
    }).pipe(
      Effect.provide(contentLayer(location)),
      Effect.provide(TestClock.layer())
    )
  )
  return {
    location,
    unitId: review.units.large,
    other: other.units.large,
    current,
    stale,
  }
}

// A record can support several checkpoints. Each desk view needs the same ordered evidence for one page read.
test("markers and Guided share one read of the held proof, with currency and retention kept separate", async () => {
  const { location, unitId, current, stale } = await seed()
  let proofReads = 0
  const read = await runOn(
    location,
    deskRead(unitId, { viewer: undefined }).pipe(
      Effect.provideService(CurrentTransformer, (statement) => {
        if (/\bprojection_proofs\b/i.test(statement.compile()[0])) proofReads++
        return Effect.succeed(statement)
      }),
      Effect.provide(contentLayer(location))
    )
  )
  expect(proofReads).toBe(1)
  if ("missing" in read || !("lineage" in read.unit))
    throw new Error("Expected the published unit")
  const unit = {
    ...read.unit,
    content: { ...read.unit.content, guided: {} },
    checkpoints: read.unit.checkpoints.map((checkpoint) => ({
      ...checkpoint,
      records: checkpoint.records.map((record) => ({
        ...record,
        currency:
          record.eventId === current
            ? { status: "current" as const }
            : record.eventId === stale
              ? { status: "stale" as const, reason: "not-in-history" as const }
              : { status: "unchecked" as const },
      })),
    })),
  }
  const { load } = deskReady({ ...read, unit }, "repo", {
    mergeBase: range.baseOid,
    head: headOid,
    files: {},
    blobs: {},
  })
  if (load.status !== "ready") throw new Error("Expected the desk to open")
  const records = Object.values(load.data.markers).find(
    (marker) => marker.checkpoint
  )?.checkpoint?.records
  const href = (text: string) =>
    `${process.env.NEUVE_REVIEW_BASE || "/"}api/proof/${unitId}/${sha256Hex(text)}`
  expect(records).toEqual([
    {
      kind: "log",
      claim: "passed.",
      recordedBy: "Codex",
      recordedAt: read.proofs.get(current)?.recordedAt,
      current: true,
      dirty: false,
      revision: headOid,
      artefact: { href: href("passed"), mediaType, bytes: 6 },
    },
    {
      kind: "log",
      claim: "old.",
      recordedBy: "Claude Code, reviewer subagent",
      recordedAt: read.proofs.get(stale)?.recordedAt,
      current: false,
      dirty: true,
      revision: range.baseOid,
      artefact: { href: href("old"), mediaType, bytes: 3 },
    },
    expect.objectContaining({
      claim: "expired.",
      current: null,
      artefact: null,
    }),
  ])
  expect(load.data.delivery?.check?.checkpoints?.[0]?.records).toEqual(records)
})

// A hash alone cannot grant access to unmasked bytes, and an expired artefact must remain distinguishable.
test("the route serves only this unit's cited artefacts to local readers", async () => {
  const { location, unitId, other, current } = await seed()
  const responses = await runOn(
    location,
    Effect.gen(function* () {
      const proof = Option.getOrThrow(yield* Proofs.get(current))
      const invalid = yield* artefactResponse(location, {
        ...proof,
        artefact: { ...proof.artefact, mediaType: "text/html" },
      })
      const video = yield* artefactResponse(location, {
        ...proof,
        kind: "video",
        artefact: { ...proof.artefact, mediaType: "video/mp4" },
      })
      return { invalid, video }
    }).pipe(Effect.provide(contentLayer(location)))
  )
  expect(responses.invalid.status).toBe(404)
  expect(responses.video.headers.get("content-security-policy")).toBe(
    "default-src 'none'; media-src 'self'"
  )
  const root = dirname(location.directory)
  expect(
    Bun.spawnSync(["git", "init", "--bare", "--quiet", root]).exitCode
  ).toBe(0)
  const prior = process.env.NEUVE_REPOSITORY
  process.env.NEUVE_REPOSITORY = root
  const get = (target: string, text: string, site?: string) =>
    proofArtefact(
      new Request("http://localhost", {
        headers: site ? { "Sec-Fetch-Site": site } : {},
      }),
      { unitId: target, hash: sha256Hex(text) }
    )
  try {
    const served = await get(unitId, "passed", "same-origin")
    expect(served.status).toBe(200)
    expect(await served.text()).toBe("passed")
    expect(Object.fromEntries(served.headers)).toMatchObject({
      "content-type": mediaType,
      "content-disposition": "inline",
      "content-security-policy": "sandbox; default-src 'none'",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "cache-control": expect.stringContaining("private"),
    })
    for (const site of ["same-site", "cross-site"])
      expect((await get(unitId, "passed", site)).status).toBe(403)
    const unknown = await get(unitId, "unknown")
    const foreign = await get(other, "passed")
    expect(unknown.status).toBe(404)
    expect(foreign.status).toBe(404)
    expect(await foreign.text()).toBe(await unknown.text())
    const expired = await get(unitId, "expired", "none")
    expect(expired.status).toBe(410)
    expect(await expired.text()).toBe("This artefact is no longer kept.")
  } finally {
    if (prior === undefined) delete process.env.NEUVE_REPOSITORY
    else process.env.NEUVE_REPOSITORY = prior
  }
})
