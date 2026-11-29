import type { OutlineSource } from "./graph-outline.ts";
import { cpuKeyedPool, cpuConcurrency } from "./budget/cpu.ts";
import { timePrecomputeItem } from "./telemetry.ts";
import { codeCheckpoint } from "./code-work.ts";
import { Context, Effect, Option } from "effect";
import { z } from "zod";
import { Computations, sha256Hex } from "@neuve/records-core";
import type { SubmittedBranchReview } from "@neuve/records-schema";
import {
  DecisionRangesError,
  projectSubmittedChangedRanges,
  type AccountingQualification,
  type ChangedRange,
  type SubmittedHunkWithChangedRanges,
} from "@neuve/review-rules";
import { ChangeFact, changeFacts } from "./change-facts.ts";
import {
  DECLARATION_READERS,
  LINGUIST_READER_RECIPE,
  Suggestion,
  readDeclarations,
} from "./declarations.ts";
import {
  diffTrees,
  lsTree,
  mergeBase,
  treeOf,
  type DiffFile,
} from "./git-objects.ts";
import { HunkRecord, QUERY_RECIPE, describeHunks } from "./hunks.ts";
import { LeadConcurrency } from "./leads.ts";
import { DEFAULT_RETRIEVER, Bm25Config, RetrieverConfig } from "./retriever.ts";
import {
  indexRecipe,
  jsonComputation,
  retrySharedAttempt,
  storedOutputs,
} from "./search-index.ts";
import { step } from "./telemetry.ts";

export interface PrecomputeProgress {
  readonly phase: string;
  readonly files: number;
  readonly hunks: number;
}
export const ManifestProgress = Context.Reference<
  (progress: PrecomputeProgress) => void
>("@neuve/harness/ManifestProgress", { defaultValue: () => () => {} });

/**
 * The range manifest, stored under its base, head and merge-base OIDs: the range diff's hunks
 * against the merge base, each with its owned ranges and sides from the shared review rules, its
 * allowance (the route's window times the allowance share, divided across the range by changed
 * lines, with a floor), its declared kinds as suggestions and its Q1 query; and the change facts as
 * citable facts. It is what the review's front path reads.
 */

/**
 * The allowance share: the part of the route's window that the counted hunks divide between them,
 * in proportion to each one's changed lines.
 */
export const ALLOWANCE_SHARE = 0.5;
/** The allowance floor: every hunk gets at least this many tokens. */
export const ALLOWANCE_FLOOR = 4_000;

const Allowance = {
  allowanceShare: z.number().gt(0).max(1),
  allowanceFloor: z.int().min(0),
  /** The route's model window W, which the allowance share multiplies. */
  window: z.int().min(1),
};

/**
 * What the review's front path reads with the range manifest, beside the range and the recipes:
 * the allowance's terms and the BM25 parameters keyed with it.
 */
export const FrontSettings = z.strictObject({
  ...Allowance,
  /**
   * BM25's parameters: the frozen retriever's own when it is BM25 (a stored frozen candidate's
   * fallback), else the default.
   */
  search: Bm25Config,
});
export type FrontSettings = z.infer<typeof FrontSettings>;

/**
 * A request's Precompute settings, as the request freezes them. Every new request freezes the
 * default `retriever`, whose BM25 parameters key the manifest; a stored request may name another
 * one and `graphWaitMs`, which nothing reads.
 */
export const ManifestSettings = z.strictObject({
  ...Allowance,
  retriever: RetrieverConfig,
  graphWaitMs: z.int().min(1).max(600_000).optional(),
});
export type ManifestSettings = z.infer<typeof ManifestSettings>;

/** The BM25 parameters a request's retriever keys the manifest with (`FrontSettings.search`). */
const searchRetriever = (leads: RetrieverConfig): Bm25Config =>
  leads.id === "bm25"
    ? leads
    : leads.id === "frozen"
      ? leads.fallback
      : DEFAULT_RETRIEVER;

/** The manifest's settings only, so its key and content never hold the retriever. */
export const frontSettings = (
  settings: ManifestSettings | FrontSettings,
): FrontSettings => ({
  allowanceShare: settings.allowanceShare,
  allowanceFloor: settings.allowanceFloor,
  window: settings.window,
  search:
    "retriever" in settings
      ? searchRetriever(settings.retriever)
      : settings.search,
});

export const defaultManifestSettings = (window: number): ManifestSettings => ({
  retriever: DEFAULT_RETRIEVER,
  allowanceShare: ALLOWANCE_SHARE,
  allowanceFloor: ALLOWANCE_FLOOR,
  window,
});

const OwnedRange = z.strictObject({
  side: z.enum(["old", "new"]),
  startLine: z.int().min(0),
  lineCount: z.int().min(0),
});

export const ManifestHunk = z.strictObject({
  ...HunkRecord.shape,
  /** The changed ranges this hunk owns, with their side, from `@neuve/review-rules`. */
  ownedRanges: z.array(OwnedRange),
  /** The rules' accounting qualifications (binary, metadata, context-only). */
  qualifications: z.array(
    z.strictObject({ kind: z.string(), detail: z.string() }),
  ),
  declared: z.array(Suggestion),
  /** Whether its changed lines count in the review lines (declared generated files do not). */
  countsTowardReviewLines: z.boolean(),
  allowance: z.strictObject({
    tokens: z.int().min(0),
    /** The exact computed share before the floor, so each hunk can also be measured at it. */
    exactShare: z.number().min(0),
    floored: z.boolean(),
  }),
});
export type ManifestHunk = z.infer<typeof ManifestHunk>;

export const RangeManifest = z.strictObject({
  range: z.strictObject({
    baseOid: z.string(),
    headOid: z.string(),
    mergeBase: z.string(),
    baseTree: z.string(),
    headTree: z.string(),
  }),
  settings: FrontSettings,
  files: z.int().min(0),
  reviewLines: z.int().min(0),
  hunks: z.array(ManifestHunk),
  facts: z.array(ChangeFact),
  declarations: z.strictObject({
    readers: z.array(z.string()),
    gaps: z.array(z.string()),
  }),
  limitations: z.array(z.string()),
});
export type RangeManifest = z.infer<typeof RangeManifest>;

/** The range manifest's computation. Canonical Git diff settings: local configuration cannot change hunks. */
export const manifestSpec = (
  range: { readonly baseOid: string; readonly headOid: string },
  merge: string,
  settings: ManifestSettings | FrontSettings,
  source: OutlineSource,
): Computations.ComputationSpec => ({
  op: "harness.range-manifest",
  opVersion: 3,
  inputs: {
    base: `git-commit:${range.baseOid}`,
    head: `git-commit:${range.headOid}`,
    mergeBase: `git-commit:${merge}`,
  },
  config: {
    settings: frontSettings(settings),
    // The hunks' enclosing symbols and Q1 queries depend on them (`fileHunksSpec`).
    index: indexRecipe(source),
    query: QUERY_RECIPE,
    // The `linguist` reader's pinned standard and rules: its marks are in the hunks' `declared`.
    linguist: LINGUIST_READER_RECIPE,
  } as never,
});

/** File facts share blob pairs across commits, range heads and cycles. Paths, modes and
 * Git's binary decision also matter for renames, metadata and attribute changes. */
export const fileHunksSpec = (
  file: DiffFile,
  source: OutlineSource,
): Computations.ComputationSpec => ({
  op: "harness.file-hunks",
  opVersion: 2,
  inputs: {
    oldBlob: file.oldOid,
    newBlob: file.newOid,
    oldPath: file.oldPath,
    newPath: file.newPath,
    oldMode: file.oldMode,
    newMode: file.newMode,
    status: file.status,
    binary: file.binary,
    diff: sha256Hex(JSON.stringify(file.hunks.map((hunk) => hunk.text))),
  },
  config: { index: indexRecipe(source), query: QUERY_RECIPE },
});

export const fileHunks = (
  repository: string,
  files: ReadonlyArray<DiffFile>,
  source: OutlineSource,
) =>
  Effect.gen(function* () {
    const concurrency = yield* cpuConcurrency(yield* LeadConcurrency);
    const cached = yield* storedOutputs(
      files.map((file) => fileHunksSpec(file, source)),
      z.array(HunkRecord),
    );
    const missing = files.filter((_, index) => Option.isNone(cached[index]!));
    // Batch the Git and blob reads for cold files. Storing per file must not mean one
    // cat-file process per file in a large cold range.
    yield* codeCheckpoint;
    const described =
      missing.length === 0
        ? []
        : yield* cpuKeyedPool("precompute.hunks", concurrency, () =>
            describeHunks(repository, missing, source),
          );
    const byFile = new Map<string, Array<HunkRecord>>();
    const fileKey = (file: Pick<DiffFile, "oldPath" | "newPath">) =>
      `${file.oldPath ?? ""}\0${file.newPath ?? ""}`;
    for (const hunk of described) {
      const key = fileKey(hunk);
      const list = byFile.get(key) ?? [];
      list.push(hunk);
      byFile.set(key, list);
    }
    const report = yield* ManifestProgress;
    let finished = 0;
    let hunkCount = 0;
    const results = yield* Effect.forEach(
      files,
      (file, index) => {
        const held = cached[index]!;
        const read = Option.isSome(held)
          ? Effect.succeed(held.value)
          : Effect.map(
              jsonComputation(
                fileHunksSpec(file, source),
                z.array(HunkRecord),
                Effect.succeed(byFile.get(fileKey(file)) ?? []),
              ),
              (result) => result.value,
            );
        return Effect.tap(
          Effect.andThen(
            codeCheckpoint,
            timePrecomputeItem("file-hunks", read, () =>
              Option.isSome(held) ? "cached" : "computed",
            ),
          ),
          (hunks) =>
            Effect.sync(() => {
              finished++;
              hunkCount += hunks.length;
              report({
                phase: "hunks",
                files: finished,
                hunks: hunkCount,
              });
            }),
        );
      },
      { concurrency },
    );
    yield* Effect.annotateCurrentSpan({
      "harness.files.computed": missing.length,
      "harness.files.reused": files.length - missing.length,
    });
    return results.flat();
  });

/**
 * The shared rules' input for the range. `SubmittedHunk` requires a lane, which no stage has
 * assessed at Precompute; the rules used here (changed ranges) never read it, and the manifest
 * never carries it.
 */
export const rulesSubmission = (
  range: RangeManifest["range"],
  hunks: ReadonlyArray<HunkRecord>,
): SubmittedBranchReview => {
  const files = new Map<string, Array<HunkRecord>>();
  for (const hunk of hunks) {
    const key = `${hunk.oldPath ?? ""}\0${hunk.newPath ?? ""}`;
    files.set(key, [...(files.get(key) ?? []), hunk]);
  }
  const lane = "agentic" as const;
  return {
    repository: "repository",
    branch: range.headOid,
    baseBranch: range.baseOid,
    baseRevisionId: range.baseOid,
    mergeBaseRevisionId: range.mergeBase,
    revisionId: range.headOid,
    snapshotKind: "committed",
    workingTreeDirty: false,
    limitations: [],
    files: [...files.values()].map((list) => {
      const first = list[0] as HunkRecord;
      return {
        status: first.status,
        oldPath: first.oldPath,
        newPath: first.newPath,
        oldMode: first.oldMode,
        newMode: first.newMode,
        binary: first.kind === "binary",
        hunkIds: list.map((hunk) => hunk.hunkId),
      };
    }),
    hunks: hunks.map((hunk) => ({
      hunkId: hunk.hunkId,
      lane,
      kind: hunk.kind,
      path: hunk.path,
      oldPath: hunk.oldPath,
      newPath: hunk.newPath,
      oldRange:
        hunk.kind === "text"
          ? { startLine: hunk.oldStart, lineCount: hunk.oldLines }
          : null,
      newRange:
        hunk.kind === "text"
          ? { startLine: hunk.newStart, lineCount: hunk.newLines }
          : null,
      text: hunk.text,
    })),
    inventory: {
      revisionId: range.headOid,
      hunks: hunks.map((hunk) => ({ hunkId: hunk.hunkId, lane })),
    },
  };
};

/** Each hunk's owned ranges and qualifications, or a limitation when the rules refuse the range. */
const ownership = (
  range: RangeManifest["range"],
  hunks: ReadonlyArray<HunkRecord>,
) => {
  try {
    const projected = projectSubmittedChangedRanges(
      rulesSubmission(range, hunks),
    );
    return {
      byHunk: new Map(projected.hunks.map((hunk) => [hunk.hunkId, hunk])),
      limitations: projected.source.unavailableSource.map(
        (entry) => `review rules: ${entry.kind}: ${entry.detail}`,
      ),
    };
  } catch (error) {
    if (!(error instanceof DecisionRangesError)) throw error;
    return {
      byHunk: new Map<string, SubmittedHunkWithChangedRanges>(),
      limitations: [
        `review rules refused the range (${error.reason}${error.hunkId === undefined ? "" : `, hunk ${error.hunkId}`}): ${error.detail}; no owned ranges`,
      ],
    };
  }
};

/** Computes the manifest; `frontManifest` stores it. */
const computeManifest = (
  repository: string,
  range: { readonly baseOid: string; readonly headOid: string },
  merge: string,
  trees: RangeTrees,
  settings: ManifestSettings | FrontSettings,
  source: OutlineSource,
) =>
  Effect.gen(function* () {
    const report = yield* ManifestProgress;
    const { baseTree, headTree } = trees;
    // Each sub-step is a span under Precompute's: counts and labels only, never source.
    const files = yield* step(
      "harness.precompute.range-diff",
      diffTrees(repository, merge, range.headOid),
      (value) => ({ "harness.files": value.length }),
    );
    const hunks = yield* step(
      "harness.precompute.hunks",
      fileHunks(repository, files, source),
      (value) => ({ "harness.hunks": value.length }),
    );
    report({ phase: "hunks", files: files.length, hunks: hunks.length });
    const manifestRange = {
      baseOid: range.baseOid,
      headOid: range.headOid,
      mergeBase: merge,
      baseTree,
      headTree,
    };
    const { headListing, baseListing } = yield* step(
      "harness.precompute.listings",
      Effect.all({
        headListing: lsTree(repository, headTree),
        baseListing: lsTree(repository, baseTree),
      }),
      (value) => ({
        "harness.head_entries": value.headListing.length,
        "harness.base_entries": value.baseListing.length,
      }),
    );
    const atHead = hunks.filter((hunk) => hunk.newPath !== null);
    const deleted = hunks.filter((hunk) => hunk.newPath === null);
    const headPaths = new Set(atHead.map((hunk) => hunk.path));
    const { headDeclarations, baseDeclarations } = yield* step(
      "harness.precompute.declarations",
      Effect.all({
        headDeclarations: readDeclarations({
          repository,
          revision: headTree,
          tree: headListing,
          paths: [...new Set(atHead.map((hunk) => hunk.path))],
          linguist: true,
        }),
        baseDeclarations: readDeclarations({
          repository,
          revision: baseTree,
          tree: baseListing,
          paths: [...new Set(deleted.map((hunk) => hunk.path))],
          // A deleted file's attributes are the head's; and a path the head side also has (a type
          // change) is Linguist's to decide at the head only, "no mark" included.
          linguist: true,
          linguistAttributesAt: headTree,
          linguistPaths: [
            ...new Set(
              deleted
                .map((hunk) => hunk.path)
                .filter((path) => !headPaths.has(path)),
            ),
          ],
        }),
      }),
    );
    const declared = new Map([
      ...baseDeclarations.byPath,
      ...headDeclarations.byPath,
    ]);
    const suggestionsOf = (hunk: HunkRecord) => declared.get(hunk.path) ?? [];
    const counts = (hunk: HunkRecord) =>
      !suggestionsOf(hunk).some((entry) => entry.kind === "generated");
    const reviewLines = hunks
      .filter(counts)
      .reduce((sum, hunk) => sum + hunk.added + hunk.deleted, 0);
    // Owned ranges, allowances and change facts. Plain code, as one span: its failure ends it too.
    return yield* step(
      "harness.precompute.assembly",
      Effect.sync(() => {
        const { byHunk, limitations } = ownership(manifestRange, hunks);
        const manifestHunks = hunks.map((hunk): ManifestHunk => {
          const lines = hunk.added + hunk.deleted;
          const countsToward = counts(hunk);
          const exactShare =
            countsToward && reviewLines > 0
              ? (settings.window * settings.allowanceShare * lines) /
                reviewLines
              : 0;
          const owned = byHunk.get(hunk.hunkId);
          return {
            ...hunk,
            ownedRanges: (owned?.changedRanges ?? []).map(
              (range: ChangedRange) => ({
                side: range.side,
                startLine: range.startLine,
                lineCount: range.lineCount,
              }),
            ),
            qualifications: (owned?.qualifications ?? []).map(
              (entry: AccountingQualification) => ({
                kind: entry.kind,
                detail: entry.detail,
              }),
            ),
            declared: [...suggestionsOf(hunk)],
            countsTowardReviewLines: countsToward,
            allowance: {
              tokens: Math.max(settings.allowanceFloor, Math.floor(exactShare)),
              exactShare: Number(exactShare.toFixed(3)),
              floored: Math.floor(exactShare) < settings.allowanceFloor,
            },
          };
        });
        return {
          range: manifestRange,
          settings: frontSettings(settings),
          files: files.length,
          reviewLines,
          hunks: manifestHunks,
          facts: [...changeFacts(hunks, { byPath: declared }, reviewLines)],
          declarations: {
            readers: [...DECLARATION_READERS],
            // Both calls' gaps, standing and run-time, each once, head's first.
            gaps: [
              ...new Set([...headDeclarations.gaps, ...baseDeclarations.gaps]),
            ],
          },
          limitations: [
            ...limitations,
            ...hunks
              .filter((hunk) => hunk.kind === "text" && hunk.query === null)
              .map(
                (hunk) =>
                  `hunk ${hunk.hunkId} (${hunk.path}): no query, its side's text is not readable`,
              ),
          ],
        } satisfies RangeManifest;
      }),
    );
  });

/** The range's base (merge-base) and head trees: what the two tree indexes are built from. */
interface RangeTrees {
  readonly baseTree: string;
  readonly headTree: string;
}

/**
 * The range manifest the review's front path reads, computed once per base, head and merge base and
 * reused afterwards.
 */
export const frontManifest = (
  repository: string,
  range: { readonly baseOid: string; readonly headOid: string },
  settings: ManifestSettings | FrontSettings,
  source: OutlineSource,
) =>
  Effect.gen(function* () {
    const merge = yield* step(
      "harness.precompute.merge-base",
      mergeBase(repository, range.baseOid, range.headOid),
    );
    const report = yield* ManifestProgress;
    report({ phase: "trees", files: 0, hunks: 0 });
    const trees = yield* step(
      "harness.precompute.trees",
      Effect.all({
        baseTree: treeOf(repository, merge),
        headTree: treeOf(repository, range.headOid),
      }),
    );
    const manifest = yield* timePrecomputeItem(
      "range-manifest",
      jsonComputation(
        manifestSpec(range, merge, settings, source),
        RangeManifest,
        computeManifest(repository, range, merge, trees, settings, source),
      ),
      (value) => value.status,
    );
    yield* Effect.annotateCurrentSpan(
      "harness.computation.status",
      manifest.status,
    );
    return manifest;
  }).pipe(
    retrySharedAttempt,
    Effect.withSpan("harness.precompute.manifest", {
      attributes: {
        "harness.base": range.baseOid,
        "harness.head": range.headOid,
      },
    }),
  );
