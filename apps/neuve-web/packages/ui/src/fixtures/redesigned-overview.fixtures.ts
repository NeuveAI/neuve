/**
 * The batch overview on a redesigned review: the briefing's digest with unit
 * links, code's verification and each ticket item across units, code's digest
 * for the generated batch, and code's digest as the fallback when the
 * briefing's fails. Shaped as the BFF projects them. Controlled UI data.
 */
import {
  agentRegistryFixture,
  batchCounts,
} from "@workspace/ui/fixtures/review-batch.fixtures"
import {
  LANES_REVISION,
  R1,
} from "@workspace/ui/fixtures/lanes-scenario.fixtures"
import {
  REDESIGNED_BATCH_TITLE,
  REDESIGNED_BATCH_UNITS,
  REDESIGNED_UNITS,
} from "@workspace/ui/fixtures/redesigned-desk.fixtures"
import type {
  BatchOverviewData,
  BatchUnit,
  BriefingSegment,
  CheckpointRecord,
  DigestObligation,
  JudgmentUnit,
  OverviewUnit,
  ReviewConditions,
  ReviewLane,
} from "@workspace/ui/neuve/types"

const { CHECKOUT, LOCATE, PROBE, PACKAGE, PROJECTS_TEST, RECORDS_TEST } =
  REDESIGNED_UNITS

/** The overview's lane names and lines. */
const LANES: Record<ReviewLane, { name: string; line: string }> = {
  "human-required": {
    name: "Human-required",
    line: "Only you can decide these.",
  },
  "human-suggested": {
    name: "Human-suggested",
    line: "Agent approved. Applies unless you step in.",
  },
  "agentic-review": {
    name: "Agentic review",
    line: "2 approved · 0 sent back to the implementer.",
  },
  "static-automation": {
    name: "Static automation",
    line: "Generated code. All passed.",
  },
}

const agentReview = {
  actor: { kind: "agent" as const, agent: R1 },
  verdict: "approved" as const,
}

const NO_AGENT_DECISION = new Set<string>([CHECKOUT.id, LOCATE.id])

/** A unit as the overview lists it: an agent's review outside human-required work. */
const listed = (unit: BatchUnit & { lane: ReviewLane }): OverviewUnit => ({
  id: unit.id,
  title: unit.title,
  lane: unit.lane,
  ...(NO_AGENT_DECISION.has(unit.id) ? { noAgentDecision: true as const } : {}),
  ...(unit.lane === "human-required" ? {} : { review: agentReview }),
})

const judged = (unit: BatchUnit): JudgmentUnit => ({
  id: unit.id,
  title: unit.title,
  ...(NO_AGENT_DECISION.has(unit.id) ? { noAgentDecision: true as const } : {}),
  files: 1,
  hunks: 1,
  markers: 0,
})

/** "Share low-risk reads", its units as the overview has them. */
function lowRiskReads(
  contextualBriefing: BatchOverviewData["contextualBriefing"],
  briefing: string
): BatchOverviewData {
  const units = REDESIGNED_BATCH_UNITS
  return {
    repo: "neuve",
    title: REDESIGNED_BATCH_TITLE,
    ticket: "",
    branch: "main~6..main",
    revision: LANES_REVISION,
    briefing,
    contextualBriefing,
    ...batchCounts(units, LANES),
    units: units.flatMap((unit) =>
      unit.lane ? [listed({ ...unit, lane: unit.lane })] : []
    ),
    judgment: units
      .filter((unit) => unit.lane === "human-required")
      .map(judged),
    agents: agentRegistryFixture,
  }
}

const unitPhrase = (text: string, unit: { id: string }): BriefingSegment => ({
  kind: "phrase",
  text,
  target: { kind: "unit", unitId: unit.id },
})

/** The model's digest: what changed, its phrases linking to the units. */
const MODEL_DIGEST: Array<BriefingSegment> = [
  { kind: "text", text: "Cold reads now share one run per key. " },
  unitPhrase("Checkouts of one folder", CHECKOUT),
  {
    kind: "text",
    text: " share one Git probe and cache only a probe that found a head, and ",
  },
  unitPhrase("locating a folder's store", LOCATE),
  {
    kind: "text",
    text: " shares one discovery and no longer caches a failed one. The tests run two cold callers together and count the probes.",
  },
]

/** Code's verification, from the batch's checkpoint proof states (11.16). */
const CODE_VERIFICATION =
  "Of 5 checkpoints, 1 has thin proof and 4 have none: nothing names what proves that workspace dependencies resolve in every affected build."

/**
 * Each ticket item across the batch's units, as code writes it (10.87). A
 * unit of a file with more than one unit keeps its lane words for screen
 * readers, as the projection gives them: the digest names no lane.
 */
export const MODEL_DIGEST_OBLIGATIONS: Array<DigestObligation> = [
  {
    text: "Concurrent cold checkouts of one folder run one Git probe",
    basis: "done-when",
    overall: { kind: "partly", met: 2, of: 3 },
    units: [
      {
        unitId: CHECKOUT.id,
        title: CHECKOUT.title,
        laneWords: "human required",
        status: "met",
      },
      {
        unitId: PROBE.id,
        title: PROBE.title,
        laneWords: "human required",
        status: "no-evidence",
      },
      { unitId: PACKAGE.id, title: PACKAGE.title, status: "not-required" },
      { unitId: PROJECTS_TEST.id, title: PROJECTS_TEST.title, status: "met" },
    ],
  },
  {
    text: "A failed discovery is not cached; the next caller retries",
    basis: "done-when",
    overall: { kind: "not-met" },
    units: [
      {
        unitId: LOCATE.id,
        title: LOCATE.title,
        laneWords: "human required",
        status: "no-evidence",
      },
      {
        unitId: PROBE.id,
        title: PROBE.title,
        laneWords: "human required",
        status: "not-met",
      },
      { unitId: RECORDS_TEST.id, title: RECORDS_TEST.title, status: "met" },
    ],
  },
]

/**
 * The briefing step's digest of "Share low-risk reads": the model's words
 * linking to its units, code's verification under "What to check", each
 * ticket item across units, and the model's one uncertainty.
 */
export const modelDigestOverviewFixture = lowRiskReads(
  {
    segments: MODEL_DIGEST,
    toCheck: [{ kind: "text", text: CODE_VERIFICATION }],
    obligations: MODEL_DIGEST_OBLIGATIONS,
    markers: {},
    limitations: [
      "Whether StoreNotFound reaches callers that expect a path isn't shown by this batch.",
    ],
  },
  "Cold reads now share one run per key."
)

/**
 * The same digest where the units with no evidence have no proof recorded
 * for their file: each says Missing after its link, as its unit page's row
 * does. The overall status stays the digest's.
 */
export const MISSING_PROOF_OBLIGATIONS: Array<DigestObligation> =
  MODEL_DIGEST_OBLIGATIONS.map((obligation) => ({
    ...obligation,
    units: obligation.units.map((unit) =>
      unit.status === "no-evidence"
        ? { ...unit, proofState: "missing" as const }
        : unit
    ),
  }))

export const missingProofOverviewFixture = lowRiskReads(
  {
    segments: MODEL_DIGEST,
    toCheck: [{ kind: "text", text: CODE_VERIFICATION }],
    obligations: MISSING_PROOF_OBLIGATIONS,
    markers: {},
    limitations: [
      "Whether StoreNotFound reaches callers that expect a path isn't shown by this batch.",
    ],
  },
  "Cold reads now share one run per key."
)

/** The batch on screen, among the review's two published ones. */
const SHOWN_BATCH = "01M7C5G7NR000D79S1ZJCY4XA0"

const ATTACHED_PROOF: Array<CheckpointRecord> = [
  {
    kind: "log",
    claim: "Two callers asked for one folder and the log holds one probe.",
    recordedBy: "Codex",
    recordedAt: "2026-10-19T10:00:00.000Z",
    revision: LANES_REVISION,
    dirty: false,
    // Its bytes are pruned: the sheet says so, with no address to load.
    artefact: null,
  },
]

/**
 * A review's conditions over two batches: one failed here and met
 * elsewhere, one whose proof a claim check rejected, and one for each
 * reason a condition has no status, the first with proof attached and the
 * unknown one with a unit that was read.
 */
export const REVIEW_CONDITIONS: ReviewConditions = {
  inferred: false,
  omitted: 2,
  pending: 1,
  unread: 1,
  rows: [
    {
      id: "failed",
      text: "Concurrent cold checkouts of one folder run one Git probe",
      overall: { kind: "not-met" },
      undecided: 2,
      batches: [
        {
          id: SHOWN_BATCH,
          title: REDESIGNED_BATCH_TITLE,
          overall: { kind: "not-met" },
          units: [
            { unitId: CHECKOUT.id, title: CHECKOUT.title, status: "met" },
            { unitId: PROBE.id, title: PROBE.title, status: "not-met" },
          ],
        },
        {
          id: "01M7C5G7NR000D79S1ZJCY4XA1",
          title: "Reader tests",
          overall: { kind: "met" },
          units: [
            {
              unitId: RECORDS_TEST.id,
              title: RECORDS_TEST.title,
              status: "met",
            },
          ],
        },
      ],
    },
    {
      id: "unverified",
      text: "A failed discovery is not cached; the next caller retries",
      overall: { kind: "no-evidence" },
      batches: [
        {
          id: SHOWN_BATCH,
          title: REDESIGNED_BATCH_TITLE,
          overall: { kind: "no-evidence" },
          units: [
            {
              unitId: LOCATE.id,
              title: LOCATE.title,
              status: "no-evidence",
              rejections: ["refuted", "not-reached"],
            },
            {
              unitId: PROBE.id,
              title: PROBE.title,
              status: "no-evidence",
              proofState: "missing",
            },
          ],
        },
      ],
      proof: {
        markerKey: "condition:unverified",
        records: ATTACHED_PROOF.map((record) => ({
          ...record,
          claim: "The second caller probes again after a failure.",
          rejections: [
            { reason: "refuted", unitId: LOCATE.id, unit: LOCATE.title },
          ],
        })),
      },
    },
    {
      id: "no-unit",
      text: "Callers of one folder share its pending work",
      notChecked: "no-unit",
      batches: [],
      proof: { markerKey: "condition:no-unit", records: ATTACHED_PROOF },
    },
    {
      id: "left-out",
      text: "The cache holds at most one entry a folder",
      notChecked: "left-out",
      batches: [],
    },
    {
      id: "pending",
      text: "The guide names the retry rule",
      notChecked: "pending",
      batches: [],
    },
    {
      id: "past-the-limit",
      text: "Cold reads finish within the page’s budget",
      notChecked: "past-the-limit",
      batches: [],
    },
    {
      id: "unavailable",
      text: "A caller that gives up leaves the shared work running",
      notChecked: "unavailable",
      batches: [
        {
          id: SHOWN_BATCH,
          title: REDESIGNED_BATCH_TITLE,
          units: [
            { unitId: CHECKOUT.id, title: CHECKOUT.title, status: "met" },
          ],
        },
      ],
    },
  ],
}

export const reviewConditionsOverviewFixture: BatchOverviewData = {
  ...lowRiskReads(
    {
      segments: MODEL_DIGEST,
      toCheck: [{ kind: "text", text: CODE_VERIFICATION }],
      conditions: REVIEW_CONDITIONS,
      markers: {},
      limitations: [],
    },
    "Cold reads now share one run per key."
  ),
  batches: {
    current: SHOWN_BATCH,
    pending: 1,
    all: [
      {
        id: SHOWN_BATCH,
        title: REDESIGNED_BATCH_TITLE,
        unitCount: 7,
        needYou: 3,
      },
      {
        id: "01M7C5G7NR000D79S1ZJCY4XA1",
        title: "Reader tests",
        unitCount: 1,
        needYou: 0,
      },
    ],
  },
}

/** Two records behind one claim: the check read the log, and can't read a screenshot. */
const PARTLY_INSPECTED: Array<CheckpointRecord> = ATTACHED_PROOF.flatMap(
  (record) => [
    {
      ...record,
      claim: "The log holds one retry after a failed discovery.",
      inspections: [
        {
          status: "inspected" as const,
          unitId: LOCATE.id,
          unit: LOCATE.title,
        },
      ],
    },
    {
      ...record,
      kind: "screenshot" as const,
      claim: "The folder opens on the second try.",
      inspections: [
        {
          status: "unsupported" as const,
          unitId: LOCATE.id,
          unit: LOCATE.title,
        },
      ],
    },
  ]
)

/**
 * Conditions whose proof falls short in different ways: records that
 * disagree, no test run beside a unit that met it, and a claim whose proof
 * the check wasn't given in full; and records no condition matched.
 */
export const PROOF_SHORTFALLS: ReviewConditions = {
  inferred: false,
  omitted: 0,
  pending: 0,
  unread: 0,
  unmatched: [
    {
      proofId: "01M7C5G7NR000D79S1ZJCY4XB0",
      reason: "names-no-condition-in-force",
    },
    { proofId: "01M7C5G7NR000D79S1ZJCY4XB1", reason: "wording-differs" },
  ],
  rows: [
    {
      id: "conflicting",
      text: "Concurrent cold checkouts of one folder run one Git probe",
      overall: { kind: "no-evidence" },
      undecided: 1,
      batches: [
        {
          id: SHOWN_BATCH,
          title: REDESIGNED_BATCH_TITLE,
          overall: { kind: "no-evidence" },
          units: [
            {
              unitId: CHECKOUT.id,
              title: CHECKOUT.title,
              status: "no-evidence",
              proofState: "conflicting",
              proofNote: "Its records disagree: a test run and logs.",
            },
          ],
        },
      ],
    },
    {
      id: "mixed",
      text: "An empty folder is probed again",
      overall: { kind: "partly", met: 1, of: 2 },
      undecided: 2,
      batches: [
        {
          id: SHOWN_BATCH,
          title: REDESIGNED_BATCH_TITLE,
          overall: { kind: "partly", met: 1, of: 2 },
          units: [
            { unitId: CHECKOUT.id, title: CHECKOUT.title, status: "met" },
            {
              unitId: PROBE.id,
              title: PROBE.title,
              status: "no-evidence",
              proofState: "thin",
              proofNote:
                "No current test run is recorded, and a test can check it.",
            },
          ],
        },
      ],
    },
    {
      id: "uninspected",
      text: "A failed discovery is not cached; the next caller retries",
      overall: { kind: "no-evidence" },
      undecided: 1,
      batches: [
        {
          id: SHOWN_BATCH,
          title: REDESIGNED_BATCH_TITLE,
          overall: { kind: "no-evidence" },
          units: [
            {
              unitId: LOCATE.id,
              title: LOCATE.title,
              status: "no-evidence",
              rejections: ["uninspected"],
            },
          ],
        },
      ],
      proof: { markerKey: "condition:uninspected", records: PARTLY_INSPECTED },
    },
  ],
}

export const proofShortfallsOverviewFixture: BatchOverviewData = {
  ...reviewConditionsOverviewFixture,
  contextualBriefing: {
    ...reviewConditionsOverviewFixture.contextualBriefing!,
    conditions: PROOF_SHORTFALLS,
  },
}

/**
 * Records couldn't list the proof: the unit has no evidence, and nothing is
 * Missing.
 */
export const proofUnlistedOverviewFixture: BatchOverviewData = {
  ...reviewConditionsOverviewFixture,
  checkpoints: { [PROBE.id]: { total: 2, unmet: 0, unlisted: 2 } },
  contextualBriefing: {
    ...reviewConditionsOverviewFixture.contextualBriefing!,
    toCheck: [
      {
        kind: "text",
        text: "2 checkpoints across this batch's units: 2 without proof.",
      },
    ],
    toCheckUnlisted: true,
    conditions: {
      inferred: false,
      omitted: 0,
      pending: 0,
      unread: 0,
      proofUnlisted: true,
      rows: [
        {
          id: "unlisted",
          text: "An empty folder is probed again",
          overall: { kind: "no-evidence" },
          undecided: 1,
          batches: [
            {
              id: SHOWN_BATCH,
              title: REDESIGNED_BATCH_TITLE,
              overall: { kind: "no-evidence" },
              units: [
                { unitId: PROBE.id, title: PROBE.title, status: "no-evidence" },
              ],
            },
          ],
        },
      ],
    },
  },
}

/** Code's verification over a partial listing. */
export const PARTLY_LISTED_VERIFICATION =
  "2 checkpoints across this batch's units: 2 unknown because the proof listing was truncated."

/**
 * A review of two runs: Records listed only a part of the proof for this
 * batch's, and couldn't list the other's.
 */
export const proofPartlyListedOverviewFixture: BatchOverviewData = {
  ...proofUnlistedOverviewFixture,
  contextualBriefing: {
    ...proofUnlistedOverviewFixture.contextualBriefing!,
    toCheck: [{ kind: "text", text: PARTLY_LISTED_VERIFICATION }],
    toCheckUnlisted: "partly",
    conditions: {
      ...proofUnlistedOverviewFixture.contextualBriefing!.conditions!,
      proofUnlisted: 1,
      proofPartlyListed: 1,
    },
  },
}

/** The same conditions where no scope states them: the review inferred the list. */
export const inferredConditionsOverviewFixture: BatchOverviewData = {
  ...reviewConditionsOverviewFixture,
  contextualBriefing: {
    ...reviewConditionsOverviewFixture.contextualBriefing!,
    conditions: { ...REVIEW_CONDITIONS, inferred: true },
  },
}

/** Unit phrases long enough to wrap in a narrow digest. */
export const WRAPPING_DIGEST_LINKS = [
  "no longer repeat a probe that failed or found no head for the same folder",
  "keeps the pending work for one folder that every waiting caller shares",
]

/**
 * The model's digest with unit links that wrap onto a second line: each
 * line of a link is underlined up to its last word, never past it.
 */
export const wrappingLinksOverviewFixture = lowRiskReads(
  {
    segments: [
      {
        kind: "text",
        text: "Cold reads now share one run per key. Checkouts ",
      },
      unitPhrase(WRAPPING_DIGEST_LINKS[0]!, CHECKOUT),
      { kind: "text", text: ", and locating a store " },
      unitPhrase(WRAPPING_DIGEST_LINKS[1]!, LOCATE),
      { kind: "text", text: " until it settles." },
    ],
    markers: {},
    limitations: [],
  },
  "Cold reads now share one run per key."
)

/** Code's line under a digest it put together itself. */
export const CODE_DIGEST_LIMITATION =
  "This briefing was put together by code from each unit's facts."

/** What Records says when the briefing's digest failed; the readers lane writes the words. */
export const DIGEST_GAP_NOTE =
  "The batch digest couldn't be written in this run, so code's is shown."

const CODE_DIGEST_TEXT =
  '7 units in 5 files for "Share low-risk reads". checkout in projects.ts: 11 lines added and 6 removed. locate in records.server.ts: 20 lines added and 7 removed. "cold checkouts share Git probes, cache commits, and recheck empty folders" in projects-shared.test.ts: 53 lines added.'

/**
 * A digest gap: the briefing's digest of "Share low-risk reads" failed, so
 * the overview shows code's digest with its limitation and the gap's line.
 */
export const digestGapOverviewFixture = lowRiskReads(
  {
    segments: [{ kind: "text", text: CODE_DIGEST_TEXT }],
    markers: {},
    limitations: [CODE_DIGEST_LIMITATION, DIGEST_GAP_NOTE],
  },
  CODE_DIGEST_TEXT
)

const LOCKFILE = {
  id: "01M7C5G7NR000D79S1ZJCY4X9Z",
  title: "bun.lock: lines 95, 155 and 256",
}

const GENERATED_DIGEST =
  '1 unit in 1 file for "Lockfiles and generated files". bun.lock at line 95: 1 line added. bun.lock at line 155: 1 line added. bun.lock at line 256: 1 line added.'

/**
 * The generated batch: no model call, so code's digest and its limitation.
 * Its one unit is a lockfile no agent read.
 */
export const generatedDigestOverviewFixture: BatchOverviewData = (() => {
  const unit: BatchUnit = { ...LOCKFILE, lane: "static-automation" }
  return {
    repo: "neuve",
    title: "Lockfiles and generated files",
    ticket: "",
    branch: "main~6..main",
    revision: LANES_REVISION,
    briefing: GENERATED_DIGEST,
    contextualBriefing: {
      segments: [{ kind: "text", text: GENERATED_DIGEST }],
      markers: {},
      limitations: [CODE_DIGEST_LIMITATION],
    },
    ...batchCounts([unit], LANES),
    notRead: 1,
    units: [{ ...unit, excluded: { reason: "lockfile" } }],
    judgment: [],
    agents: agentRegistryFixture,
  }
})()
