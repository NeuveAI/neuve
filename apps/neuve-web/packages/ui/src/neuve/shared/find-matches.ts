import { LANE_NAME, untitledName } from "@workspace/ui/neuve/shared/lane-facts"
import { batchOverview } from "@workspace/ui/neuve/shared/batch-menu"
import type { NeuveDestination } from "@workspace/ui/neuve/shared/nav-link"
import type {
  ReviewBatches,
  ReviewLane,
  UntitledFile,
} from "@workspace/ui/neuve/types"

/*
 * What Find offers and how it matches. A page derives its groups from the
 * data it renders, so they follow a live reload or a navigation with it.
 */

/** One thing Find opens. */
export interface FindItem {
  /** Unique in its group. */
  id: string
  title: string
  /** What holds it, when its title doesn't say: a batch's review. Matched like the title. */
  within?: string
  /** Files it is found by. A row shows the one that matched, else the first. */
  paths?: ReadonlyArray<string>
  lane?: ReviewLane
  /** Shown, never matched: what tells it apart from a row like it. */
  note?: string
  /** It is what the page shows now. */
  current?: boolean
  /** Where its link goes, or what choosing it does on this page. */
  open: NeuveDestination | (() => void)
}

export interface FindGroup {
  label: string
  items: ReadonlyArray<FindItem>
}

export interface FindMatch {
  item: FindItem
  /** The path the row shows. */
  path?: string
}

export interface FindMatches {
  label: string
  items: Array<FindMatch>
}

/** The query's words, lower case: a match holds every one of them. */
export const findTerms = (query: string) =>
  query.toLowerCase().split(/\s+/).filter(Boolean)

/**
 * The items that hold every term, in their groups' order: each term in the
 * item's title or in one path of it. An item appears once however many of
 * its paths match, and title matches lead their group. Empty groups go.
 */
export function findMatches(
  groups: ReadonlyArray<FindGroup>,
  terms: ReadonlyArray<string>
): Array<FindMatches> {
  return groups.flatMap(({ label, items }) => {
    const titled: Array<FindMatch> = []
    const pathed: Array<FindMatch> = []
    for (const item of items) {
      const title = `${item.title}\n${item.within ?? ""}`.toLowerCase()
      const left = terms.filter((term) => !title.includes(term))
      const path = item.paths?.find((candidate) => {
        const text = candidate.toLowerCase()
        return left.every((term) => text.includes(term))
      })
      if (left.length === 0) titled.push({ item, path })
      else if (path !== undefined) pathed.push({ item, path })
    }
    const found = [...titled, ...pathed]
    return found.length > 0 ? [{ label, items: found }] : []
  })
}

/** A unit as either page lists it. */
interface ListedUnit {
  id: string
  title: string
  lane?: ReviewLane
  paths?: ReadonlyArray<string>
  untitled?: { files: ReadonlyArray<UntitledFile> }
}

/**
 * The batch's units, in every lane. Units of one lane that share a title also
 * say their place in it, as the desk counts it ("2 of 5"): the one path a row
 * shows can be the same on both.
 */
export function unitsToFind(
  units: ReadonlyArray<ListedUnit>,
  currentId?: string
): FindGroup {
  const counts = new Map<string, number>()
  const count = (key: string) => {
    const next = (counts.get(key) ?? 0) + 1
    counts.set(key, next)
    return next
  }
  const rows = units.map((unit) => {
    const name = untitledName(unit.untitled)
    const title = name?.name ?? unit.title
    const lane = `${unit.lane}`
    const titled = `${lane}\n${title}`
    count(titled)
    return { unit, title, within: name?.within, place: count(lane), titled }
  })
  return {
    label: "Units in this batch",
    items: rows.map(({ unit, title, within, place, titled }) => ({
      id: unit.id,
      title,
      paths: unit.paths ?? unit.untitled?.files.map((file) => file.path),
      lane: unit.lane,
      note: [
        unit.lane && LANE_NAME[unit.lane],
        within,
        counts.get(titled)! > 1 && `${place} of ${counts.get(`${unit.lane}`)}`,
      ]
        .filter(Boolean)
        .join(" · "),
      current: unit.id === currentId,
      open: { to: "unit", unitId: unit.id },
    })),
  }
}

/** The review's published batches, without the one a batch overview already shows. */
export function batchesToFind(
  batches: ReviewBatches | undefined,
  shownId?: string
): FindGroup {
  return {
    label: "Batches in this review",
    items: (batches?.all ?? [])
      .filter((batch) => batch.id !== shownId)
      .map((batch) => ({
        id: batch.id,
        title: batch.title,
        note: `${batch.unitCount} ${batch.unitCount === 1 ? "unit" : "units"}`,
        open: batchOverview(batches, batch.id),
      })),
  }
}
