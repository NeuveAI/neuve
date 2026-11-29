import type { OwnedRange } from "@neuve/records-schema";

/**
 * The path under which lines of one side of a changed file are owned and anchored: a renamed
 * file's removed lines keep its old path. An added or deleted file has one path for both sides.
 */
export const pathOfSide = (
  file: { readonly oldPath: string | null; readonly newPath: string | null },
  side: "old" | "new",
) =>
  (side === "old"
    ? (file.oldPath ?? file.newPath)
    : (file.newPath ?? file.oldPath)) ?? "";

/**
 * A text file's lines by number, without their line endings (LF or CRLF); a final ending leaves a
 * last empty line. A line's text is the same wherever owned or anchored lines are read.
 */
export const textLines = (text: string) => text.split(/\r?\n/);

/**
 * Whether anchored lines are inside a unit's owned ranges: within one range of the same path and
 * side. A whole non-text file accepts any lines of its path and side. Lines that end before they
 * start are inside nothing.
 */
export const anchorWithinOwned = (
  ranges: ReadonlyArray<OwnedRange>,
  anchor: {
    readonly path: string;
    readonly side: string;
    readonly startLine: number;
    readonly endLine: number;
  },
) =>
  anchor.endLine >= anchor.startLine &&
  ranges.some(
    (range) =>
      range.path === anchor.path &&
      range.side === anchor.side &&
      (range.kind === "whole-nontext" ||
        (anchor.startLine >= range.startLine &&
          anchor.endLine <= range.endLine)),
  );
