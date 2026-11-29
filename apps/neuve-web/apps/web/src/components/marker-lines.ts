import { pathOfSide } from "@neuve/review-rules/comment-anchor"
import type {
  DiffFile,
  LineRange,
  ReviewDeskData,
} from "@workspace/ui/neuve/types"

/** A range on one side of a shown file, as Records anchors a comment. */
export function linesAnchor(
  file: Pick<DiffFile, "path" | "oldPath">,
  range: LineRange
) {
  const side = range.side === "deletions" ? ("old" as const) : ("new" as const)
  return {
    path: pathOfSide(
      { oldPath: file.oldPath ?? null, newPath: file.path },
      side
    ),
    side,
    startLine: Math.min(range.start, range.end),
    endLine: Math.max(range.start, range.end),
  }
}

/**
 * The lines a dock comment is about: the attached marker's, when the desk
 * data gives them (only for lines the unit owns). Otherwise none, and the
 * comment is on the whole unit.
 */
export function markerLines(
  data: ReviewDeskData | undefined,
  markerKey: string | undefined
) {
  if (!data || !markerKey) return undefined
  for (const file of data.files)
    for (const anchor of file.markerAnchors)
      if (anchor.markerKey === markerKey && anchor.range)
        return linesAnchor(file, anchor.range)
  return undefined
}
