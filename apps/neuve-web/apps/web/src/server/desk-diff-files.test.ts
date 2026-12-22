// Why: a unit owns removed lines under a renamed file's old path and added lines under its new
// one, and git keeps the "\r" of a CRLF line or of a file ending in a lone one. The unit page
// must load them, mark every line the unit owns and keep a line comment on them, and a renamed
// file must count as one file everywhere. Real harness review (only the model is scripted), real
// git objects, Records, the desk's load and comment commands, and the diff model the page draws
// from.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { cp, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Log } from "@neuve/records-core"
import type { RecordEvent } from "@neuve/records-schema"

import {
  agent,
  envelope,
} from "../../../../../../packages/records-core/tests/support"
import { resolveCommentAnchor } from "../../../../packages/ui/src/neuve/review-comments/markers"
import {
  displayRows,
  rangedView,
  toFileDiff,
} from "../../../../packages/ui/src/neuve/review-desk/diff-model"

import { linesAnchor } from "../components/marker-lines"

import { deskLoad, overviewLoad, recordLineComment } from "./desk.server"
import { writeRecords } from "./records.server"

// Loaded at run time only: the harness's own project typechecks its fixtures.
const harnessFixture: string =
  "../../../../../../packages/harness/tests/fixtures/pi-review"
const { runReview, toolTurn } = await import(harnessFixture)

const prior = process.env.NEUVE_REPOSITORY
let root = ""
let units: Array<string> = []

const helpers = (edited: boolean) =>
  Array.from(
    { length: 30 },
    (_, i) => `export const helper${i + 1} = ${edited && i === 14 ? 0 : i};`
  ).join("\n") + "\n"
const crlf = (value: number) =>
  `export const c = 1;\r\nexport const d = ${value};\r\n`
/** A file ending in a lone "\r" with no newline. */
const lastCr = (value: number) => `export const e = ${value};\r`

/** The scripted model: one group of both files, and nothing to say about it. */
const scripted = () => {
  const turns = new Map<string, number>()
  return (name: string) => {
    const turn = (turns.get(name) ?? 0) + 1
    turns.set(name, turn)
    const submit = (tool: string, args: object) =>
      toolTurn([{ name: tool, id: `${name}-${turn}`, args }])
    if (name === "frame")
      return submit("submit_frame", {
        goal: "Raise the limit",
        stratum: "nothing",
        sourceIds: [],
        doneWhen: [
          { text: "The limit is raised.", candidateId: null, sectionId: null },
        ],
      })
    if (name === "map")
      return submit("submit_map", {
        groups: [
          {
            label: "Source changes",
            why: "The limit and the rename.",
            tier: "core",
            doneWhen: ["D1"],
            entries: ["f1", "f2", "f3"],
          },
        ],
      })
    if (name.startsWith("assess."))
      return submit("submit_assess", {
        classes: [],
        factors: [],
        requirements: [],
        impact: [],
      })
    if (name.startsWith("lane-review."))
      return submit("submit_review", {
        files: [],
        sections: { a: [], r: [], u: [] },
        comments: [],
        unsure: [],
        notAsked: [],
        crossBatchClaims: [],
      })
    return toolTurn([])
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "neuve-web-diff-files-"))
  const run = await runReview({
    directory: root,
    base: {
      "src/old-name.ts": helpers(false),
      "src/crlf.ts": crlf(2),
      "src/cr.ts": lastCr(1),
    },
    head: {
      "src/old-name.ts": null,
      "src/new-name.ts": helpers(true),
      "src/crlf.ts": crlf(3),
      "src/cr.ts": lastCr(2),
    },
    message: "Rename the helpers and raise the limit",
    answer: scripted(),
  })
  const repository = join(root, "repo")
  // The fixture keeps its store beside the repository; the desk reads the repository's own.
  await cp(join(root, "store", "neuve"), join(repository, ".git", "neuve"), {
    recursive: true,
  })
  const git = (...args: Array<string>) =>
    Bun.spawnSync(["git", "-C", repository, ...args])
      .stdout.toString()
      .trim()
  git("config", "user.email", "reviewer@example.com")
  git("config", "user.name", "Reviewer")
  process.env.NEUVE_REPOSITORY = repository
  const events: Array<RecordEvent> = run.publicationHistory.map(
    (stored: { event: RecordEvent }) => stored.event
  )
  units = events.flatMap((event) =>
    event.kind === "unit.recorded@3"
      ? (event.attribution as { unitIds: Array<string> }).unitIds
      : []
  )
  const { cycleId } = events.find((event) => event.kind === "batch.recorded@1")!
    .attribution as { cycleId: string }
  // Admission records the cycle; the harness run alone does not.
  await writeRecords("desk-diff-files-test", () =>
    Log.append([
      envelope(
        "cycle.opened@1",
        `cycle:${cycleId}`,
        agent,
        {
          cycleId,
          range: {
            baseRef: "refs/heads/main",
            baseOid: git("rev-parse", "HEAD~1"),
            headOid: git("rev-parse", "HEAD"),
          },
        },
        {}
      ),
    ])
  )
}, 120_000)
afterAll(async () => {
  if (prior === undefined) delete process.env.NEUVE_REPOSITORY
  else process.env.NEUVE_REPOSITORY = prior
  await rm(root, { recursive: true, force: true })
})

const pages = () =>
  Promise.all(
    units.map(async (unitId) => {
      const { load } = await deskLoad(unitId)
      if (load.status !== "ready") throw new Error(load.status)
      return { unitId, data: load.data }
    })
  )

const shownFile = async (path: string) => {
  for (const page of await pages()) {
    const file = page.data.files.find((entry) => entry.path === path)
    if (file)
      return { ...page, file, revision: file.responsibility!.revisionId }
  }
  throw new Error(`no unit page shows ${path}`)
}

test("a renamed file shows once, with both sides' lines the unit's own", async () => {
  const files = (await pages()).flatMap((page) => page.data.files)
  for (const file of files) toFileDiff(file, file.responsibility!.revisionId)
  const shown = files.map((file) => file.path)
  expect(shown.toSorted()).toEqual([
    "src/cr.ts",
    "src/crlf.ts",
    "src/new-name.ts",
  ])
  const { file, revision } = await shownFile("src/new-name.ts")
  const view = rangedView(file, revision)!
  expect(view.runs.map((run) => [run.owner.kind, run.changed])).toEqual([
    ["owned", 2],
  ])
})

test("a CRLF file's unit page draws its lines without line endings", async () => {
  const { file, revision } = await shownFile("src/crlf.ts")
  const rows = displayRows(toFileDiff(file, revision), file)
  expect(rows.map((row) => [row.kind, row.text])).toEqual([
    ["context", "export const c = 1;"],
    ["deletion", "export const d = 2;"],
    ["addition", "export const d = 3;"],
  ])
})

test("a file ending in a lone CR loads and keeps a line comment", async () => {
  const { file, revision } = await shownFile("src/cr.ts")
  expect(rangedView(file, revision)!.runs.map((run) => run.owner.kind)).toEqual(
    ["owned"]
  )
  await comment("src/cr.ts", "additions", 1)
})

test("the overview and desk list a renamed file once by its displayed path", async () => {
  const loaded = await pages()
  const path = "src/new-name.ts"
  const { data, unitId } = loaded.find((page) =>
    page.data.files.some((file) => file.path === path)
  )!
  const otherDesk = loaded.find((page) => page.unitId !== unitId)!.data
  const overview = await overviewLoad(undefined)
  if (overview.status !== "ready") throw new Error(overview.status)
  // One unit per file here: this one's single hunk is in one renamed file.
  const listed = overview.data.judgment.find((row) => row.id === unitId)!
  const rail = data.railUnits.find((row) => row.id === unitId)!
  expect({
    overview: [listed.files, listed.hunks],
    rail: rail.hunkCount,
    page: data.unit.hunkCount,
  }).toEqual({ overview: [1, 1], rail: 1, page: 1 })
  for (const row of [listed, rail])
    expect(row.untitled!.files.map((file) => file.path)).toEqual([path])
  expect(
    overview.data.units?.find((unit) => unit.id === unitId)?.paths
  ).toEqual([path])
  expect(
    otherDesk.batchUnits?.find((unit) => unit.id === unitId)?.paths
  ).toEqual([path])
})

/** Comments on one changed line as the desk does, then reads it back from the page. */
const comment = async (
  path: string,
  side: "additions" | "deletions",
  line: number
) => {
  const { unitId, file, revision } = await shownFile(path)
  const row = displayRows(toFileDiff(file, revision), file).find((entry) =>
    side === "deletions"
      ? entry.kind === "deletion" && entry.oldLine === line
      : entry.kind === "addition" && entry.newLine === line
  )!
  const range = { start: line, side, end: line }
  const body = `Check ${path} ${side}.`
  await recordLineComment({
    unitId,
    revision,
    body,
    anchor: linesAnchor(file, range),
    shown: {
      filePath: path,
      range,
      hunk: { index: 0, header: row.hunkHeader },
      lines: [{ side, lineNumber: line, text: row.text }],
    },
  })
  const after = await shownFile(path)
  const record = after.data.commentRecords!.find(
    (entry) => entry.body === body
  )!
  const rows = displayRows(toFileDiff(after.file, revision), after.file)
  expect(record.anchor.lines).toEqual([
    { side, lineNumber: line, text: row.text },
  ])
  expect(
    resolveCommentAnchor(record, after.file, revision, rows)?.range
  ).toEqual(range)
  // An earlier revision's comment is placed by its lines' text.
  expect(
    resolveCommentAnchor(
      { ...record, revision: "0".repeat(40) },
      after.file,
      revision,
      rows
    )?.range
  ).toEqual(range)
}

test("line comments on both sides of a renamed file record and display", async () => {
  await comment("src/new-name.ts", "deletions", 15)
  await comment("src/new-name.ts", "additions", 15)
})

test("line comments on a CRLF file record and display", async () => {
  await comment("src/crlf.ts", "deletions", 2)
  await comment("src/crlf.ts", "additions", 2)
})
