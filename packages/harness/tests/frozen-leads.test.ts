import { indexRecipe } from "../src/search-index.ts";
import { captureOutlineSource } from "../src/graph-outline.ts";
// A frozen candidate's leads are served under the candidate's name and its file's hash in the
// leads key, a hunk with no row gets BM25's leads named as BM25's, a changed file is refused, and an
// overlapping row serves at most one hunk.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Layer } from "effect";
import {
  Blobs,
  Computations,
  Store,
  storeLocationIn,
} from "@neuve/records-core";
import { assignRows, frozenKeyed, type FrozenRow } from "../src/frozen.ts";
import { cachedLeads, leadsSpec } from "../src/leads.ts";
import { defaultManifestSettings, rangeManifest } from "../src/manifest.ts";
import {
  DEFAULT_RETRIEVER,
  type FrozenConfig,
  type SearchResult,
} from "../src/retriever.ts";
import { setSearchRuntime } from "../src/search-config.ts";

const directory = mkdtempSync(join(tmpdir(), "harness-search-"));
afterAll(() => {
  setSearchRuntime({ frozen: new Map(), problems: {} });
  rmSync(directory, { recursive: true, force: true });
});
const repository = join(directory, "repo");
const git = (...args: Array<string>) => {
  const result = Bun.spawnSync(["git", "-C", repository, ...args], {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};
const commit = (message: string) => {
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.test",
    "commit",
    "-q",
    "-m",
    message,
  );
  return git("rev-parse", "HEAD");
};

const dense = "ŝtrïng ✓ ünïcödé ".repeat(8);
let base = "";
let head = "";
beforeAll(() => {
  Bun.spawnSync(["git", "init", "-q", repository]);
  mkdirSync(join(repository, "src"), { recursive: true });
  for (let i = 0; i < 40; i++)
    writeFileSync(
      join(repository, "src", `widget-${i}.ts`),
      `export function widget${i}(input: string): string {\n  return input + "${dense}${i}";\n}\n`,
    );
  writeFileSync(join(repository, "main.ts"), "export const main = 1;\n");
  base = commit("base");
  writeFileSync(
    join(repository, "main.ts"),
    'import { widget1 } from "./src/widget-1.ts";\nexport const main = widget1("x");\n',
  );
  writeFileSync(
    join(repository, "src", "widget-2.ts"),
    `export function widget2(input: string): string {\n  return input.trim();\n}\n`,
  );
  writeFileSync(
    join(repository, "src", "widget-3.ts"),
    `export function widget3(input: string): string {\n  return input.toUpperCase();\n}\n`,
  );
  writeFileSync(
    join(repository, "src", "widget-5.ts"),
    `export function widget5(input: string): string {\n  return input.toLowerCase();\n}\n`,
  );
  head = commit("change");
});

const storeLayer = (location: ReturnType<typeof storeLocationIn>) =>
  Computations.layer.pipe(
    Layer.provideMerge(Blobs.layer(location)),
    Layer.provideMerge(
      Layer.effectDiscard(Store.prepareForWrite).pipe(
        Layer.provideMerge(Store.layer(location, { create: true })),
      ),
    ),
    Layer.provideMerge(BunFileSystem.layer),
  );

const runIn = <A>(
  name: string,
  effect: Effect.Effect<
    A,
    unknown,
    Blobs.BlobStore | Computations.ComputationStore
  >,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(storeLayer(storeLocationIn(join(directory, name)))),
    ),
  );

test("a frozen candidate's leads, from the labelling side's all-hunks rows (no hunk ID, matched by diff text, else spans), carry its name and file hash; an unmatched hunk gets BM25's; a changed file is refused", async () => {
  const result = await runIn(
    "frozen-store",
    Effect.gen(function* () {
      const plain = (yield* rangeManifest(
        repository,
        { baseOid: base, headOid: head },
        defaultManifestSettings(1_000_000),
        captureOutlineSource(),
      )).value;
      const main = plain.hunks.find((hunk) => hunk.path === "main.ts")!;
      const other = plain.hunks.find(
        (hunk) => hunk.path === "src/widget-2.ts",
      )!;
      const spanned = plain.hunks.find(
        (hunk) => hunk.path === "src/widget-3.ts",
      )!;
      const gone = plain.hunks.find((hunk) => hunk.path === "src/widget-5.ts")!;
      const caseId = `repo:${base.slice(0, 8)}..${head.slice(0, 8)}`;
      // The rows as the labelling side's all-hunks mode writes them: no hunk ID.
      const rows = [
        {
          caseId,
          path: main.path,
          oldPath: main.oldPath,
          old: { start: main.oldStart, lines: main.oldLines },
          new: { start: main.newStart, lines: main.newLines },
          diffText: main.text.replace(/\n$/, ""),
          queryText: "path: main.ts",
          graph: { status: "answered" },
          regions: [
            ["src/widget-1.ts", 1, 3, "src/widget-1.ts#L1-L3", "code", 40, 0.9],
            ["gone.ts", 1, 2, "gone.ts#L1-L2", "code", 10, 0.8],
            ["src/widget-9.ts", 1, 3, "src/widget-9.ts#L1-L3", "code", 40, 0.7],
          ],
        },
        {
          // No diff text: matched by its spans.
          caseId,
          path: spanned.path,
          oldPath: spanned.oldPath,
          old: { start: spanned.oldStart, lines: spanned.oldLines },
          new: { start: spanned.newStart, lines: spanned.newLines },
          queryText: "path: src/widget-3.ts",
          graph: { status: "timeout" },
          regions: [
            ["src/widget-4.ts", 1, 3, "src/widget-4.ts#L1-L3", "code", 40, 0.5],
          ],
        },
        {
          // Every region outside the base tree.
          caseId,
          path: gone.path,
          oldPath: gone.oldPath,
          old: { start: gone.oldStart, lines: gone.oldLines },
          new: { start: gone.newStart, lines: gone.newLines },
          diffText: gone.text,
          regions: [["gone.ts", 1, 2, "gone.ts#L1-L2", "code", 10, 0.4]],
        },
      ];
      const file = join(directory, "R(H3-E0).jsonl.gz");
      const bytes = gzipSync(
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
      writeFileSync(file, bytes);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const frozen: FrozenConfig = {
        id: "frozen",
        candidate: "R(H3-E0)",
        sha256,
        fallback: DEFAULT_RETRIEVER,
      };
      setSearchRuntime({ frozen: new Map([[sha256, file]]), problems: {} });
      const settings = {
        ...defaultManifestSettings(1_000_000),
        retriever: frozen,
      };
      // The range's leads, which hold each hunk's.
      const manifest = (yield* rangeManifest(
        repository,
        { baseOid: base, headOid: head },
        settings,
        captureOutlineSource(),
      )).leads.value;
      const changed = yield* Effect.result(
        rangeManifest(
          repository,
          { baseOid: base, headOid: head },
          {
            ...settings,
            retriever: { ...frozen, sha256: "b".repeat(64) },
          },
          captureOutlineSource(),
        ),
      );
      return {
        main: manifest.hunks.find((hunk) => hunk.hunkId === main.hunkId)!,
        other: manifest.hunks.find((hunk) => hunk.hunkId === other.hunkId)!,
        spanned: manifest.hunks.find((hunk) => hunk.hunkId === spanned.hunkId)!,
        gone: manifest.hunks.find((hunk) => hunk.hunkId === gone.hunkId)!,
        // The leads were stored under the candidate's key with the range, not BM25's or another range's.
        storedUnderRange: (yield* cachedLeads(
          main,
          frozen,
          indexRecipe(captureOutlineSource()),
          frozenKeyed({ mergeBase: base, headOid: head }),
        ))._tag,
        storedWithoutRange: (yield* cachedLeads(
          main,
          frozen,
          indexRecipe(captureOutlineSource()),
        ))._tag,
        keys: {
          frozen: Computations.computationKey(
            leadsSpec(main, frozen, indexRecipe(captureOutlineSource())),
          ).key,
          bm25: Computations.computationKey(
            leadsSpec(
              main,
              DEFAULT_RETRIEVER,
              indexRecipe(captureOutlineSource()),
            ),
          ).key,
        },
        changed,
      };
    }),
  );
  const regions = (results: ReadonlyArray<SearchResult>) =>
    results.map(
      (entry) =>
        `${entry.identity.path}:${entry.identity.startLine}-${entry.identity.endLine} ${entry.retrieval.retriever} #${entry.retrieval.rank}`,
    );
  // The file's ranking, in order, under the candidate's name; a region not in the base is skipped.
  expect(regions(result.main.leads!.results)).toEqual([
    "src/widget-1.ts:1-3 R(H3-E0) #1",
    "src/widget-9.ts:1-3 R(H3-E0) #2",
  ]);
  expect(result.main.leads!.results[0]!.retrieval.score).toBe(0.9);
  expect(result.main.leads!.note).toBe(
    "1 region(s) of R(H3-E0)'s row were not in the base tree and were skipped",
  );
  // A row with no region in the base tree: BM25's leads, named as BM25's, and a note saying why.
  expect(result.gone.leads!.results.length).toBeGreaterThan(0);
  for (const entry of result.gone.leads!.results)
    expect(entry.retrieval.retriever).toBe("bm25");
  expect(result.gone.leads!.note).toBe(
    "none of the 1 region(s) in R(H3-E0)'s row for this hunk is in the base tree; these are bm25's leads",
  );
  expect(result.storedUnderRange).toBe("Some");
  expect(result.storedWithoutRange).toBe("None");
  expect(regions(result.spanned.leads!.results)).toEqual([
    "src/widget-4.ts:1-3 R(H3-E0) #1",
  ]);
  // A hunk the file has no row for: BM25's leads, named as BM25's.
  expect(result.other.leads!.results.length).toBeGreaterThan(0);
  for (const entry of result.other.leads!.results)
    expect(entry.retrieval.retriever).toBe("bm25");
  expect(result.other.leads!.note).toBe(
    "R(H3-E0)'s leads file has no row for this hunk; these are bm25's leads",
  );
  expect(result.keys.frozen).not.toBe(result.keys.bm25);
  expect(result.changed._tag).toBe("Failure");
  expect(String((result.changed as { failure: unknown }).failure)).toContain(
    "no frozen leads file with SHA-256 bbbbbbbbbbbb",
  );
}, 120_000);

test("an overlapping row serves at most one hunk, and never one another hunk matches exactly", () => {
  const hunk = (
    hunkId: string,
    newStart: number,
    newLines: number,
    text: string,
  ) => ({
    hunkId,
    path: "a.ts",
    kind: "text" as const,
    oldStart: newStart,
    oldLines: newLines,
    newStart,
    newLines,
    text,
  });
  const row = (start: number, lines: number, diffText?: string): FrozenRow => ({
    caseId: "repo:aaaaaaa..bbbbbbb",
    path: "a.ts",
    old: { start, lines },
    new: { start, lines },
    ...(diffText === undefined ? {} : { diffText }),
    regions: [],
  });
  const exact = row(10, 5, "@@ b @@");
  const shared = row(30, 10);
  const assigned = assignRows(
    [
      hunk("ha", 8, 6, "@@ a @@"), // overlaps `exact`, which hb matches by text
      hunk("hb", 10, 5, "@@ b @@"),
      hunk("hc", 31, 2, "@@ c @@"), // both hc and hd overlap `shared`
      hunk("hd", 35, 2, "@@ d @@"),
    ],
    [exact, shared],
  );
  expect(assigned.get("hb")).toEqual({ row: exact, how: "text" });
  expect(assigned.get("ha")).toBeUndefined();
  expect(assigned.get("hc")).toEqual({ row: shared, how: "overlap" });
  expect(assigned.get("hd")).toBeUndefined();
});
