import { win32 } from "node:path";
import { Effect } from "effect";
import type { CycleCondition } from "@neuve/records-schema";
import { estimateTokens } from "./budget.ts";
import { doneWhenItems, suppliedList } from "./checklist.ts";
import {
  dataBlock,
  sectionBody,
  sourceText,
  type LookupContext,
} from "./lookups.ts";
import type { RangeManifest } from "./manifest.ts";
import type { ChangeMap } from "./review-map.ts";
import { oneLine } from "./readings/reading.ts";
import { scopeStratum } from "./scope.ts";

// Candidate obligations

/** The checklist heading can differ from the section containing the item. Only Frame needs both. */
export type CandidateObligation = ChangeMap["candidates"][number] & {
  readonly heading: string;
  readonly checklist?: string;
};

/**
 * Checklist items under "Done when" or acceptance headings of fetched scope, with their exact text,
 * as candidate obligations the agent confirms, merges or rejects.
 */
export const candidateObligations = (ctx: LookupContext) =>
  Effect.gen(function* () {
    const out: CandidateObligation[] = [];
    for (const source of ctx.snapshot?.sources ?? []) {
      if (
        source.status !== "fetched" ||
        source.kind === "commit-text" ||
        source.contextOnly
      )
        continue;
      const read = yield* sourceText(ctx, source);
      if (read.text === undefined) continue;
      for (const item of doneWhenItems(read.text)) {
        if (out.length >= 60) break;
        const section = source.sections.find(
          (entry) => entry.startLine <= item.line && entry.endLine >= item.line,
        );
        if (section === undefined) continue;
        out.push({
          id: `O${out.length + 1}`,
          sourceId: source.id,
          sectionId: section.id,
          heading: item.heading,
          checklist: item.checklist,
          text: item.text,
        });
      }
    }
    return out;
  });

/** Which commits of the range touched each path, oldest first. */
export const commitsByPath = (
  manifest: RangeManifest,
  git: (args: ReadonlyArray<string>) => Effect.Effect<string, unknown>,
) =>
  Effect.map(
    git([
      "log",
      "--reverse",
      "--no-color",
      "--no-renames",
      "--name-only",
      "--format=%x00%H",
      `${manifest.range.mergeBase}..${manifest.range.headOid}`,
    ]),
    (out) => {
      const map = new Map<string, Array<string>>();
      for (const record of out.split("\0").slice(1)) {
        const [oid = "", ...paths] = record.trim().split("\n");
        for (const path of paths.filter((entry) => entry !== ""))
          map.set(path, [...(map.get(path) ?? []), oid]);
      }
      return map as ReadonlyMap<string, ReadonlyArray<string>>;
    },
  );

export type FrameLine = Pick<CycleCondition, "text" | "sourceRef">;
export type FrameLists = {
  conditions?: readonly FrameLine[] | undefined;
  outOfScope?: readonly FrameLine[] | undefined;
};

/** Keep repository paths intact and private directories out of plan labels. */
export const planName = (path: string) =>
  oneLine(win32.isAbsolute(path) ? win32.basename(path) : path);

/**
 * Frame's scope listing and the section bodies that fit `bound` tokens: tickets and pull requests
 * first, then plans, documents and AGENTS.md; commit messages are listed without their sections.
 * Sections past the bound are listed as not included.
 */
export const scopeBlock = (
  ctx: LookupContext,
  bound: number,
  lists: FrameLists = {},
  fileName: (path: string) => string = planName,
) =>
  Effect.gen(function* () {
    const snapshot = ctx.snapshot;
    if (snapshot === undefined)
      return "No scope snapshot: the cycle's scope could not be fetched (a disclosed gap).";
    const listing: Array<string> = [
      `Scope snapshot of cycle ${snapshot.cycleId}, fetched ${snapshot.fetchedAt}; strongest stratum ${snapshot.strata.strongest}.`,
    ];
    const bodies: Array<string> = [];
    let tokens = 0;
    const rank = (source: (typeof snapshot.sources)[number]) =>
      source.kind === "ticket" || source.kind === "pull-request"
        ? 0
        : source.ref.found.includes("commit") && source.kind !== "commit-text"
          ? 1
          : source.stratum === "plan-inside-range"
            ? 2
            : source.ref.path?.endsWith("AGENTS.md")
              ? 4
              : 3;
    const sources = [...snapshot.sources].sort((a, b) => rank(a) - rank(b));
    for (const source of sources) {
      const listedOnly = lists.conditions !== undefined && source.contextOnly;
      const title =
        source.kind === "working-file" ? fileName(source.title) : source.title;
      listing.push(
        `${source.id} ${source.kind} · ${scopeStratum(source)} · fetched ${source.fetchedAt} · ${title}${listedOnly ? " (context only, do not cite)" : ""}${source.status === "gap" ? ` · gap: ${source.gap ?? ""}` : ""}`,
      );
      for (const section of source.kind === "commit-text"
        ? []
        : source.sections) {
        let inlined = false;
        if (source.status === "fetched" && !listedOnly) {
          const cost = estimateTokens(section.bytes);
          if (tokens + cost <= bound) {
            const read = yield* sectionBody(ctx, source, section);
            if (read.text !== undefined) {
              tokens += cost;
              inlined = true;
              const label =
                read.disclosure === undefined
                  ? suppliedList(read.text, lists)
                  : undefined;
              bodies.push(
                label === undefined
                  ? `${read.disclosure === undefined ? "" : `(Note: ${read.disclosure}.)\n`}${dataBlock("scope", { section: section.id, source: source.id, stratum: source.stratum, fetched: source.fetchedAt, title: section.title }, read.text)}`
                  : `${section.id} contains the ${label} list above, in the same order.`,
              );
            } else if (read.disclosure !== undefined)
              listing.push(`  ${section.id} not available: ${read.disclosure}`);
          }
        }
        ctx.handles.noteSeen(
          section.id,
          inlined ? "task:scope" : "task:scope-listing",
        );
        listing.push(
          `  ${section.id} "${section.title}" ${section.bytes} B${inlined ? " (below)" : " (not included)"}`,
        );
      }
    }
    for (const named of snapshot.named)
      listing.push(`named ${named.key} (${named.where}): ${named.status}`);
    for (const gap of snapshot.gaps) listing.push(`gap: ${gap}`);
    return [listing.join("\n"), ...bodies].join("\n\n");
  });
