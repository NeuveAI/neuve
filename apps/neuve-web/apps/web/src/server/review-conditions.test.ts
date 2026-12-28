// Why: a review's conditions reach the overview only through this projection. If it lost one, called
// an unchecked one Missing, or counted a resumed publication twice, a reader would misjudge what is
// left to do; and attached proof is served by the packet that names it, so a looser rule would open
// other reviews' artefacts, or keep one past its expiry. These run the harness's own publisher on a
// scratch store, so the shapes are the ones it writes.
import { expect, test } from "bun:test"
import { dirname } from "node:path"
import { Effect } from "effect"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  Blobs,
  HumanCommands,
  Identity,
  Log,
  Proofs,
  PublishedPackets,
  Retention,
  mintUlid,
  sha256Hex,
} from "@neuve/records-core"
import { publishSettled } from "../../../../../../packages/harness/src/publish-sections"
import {
  atTime,
  batchOf,
  inputOf,
  lines,
  scratch,
  section,
  unit,
} from "../../../../../../packages/harness/tests/publish-sections-fixtures"
import { envelope } from "../../../../../../packages/records-core/tests/support"
import { Conditions } from "@workspace/ui/neuve/batch-overview/batch-hero"
import {
  ProofRecordList,
  ProofRecordsSheet,
} from "@workspace/ui/neuve/review-desk/proof-records"
import type { NotCheckedReason } from "@workspace/ui/neuve/types"

import {
  conditionProofIds,
  overviewData,
  reviewConditionsOf,
} from "./projection"
import { batchlessConditions, homeLoad } from "./home.server"
import { conditionArtefact } from "./proof-artefact.server"

const DAY = 86_400_000
const range = {
  baseRef: "main",
  baseOid: "1".repeat(40),
  headOid: "2".repeat(40),
}
const recorder = Identity.agentRegistration({
  harness: "codex",
  sessionId: "private",
})

const [attached, rejected] = [mintUlid(), mintUlid()]
/** Six conditions: two on both units, one on one, one on none, one left out, one past the limit. */
const CONDITIONS = {
  inferred: false,
  omitted: 2,
  rows: [
    { conditionId: "c1", text: "One.", proofIds: [] },
    { conditionId: "c2", text: "Two.", proofIds: [] },
    { conditionId: "c3", text: "Three.", proofIds: [] },
    { conditionId: "c4", text: "Four.", proofIds: [attached] },
    {
      conditionId: "c5",
      text: "Five.",
      proofIds: [],
      skipped: "no-frame-row" as const,
    },
    {
      conditionId: "c6",
      text: "Six.",
      proofIds: [attached],
      skipped: "past-the-limit" as const,
    },
  ],
}

type Status = "met" | "not-met" | "no-evidence"
const row = (
  at: number,
  status: Status,
  extra: Readonly<Record<string, unknown>> = {}
) => ({
  row: `D${at}`,
  conditionId: `c${at}`,
  text: CONDITIONS.rows[at - 1].text,
  basis: "done-when",
  status,
  does: "What this file does.",
  evidence: [],
  ...extra,
})

const batch = (
  path: string,
  rows: ReadonlyArray<ReturnType<typeof row>>,
  gaps: ReadonlyArray<{ conditionId: string; reason: "missing" | "refuted" }>,
  name = path
) => {
  const held = section({
    label: path,
    path,
    name,
    where: { startLine: 1, endLine: 1 },
    ranges: lines(path, 1, 1),
    lane: "human-required",
  })
  return {
    ...batchOf(
      `Batch ${path}`,
      [path],
      [held],
      [unit(path, "human-required", [held], { guided: { rows } })]
    ),
    digest: {
      text: `${path} changes.`,
      obligations: [
        ...rows.map(({ row: id, text, basis, status }) => ({
          row: id,
          text,
          basis,
          overall: status,
          units: [{ unit: 0, status, required: true }],
        })),
        {
          row: "S1",
          text: "Only this batch’s digest says this.",
          basis: "scope",
          overall: "met",
          units: [{ unit: 0, status: "met", required: true }],
        },
      ],
    },
    gaps: gaps.map((condition) => ({
      key: `review-gap:${path}:${condition.conditionId}`,
      kind: "review-gap",
      detail: `A gap on ${path}.`,
      unit: 0,
      condition,
    })),
  }
}

const A = batch(
  "a.ts",
  [
    row(1, "met"),
    row(2, "no-evidence", {
      rejections: [
        { claimId: "claim", reason: "refuted", proofIds: [rejected] },
      ],
    }),
    row(3, "met"),
  ],
  [{ conditionId: "c2", reason: "refuted" }]
)
const B = batch(
  "b.ts",
  [
    row(1, "not-met"),
    row(2, "no-evidence", { proofState: "missing" }),
    row(3, "no-evidence", { required: false }),
  ],
  [{ conditionId: "c2", reason: "missing" }]
)

const proof = (id: string, text: string) =>
  Effect.gen(function* () {
    const blobs = yield* Blobs.BlobStore
    const bytes = new TextEncoder().encode(text)
    const mediaType = "text/plain; charset=utf-8"
    const { blob } = yield* blobs.put({
      bytes,
      mediaType,
      retention: "raw-capture",
    })
    yield* Log.append([
      {
        ...envelope(
          "proof.recorded@1",
          `proof:${id}`,
          recorder.actor,
          { range, sessionId: "private" },
          {
            kind: "log",
            revision: range.headOid,
            claim: `${text} proof.`,
            requirement: { text: "Four." },
            worktree: {
              head: range.headOid,
              scope: "tracked-tree",
              dirty: false,
            },
            artefact: { mediaType, bytes: bytes.length },
          }
        ),
        id,
        refs: [{ ref: `blob:${blob.hash}`, role: "artefact" }],
      },
    ])
  })

/** Publishes the first batch, then both, then the same again as a resumed run does. */
const published = async () => {
  const store = scratch()
  const other = mintUlid()
  const input = (batches: Array<typeof A>, ending: boolean) => ({
    ...inputOf(batches, { totals: { batches: 2, sections: 2 }, ending }),
    conditions: CONDITIONS,
  })
  const packetOf = (cycleId: string) =>
    Effect.gen(function* () {
      const packet = yield* PublishedPackets.readStanding(cycleId)
      if (packet?.kind !== "packet.published@2")
        throw new Error("Expected a published packet")
      return packet
    })
  const packets = await store.run(
    Effect.gen(function* () {
      yield* Log.append([recorder])
      yield* proof(attached, "attached")
      yield* proof(rejected, "rejected")
      const ctx = store.ctx()
      yield* publishSettled(ctx, input([A], false))
      const first = yield* packetOf(store.cycleId)
      yield* publishSettled(ctx, input([A, B], true))
      const whole = yield* packetOf(store.cycleId)
      yield* publishSettled(ctx, input([A, B], true))
      const resumed = yield* packetOf(store.cycleId)
      // Another review of the same store, whose conditions name no proof.
      yield* publishSettled(
        store.ctx({ cycleId: other, runKey: "d".repeat(64) }),
        {
          ...input([batch("a.ts", [], [])], true),
          conditions: { ...CONDITIONS, rows: CONDITIONS.rows.slice(4, 5) },
        }
      )
      return { first, whole, resumed, other: yield* packetOf(other) }
    })
  )
  const held = (packet: typeof packets.whole) =>
    store.run(
      Effect.map(Proofs.byIds(conditionProofIds(packet)), (byId) => ({
        byId,
        base: "/",
      }))
    )
  return { store, packets, held }
}

test("each condition is said once for the review, with its reason or every unit's own answer", async () => {
  const { packets, held } = await published()
  const { whole, resumed } = packets
  const [a, b] = whole.batches.map((entry) => entry.units[0].unitId)
  const conditions = reviewConditionsOf({
    packet: whole,
    conditionProofs: await held(whole),
  })
  expect(conditions).toMatchObject({ inferred: false, omitted: 2, pending: 0 })
  expect(
    conditions?.rows.map((entry) => [
      entry.id,
      entry.overall?.kind,
      entry.notChecked,
      entry.batches.flatMap((of) =>
        of.units.map((at) => [
          at.unitId,
          at.status,
          at.proofState,
          at.rejections,
        ])
      ),
    ])
  ).toEqual([
    [
      "c1",
      "not-met",
      undefined,
      [
        [a, "met", undefined, undefined],
        [b, "not-met", undefined, undefined],
      ],
    ],
    [
      "c2",
      "no-evidence",
      undefined,
      [
        [a, "no-evidence", undefined, ["refuted"]],
        [b, "no-evidence", "missing", undefined],
      ],
    ],
    [
      "c3",
      "met",
      undefined,
      [
        [a, "met", undefined, undefined],
        [b, "not-required", undefined, undefined],
      ],
    ],
    ["c4", undefined, "no-unit", []],
    ["c5", undefined, "left-out", []],
    ["c6", undefined, "past-the-limit", []],
  ])
  expect(
    reviewConditionsOf({
      packet: resumed,
      conditionProofs: await held(resumed),
    })?.rows.map(({ proof: _, ...entry }) => entry)
  ).toEqual(conditions?.rows.map(({ proof: _, ...entry }) => entry))
})

// The shared rule gives a partial result in the digest's words, which the desk reads back: if either
// side's wording moved, the condition would lose its status or read as done.
test("a condition met on only some of the units that need it says how many", async () => {
  const store = scratch()
  const packet = await store.run(
    Effect.gen(function* () {
      yield* publishSettled(store.ctx(), {
        ...inputOf(
          [
            batch("a.ts", [row(1, "met")], []),
            batch("b.ts", [row(1, "no-evidence")], []),
            batch("c.ts", [row(1, "no-evidence", { required: false })], []),
          ],
          { totals: { batches: 3, sections: 3 }, ending: true }
        ),
        conditions: CONDITIONS,
      })
      return yield* PublishedPackets.readStanding(store.cycleId)
    })
  )
  if (!packet) throw new Error("Expected a published packet")
  const conditions = reviewConditionsOf({ packet })
  if (!conditions) throw new Error("Expected the review's conditions")
  expect(conditions.rows[0].overall).toEqual({ kind: "partly", met: 1, of: 2 })
  expect(
    renderToStaticMarkup(createElement(Conditions, { conditions }))
  ).toContain("One. · Done on 1 of 2 units")
})

test("a condition no published batch shows waits only while batches are coming", async () => {
  const { packets } = await published()
  const fourth = (runGoing?: boolean) =>
    reviewConditionsOf({
      packet: packets.first,
      ...(runGoing === undefined ? {} : { runGoing }),
    })
  expect(fourth()?.pending).toBe(1)
  expect(fourth()?.rows[3].notChecked).toBe("pending")
  expect(fourth(false)?.rows[3].notChecked).toBe("incomplete")
})

test("a condition whose units can't be read is unknown, not unmatched", async () => {
  const { store } = await published()
  const packet = await store.run(
    Effect.gen(function* () {
      const cycleId = mintUlid()
      const unread = {
        ...A,
        units: A.units.map((held) => ({ ...held, guided: { rows: [{}] } })),
        gaps: [],
      }
      yield* publishSettled(store.ctx({ cycleId, runKey: "e".repeat(64) }), {
        ...inputOf([unread], {
          totals: { batches: 1, sections: 1 },
          ending: true,
        }),
        conditions: CONDITIONS,
      })
      return yield* PublishedPackets.readStanding(cycleId)
    })
  )
  if (!packet) throw new Error("Expected a published packet")
  expect(
    reviewConditionsOf({ packet })?.rows.map((entry) => entry.notChecked)
  ).toEqual([
    "unavailable",
    "unavailable",
    "unavailable",
    "unavailable",
    "left-out",
    "past-the-limit",
  ])
})

// A unit that was read must not pass a condition for one that wasn't, in another batch or its own;
// what a read unit fails stays failed, and the frozen digest may hold the only word left.
test("a condition isn't done while another unit's answer can't be read", async () => {
  const { store } = await published()
  const packet = await store.run(
    Effect.gen(function* () {
      const cycleId = mintUlid()
      const second = section({
        label: "c.ts",
        path: "c.ts",
        name: "c.ts",
        where: { startLine: 1, endLine: 1 },
        ranges: lines("c.ts", 1, 1),
        lane: "human-required",
      })
      const whole = batch("a.ts", [row(1, "met"), row(2, "not-met")], [])
      const mixed = {
        ...whole,
        paths: ["a.ts", "c.ts"],
        sections: [...whole.sections, second],
        units: [
          ...whole.units,
          unit("c.ts", "human-required", [second], {
            guided: { rows: [{}] },
          }),
        ],
        digest: {
          ...whole.digest,
          obligations: [
            {
              row: "D1",
              text: "One.",
              basis: "done-when",
              overall: "not-met",
              units: [
                { unit: 0, status: "met", required: true },
                { unit: 1, status: "not-met", required: true },
              ],
            },
          ],
        },
      }
      const other = batch("b.ts", [row(1, "met")], [])
      yield* publishSettled(store.ctx({ cycleId, runKey: "a".repeat(64) }), {
        ...inputOf([mixed, other], {
          totals: { batches: 2, sections: 3 },
          ending: true,
        }),
        conditions: CONDITIONS,
      })
      return yield* PublishedPackets.readStanding(cycleId)
    })
  )
  if (packet?.kind !== "packet.published@2")
    throw new Error("Expected a published packet")
  expect(packet.batches).toHaveLength(2)
  const conditions = reviewConditionsOf({ packet })
  expect(conditions?.unread).toBe(1)
  const [one, two] = conditions?.rows ?? []
  expect(one).toMatchObject({ notChecked: "unavailable" })
  expect(one).not.toHaveProperty("overall")
  // The batch holding the unread unit is unknown; the one read whole is done.
  expect(one.batches.map((entry) => entry.overall)).toEqual([
    undefined,
    { kind: "met" },
  ])
  expect(two).toMatchObject({ overall: { kind: "not-met" } })

  const obligations = (at: number) =>
    overviewData({
      repo: "neuve",
      range,
      packet,
      batch: packet.batches[at],
    }).contextualBriefing?.obligations?.map((entry) => [
      entry.text,
      entry.overall?.kind,
    ])
  expect(obligations(0)).toEqual([["One.", "not-met"]])
  expect(obligations(1)).toEqual([
    ["Only this batch’s digest says this.", "met"],
  ])
})

test("a review that ends with no batch gives its card the conditions, in either packet format", async () => {
  const { store } = await published()
  const { card, packet } = await store.run(
    Effect.gen(function* () {
      const cycleId = mintUlid()
      yield* publishSettled(store.ctx({ cycleId, runKey: "f".repeat(64) }), {
        ...inputOf([], { totals: { batches: 2, sections: 2 }, ending: true }),
        conditions: CONDITIONS,
      })
      const publication = yield* PublishedPackets.standingManifest(cycleId)
      return {
        card: yield* batchlessConditions({
          batches: [],
          state: "completed",
          ...(publication ? { publication } : {}),
        }),
        packet: yield* PublishedPackets.readStanding(cycleId),
      }
    })
  )
  const reasons: Array<NotCheckedReason> = [
    "incomplete",
    "incomplete",
    "incomplete",
    "incomplete",
    "left-out",
    "past-the-limit",
  ]
  expect(card?.rows.map((entry) => entry.notChecked)).toEqual(reasons)
  expect(card?.rows[5].proof?.records).toHaveLength(1)
  if (packet?.kind !== "packet.published@2")
    throw new Error("Expected a published packet")
  // A `packet.published@1` read carries the same account, and no kind.
  const { kind: _, ...first } = packet
  expect(
    reviewConditionsOf({
      packet: first as unknown as PublishedPackets.StandingPacket,
    })?.rows.map((entry) => entry.notChecked)
  ).toEqual(reasons)
})

/** What a run discloses when Records couldn't list its proof. */
const LISTING_GAP = {
  key: "proof-listing-failed",
  kind: "proof-listing-failed",
  detail: "Records could not list proof for this range.",
}
/** What a run discloses when Records listed only a part of its proof. */
const PARTIAL_GAP = {
  key: "proof-listing-truncated",
  kind: "proof-listing-truncated",
  detail: "Records listed only a part of the proof for this range.",
}
/** How a run's proof went unlisted, if it did. */
type Unlisted = boolean | "partly"
const gapsFor = (unlisted: Unlisted) =>
  unlisted === "partly" ? [PARTIAL_GAP] : unlisted ? [LISTING_GAP] : []

/** Publishes one review of two units, with the proof their rows name and one no condition matches. */
const reviewOf = async (
  rowsA: ReadonlyArray<ReturnType<typeof row>>,
  rowsB: ReadonlyArray<ReturnType<typeof row>>,
  options: {
    readonly missing?: string
    readonly unmatched?: string
    readonly listingFailed?: true
    /** One function's name for both units, and each unit's file. */
    readonly units?: {
      readonly name: string
      readonly paths: readonly [string, string]
    }
  } = {}
) => {
  const store = scratch()
  const [first, second] = options.units?.paths ?? ["a.ts", "b.ts"]
  const name = options.units?.name
  const read = () =>
    store.run(
      Effect.gen(function* () {
        const packet = yield* PublishedPackets.readStanding(store.cycleId)
        if (packet?.kind !== "packet.published@2")
          throw new Error("Expected a published packet")
        return packet
      })
    )
  await store.run(
    Effect.gen(function* () {
      yield* Log.append([
        recorder,
        // A person's decision names the head of the unit's opened cycle.
        envelope(
          "cycle.opened@1",
          `cycle:${store.cycleId}`,
          recorder.actor,
          { cycleId: store.cycleId, range },
          {}
        ),
      ])
      yield* proof(attached, "attached")
      yield* proof(rejected, "rejected")
      if (options.unmatched) yield* proof(options.unmatched, "unmatched")
      const { missing } = options
      yield* publishSettled(store.ctx(), {
        ...inputOf(
          [
            batch(first, rowsA, [], name),
            batch(
              second,
              rowsB,
              missing ? [{ conditionId: missing, reason: "missing" }] : [],
              name
            ),
          ],
          {
            totals: { batches: 2, sections: 2 },
            ending: true,
            ...(options.listingFailed
              ? {
                  gaps: [LISTING_GAP],
                }
              : {}),
          }
        ),
        conditions: {
          ...CONDITIONS,
          ...(options.unmatched
            ? {
                unmatched: [
                  {
                    proofId: options.unmatched,
                    reason: "names-no-condition-in-force" as const,
                  },
                ],
              }
            : {}),
        },
      })
    })
  )
  const packet = await read()
  const conditionProofs = await store.run(
    Effect.map(Proofs.byIds(conditionProofIds(packet)), (byId) => ({
      byId,
      base: "/",
    }))
  )
  return { store, packet, conditionProofs, read }
}

const claim = (reason: string, proofIds: ReadonlyArray<string>) => ({
  claimId: `claim-${reason}`,
  reason,
  proofIds,
})
const inspected = (proofId: string, status = "inspected") => ({
  proofId,
  status,
})

// Each of these leaves a condition open for a different reason, and each asks something else of the
// reader: read as one, a proof nobody could open looks like a proof that failed.
test("a unit's proof says how it falls short, apart from what the claim check was given", async () => {
  const both = [attached, rejected]
  const { packet, conditionProofs } = await reviewOf(
    [
      row(1, "no-evidence", { proofState: "conflicting", proofNote: "Split." }),
      row(2, "no-evidence", { proofState: "thin", proofNote: "No test run." }),
      row(3, "no-evidence", {
        rejections: [claim("unconfirmed", both)],
        inspections: [inspected(attached), inspected(rejected, "unsupported")],
      }),
      row(4, "met", {
        proofState: "proven",
        proofNote: "They agree.",
        inspections: [inspected(attached), inspected(rejected, "pruned")],
      }),
    ],
    [
      row(1, "no-evidence", {
        proofState: "out-of-date",
        proofNote: "Out of date: the files changed.",
      }),
      // A Thin row with no reason is an older review's, by another rule.
      row(2, "no-evidence", { proofState: "thin" }),
      row(3, "no-evidence", {
        rejections: [claim("unconfirmed", both)],
        inspections: both.map((id) => inspected(id)),
      }),
      row(4, "no-evidence", {
        rejections: [claim("refuted", [attached])],
        inspections: [inspected(attached)],
      }),
    ]
  )
  const conditions = reviewConditionsOf({ packet, conditionProofs })
  const rows = conditions?.rows.slice(0, 4) ?? []
  expect(
    rows.map((entry) =>
      entry.batches.flatMap((of) =>
        of.units.map((at) => [at.proofState, at.proofNote, at.rejections])
      )
    )
  ).toEqual([
    [
      ["conflicting", "Split.", undefined],
      ["out-of-date", undefined, undefined],
    ],
    [
      ["thin", "No test run.", undefined],
      [undefined, undefined, undefined],
    ],
    [
      [undefined, undefined, ["uninspected"]],
      [undefined, undefined, ["unconfirmed"]],
    ],
    [
      [undefined, undefined, undefined],
      [undefined, undefined, ["refuted"]],
    ],
  ])
  // A record says what was given of it on a unit that met the condition too.
  const [a, b] = rows[3].batches.flatMap((of) =>
    of.units.map(({ unitId, title }) => ({ unitId, unit: title }))
  )
  expect(
    rows[2].proof?.records.map((record) => [
      record.claim,
      record.inspections?.map(({ status }) => status),
      record.rejections,
    ])
  ).toEqual([
    [
      "attached proof.",
      ["inspected", "inspected"],
      [{ reason: "unconfirmed", ...b }],
    ],
    [
      "rejected proof.",
      ["unsupported", "inspected"],
      [{ reason: "unconfirmed", ...b }],
    ],
  ])
  // The record one unit's claim fell on was inspected for both.
  expect(rows[3].proof?.records.map((record) => record.inspections)).toEqual([
    [
      { status: "inspected", ...a },
      { status: "inspected", ...b },
    ],
  ])
})

// A claim falls on all the records it cites together. Said of one the check never read, "Didn’t show
// this", or a bare "claim" under the recorder's own, tells the reader someone judged contents nobody
// opened. The recorder's words here are not the condition's, so the two can't pass for each other.
test("a rejected claim is never said as an unread record's own failure", async () => {
  const both = [attached, rejected]
  const { packet, conditionProofs } = await reviewOf(
    [
      row(1, "no-evidence", {
        rejections: [claim("refuted", both)],
        inspections: [inspected(attached), inspected(rejected, "unsupported")],
      }),
      // An older review reports no inspection, so nothing says it went unread.
      row(2, "no-evidence", { rejections: [claim("refuted", both)] }),
    ],
    [
      // The same record, read in full for this unit.
      row(1, "no-evidence", {
        rejections: [claim("refuted", both)],
        inspections: both.map((id) => inspected(id)),
      }),
      row(2, "no-evidence", {
        rejections: [claim("unconfirmed", both)],
        inspections: both.map((id) => inspected(id)),
      }),
    ]
  )
  const rows =
    reviewConditionsOf({ packet, conditionProofs })?.rows.slice(0, 2) ?? []
  const [a, b] = rows[0].batches.flatMap((of) => of.units.map((at) => at.title))
  const said = (markup: string) =>
    markup
      .split(/<li[ >]/)
      .slice(1)
      .map((record) =>
        record
          .split(/<[^>]*>/)
          .filter((text) => /^Contents| for | proof\.$/.test(text))
      )
  const mixed = [
    "Contents inspected",
    `Didn’t show this for ${a}; Wasn’t confirmed for ${b}`,
  ]
  const expected = [
    [
      [
        "attached proof.",
        "Contents inspected",
        `Didn’t show this for ${a}; Didn’t show this for ${b}`,
      ],
      [
        "rejected proof.",
        `Contents not inspected: the check can’t read this kind, for ${a}; Contents inspected, for ${b}`,
        `The condition wasn’t established for ${a}; Didn’t show this for ${b}`,
      ],
    ],
    [
      ["attached proof.", ...mixed],
      ["rejected proof.", ...mixed],
    ],
  ]
  for (const [at, { proof: held }] of rows.entries()) {
    if (!held) throw new Error("Expected the condition's proof")
    const { records, markerKey } = held
    const sheet = renderToStaticMarkup(
      createElement(ProofRecordsSheet, { records })
    )
    expect(
      said(
        renderToStaticMarkup(
          createElement(ProofRecordList, { records, markerKey })
        )
      )
    ).toEqual(expected[at])
    expect(said(sheet)).toEqual(expected[at])
    // The unread record stays open to the reader.
    for (const { artefact } of records)
      expect(sheet).toContain(`href="${artefact?.href}"`)
  }
})

// Titles repeat across batches: files of one name in two folders. Matched by title, a record read in
// full and refuted for one unit is said as unread because the other's check was cut short.
test("units of one title keep their own answers on a record, and are told apart", async () => {
  const both = [attached, rejected]
  const title = "index.ts: The load change"
  const paths = ["src/a/index.ts", "src/b/index.ts"] as const
  /** The second record read in full for the first unit, with any `more` it was given; cut for the other. */
  const said = async (...more: ReadonlyArray<string>) => {
    const refuted = (...given: ReadonlyArray<string>) =>
      row(1, "no-evidence", {
        rejections: [claim("refuted", both)],
        inspections: [
          inspected(attached),
          ...given.map((status) => inspected(rejected, status)),
        ],
      })
    const { packet, conditionProofs } = await reviewOf(
      [refuted("inspected", ...more)],
      [refuted("truncated")],
      { units: { name: "load", paths } }
    )
    const held = reviewConditionsOf({ packet, conditionProofs })?.rows[0]
    if (!held?.proof) throw new Error("Expected the condition's proof")
    expect(
      held.batches.flatMap((of) => of.units.map((unit) => unit.title))
    ).toEqual([title, title])
    const { records, markerKey } = held.proof
    const [list, sheet] = [
      createElement(ProofRecordList, { records, markerKey }),
      createElement(ProofRecordsSheet, { records }),
    ].map((element) =>
      renderToStaticMarkup(element)
        .split(/<li[ >]/)
        .slice(1)
        .map((record) =>
          record.split(/<[^>]*>/).filter((text) => /^Contents| for /.test(text))
        )
    )
    expect(sheet).toEqual(list)
    return list
  }
  const [inA, inB] = paths.map((path) => `${title} (${path})`)
  const whole = [
    "Contents inspected",
    `Didn’t show this for ${inA}; Didn’t show this for ${inB}`,
  ]
  expect(await said()).toEqual([
    whole,
    [
      `Contents inspected, for ${inA}; Contents inspected only in part, for ${inB}`,
      `Didn’t show this for ${inA}; The condition wasn’t established for ${inB}`,
    ],
  ])
  // Which of its two inspections a refuted claim rests on isn't recorded.
  expect(await said("pruned")).toEqual([
    whole,
    [
      `Contents inspected, for ${inA}; Contents not inspected: no longer kept, for ${inA}; Contents inspected only in part, for ${inB}`,
      `The condition wasn’t established for ${inA}; The condition wasn’t established for ${inB}`,
    ],
  ])
})

// Records that couldn't be listed are not records that don't exist: Missing would send someone to
// record proof they already have.
test("proof that couldn't be listed is never Missing", async () => {
  const rows = [row(1, "no-evidence", { proofState: "missing" })]
  const listed = await reviewOf([], rows, { missing: "c1" })
  const failed = await reviewOf([], rows, {
    missing: "c1",
    listingFailed: true,
  })
  const read = ({ packet }: typeof listed) => {
    const conditions = reviewConditionsOf({ packet })
    return {
      unlisted: conditions?.proofUnlisted,
      states: conditions?.rows[0].batches.flatMap((of) =>
        of.units.map((at) => at.proofState)
      ),
    }
  }
  expect(read(listed)).toEqual({ unlisted: undefined, states: ["missing"] })
  expect(read(failed)).toEqual({ unlisted: true, states: [undefined] })
})

/** One batch from each of two runs, the second following on, and how each run's proof went unlisted. */
const twoRuns = async (
  failed: readonly [Unlisted, Unlisted],
  verification: string
) => {
  const store = scratch()
  const held = (path: string) => {
    const of = batch(
      path,
      [
        row(1, "no-evidence", { proofState: "missing" }),
        row(2, "no-evidence", {
          proofState: "thin",
          proofNote: "No test run.",
        }),
      ],
      [{ conditionId: "c1", reason: "missing" }]
    )
    return { ...of, digest: { ...of.digest, verification } }
  }
  const packet = await store.run(
    Effect.gen(function* () {
      yield* Log.append([recorder])
      for (const [at, path] of ["a.ts", "b.ts"].entries())
        yield* publishSettled(store.ctx(), {
          ...inputOf([held(path)], {
            totals: { batches: 2, sections: 2 },
            ending: at === 1,
            gaps: gapsFor(failed[at]),
          }),
          conditions: { ...CONDITIONS, rows: CONDITIONS.rows.slice(0, 2) },
        })
      return yield* PublishedPackets.readStanding(store.cycleId)
    })
  )
  if (packet?.kind !== "packet.published@2")
    throw new Error("Expected a published packet")
  return { store, packet }
}

// A follow-on publication keeps an earlier run's batch beside its own. Read for the whole review,
// one run's failed listing would hide proof the other knows is missing, or the reverse.
test("a failed listing is said only of the batches its own run published", async () => {
  const read = async (failed: readonly [boolean, boolean]) => {
    const { packet } = await twoRuns(failed, "")
    const conditions = reviewConditionsOf({ packet }, undefined, true)
    if (!conditions) throw new Error("Expected the review's conditions")
    const [one, two] = conditions.rows
    const said = (entry: typeof one) =>
      entry.batches.flatMap((of) =>
        of.units.map((at) => [at.status, at.proofState, at.proofNote])
      )
    return {
      unlisted: conditions.proofUnlisted,
      one: said(one),
      two: said(two),
      undecided: [one.undecided, two.undecided],
      limited: packet.batches.map((of) =>
        overviewData({
          repo: "neuve",
          range,
          packet,
          batch: of,
        }).contextualBriefing?.limitations.includes(LISTING_GAP.detail)
      ),
      words: /<p[^>]*>(Recorded proof[^<·]*)/.exec(
        renderToStaticMarkup(createElement(Conditions, { conditions }))
      )?.[1],
    }
  }
  const unknown = ["no-evidence", undefined, undefined]
  const known = ["no-evidence", "missing", undefined]
  const short = ["no-evidence", "thin", "No test run."]
  const said = "Recorded proof couldn’t be listed"
  for (const [failed, unlisted, words] of [
    [[true, false], 1, `${said} for 1 batch `],
    [[false, true], 1, `${said} for 1 batch `],
    [[true, true], true, `${said} `],
  ] as const)
    expect(await read(failed)).toEqual({
      unlisted,
      one: failed.map((at) => (at ? unknown : known)),
      two: [short, short],
      undecided: [2, 2],
      limited: [...failed],
      words,
    })
})

// A partial list and a failed one leave the same proof unknown for different reasons. Said as one,
// a reader would take listed records for none, or a failed listing for some.
test("a partial listing is said apart from a failed one, only of its own run's batches", async () => {
  const read = async (unlisted: readonly [Unlisted, Unlisted]) => {
    const { packet } = await twoRuns(unlisted, "")
    const conditions = reviewConditionsOf({ packet })
    if (!conditions) throw new Error("Expected the review's conditions")
    return {
      failed: conditions.proofUnlisted,
      partly: conditions.proofPartlyListed,
      states: conditions.rows
        .slice(0, 2)
        .map((entry) =>
          entry.batches.flatMap((of) => of.units.map((at) => at.proofState))
        ),
      limitations: packet.batches.map((of) =>
        overviewData({
          repo: "neuve",
          range,
          packet,
          batch: of,
        }).contextualBriefing?.limitations.filter((said) =>
          [LISTING_GAP.detail, PARTIAL_GAP.detail].includes(said)
        )
      ),
      words: /<p[^>]*>(Recorded proof[^<]*)/.exec(
        renderToStaticMarkup(
          createElement(Conditions, {
            conditions: { ...conditions, omitted: 0 },
          })
        )
      )?.[1],
    }
  }
  const thin = ["thin" as const, "thin" as const]
  const failed = "Recorded proof couldn’t be listed"
  const partly = "Recorded proof was listed only in part"
  expect(await read(["partly", false])).toEqual({
    failed: undefined,
    partly: 1,
    states: [[undefined, "missing"], thin],
    limitations: [[PARTIAL_GAP.detail], []],
    words: `${partly} for 1 batch`,
  })
  expect(await read(["partly", "partly"])).toEqual({
    failed: undefined,
    partly: true,
    states: [[undefined, undefined], thin],
    limitations: [[PARTIAL_GAP.detail], [PARTIAL_GAP.detail]],
    words: partly,
  })
  for (const mixed of [
    ["partly", true],
    [true, "partly"],
  ] as const)
    expect(await read(mixed)).toEqual({
      failed: 1,
      partly: 1,
      states: [[undefined, undefined], thin],
      limitations: mixed.map((how) => gapsFor(how).map((gap) => gap.detail)),
      words: `${failed} for 1 batch · ${partly} for 1 batch`,
    })
})

// A digest is frozen with its batch, and may count proof as absent that nobody could look for. Its
// words stay and the reader is told, on the overview and in the home page's own load.
test("a digest written while its run couldn't list all its proof is qualified, its words unchanged", async () => {
  const text = "2 checkpoints across this batch's units: 2 without proof."
  const prior = process.env.NEUVE_REPOSITORY
  try {
    for (const failed of [
      [true, false],
      [false, true],
      ["partly", false],
      [true, "partly"],
    ] as const) {
      const { store, packet } = await twoRuns(failed, text)
      // The request that lists the review on the home page.
      await store.run(
        Log.append([
          envelope(
            "review.requested@1",
            `request:${store.cycleId}`,
            recorder.actor,
            { cycleId: store.cycleId, range },
            {
              runKey: "c".repeat(64),
              generation: 0,
              pipeline: { version: 1, config: {} },
            }
          ),
        ])
      )
      const root = dirname(store.location.directory)
      expect(
        Bun.spawnSync(["git", "init", "--bare", "--quiet", root]).exitCode
      ).toBe(0)
      process.env.NEUVE_REPOSITORY = root
      const home = await homeLoad({ page: 1 })
      if (home.status !== "ready") throw new Error("Expected the review listed")
      const noted = failed.map((at) => at || undefined)
      expect(
        home.data.lists.all.reviews[0]?.batches.map((card) => [
          card.toCheck,
          card.toCheckUnlisted,
        ])
      ).toEqual(noted.map((note) => [text, note]))
      expect(
        packet.batches.map((of) => {
          const said = overviewData({
            repo: "neuve",
            range,
            packet,
            batch: of,
          }).contextualBriefing
          return [said?.toCheck, said?.toCheckUnlisted]
        })
      ).toEqual(noted.map((note) => [[{ kind: "text", text }], note]))
    }
  } finally {
    if (prior === undefined) delete process.env.NEUVE_REPOSITORY
    else process.env.NEUVE_REPOSITORY = prior
  }
})

// The unmatched record may belong to other work on the branch: the reader learns why it did not
// count, and gets no way to its words or bytes.
test("a record matched to no condition gives its ID and why, and opens nothing", async () => {
  const unmatched = mintUlid()
  const { packet, conditionProofs } = await reviewOf([row(1, "met")], [], {
    unmatched,
  })
  const conditions = reviewConditionsOf({ packet, conditionProofs })
  expect(conditions?.unmatched).toEqual([
    { proofId: unmatched, reason: "names-no-condition-in-force" },
  ])
  expect(conditionProofIds(packet)).not.toContain(unmatched)
  expect(JSON.stringify(conditions)).not.toContain("unmatched proof.")
  expect(JSON.stringify(conditions)).not.toContain(sha256Hex("unmatched"))
})

// A met condition approves nothing: a person must still decide its human-required units, and only
// their own decision, never the proof's state, may take one off the count.
test("a condition counts the units waiting on a person until each is decided", async () => {
  const { store, packet, read } = await reviewOf(
    [row(1, "met", { proofState: "proven", proofNote: "They agree." })],
    [row(1, "no-evidence")]
  )
  const waiting = (of: typeof packet) =>
    reviewConditionsOf({ packet: of }, undefined, true)
  const before = waiting(packet)
  if (!before) throw new Error("Expected the review's conditions")
  expect(before.rows[0]).toMatchObject({
    overall: { kind: "partly", met: 1, of: 2 },
    undecided: 2,
  })
  expect(
    renderToStaticMarkup(createElement(Conditions, { conditions: before }))
  ).toContain("Done on 1 of 2 units · 2 units need your decision")
  // The batch as the review published it shows no person's work.
  expect(reviewConditionsOf({ packet })?.rows[0]).not.toHaveProperty(
    "undecided"
  )
  for (const [at, left] of [
    [0, 1],
    [1, undefined],
  ] as const) {
    await store.run(
      HumanCommands.recordDisposition({
        person: { email: "owner@example.com", displayName: "Owner" },
        unitId: packet.batches[at].units[0].unitId,
        verdict: "approve",
      })
    )
    expect(waiting(await read())?.rows[0].undecided).toBe(left)
  }
})

test("a batch's overview keeps the digest rows the review's conditions don't say", async () => {
  const { packets } = await published()
  const briefing = overviewData({
    repo: "neuve",
    range,
    packet: packets.whole,
    batch: packets.whole.batches[1],
  }).contextualBriefing
  expect(briefing?.conditions?.rows).toHaveLength(6)
  expect(briefing?.obligations?.map((entry) => entry.text)).toEqual([
    "Only this batch’s digest says this.",
  ])
})

test("attached proof opens by the packet that names it, judges nothing, and still expires", async () => {
  const { store, packets, held } = await published()
  const { whole, other } = packets
  const attachedTo = async () =>
    reviewConditionsOf({
      packet: whole,
      conditionProofs: await held(whole),
    })?.rows[3].proof?.records
  expect(await attachedTo()).toEqual([
    expect.objectContaining({
      claim: "attached proof.",
      artefact: expect.objectContaining({
        href: `/api/proof/review/${whole.eventId}/${sha256Hex("attached")}`,
      }),
    }),
  ])
  expect((await attachedTo())?.[0]).not.toHaveProperty("current")
  expect((await attachedTo())?.[0]).not.toHaveProperty("rejections")
  // The record a claim fell on names the unit and why, apart from proof only attached.
  const second = reviewConditionsOf({
    packet: whole,
    conditionProofs: await held(whole),
  })?.rows[1]
  if (!second) throw new Error("Expected the second condition")
  const { unitId, title } = second.batches[0].units[0]
  expect(second.proof?.records.map((record) => record.rejections)).toEqual([
    [{ reason: "refuted", unitId, unit: title }],
  ])

  const root = dirname(store.location.directory)
  expect(
    Bun.spawnSync(["git", "init", "--bare", "--quiet", root]).exitCode
  ).toBe(0)
  const prior = process.env.NEUVE_REPOSITORY
  process.env.NEUVE_REPOSITORY = root
  const get = (packetId: string, text: string, site = "same-origin") =>
    conditionArtefact(
      new Request("http://localhost", { headers: { "Sec-Fetch-Site": site } }),
      { packetId, hash: sha256Hex(text) }
    )
  try {
    const served = await get(whole.eventId, "attached")
    expect(served.status).toBe(200)
    expect(await served.text()).toBe("attached")
    expect(served.headers.get("cache-control")).toBe("private, no-store")
    expect((await get(whole.eventId, "rejected")).status).toBe(200)
    expect((await get(whole.eventId, "unknown")).status).toBe(404)
    expect((await get(other.eventId, "attached")).status).toBe(404)
    expect((await get(whole.eventId, "attached", "cross-site")).status).toBe(
      403
    )

    await store.run(atTime(Date.now() + 31 * DAY)(Retention.prune))
    // The proof a published claim rested on is kept; attached alone is not.
    expect((await get(whole.eventId, "rejected")).status).toBe(200)
    expect((await get(whole.eventId, "attached")).status).toBe(410)
    expect((await attachedTo())?.[0].artefact).toBeNull()
  } finally {
    if (prior === undefined) delete process.env.NEUVE_REPOSITORY
    else process.env.NEUVE_REPOSITORY = prior
  }
})
