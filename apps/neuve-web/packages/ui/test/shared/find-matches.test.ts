/**
 * What Find matches and in what order (shared/find-matches.ts), away from the
 * panel: one row per item, the page's groups before the app's pages, and rows
 * a reader can tell apart.
 */
import { describe, expect, test } from "bun:test"

import {
  batchesToFind,
  findMatches,
  findTerms,
  unitsToFind,
} from "@workspace/ui/neuve/shared/find-matches"
import type { FindGroup } from "@workspace/ui/neuve/shared/find-matches"

const REVIEWS = { to: "reviews" } as const

const units: FindGroup = {
  label: "Units",
  items: [
    {
      id: "paths-only",
      title: "Links expire",
      paths: ["src/share/expiry.ts", "src/share/expiry.test.ts"],
      open: REVIEWS,
    },
    {
      id: "title-and-path",
      title: "Share list",
      paths: ["src/share/list.ts"],
      open: REVIEWS,
    },
  ],
}
const pages: FindGroup = {
  label: "Go to",
  items: [{ id: "settings", title: "Share settings", open: REVIEWS }],
}

/** The rows a query leaves, as "group: id (path shown)". */
const found = (query: string, groups = [units, pages]) =>
  findMatches(groups, findTerms(query)).flatMap(({ label, items }) =>
    items.map(({ item, path }) => `${label}: ${item.id} (${path ?? ""})`)
  )

describe("findMatches", () => {
  test("a unit several of whose paths match is one row, showing the path that did", () => {
    expect(found("expiry.test")).toEqual([
      "Units: paths-only (src/share/expiry.test.ts)",
    ])
    expect(found("expiry")).toEqual(["Units: paths-only (src/share/expiry.ts)"])
  })

  test("titles lead their group, and the page's groups lead the app's pages", () => {
    expect(found("share")).toEqual([
      "Units: title-and-path (src/share/list.ts)",
      "Units: paths-only (src/share/expiry.ts)",
      "Go to: settings ()",
    ])
  })

  test("every word counts, in any case and order, across a title and one path", () => {
    expect(found("  EXPIRY links ")).toEqual([
      "Units: paths-only (src/share/expiry.ts)",
    ])
    expect(found("expiry list")).toEqual([])
  })

  test("words spread over two paths of a unit don't match it", () => {
    const split: FindGroup = {
      label: "Units",
      items: [
        { id: "u", title: "T", paths: ["a/one.ts", "b/two.ts"], open: REVIEWS },
      ],
    }
    expect(found("one two", [split])).toEqual([])
  })

  test("no words list everything; a query nothing holds leaves no group", () => {
    expect(found(" ")).toHaveLength(3)
    expect(findMatches([units, pages], findTerms("absent"))).toEqual([])
  })

  test("a pattern's characters are read as text", () => {
    expect(found("expiry.*ts")).toEqual([])
  })
})

describe("unitsToFind", () => {
  const lane = "human-required" as const
  const notes = (...listed: Parameters<typeof unitsToFind>[0]) =>
    unitsToFind(listed).items.map((item) => item.note)

  test("units of one lane with one title say their place in it, whatever else they own", () => {
    expect(
      notes(
        { id: "1", title: "Same", lane, paths: ["a.ts", "b.ts"] },
        { id: "2", title: "Other", lane, paths: ["a.ts"] },
        { id: "3", title: "Same", lane, paths: ["a.ts", "c.ts"] },
        { id: "4", title: "Same", lane: "agentic-review", paths: ["a.ts"] }
      )
    ).toEqual([
      "Human-required · 1 of 3",
      "Human-required",
      "Human-required · 3 of 3",
      "Agentic review",
    ])
  })

  test("opens each unit's desk and marks the one shown", () => {
    const { items } = unitsToFind(
      [
        { id: "1", title: "One", lane },
        { id: "2", title: "Two", lane },
      ],
      "2"
    )
    expect(items.map(({ open, current }) => ({ open, current }))).toEqual([
      { open: { to: "unit", unitId: "1" }, current: false },
      { open: { to: "unit", unitId: "2" }, current: true },
    ])
  })
})

test("a batch overview doesn't offer the batch it shows", () => {
  const batches = {
    current: "a",
    all: [
      { id: "a", title: "First", unitCount: 2 },
      { id: "b", title: "Second", unitCount: 1 },
    ],
  } as Parameters<typeof batchesToFind>[0]
  const ids = (shown?: string) =>
    batchesToFind(batches, shown).items.map((item) => item.id)
  expect(ids("a")).toEqual(["b"])
  expect(ids()).toEqual(["a", "b"])
  expect(batchesToFind(undefined).items).toEqual([])
})
