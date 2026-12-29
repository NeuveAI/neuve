import { Effect } from "effect";
import { sha256Hex } from "@neuve/records-core";
import type { CycleCondition } from "@neuve/records-schema";
import { estimateTokens } from "./budget.ts";
import { checklistOf, suppliedList } from "./checklist.ts";
import { dataBlock, sourceText, type LookupContext } from "./lookups.ts";
import type { RangeManifest } from "./manifest.ts";
import type { ChangeMap } from "./review-map.ts";
import { scopeStratum } from "./scope.ts";

// Candidate obligations

/** The checklist heading can differ from the section containing the item. Only Frame needs both. */
export type CandidateObligation = ChangeMap["candidates"][number] & {
  readonly heading: string;
  readonly checklist?: string;
};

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

/**
 * Frame's scope listing and the section bodies that fit `bound` tokens: tickets and pull requests
 * first, then plans, documents and AGENTS.md; commit messages are listed without their sections.
 * Sections past the bound are listed as not included.
 */
export const scopeBlock = (
  ctx: LookupContext,
  bound: number,
  lists: FrameLists = {},
  fileLabel: (path: string) => string = () => "",
) =>
  Effect.gen(function* () {
    const candidates: CandidateObligation[] = [];
    const snapshot = ctx.snapshot;
    if (snapshot === undefined)
      return {
        candidates,
        text: "No scope snapshot: the cycle's scope could not be fetched (a disclosed gap).",
      };
    // Number candidates in source order. The listing ranks those same sources for the available space.
    const sources = yield* Effect.forEach(snapshot.sources, (source) =>
      Effect.map(Effect.cached(sourceText(ctx, source)), (read) => ({
        source,
        read,
      })),
    );
    for (const { source, read } of sources) {
      if (candidates.length === 60) break;
      if (
        source.status !== "fetched" ||
        source.kind === "commit-text" ||
        source.contextOnly
      )
        continue;
      const { text } = yield* read;
      if (text === undefined) continue;
      for (const item of checklistOf(text).conditions) {
        if (candidates.length >= 60) break;
        const section = source.sections.find(
          (entry) => entry.startLine <= item.line && entry.endLine >= item.line,
        );
        if (section === undefined) continue;
        candidates.push({
          id: `O${candidates.length + 1}`,
          sourceId: source.id,
          sectionId: section.id,
          heading: item.heading,
          checklist: item.checklist,
          text: lists.conditions ? item.text : item.text.slice(0, 400),
        });
      }
    }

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
    sources.sort((a, b) => rank(a.source) - rank(b.source));
    for (const { source, read } of sources) {
      const listedOnly = lists.conditions !== undefined && source.contextOnly;
      const title =
        source.kind === "working-file" ||
        (source.kind === "repository-document" && !source.contextOnly)
          ? fileLabel(source.ref.path ?? source.title)
          : source.title;
      listing.push(
        `${source.id} ${source.kind} · ${scopeStratum(source)} · fetched ${source.fetchedAt}${title ? ` · ${title}` : ""}${listedOnly ? " (context only, do not cite)" : ""}${source.status === "gap" ? ` · gap: ${source.gap ?? ""}` : ""}`,
      );
      let lines: string[] | undefined;
      for (const section of source.kind === "commit-text"
        ? []
        : source.sections) {
        let inlined = false;
        if (source.status === "fetched" && !listedOnly) {
          const cost = estimateTokens(section.bytes);
          if (tokens + cost <= bound) {
            const loaded = yield* read;
            lines ??= loaded.text?.split("\n");
            if (lines) {
              const text = lines
                .slice(section.startLine - 1, section.endLine)
                .join("\n");
              const disclosure =
                loaded.disclosure ??
                (sha256Hex(text) === section.sha256
                  ? undefined
                  : "this section's text differs from what the snapshot recorded (the copy changed since the fetch)");
              tokens += cost;
              inlined = true;
              const label =
                disclosure === undefined
                  ? suppliedList(text, lists)
                  : undefined;
              bodies.push(
                label === undefined
                  ? `${disclosure === undefined ? "" : `(Note: ${disclosure}.)\n`}${dataBlock("scope", { section: section.id, source: source.id, stratum: source.stratum, fetched: source.fetchedAt, title: section.title }, text)}`
                  : `${section.id} contains the ${label} list above, in the same order.`,
              );
            } else if (loaded.disclosure !== undefined)
              listing.push(
                `  ${section.id} not available: ${loaded.disclosure}`,
              );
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
    return { candidates, text: [listing.join("\n"), ...bodies].join("\n\n") };
  });
