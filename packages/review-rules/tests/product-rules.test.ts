import { expect, test } from "bun:test";
import type { SubmittedBranchReview } from "@neuve/records-schema";
import { anchorWithinOwned } from "../src/comment-anchor.ts";
import {
  DecisionRangesError,
  extractDecisionRanges,
} from "../src/decision-ranges.ts";
import {
  ResponsibilityScopeError,
  assessResponsibilityAllocation,
} from "../src/responsibility-scope.ts";
import { projectSubmittedChangedRanges } from "../src/submitted-hunks.ts";

// Why: the accepted and rejected inputs of the review rules on one small
// committed submission: line accounting, overlap refusal, allocation
// completeness and which comment lines a unit owns.

const revision = "a".repeat(40);
const submission: SubmittedBranchReview = {
  repository: "/repo",
  branch: "feature",
  baseBranch: "main",
  baseRevisionId: "b".repeat(40),
  mergeBaseRevisionId: "b".repeat(40),
  revisionId: revision,
  snapshotKind: "committed",
  workingTreeDirty: false,
  limitations: [],
  files: [
    {
      status: "modified",
      oldPath: "src/a.ts",
      newPath: "src/a.ts",
      oldMode: "100644",
      newMode: "100644",
      binary: false,
      hunkIds: ["h1"],
    },
  ],
  hunks: [
    {
      hunkId: "h1",
      lane: "agentic",
      kind: "text",
      path: "src/a.ts",
      oldPath: "src/a.ts",
      newPath: "src/a.ts",
      oldRange: { startLine: 1, lineCount: 3 },
      newRange: { startLine: 1, lineCount: 4 },
      text: "@@ -1,3 +1,4 @@\n keep\n-old\n+new\n+added\n tail\n",
    },
  ],
  inventory: {
    revisionId: revision,
    hunks: [{ hunkId: "h1", lane: "agentic" }],
  },
};

test("decision ranges count changed lines and keep native coordinates", () => {
  const observation = extractDecisionRanges(submission);
  expect(observation.additions).toBe(2);
  expect(observation.deletions).toBe(1);
  expect(observation.runs).toEqual([
    expect.objectContaining({
      hunkId: "h1",
      oldRange: { startLine: 2, lineCount: 1 },
      newRange: { startLine: 2, lineCount: 2 },
    }),
  ]);
  expect(observation.limitations).toEqual([]);
});

test("decision ranges refuse a header that contradicts stored ranges", () => {
  const hunk = {
    ...submission.hunks[0]!,
    newRange: { startLine: 1, lineCount: 5 },
  };
  expect(() => extractDecisionRanges({ ...submission, hunks: [hunk] })).toThrow(
    DecisionRangesError,
  );
  expect(() => extractDecisionRanges({})).toThrow(DecisionRangesError);
});

test("changed-range projection attaches ranges to each hunk", () => {
  const projected = projectSubmittedChangedRanges(submission);
  expect(projected.hunks[0]?.changedRanges).toEqual([
    { side: "old", startLine: 2, lineCount: 1 },
    { side: "new", startLine: 2, lineCount: 2 },
  ]);
});

const member = (side: "old" | "new", startLine: number, lineCount: number) => ({
  kind: "changed-lines" as const,
  hunkId: "h1",
  side,
  startLine,
  lineCount,
});

test("a unit's scope merges adjacent members and refuses overlap or excess keys", () => {
  const allocate = (members: unknown[]) =>
    assessResponsibilityAllocation({
      submission,
      units: [
        {
          unitId: "u1",
          revisionId: revision,
          responsibility: { kind: "changed-ranges", members },
        },
      ],
    });
  expect(
    allocate([member("new", 3, 1), member("new", 2, 1)]).units[0]!
      .responsibility.members,
  ).toEqual([member("new", 2, 2)]);
  expect(() => allocate([member("new", 2, 2), member("new", 3, 1)])).toThrow(
    ResponsibilityScopeError,
  );
  expect(() => allocate([{ ...member("new", 2, 1), extra: true }])).toThrow(
    ResponsibilityScopeError,
  );
});

test("allocation is complete only when every changed line has one owner", () => {
  const unit = (members: ReturnType<typeof member>[]) => ({
    unitId: "u1",
    revisionId: revision,
    responsibility: { kind: "changed-ranges", members },
  });
  const partial = assessResponsibilityAllocation({
    submission,
    units: [unit([member("new", 2, 2)])],
  });
  expect(partial.allocationComplete).toBe(false);
  expect(partial.unallocated).toEqual([member("old", 2, 1)]);
  const complete = assessResponsibilityAllocation({
    submission,
    units: [unit([member("new", 2, 2), member("old", 2, 1)])],
  });
  expect(complete.allocationComplete).toBe(true);
  expect(() =>
    assessResponsibilityAllocation({
      submission,
      units: [unit([member("new", 1, 1)])],
    }),
  ).toThrow(ResponsibilityScopeError);
});

test("a comment's lines are owned only inside one range of the same path and side", () => {
  const owned = [
    {
      kind: "lines" as const,
      path: "src/a.ts",
      side: "new" as const,
      startLine: 2,
      endLine: 4,
    },
    {
      kind: "lines" as const,
      path: "src/a.ts",
      side: "new" as const,
      startLine: 5,
      endLine: 6,
    },
    {
      kind: "whole-nontext" as const,
      path: "logo.png",
      side: "new" as const,
    },
  ];
  const within = (
    path: string,
    side: "old" | "new",
    startLine: number,
    endLine: number,
  ) => anchorWithinOwned(owned, { path, side, startLine, endLine });
  expect(within("src/a.ts", "new", 2, 4)).toBe(true);
  expect(within("src/a.ts", "new", 3, 3)).toBe(true);
  // Past an edge, across two ranges, the other side, another file, backwards.
  expect(within("src/a.ts", "new", 1, 2)).toBe(false);
  expect(within("src/a.ts", "new", 4, 5)).toBe(false);
  expect(within("src/a.ts", "old", 3, 3)).toBe(false);
  expect(within("src/b.ts", "new", 3, 3)).toBe(false);
  expect(within("src/a.ts", "new", 4, 3)).toBe(false);
  // A whole non-text file takes any lines of its side.
  expect(within("logo.png", "new", 40, 90)).toBe(true);
  expect(within("logo.png", "old", 1, 1)).toBe(false);
});
