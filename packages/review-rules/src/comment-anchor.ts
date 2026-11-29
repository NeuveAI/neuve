import type { OwnedRange } from "@neuve/records-schema";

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
