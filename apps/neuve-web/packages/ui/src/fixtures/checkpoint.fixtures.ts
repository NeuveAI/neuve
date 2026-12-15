import { realPacketDeskFixtures } from "@workspace/ui/fixtures/real-packet.fixtures"
import { scopeDeliveryDeskFixture } from "@workspace/ui/fixtures/review-batch.fixtures"
import screenshotUrl from "@workspace/ui/fixtures/proof/batch-overview.png"
import videoUrl from "@workspace/ui/fixtures/proof/batch-overview.webm"
import type {
  Checkpoint,
  CheckpointProof,
  CheckpointRecord,
  ContextualMarker,
  DiffSide,
  LineRange,
  ReviewDeskData,
} from "@workspace/ui/neuve/types"

/**
 * Checkpoints (10.110) on units of the real packet, as the projection
 * carries Records' checkpoints: one marker per line a checkpoint marks
 * (`checkpointsOf`). Each desk is found by what its checkpoints are, not by
 * its unit's ID, so a regenerated fixture moves the stories with it.
 */

const desks = Object.values(realPacketDeskFixtures)

const checkpointMarkers = (desk: ReviewDeskData) =>
  Object.values(desk.markers).filter((marker) => marker.checkpoint)

const checkpointCount = (desk: ReviewDeskData) =>
  new Set(checkpointMarkers(desk).map((marker) => marker.checkpoint!.number))
    .size

/** One line a unit's checkpoints mark: where, and how many meet there. */
export interface CheckpointLine {
  filePath: string
  side: DiffSide
  lineNumber: number
  range: LineRange
  count: number
}

/** The lines a desk's checkpoints mark, in the files' order. */
export function checkpointLines(desk: ReviewDeskData): Array<CheckpointLine> {
  const lines = new Map<string, CheckpointLine>()
  for (const file of desk.files)
    for (const anchor of file.markerAnchors) {
      if (!desk.markers[anchor.markerKey]?.checkpoint) continue
      const at = `${file.path}:${anchor.side}:${anchor.lineNumber}`
      const line = lines.get(at)
      if (line) line.count += 1
      else
        lines.set(at, {
          filePath: file.path,
          side: anchor.side,
          lineNumber: anchor.lineNumber,
          range: anchor.range ?? {
            start: anchor.lineNumber,
            end: anchor.lineNumber,
            side: anchor.side,
          },
          count: 1,
        })
    }
  return [...lines.values()]
}

/** A desk with two checkpoints, both Missing, on every line either marks. */
const twoMissingOnEachLine = (desk: ReviewDeskData) =>
  checkpointCount(desk) === 2 &&
  checkpointMarkers(desk).every(
    (marker) => marker.checkpoint!.proof === "missing"
  ) &&
  checkpointLines(desk).every((line) => line.count === 2)

/** The first unit whose two Missing checkpoints mark more than one line. */
export const twoLinesDesk = desks.find(
  (desk) => twoMissingOnEachLine(desk) && checkpointLines(desk).length > 1
)!

/** The first unit whose two Missing checkpoints share one line. */
export const sharedLineDesk = desks.find(
  (desk) => twoMissingOnEachLine(desk) && checkpointLines(desk).length === 1
)!

/* ── Every proof state ─────────────────────────────────── */

/**
 * The unit's own checkpoints in other proof states, with Records' notes for
 * them (records-core's `stateNote`): the real review records only Missing.
 */
function restated(
  desk: ReviewDeskData,
  states: Record<
    number,
    { proof: CheckpointProof; note: string; records?: Array<CheckpointRecord> }
  >
): ReviewDeskData {
  const markers = Object.fromEntries(
    Object.entries(desk.markers).map(([key, marker]) => {
      const state = marker.checkpoint && states[marker.checkpoint.number]
      return [
        key,
        state
          ? {
              ...marker,
              checkpoint: { ...marker.checkpoint!, ...state },
              applies: state.note,
            }
          : marker,
      ]
    })
  )
  return { ...desk, markers }
}

interface CheckpointSpec {
  checkpoint: Omit<Checkpoint, "number">
  /** The line it marks, or none for a checkpoint on the unit as a whole. */
  line?: CheckpointLine
}

function checkpointMarker(
  key: string,
  checkpoint: Checkpoint,
  line: CheckpointLine | undefined
): ContextualMarker {
  const where = line
    ? `${line.filePath} · ${line.range.start === line.range.end ? `line ${line.range.start}` : `lines ${line.range.start}–${line.range.end}`}`
    : "This unit"
  return {
    key,
    tone: "checkpoint",
    short: "Checkpoint",
    peek: checkpoint.requirement,
    kindLabel: "Checkpoint",
    title: checkpoint.requirement,
    meta: where,
    quote: checkpoint.requirement,
    applies: checkpoint.note,
    checkpoint,
    source: {
      kind: "Checkpoint",
      chips: [{ text: "Checkpoint", tone: "neutral" }],
      title: checkpoint.requirement,
      subtitle: where,
      actions: [],
      facts: [],
      blocks: [],
      citedBy: ["This unit"],
    },
  }
}

/** Checkpoints after the unit's own, placed as the projection places them. */
function withCheckpoints(
  desk: ReviewDeskData,
  specs: ReadonlyArray<CheckpointSpec>
): ReviewDeskData {
  const markers = { ...desk.markers }
  const files = desk.files.map((file) => ({
    ...file,
    markerAnchors: [...file.markerAnchors],
  }))
  const after = checkpointCount(desk)
  specs.forEach((spec, index) => {
    const number = after + index + 1
    const key = `checkpoint:${desk.unit.id}:${number}`
    markers[key] = checkpointMarker(
      key,
      { ...spec.checkpoint, number },
      spec.line
    )
    if (!spec.line) return
    const { filePath, side, lineNumber, range } = spec.line
    files
      .find((file) => file.path === filePath)
      ?.markerAnchors.push({ markerKey: key, side, lineNumber, range })
  })
  return { ...desk, markers, files }
}

const [firstLine, secondLine] = checkpointLines(twoLinesDesk)

/**
 * Every proof state once, and a ticket item no requirement covers (11.21),
 * anchored to the unit as a whole. The unit's two checkpoints read
 * Conflicting and Thin on every line they mark; Proven and Out of date are
 * written for the story on its second line, as the review recorded neither.
 */
export const allStatesDesk = withCheckpoints(
  restated(twoLinesDesk, {
    1: {
      proof: "conflicting",
      note: "Its records disagree: a test run and logs.",
    },
    2: {
      proof: "thin",
      note: "One kind of proof alone: a test run; not recorded: telemetry.",
    },
  }),
  [
    {
      checkpoint: {
        requirement:
          "An excerpt whose window already holds its heading gets no second copy of it.",
        proof: "proven",
        note: "Its kinds of proof agree and are current: a test run and logs.",
      },
      line: secondLine,
    },
    {
      checkpoint: {
        requirement:
          "An excerpt judged before heading context was added is read as it was.",
        proof: "out-of-date",
        note: "Out of date: a proof record it rests on was taken on a commit that is no longer in the branch's history (rebased, amended or force-pushed away).",
      },
      line: secondLine,
    },
    {
      checkpoint: {
        requirement:
          "Heading context is described in the ticket-change runbook.",
        proof: "missing",
        note: "Nothing names what proves it.",
      },
    },
  ]
)

/** The line where the unit's own two checkpoints lead, beside its references. */
export const allStatesLeadLine = firstLine!

/* ── Proof records ─────────────────────────────────────── */

const text = (body: string) => ({
  href: `data:text/plain;charset=utf-8,${encodeURIComponent(body)}`,
  mediaType: "text/plain; charset=utf-8",
  bytes: new TextEncoder().encode(body).length,
})

const hoursAgo = (hours: number) =>
  new Date(Date.now() - hours * 3_600_000).toISOString()

const HEAD = twoLinesDesk.revision

const TEST_OUTPUT = `bun test v1.3.4

tests/ticket-judge.test.ts:
✓ an excerpt whose window omits its heading gains it [3.12ms]
✓ a deep list item keeps every parent heading [1.04ms]
✓ heading-like text inside a fence is not a heading [0.61ms]
✓ an excerpt already holding its heading gets no second copy [0.48ms]
✓ an excerpt over the byte limit is refused, never cut [0.77ms]

 5 pass
 0 fail
 14 expect() calls
Ran 5 tests across 1 file. [212.00ms]`

const TYPECHECK_OUTPUT = `$ tsgo --noEmit -p packages/harness
packages/harness: no errors (1,284 files)`

const RUN_LOG = `{"at":"2026-12-14T15:02:11.204Z","event":"judge.excerpt","side":"standing","heading":"## Done when","added":true,"bytes":1873}
{"at":"2026-12-14T15:02:11.206Z","event":"judge.excerpt","side":"changed","heading":"## Done when","added":true,"bytes":1911}
{"at":"2026-12-14T15:02:11.207Z","event":"judge.excerpt","side":"changed","heading":"### Out of scope","added":false,"reason":"in-window","bytes":1406}`

const SPANS = `{"name":"harness.judge.excerpt","durationMs":0.42,"attributes":{"heading.added":true,"excerpt.bytes":1873}}
{"name":"harness.judge.excerpt","durationMs":0.39,"attributes":{"heading.added":true,"excerpt.bytes":1911}}
{"name":"harness.judge.excerpt","durationMs":0.31,"attributes":{"heading.added":false,"excerpt.bytes":1406}}`

/** Every kind of proof record, each current at the head. */
export const everyKindRecords: Array<CheckpointRecord> = [
  {
    kind: "test-run",
    claim:
      "The judge's excerpt tests pass: a window that omits its heading gains it, deep lists keep their parents, fenced text is not a heading.",
    recordedBy: "Codex",
    recordedAt: hoursAgo(5),
    revision: HEAD,
    dirty: false,
    current: true,
    artefact: text(TEST_OUTPUT),
  },
  {
    kind: "static-analysis",
    claim: "The harness typechecks with the heading context added.",
    recordedBy: "Codex",
    recordedAt: hoursAgo(5),
    revision: HEAD,
    dirty: false,
    current: true,
    artefact: text(TYPECHECK_OUTPUT),
  },
  {
    kind: "log",
    claim:
      "A real ticket change judged on this build: both excerpts gained the Done when heading; the third already held its own.",
    recordedBy: "Claude Code, reviewer subagent",
    recordedAt: hoursAgo(3),
    revision: HEAD,
    dirty: false,
    current: true,
    artefact: {
      ...text(RUN_LOG),
      mediaType: "application/x-ndjson",
    },
  },
  {
    kind: "telemetry",
    claim:
      "The judge's excerpt spans from the same run: each excerpt stays under the byte limit with its heading.",
    recordedBy: "Claude Code, reviewer subagent",
    recordedAt: hoursAgo(3),
    revision: HEAD,
    dirty: false,
    current: true,
    artefact: { ...text(SPANS), mediaType: "application/x-ndjson" },
  },
  {
    kind: "screenshot",
    claim:
      "The batch overview opens on the change with its briefing and what to check.",
    recordedBy: "Claude Code",
    recordedAt: hoursAgo(2),
    revision: HEAD,
    dirty: false,
    current: true,
    artefact: { href: screenshotUrl, mediaType: "image/png", bytes: 68_902 },
  },
  {
    kind: "video",
    claim: "Reading the batch overview from its title to its limitations.",
    recordedBy: "Claude Code",
    recordedAt: hoursAgo(2),
    revision: HEAD,
    dirty: true,
    current: true,
    artefact: { href: videoUrl, mediaType: "video/webm", bytes: 55_615 },
  },
]

/** A test run taken before an owned file changed, and a log whose artefact retention pruned. */
export const staleAndPrunedRecords: Array<CheckpointRecord> = [
  {
    kind: "test-run",
    claim: "The excerpt byte-limit test passes.",
    recordedBy: "Codex",
    recordedAt: hoursAgo(52),
    revision: "4f0c9e1b7a2d83c5e6f9a01b2c3d4e5f60718293",
    dirty: false,
    current: false,
    artefact: text(TEST_OUTPUT),
  },
  {
    kind: "log",
    claim:
      "A ticket change over the byte limit was refused whole, with its size in the log.",
    recordedBy: "Codex",
    recordedAt: hoursAgo(24 * 34),
    revision: HEAD,
    dirty: false,
    current: true,
    artefact: null,
  },
]

/**
 * The plan unit's two checkpoints with the proof they rest on: the first
 * Proven on every kind of record, the second Out of date on a stale test run
 * and a log whose artefact is no longer kept.
 */
export const provenDesk = restated(twoLinesDesk, {
  1: {
    proof: "proven",
    note: "Its kinds of proof agree and are current: a test run, a static check, logs, telemetry, a screenshot and a video.",
    records: everyKindRecords,
  },
  2: {
    proof: "out-of-date",
    note: "Out of date: the files it covers changed after a proof record it rests on was taken.",
    records: staleAndPrunedRecords,
  },
})

/**
 * The proven desk with its second checkpoint Out of date on a test run whose
 * currency could not be checked at this read.
 */
export const uncheckedDesk = restated(provenDesk, {
  2: {
    proof: "out-of-date",
    note: "Out of date: whether a proof record it rests on is still current couldn't be checked.",
    records: [{ ...staleAndPrunedRecords[0]!, current: null }],
  },
})

/**
 * The proven desk with a third checkpoint on the unit as a whole, Thin on
 * one test run: the briefing lists it, with its record.
 */
export const unitProofDesk = withCheckpoints(provenDesk, [
  {
    checkpoint: {
      requirement: "Heading context is described in the ticket-change runbook.",
      proof: "thin",
      note: "One kind of proof alone: a test run; not recorded: logs.",
      records: [everyKindRecords[0]!],
    },
  },
])

/** The Scope unit's Conflicting checkpoint, as its own marker carries it. */
const SCOPE_CONFLICT_KEY = "checkpoint:scope:4"

const scopeConflictRecords: Array<CheckpointRecord> = [
  {
    kind: "test-run",
    claim:
      "The revoke test passes: an open document's next request for its content is refused.",
    recordedBy: "Codex",
    recordedAt: hoursAgo(6),
    revision: scopeDeliveryDeskFixture.revision,
    dirty: false,
    current: true,
    artefact: text(TEST_OUTPUT),
  },
  {
    kind: "log",
    claim:
      "A live session kept loading the document's content for a minute after its link was revoked.",
    recordedBy: "Claude Code, reviewer subagent",
    recordedAt: hoursAgo(2),
    revision: scopeDeliveryDeskFixture.revision,
    dirty: false,
    current: true,
    artefact: { ...text(RUN_LOG), mediaType: "application/x-ndjson" },
  },
]

/**
 * Guided's Scope card with its Conflicting checkpoint carrying the two
 * records that disagree, and the marker whose sheet they open.
 */
export const scopeProofDesk: ReviewDeskData = (() => {
  const check = scopeDeliveryDeskFixture.delivery!.check!
  const conflict = check.criteria
    .flatMap((criterion) => criterion.checkpoints ?? [])
    .find((checkpoint) => checkpoint.proof === "conflicting")!
  const marker = checkpointMarker(
    SCOPE_CONFLICT_KEY,
    { ...conflict, records: scopeConflictRecords },
    undefined
  )
  return {
    ...scopeDeliveryDeskFixture,
    markers: { ...scopeDeliveryDeskFixture.markers, [marker.key]: marker },
    delivery: {
      ...scopeDeliveryDeskFixture.delivery!,
      check: {
        ...check,
        criteria: check.criteria.map((criterion) => ({
          ...criterion,
          ...(criterion.checkpoints && {
            checkpoints: criterion.checkpoints.map((checkpoint) =>
              checkpoint.number === conflict.number
                ? {
                    ...checkpoint,
                    records: scopeConflictRecords,
                    // Its pin opens the marker's sheet, as a pin with no excerpt does.
                    lines: checkpoint.lines && {
                      kind: checkpoint.lines.kind,
                      label: checkpoint.lines.label,
                      target: checkpoint.lines.target,
                      markerKey: SCOPE_CONFLICT_KEY,
                    },
                  }
                : checkpoint
            ),
          }),
        })),
      },
    },
  }
})()
