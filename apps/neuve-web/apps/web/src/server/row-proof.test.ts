// Why: a Guided row can be met only with recorded proof. The harness's readings mark a
// row whose file has no proof record (`proofState: "missing"`) and write the agent's reading of
// the changed code against it, on Records' loose row. The projection is the one place that carries
// them to the desk, and the desk derives neither: if the mark is lost, every such row reads as an
// unexplained "No evidence"; if the reading keeps its local IDs, or its cites are merged into
// `evidence` or left unresolved, the reader sees bare IDs or pins the agent didn't cite. These pin
// the boundary: both fields pass, the text without local IDs, the cites resolved as `evidence` is
// and kept apart from it; an older row, or a field the desk doesn't know, gives nothing; and the
// overview says Missing for a unit exactly where that unit's row for the item is Missing. A row
// written by the checkpoints' rule brings Records' reason with its state: without it Conflicting or
// Thin would read as a plain "No evidence", and an older rule's Proven or Thin must never be shown
// as this one's. Proof that couldn't be listed is not Missing, on a row, a checkpoint or its count.
import { describe, expect, test } from "bun:test"

import { LANE_FACTS } from "./lane-facts"
import type { LaneFacts } from "./lane-facts"
import { deskData, digestObligationsOf, overviewData } from "./projection"
import type { HumanWork, PacketContext, Sources } from "./projection"

const HEAD = "a".repeat(40)
const BASE = "b".repeat(40)
const PATH = "apps/neuve-host/src/projects.ts"

type DeskUnit = PacketContext["batch"]["units"][number]

const hunk = (id: string, startLine: number, endLine: number) => ({
  id,
  stops: ["guided"],
  resolution: {
    kind: "hunk",
    path: PATH,
    ranges: [{ side: "new", startLine, endLine }],
  },
  unresolved: undefined,
  detail: undefined,
})

const ROW = {
  row: "D1",
  text: "Low-risk reads use the shared-work helper (S13.1).",
  basis: "scope",
  required: true,
  status: "no-evidence",
  does: "No test run or other proof is recorded for this condition, so it can't be shown met.",
  evidence: ["h1a2b3c4d"],
}

const unit = (id: string, rows: ReadonlyArray<Record<string, unknown>>) =>
  ({
    local: `u.${id}`,
    unitId: id,
    recorded: {
      kind: "unit.recorded@3",
      payload: { title: `${id}.ts: a unit`, ownedRanges: [] },
      attribution: {},
    },
    assessment: undefined,
    checkpoints: [],
    proofCurrency: {},
    content: {
      facts: { text: `${id}.ts: 2 lines added.`, cites: [] },
      guided: { basis: "scope", rows },
    },
    sections: [],
    references: [],
    referenceDetails: {},
    comments: [],
    disposition: undefined,
    judgement: {
      unitId: id,
      cycleId: "cycle-1",
      lane: "human-required",
      assessmentEventId: `${id}-a`,
      assessed: true,
      needs: "nothing",
      closed: false,
      closing: [],
      context: [],
      standing: null,
    },
    citations: {
      cited: [hunk("h1a2b3c4d", 3, 4), hunk("h5e6f7a8b", 9, 9)],
      resolved: 2,
      unresolved: 0,
    },
  }) as unknown as DeskUnit

const RUN = "run-1"
const contextOf = (units: ReadonlyArray<DeskUnit>) => {
  const batch = {
    publishedBy: { runId: RUN, ordinal: 1 },
    local: "b.1",
    batchId: "batch-1",
    recorded: { payload: { title: "Share low-risk reads" } },
    digest: undefined,
    digestCitations: { cited: [], resolved: 0, unresolved: 0 },
    units,
    gaps: [],
  }
  return {
    repo: "neuve",
    range: { baseRef: "refs/heads/main", baseOid: BASE, headOid: HEAD },
    packet: {
      kind: "packet.published@2",
      batches: [batch],
      gaps: [],
      undecoded: [],
    },
    batch,
    newest: true,
  } as unknown as PacketContext
}

const sources: Sources = { mergeBase: BASE, head: HEAD, files: {}, blobs: {} }
const human: HumanWork = {
  viewer: undefined,
  people: {},
  dispositions: [],
  comments: [],
  sequence: 0,
}
const facts: LaneFacts = {
  ...LANE_FACTS,
  noAgentDecision: () => false,
  undecidedSections: () => new Set(),
  excluded: () => undefined,
  pendingBatches: () => 0,
}

const withGaps = (
  context: PacketContext,
  gaps: ReadonlyArray<string>,
  runId = RUN
): PacketContext => ({
  ...context,
  packet: {
    ...context.packet,
    gaps: gaps.map((kind) => ({
      id: kind,
      attribution: { runId },
      payload: { kind, detail: "A gap of the whole review." },
    })),
  } as unknown as PacketContext["packet"],
})

const checkOf = (
  rows: ReadonlyArray<Record<string, unknown>>,
  gaps: ReadonlyArray<string> = [],
  runId?: string
) => {
  const of = unit("probe", rows)
  return deskData(
    withGaps(contextOf([of]), gaps, runId),
    of,
    "human-required",
    sources,
    human,
    facts
  ).delivery?.check
}

const criteriaOf = (rows: ReadonlyArray<Record<string, unknown>>) =>
  checkOf(rows)?.criteria ?? []

/** Each pin's target; `toEqual` would let an extra pin with none pass unseen. */
const targets = (pins: ReadonlyArray<{ target?: string }> | undefined) =>
  pins?.map((pin) => pin.target ?? "no target")

describe("a Guided row's proof state and reading", () => {
  test("both reach the desk: the text without local IDs, the cites resolved apart from evidence", () => {
    const [criterion] = criteriaOf([
      {
        ...ROW,
        proofState: "missing",
        reading: {
          text: "Cold probes now run inside SharedWork (h5e6f7a8b, S13.1); the cache keeps only committed checkouts.",
          // One the row's evidence also cites, one of its own, and one that resolves to nothing.
          cites: ["h5e6f7a8b", "h1a2b3c4d", "hdeadbeef0"],
        },
      },
    ])
    expect(criterion.status).toBe("no-evidence")
    expect(criterion.proofState).toBe("missing")
    expect(criterion.reading?.text).toBe(
      "Cold probes now run inside SharedWork; the cache keeps only committed checkouts."
    )
    // Resolved as evidence is: the reading's own order, an unresolved ID dropped.
    expect(targets(criterion.reading?.cites)).toEqual(["line 9", "lines 3–4"])
    expect(criterion.reading?.cites[0]).toMatchObject({
      kind: "source",
      label: "Source",
      markerKey: "hunk:h5e6f7a8b",
    })
    expect(targets(criterion.evidence)).toEqual(["lines 3–4"])
  })

  test("an older row gives neither; nor does a proof state the desk doesn't know, or a reading with no words", () => {
    const [older, unknown, empty] = criteriaOf([
      ROW,
      { ...ROW, row: "D2", proofState: "thin", reading: "Reads well." },
      {
        ...ROW,
        row: "D3",
        reading: { text: " (h1a2b3c4d) ", cites: ["h1a2b3c4d"] },
      },
    ])
    for (const criterion of [older, unknown, empty]) {
      expect(criterion).not.toHaveProperty("proofState")
      expect(criterion).not.toHaveProperty("reading")
      expect(targets(criterion.evidence)).toEqual(["lines 3–4"])
    }
  })

  test("a state short of Proven passes with Records' reason; Proven and an older rule's don't", () => {
    const states = [
      ["conflicting", "Its records disagree."],
      ["out-of-date", "Out of date: the files changed."],
      ["thin", "No current test run is recorded."],
      ["proven", "Its kinds of proof agree."],
      ["thin", undefined],
      ["proven", undefined],
    ] as const
    expect(
      criteriaOf(
        states.map(([proofState, proofNote], at) => ({
          ...ROW,
          row: `D${at}`,
          proofState,
          ...(proofNote ? { proofNote } : {}),
        }))
      ).map((criterion) => [criterion.proofState, criterion.proofNote])
    ).toEqual([
      ["conflicting", "Its records disagree."],
      ["out-of-date", "Out of date: the files changed."],
      ["thin", "No current test run is recorded."],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
    ])
  })

  test("a claim whose proof wasn't given in full is uninspected, never rejected", () => {
    const row = (reason: string, statuses: ReadonlyArray<string>) => ({
      ...ROW,
      rejections: [{ claimId: "claim", reason, proofIds: ["p0", "p1"] }],
      inspections: statuses.map((status, at) => ({
        proofId: `p${at}`,
        status,
      })),
    })
    expect(
      criteriaOf([
        row("unconfirmed", ["inspected", "unsupported"]),
        row("unconfirmed", ["inspected", "truncated"]),
        row("unconfirmed", ["inspected", "inspected"]),
        row("unconfirmed", []),
        // What the check decided stands, whatever it was given.
        row("refuted", ["inspected", "pruned"]),
        row("not-reached", []),
      ]).map((criterion) => criterion.rejections)
    ).toEqual([
      ["uninspected"],
      ["uninspected"],
      ["unconfirmed"],
      ["unconfirmed"],
      ["refuted"],
      ["not-reached"],
    ])
  })

  test("a review whose proof couldn't be listed says so and calls no row Missing", () => {
    const rows = [{ ...ROW, proofState: "missing" }]
    const failed = checkOf(rows, ["proof-listing-failed"])
    expect(failed?.proofUnlisted).toBe(true)
    expect(failed?.criteria[0]).not.toHaveProperty("proofState")
    const other = checkOf(rows, ["another-gap"])
    expect(other).not.toHaveProperty("proofUnlisted")
    expect(other?.criteria[0].proofState).toBe("missing")
    const elsewhere = checkOf(rows, ["proof-listing-failed"], "run-2")
    expect(elsewhere).not.toHaveProperty("proofUnlisted")
    expect(elsewhere?.criteria[0].proofState).toBe("missing")
  })

  test("a checkpoint whose proof couldn't be listed is never Missing or unmet, at the margin, Guided or the count", () => {
    const checkpoint = (number: number, proof: string, note: string) => ({
      number,
      requirement: `Requirement ${number}`,
      proof,
      note,
      kinds: [],
      records: [],
      anchors: [{ path: PATH, side: "new", startLine: 3, endLine: 4 }],
      sources: [],
      cites: [],
    })
    const read = (gaps: ReadonlyArray<string>, runId?: string) => {
      const of = {
        ...unit("probe", [ROW]),
        checkpoints: [
          checkpoint(1, "missing", "Nothing names what proves it."),
          checkpoint(2, "conflicting", "Its records disagree."),
        ],
      } as unknown as DeskUnit
      const context = withGaps(contextOf([of]), gaps, runId)
      const desk = deskData(
        context,
        of,
        "human-required",
        sources,
        human,
        facts
      )
      const shown = ({ proof, note }: { proof: string; note: string }) => [
        proof,
        note,
      ]
      return {
        margin: Object.values(desk.markers).flatMap((marker) =>
          marker.checkpoint ? [shown(marker.checkpoint)] : []
        ),
        guided: desk.delivery?.check?.checkpoints?.map((entry) => [
          ...shown(entry),
          entry.unmet,
        ]),
        count: overviewData(context, undefined, facts).checkpoints?.probe,
      }
    }
    const unlisted = ["unlisted", "Recorded proof couldn’t be listed."]
    const missing = ["missing", "Nothing names what proves it."]
    const conflicting = ["conflicting", "Its records disagree."]
    expect(read(["proof-listing-failed"])).toStrictEqual({
      margin: [unlisted, conflicting],
      guided: [
        [...unlisted, false],
        [...conflicting, true],
      ],
      count: { total: 2, unmet: 1, unlisted: 1 },
    })
    const listed = {
      margin: [missing, conflicting],
      guided: [
        [...missing, true],
        [...conflicting, true],
      ],
      count: { total: 2, unmet: 2 },
    }
    expect(read([])).toStrictEqual(listed)
    // Another run's failed listing says nothing of this batch's proof.
    expect(read(["proof-listing-failed"], "run-2")).toStrictEqual(listed)
  })

  // A partial list neither shows a record is absent nor that listing failed, and what its records
  // do show must survive: hiding a rejection or a conflict would be a worse loss than the gap.
  test("proof listed only in part leaves nothing Missing and keeps what its records show", () => {
    const partly = "Recorded proof was listed only in part."
    const thin = "The listed proof lacks logs."
    const rows = [
      { ...ROW, proofState: "missing" },
      { ...ROW, row: "D2", proofState: "conflicting", proofNote: "Split." },
      {
        ...ROW,
        row: "D3",
        rejections: [{ claimId: "claim", reason: "refuted", proofIds: ["p0"] }],
      },
    ]
    const checkpoint = (number: number, proof: string, note: string) => ({
      number,
      requirement: `Requirement ${number}`,
      proof,
      note,
      kinds: [],
      records: [],
      anchors: [{ path: PATH, side: "new", startLine: 3, endLine: 4 }],
      sources: [],
      cites: [],
    })
    const read = (gaps: ReadonlyArray<string>, runId?: string) => {
      const of = {
        ...unit("probe", rows),
        checkpoints: [
          checkpoint(1, "missing", "Nothing names what proves it."),
          checkpoint(2, "conflicting", "Its records disagree."),
          checkpoint(3, "thin", thin),
        ],
      } as unknown as DeskUnit
      const context = withGaps(contextOf([of]), gaps, runId)
      const desk = deskData(
        context,
        of,
        "human-required",
        sources,
        human,
        facts
      )
      const check = desk.delivery?.check
      return {
        unlisted: check?.proofUnlisted,
        rows: check?.criteria.map((row) => [row.proofState, row.rejections]),
        margin: Object.values(desk.markers).flatMap(({ checkpoint: held }) =>
          held ? [[held.proof, held.note]] : []
        ),
        guided: check?.checkpoints?.map((entry) => [
          entry.proof,
          entry.note,
          entry.unmet,
        ]),
        count: overviewData(context, undefined, facts).checkpoints?.probe,
      }
    }
    const kept = [
      ["conflicting" as const, undefined],
      [undefined, ["refuted" as const]],
    ]
    const conflicting = ["conflicting", "Its records disagree."]
    expect(read(["proof-listing-truncated"])).toEqual({
      unlisted: "partly",
      rows: [[undefined, undefined], ...kept],
      margin: [["unlisted", partly], conflicting, ["thin", thin]],
      guided: [
        ["unlisted", partly, false],
        [...conflicting, true],
        ["thin", thin, false],
      ],
      count: { total: 3, unmet: 1, unlisted: 1 },
    })
    // Another run's partial listing says nothing of this batch's proof.
    const elsewhere = read(["proof-listing-truncated"], "run-2")
    expect(elsewhere).toEqual(read([]))
    expect(elsewhere.rows).toEqual([["missing", undefined], ...kept])
  })

  test("the overview says Missing for a unit where its row for the item is Missing", () => {
    const missing = unit("a", [{ ...ROW, proofState: "missing" }])
    const proven = unit("b", [ROW])
    const obligations = digestObligationsOf({
      units: [missing, proven],
      digest: {
        digest: "",
        obligations: [
          {
            row: "D1",
            text: "Low-risk reads use the shared-work helper",
            basis: "scope",
            overall: "no-evidence",
            units: [
              { unit: "u.a", status: "no-evidence", required: true },
              { unit: "u.b", status: "no-evidence", required: true },
            ],
          },
          {
            // Another item: unit a's Missing row is D1, not this one.
            row: "D2",
            text: "One run per key",
            basis: "scope",
            overall: "no-evidence",
            units: [{ unit: "u.a", status: "no-evidence", required: true }],
          },
        ],
      },
    })
    // Strict: a `proofState: undefined` on the units without Missing would pass `toEqual`.
    expect(obligations.map((obligation) => obligation.units)).toStrictEqual([
      [
        {
          unitId: "a",
          title: "a.ts: a unit",
          status: "no-evidence",
          proofState: "missing",
        },
        { unitId: "b", title: "b.ts: a unit", status: "no-evidence" },
      ],
      [{ unitId: "a", title: "a.ts: a unit", status: "no-evidence" }],
    ])
  })
})
