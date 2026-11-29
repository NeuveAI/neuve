import { Effect, Option } from "effect";
import { z } from "zod";
import { splitLines } from "../chunker.ts";
import { lsTree, readBlobs } from "../git-objects.ts";
import { captureOutlineSource } from "../graph-outline.ts";
import type { HunkRecord } from "../hunks.ts";
import { cachedLeads, type HunkLeads } from "../leads.ts";
import {
  frontManifest,
  type ManifestSettings,
  type RangeManifest,
} from "../manifest.ts";
import { HybridConfig, type SearchResult } from "../retriever.ts";
import { indexRecipe } from "../search-index.ts";
import type { FoundRow, GroupEvidence } from "./evidence.ts";
import type { ReadingPlan } from "./plan.ts";
import { readingOrder } from "./reading.ts";

/**
 * Hybrid search in a review (`neuve review --hybrid-search`). The search itself runs ahead of the
 * review, at commit time or by `neuve hybrid prepare --range`, and stores each hunk's results
 * (`leads.ts`). A review only reads them: a few excerpts of the merge base's code per section, shown
 * to Assess, Lane review and the claim check. A run without search reads nothing here.
 */

/**
 * The version of the excerpts a reading is shown: part of the run key and of each shown step's key.
 * Change it whenever their choice or form changes.
 */
export const FOUND_RECIPE = "neuve-found-rows-v1";

/** Excerpts per section and per reading group, and each excerpt's lines and characters. */
export const FOUND_PER_SECTION = 2;
export const FOUND_PER_GROUP = 12;
export const FOUND_LINES = 20;
export const FOUND_CHARACTERS = 1_200;

/**
 * What a review with hybrid search freezes; absent, search is off. It names the search and the
 * hunks that had stored results when the run was requested. The run reads those hunks' results and
 * no others, so its record says what was missing, a run with search never answers for one without,
 * and results prepared later make a new run.
 */
export const HybridSearch = z.strictObject({
  rows: z.literal(FOUND_RECIPE),
  retriever: HybridConfig,
  /** The range's hunks that have a search query. */
  hunks: z.int().min(0),
  /** Of those, the IDs of the hunks with stored results: the only ones the run reads. */
  prepared: z.array(z.string()),
  /** Of those, the hunks whose search went without one of its members. */
  partial: z.int().min(0),
});
export type HybridSearch = z.infer<typeof HybridSearch>;

/** The stored results of each hunk that has a query, by hunk ID; searches nothing. */
const storedSearch = (
  hunks: ReadonlyArray<HunkRecord>,
  retriever: HybridConfig,
) =>
  Effect.gen(function* () {
    const index = indexRecipe(captureOutlineSource());
    const held = new Map<string, HunkLeads>();
    for (const hunk of hunks) {
      const found = yield* cachedLeads(hunk, retriever, index);
      if (Option.isSome(found)) held.set(hunk.hunkId, found.value);
    }
    return held;
  });

/**
 * What a request with hybrid search freezes for a range, over the range manifest the review reads.
 * Refused when no hunk has stored results.
 */
export const hybridSearchFor = (input: {
  readonly repository: string;
  readonly range: { readonly baseOid: string; readonly headOid: string };
  /** The range as the person wrote it, for the command that prepares it. */
  readonly rangeText: string;
  readonly settings: ManifestSettings;
  readonly retriever: HybridConfig;
}) =>
  Effect.gen(function* () {
    const manifest = yield* frontManifest(
      input.repository,
      input.range,
      input.settings,
      captureOutlineSource(),
    );
    const queried = manifest.value.hunks.filter(
      (hunk) => hunk.query !== null,
    ).length;
    const held = yield* storedSearch(manifest.value.hunks, input.retriever);
    if (queried > 0 && held.size === 0)
      return yield* Effect.fail(
        new Error(
          `hybrid search has no prepared results for any of the range's ${queried} hunk(s), so no review was requested. Prepare them with: neuve hybrid prepare --range ${input.rangeText} (or wait for commit-time preparation still listed by neuve jobs)`,
        ),
      );
    return {
      rows: FOUND_RECIPE,
      retriever: input.retriever,
      hunks: queried,
      prepared: [...held.keys()],
      partial: [...held.values()].filter((entry) => entry.note !== undefined)
        .length,
    } satisfies HybridSearch;
  });

/** The old-side lines the range removes or replaces, by path. */
const removedLines = (manifest: RangeManifest) => {
  const removed = new Map<string, Set<number>>();
  for (const hunk of manifest.hunks) {
    if (hunk.kind !== "text" || hunk.oldPath === null) continue;
    const lines = removed.get(hunk.oldPath) ?? new Set<number>();
    removed.set(hunk.oldPath, lines);
    let line = hunk.oldStart;
    for (const row of hunk.text.split("\n").slice(1)) {
      if (row.startsWith("-")) lines.add(line++);
      else if (row.startsWith(" ")) line++;
    }
  }
  return removed;
};

/** The merge base's line for a head line of a file, or undefined for a line the range added. */
const baseLine = (manifest: RangeManifest, path: string, line: number) => {
  let shift = 0;
  for (const hunk of manifest.hunks) {
    if (hunk.kind !== "text" || hunk.newPath !== path) continue;
    let before = hunk.oldStart;
    let after = hunk.newStart;
    for (const row of hunk.text.split("\n").slice(1)) {
      if (row.startsWith("+")) {
        if (after++ === line) return undefined;
      } else if (row.startsWith("-")) before++;
      else if (row.startsWith(" ")) {
        if (after === line) return before;
        before++;
        after++;
      }
    }
    if (line >= after) shift = before - after;
  }
  return line + shift;
};

/** A caller or test row's head place as the merge base holds it, if it does. */
const basePlace = (
  manifest: RangeManifest,
  { path, line }: { readonly path: string; readonly line: number | null },
) => {
  const at = line === null ? undefined : baseLine(manifest, path, line);
  const renamed = manifest.hunks.find((hunk) => hunk.newPath === path);
  return at === undefined ? [] : [{ path: renamed?.oldPath ?? path, line: at }];
};

const clip = (text: string, limit: number) => {
  let out = "";
  for (const point of text) {
    if (out.length + point.length > limit) break;
    out += point;
  }
  return out;
};

/**
 * A group's evidence with its excerpts: for each section, in reading order, the best stored results
 * of the prepared hunks it holds, by reranker rank. A result is left out when it is in one of the group's own
 * files, is no longer that blob at that path in the merge base (it was searched in an earlier
 * commit's tree), covers a line the range removes or replaces, holds a line a caller or test row
 * already shows, or is already shown in the group.
 */
export const withFound = (input: {
  readonly repository: string;
  readonly plan: ReadingPlan;
  readonly manifest: RangeManifest;
  readonly evidence: GroupEvidence;
  readonly search: Pick<HybridSearch, "retriever" | "prepared">;
}) =>
  Effect.gen(function* () {
    const { plan, manifest, evidence, search } = input;
    const byKey = new Map(plan.sections.map((s) => [s.key, s]));
    const sections = readingOrder(plan, evidence.group).map((key) =>
      byKey.get(key)!,
    );
    const ids = new Set(sections.flatMap((section) => section.hunkIds));
    const hunks = manifest.hunks.filter((hunk) => ids.has(hunk.hunkId));
    const prepared = new Set(search.prepared);
    const held = yield* storedSearch(
      hunks.filter((hunk) => prepared.has(hunk.hunkId)),
      search.retriever,
    );
    const base = new Map(
      (yield* lsTree(input.repository, manifest.range.baseTree)).map(
        (entry) => [entry.path, entry.oid],
      ),
    );
    const own = new Set(
      hunks.flatMap((hunk) => [hunk.oldPath, hunk.newPath]).filter(Boolean),
    );
    const removed = removedLines(manifest);
    const rows = evidence.sections
      .flatMap((section) => section.rows)
      .flatMap((row) => basePlace(manifest, row));
    const taken = new Set<string>();
    const stale = new Set<string>();
    const usable = ({ identity }: SearchResult) => {
      const { path, startLine, endLine, chunkId, blobOid } = identity;
      if (own.has(path) || taken.has(chunkId)) return false;
      if (base.get(path) !== blobOid) {
        stale.add(chunkId);
        return false;
      }
      const inside = (line: number) => line >= startLine && line <= endLine;
      return (
        ![...(removed.get(path) ?? [])].some(inside) &&
        !rows.some((row) => row.path === path && inside(row.line))
      );
    };
    const chosen = new Map<string, Array<SearchResult>>();
    for (const section of sections) {
      const ranked = section.hunkIds
        .flatMap((hunkId) => held.get(hunkId)?.results ?? [])
        .sort(
          (a, b) =>
            a.retrieval.rank - b.retrieval.rank ||
            b.retrieval.score - a.retrieval.score,
        );
      const picked: Array<SearchResult> = [];
      for (const result of ranked) {
        if (picked.length >= FOUND_PER_SECTION || taken.size >= FOUND_PER_GROUP)
          break;
        if (!usable(result)) continue;
        taken.add(result.identity.chunkId);
        picked.push(result);
      }
      if (picked.length > 0) chosen.set(section.key, picked);
    }
    const blobs = yield* readBlobs(input.repository, [
      ...new Set(
        [...chosen.values()].flat().map((result) => result.identity.blobOid),
      ),
    ]);
    const excerpt = ({
      identity,
      enclosing,
    }: SearchResult): ReadonlyArray<FoundRow> => {
      const bytes = blobs.get(identity.blobOid);
      if (bytes === undefined) return [];
      const text = clip(
        splitLines(new TextDecoder().decode(bytes))
          .slice(
            identity.startLine - 1,
            Math.min(identity.endLine, identity.startLine - 1 + FOUND_LINES),
          )
          .join("")
          .replace(/\n$/, ""),
        FOUND_CHARACTERS,
      );
      return text === ""
        ? []
        : [
            {
              path: identity.path,
              startLine: identity.startLine,
              name: enclosing.name,
              text,
            },
          ];
    };
    const listed = new Map(evidence.sections.map((s) => [s.key, s]));
    let shown = 0;
    for (const [key, results] of chosen) {
      const found = results.flatMap(excerpt);
      if (found.length === 0) continue;
      shown += found.length;
      listed.set(key, {
        ...(listed.get(key) ?? { key, relations: "not-read", rows: [] }),
        found,
      });
    }
    return {
      ...evidence,
      sections: [...listed.values()],
      search: {
        hunks: hunks.filter((hunk) => hunk.query !== null).length,
        prepared: held.size,
        stale: stale.size,
        shown,
      },
    } satisfies GroupEvidence;
  });
