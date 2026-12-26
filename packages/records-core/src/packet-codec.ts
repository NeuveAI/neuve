import type { OwnedRange, UnitSectionsRead } from "@neuve/records-schema";
import { z } from "zod";

/** A judgement can be unreadable without costing a packet or its counts the other entries. */
export const JudgementsEnvelope = z.looseObject({
  rule: z.number(),
  sections: z.array(z.unknown()),
});

export const unwrapOutput = (value: unknown) =>
  value !== null &&
  typeof value === "object" &&
  "output" in value &&
  !("citations" in value)
    ? value.output
    : value;

/** Project a loosely read range onto today's fields before checking or displaying it. */
export const ownedRangeOf = (
  range: UnitSectionsRead["sections"][number]["ownedRanges"][number],
): OwnedRange => {
  const { kind, path, side } = range;
  return kind === "lines"
    ? { kind, path, side, startLine: range.startLine, endLine: range.endLine }
    : { kind, path, side };
};

export const firstIssue = (error: z.ZodError, fallback?: string) => {
  const issue = error.issues[0];
  return issue === undefined
    ? (fallback ?? error.message)
    : `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}${error.issues.length > 1 ? ` (and ${error.issues.length - 1} more)` : ""}`;
};
