// Why: hybrid search is shown to a review only when it was asked for. A run without it must do no
// search work and read no result, or every review would pay for an unmeasured feature; a run with it
// must show the excerpts to Assess, Lane review and the claim check and to no other step, within
// their bounds, and must never share a stored answer with a run without it. Real Git, the real task
// graph and a scripted model.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Layer } from "effect";
import {
  Blobs,
  Computations,
  Store,
  storeLocationIn,
} from "@neuve/records-core";
import { runKeyFor, type PipelineConfig } from "../src/config.ts";
import type { E0Runtime } from "../src/e0.ts";
import { lsTree } from "../src/git-objects.ts";
import type { GraphRuntime } from "../src/graph-search.ts";
import { captureOutlineSource } from "../src/graph-outline.ts";
import { HunkLeads, leadsSpec } from "../src/leads.ts";
import { defaultManifestSettings, frontManifest } from "../src/manifest.ts";
import {
  FOUND_CHARACTERS,
  FOUND_PER_GROUP,
  FOUND_PER_SECTION,
  hybridSearchFor,
  withFound,
} from "../src/readings/found.ts";
import { claimTask, claimVerifyStep } from "../src/readings/claims.ts";
import type { GroupEvidence } from "../src/readings/evidence.ts";
import type { ReadingPlan } from "../src/readings/plan.ts";
import { VERIFY_INPUT_CHARS } from "../src/verify.ts";
import type { SearchResult } from "../src/retriever.ts";
import { hybridConfigFor } from "../src/search-config.ts";
import { indexRecipe, jsonComputation } from "../src/search-index.ts";
import {
  runReview,
  textOf,
  toolTurn,
  type Answer,
} from "./fixtures/pi-review.ts";

const directory = mkdtempSync(join(tmpdir(), "hybrid-search-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const retriever = hybridConfigFor(
  {
    device: "cpu",
    e0: {} as E0Runtime,
    graph: {} as GraphRuntime,
    models: 1,
    limits: { minFreeDiskBytes: 1, maxSwapUsedBytes: Number.MAX_SAFE_INTEGER },
    reranker: { snapshot: "/r", worker: "/w", workerSha256: "f".repeat(64) },
  },
  {
    id: "graph",
    engine: {
      sha256: "b".repeat(64),
      provider: "fake",
      version: "0",
      identityRevision: "r",
    },
    profile: "full",
    topK: 50,
  },
);

const lines = (prefix: string, count: number) =>
  Array.from(
    { length: count },
    (_, at) => `export const ${prefix}${at + 1} = ${at + 1};`,
  ).join("\n") + "\n";
/** A file the change does not touch, which search finds. */
const RELATED = "src/related.ts";
const CHANGED = "src/limit.ts";
const base = {
  [CHANGED]: "export const limit = 1;\n",
  [RELATED]: lines("related", 90),
};
const head = { [CHANGED]: "export const limit = 2;\n" };

const result = (
  path: string,
  blobOid: string,
  startLine: number,
  rank: number,
): SearchResult => ({
  identity: {
    tree: "t".repeat(40),
    blobOid,
    path,
    startLine,
    endLine: startLine + 29,
    chunkId: `${path}:${startLine}:${blobOid}`,
    recipe: "r",
  },
  kind: "undeclared",
  language: "TypeScript",
  capability: "fixture",
  enclosing: { kind: "window", name: null, headingPath: [] },
  callables: [],
  identifiers: { specific: [], from: "word-tokens" },
  neighbours: { previous: null, next: null, outline: path },
  retrieval: {
    retriever: "hybrid",
    querySha256: "0".repeat(64),
    rank,
    score: 1 / rank,
    tokens: 10,
  },
  coverage: { vectors: "current", stale: false },
});

/**
 * Stores, as commit preparation would, every hunk's search results: first one in the changed file
 * and one searched in another version of the related file, which must both be left out, then three
 * regions of the related file.
 */
const prepare = async (
  {
    repository,
    baseOid,
    headOid,
    config,
    records,
  }: Parameters<NonNullable<Parameters<typeof runReview>[0]["configure"]>>[0],
  found: "related" | "own-only" = "related",
) => {
  const source = captureOutlineSource();
  const search = await Effect.runPromise(
    Effect.gen(function* () {
      const manifest = yield* frontManifest(
        repository,
        { baseOid, headOid },
        defaultManifestSettings(config.route.window),
        source,
      );
      const tree = yield* lsTree(repository, manifest.value.range.baseTree);
      const oid = (path: string) =>
        tree.find((entry) => entry.path === path)!.oid;
      const input = {
        repository,
        range: { baseOid, headOid },
        rangeText: "base..head",
        settings: config.precompute!,
        retriever,
      };
      const refused = yield* Effect.flip(hybridSearchFor(input));
      expect(String(refused)).toContain(
        "neuve hybrid prepare --range base..head",
      );
      for (const hunk of manifest.value.hunks)
        yield* jsonComputation(
          leadsSpec(hunk, retriever, indexRecipe(source)),
          HunkLeads,
          Effect.succeed({
            tree: manifest.value.range.baseTree,
            querySha256: hunk.query!.sha256,
            millis: 1,
            results: [
              result(CHANGED, oid(CHANGED), 1, 1),
              ...(found === "own-only"
                ? []
                : [
                    result(RELATED, "e".repeat(40), 1, 2),
                    result(RELATED, oid(RELATED), 1, 3),
                    result(RELATED, oid(RELATED), 31, 4),
                    result(RELATED, oid(RELATED), 61, 5),
                  ]),
            ],
          }),
        );
      return yield* hybridSearchFor(input);
    }).pipe(Effect.provide(records)),
  );
  return { ...config, hybridSearch: search };
};

const claim = "The limit is now two and a caller still assumes one.";
const answer: Answer = (agent, _messages, hunks) => {
  const submit = (
    name: string,
    args: Parameters<typeof toolTurn>[0][number]["args"],
  ) => toolTurn([{ name, id: agent, args }]);
  if (agent === "frame")
    return submit("submit_frame", {
      goal: "Raise the limit",
      stratum: "nothing",
      sourceIds: [],
      doneWhen: [
        { text: "The limit is two.", candidateId: null, sectionId: null },
      ],
    });
  if (agent === "map")
    return submit("submit_map", {
      groups: [
        {
          label: "Raise the limit",
          why: "The changed constant raises the limit.",
          tier: "core",
          doneWhen: ["D1"],
          entries: hunks.map((_, i) => `f${i + 1}`),
        },
      ],
    });
  if (agent.startsWith("assess."))
    return submit("submit_assess", {
      classes: [],
      factors: [],
      requirements: [],
      impact: [],
    });
  if (agent.startsWith("lane-review."))
    return submit("submit_review", {
      files: [{ f: 1, checked: "Checked the new value.", rows: null }],
      sections: { a: [], r: [1], u: [] },
      comments: [
        {
          s: 1,
          side: "new",
          start: 1,
          end: 1,
          kind: "defect",
          effect: null,
          t: claim,
          cites: ["1n1"],
          fails: "A caller that assumes one reads two.",
          row: null,
          evidenceAnchors: [],
        },
      ],
      unsure: [],
      notAsked: [],
      crossBatchClaims: [],
    });
  if (agent.startsWith("verify.claim."))
    return submit("submit_verify", {
      decision: "keep",
      reason: "The pinned source shows the constant is two.",
    });
  if (agent.startsWith("brief.") || agent.startsWith("digest."))
    return fauxAssistantMessage("No briefing.");
  throw new Error(`No fixture answer for ${agent}`);
};

const review = (
  name: string,
  configure?: Parameters<typeof runReview>[0]["configure"],
) =>
  runReview({
    directory: join(directory, name),
    base,
    head,
    message: "Raise the limit to two",
    answer,
    ...(configure === undefined ? {} : { configure }),
  });

const SEARCH_SPANS =
  /^harness\.(hybrid|leads|retriever|prewarm|graph\.search)\b/;
const shownTo = (agent: string) =>
  /^(assess|lane-review|verify\.claim)\./.test(agent);
const found = (text: string) =>
  text.match(/found by search, base revision: src\//g)?.length ?? 0;

test("without the flag a review searches nothing, and reads none of the results prepared for it", async () => {
  // The results are stored, as commit preparation leaves them, and the run is not asked for them.
  const off = await review("off", async (input) => {
    await prepare(input);
    return input.config;
  });
  expect(off.outcome.status).toBe("completed");
  const records = off.log.read();
  expect(records.filter((r) => r.type === "search.rows")).toEqual([]);
  expect(
    records.filter(
      (r) => r.type === "span" && SEARCH_SPANS.test(String(r["name"])),
    ),
  ).toEqual([]);
  expect(await off.lookup("harness.hunk-leads")).toHaveLength(1);
  expect(off.sent.map(({ messages }) => textOf(messages)).join()).not.toContain(
    "found by search",
  );
}, 60_000);

test("with the flag Assess, Lane review and the claim check are shown bounded excerpts, and no other step", async () => {
  const on = await review("on", prepare);
  expect(on.outcome.status).toBe("completed");
  const agents = on.sent.map((sent) => sent.agent);
  for (const prefix of ["frame", "map", "assess.", "lane-review.", "verify."])
    expect(agents.some((agent) => agent.startsWith(prefix))).toBe(true);
  for (const { agent, messages } of on.sent) {
    const text = textOf(messages);
    if (!shownTo(agent)) {
      expect({ agent, found: found(text) }).toEqual({ agent, found: 0 });
      continue;
    }
    // Two of the three usable regions: the per-section bound, best ranked first. The changed file
    // and the region of another blob are never shown.
    expect({ agent, found: found(text) }).toEqual({
      agent,
      found: FOUND_PER_SECTION,
    });
    expect(text).toContain(`${RELATED} from line 1`);
    expect(text).toContain(`${RELATED} from line 31`);
    expect(text).not.toContain(`${RELATED} from line 61`);
    expect(text).not.toContain(`base revision: ${CHANGED}`);
    expect(text).toContain("found 1\\texport const related1 = 1;");
    // Twenty lines of a thirty-line region.
    expect(text).toContain("export const related20 = 20;");
    expect(text).not.toContain("export const related21 = 21;");
    // Lane review weighs the excerpts and may rest a comment on them; Assess and the claim check
    // are told they may be unrelated.
    expect(text).toContain(
      agent.startsWith("lane-review.")
        ? "Weigh whether it bears on the section"
        : "It may be unrelated",
    );
  }
  // One row from each reading that used the group's one decision, the second reading it stored.
  const row = expect.objectContaining({
    hunks: 1,
    prepared: 1,
    stale: 1,
    shown: 2,
  });
  expect(on.log.read().filter((r) => r.type === "search.rows")).toEqual([
    row,
    row,
  ]);
  // The excerpts are within each hunk's token allowance.
  expect(FOUND_PER_SECTION * FOUND_CHARACTERS).toBeLessThan(
    Math.min(...on.manifest.hunks.map((hunk) => hunk.allowance.tokens)) * 4,
  );
  expect(FOUND_PER_GROUP).toBeGreaterThanOrEqual(FOUND_PER_SECTION);
}, 60_000);

// Why: a group search found nothing to show reads the same text in both kinds of run, so only the
// step's key keeps a run with search from reusing the answer of a run without it.
test("Assess, Lane review and the claim check key apart even when shown the same text", async () => {
  const keys = async (name: string, configure?: typeof prepare) => {
    const run = await review(name, configure);
    expect(run.outcome.status).toBe("completed");
    const of = async (op: string) =>
      (await run.lookup(op)).map((computation) => computation.key);
    return {
      sent: run.sent
        .filter(({ agent }) => agent.startsWith("assess."))
        .map(({ messages }) => textOf(messages).includes("found by search")),
      assess: await of("harness.assess"),
      laneReview: await of("harness.lane-review"),
      claim: await of("harness.verify-claim"),
    };
  };
  // Results only in the changed file: prepared, and all left out.
  const off = await keys("same-off");
  const on = await keys("same-on", (input) => prepare(input, "own-only"));
  expect(on.sent.length).toBeGreaterThan(0);
  expect(on.sent).not.toContain(true);
  for (const step of ["assess", "laneReview", "claim"] as const) {
    expect(off[step].length).toBeGreaterThan(0);
    expect(on[step]).toHaveLength(off[step].length);
    expect(on[step].filter((key) => off[step].includes(key))).toEqual([]);
  }
}, 60_000);

// Why: a stored answer is found by its key alone, so the two kinds of run must differ in the run's
// key, and results prepared later must make a new run.
test("a run with search has its own key, which follows what was prepared", () => {
  const range = {
    baseRef: "main",
    baseOid: "a".repeat(40),
    headOid: "b".repeat(40),
  };
  return runReview({
    directory: join(directory, "keys"),
    base,
    head,
    message: "Raise the limit to two",
    answer,
    configure: async (input) => {
      const on = await prepare(input);
      const off: PipelineConfig = input.config;
      expect(on.precompute).toEqual(off.precompute!);
      const later = {
        ...on,
        hybridSearch: {
          ...on.hybridSearch!,
          prepared: [...on.hybridSearch!.prepared, "another-hunk"],
        },
      };
      expect(
        new Set([off, on, later].map((config) => runKeyFor(range, config)))
          .size,
      ).toBe(3);
      return off;
    },
  }).then((run) => expect(run.outcome.status).toBe("completed"));
}, 60_000);

// Why: the run key names what was prepared at the request, so a result that lands later must not
// reach the run, or two different sets of excerpts would share one key.
test("a run reads only the hunks that were prepared when it was requested", async () => {
  let frozen: ReadonlyArray<string> = [];
  const run = await runReview({
    directory: join(directory, "late"),
    base: {
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 1;\n",
      [RELATED]: lines("related", 90),
    },
    head: {
      "src/a.ts": "export const a = 2;\n",
      "src/b.ts": "export const b = 2;\n",
    },
    message: "Raise both",
    answer,
    configure: async ({ repository, baseOid, headOid, config, records }) => {
      const source = captureOutlineSource();
      return Effect.runPromise(
        Effect.gen(function* () {
          const manifest = yield* frontManifest(
            repository,
            { baseOid, headOid },
            defaultManifestSettings(config.route.window),
            source,
          );
          const oid = (yield* lsTree(
            repository,
            manifest.value.range.baseTree,
          )).find((entry) => entry.path === RELATED)!.oid;
          const store = (
            hunk: (typeof manifest.value.hunks)[number],
            start: number,
          ) =>
            jsonComputation(
              leadsSpec(hunk, retriever, indexRecipe(source)),
              HunkLeads,
              Effect.succeed({
                tree: manifest.value.range.baseTree,
                querySha256: hunk.query!.sha256,
                millis: 1,
                results: [result(RELATED, oid, start, 1)],
              }),
            );
          const [first, second] = manifest.value.hunks;
          yield* store(first!, 1);
          const search = yield* hybridSearchFor({
            repository,
            range: { baseOid, headOid },
            rangeText: "base..head",
            settings: config.precompute!,
            retriever,
          });
          frozen = search.prepared;
          yield* store(second!, 41);
          return { ...config, hybridSearch: search };
        }).pipe(Effect.provide(records)),
      );
    },
  });
  expect(frozen).toHaveLength(1);
  const rows = run.log.read().filter((r) => r.type === "search.rows");
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(row["prepared"]).toBe(1);
  const sent = run.sent.map(({ messages }) => textOf(messages)).join();
  expect(sent).toContain(`${RELATED} from line 1`);
  expect(sent).not.toContain(`${RELATED} from line 41`);
}, 60_000);

// Why: a result holding a line the change removes shows the model the old version of the change as
// code elsewhere, and one holding a caller's line repeats it. Caller rows carry head line numbers
// while results are regions of the merge base, so the two are only compared in the base's.
test("a result over a removed line, or over a caller's line in the base, is left out", async () => {
  const root = join(directory, "filters");
  const git = (...args: Array<string>) => {
    const run = Bun.spawnSync(["git", "-C", root, ...args]);
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  Bun.spawnSync(["git", "init", "-q", root]);
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git("add", "-A");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.test",
      "commit",
      "-qm",
      "c",
    );
    return git("rev-parse", "HEAD");
  };
  const baseOid = commit({
    [CHANGED]: "export const limit = 1;\n",
    [RELATED]: lines("related", 90),
  });
  // Ten lines added at the top, and base line 45 replaced: base line n is head line n + 10.
  const headOid = commit({
    [CHANGED]: "export const limit = 2;\n",
    [RELATED]:
      lines("added", 10) +
      lines("related", 90).replace("related45 = 45", "related45 = 0"),
  });
  const location = storeLocationIn(join(directory, "filters-store"));
  const source = captureOutlineSource();
  const decided = await Effect.runPromise(
    Effect.andThen(
      Store.prepareForWrite,
      Effect.gen(function* () {
        const manifest = (yield* frontManifest(
          root,
          { baseOid, headOid },
          defaultManifestSettings(1_000_000),
          source,
        )).value;
        const oid = (yield* lsTree(root, manifest.range.baseTree)).find(
          (entry) => entry.path === RELATED,
        )!.oid;
        const hunk = manifest.hunks.find((h) => h.path === CHANGED)!;
        yield* jsonComputation(
          leadsSpec(hunk, retriever, indexRecipe(source)),
          HunkLeads,
          Effect.succeed({
            tree: manifest.range.baseTree,
            querySha256: hunk.query!.sha256,
            millis: 1,
            // Lines 1-30, 31-60 (holds the removed line 45) and 61-90.
            results: [61, 31, 1].map((start, at) =>
              result(RELATED, oid, start, at + 1),
            ),
          }),
        );
        return yield* withFound({
          repository: root,
          plan: {
            groups: [{ id: "g", keys: ["s"], paths: [CHANGED] }],
            sections: [{ key: "s", path: CHANGED, hunkIds: [hunk.hunkId] }],
          } as unknown as ReadingPlan,
          manifest,
          evidence: {
            group: "g",
            sections: [
              {
                key: "s",
                relations: "partial",
                // Head line 99 is base line 89: inside 61-90 only once it is the base's.
                rows: [{ path: RELATED, line: 99 }],
              },
            ],
          } as unknown as GroupEvidence,
          search: { retriever, prepared: [hunk.hunkId] },
        });
      }),
    ).pipe(
      Effect.provide(
        Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
      ),
      Effect.provide(Store.layer(location, { create: true })),
      Effect.provide(BunFileSystem.layer),
    ),
  );
  expect(decided.sections[0]!.found?.map((row) => row.startLine)).toEqual([1]);
}, 60_000);

// Why: the claim check is bounded, and the source a claim cites is what it decides on. Excerpts
// found by search must take only the room left, or they would cut that source.
test("excerpts never shorten what the claim check is given of the claim and its cited source", () => {
  const comment = {
    path: CHANGED,
    side: "new" as const,
    startLine: 1,
    endLine: 1,
    text: claim,
    fails: "f",
    evidenceAnchors: [],
  };
  const reading = { text: "s".repeat(20_000) };
  const cited = [
    {
      anchor: {
        path: RELATED,
        side: "old" as const,
        startLine: 1,
        endLine: 900,
      },
      source: lines("related", 900),
    },
  ];
  const found = [
    { path: RELATED, startLine: 1, name: null, text: "q".repeat(1_200) },
  ];
  const without = claimTask(comment, reading, cited);
  const body = (task: string) => task.split("\n").slice(1, -1).join("\n");
  expect(body(claimTask(comment, reading, cited, found))).toStartWith(
    body(without),
  );
  expect(claimTask(comment, reading, cited, found).length).toBeLessThanOrEqual(
    VERIFY_INPUT_CHARS,
  );
  // With room, the excerpt is there, after the cited source.
  const roomy = claimTask(comment, { text: "short" }, [], found);
  expect(roomy).toContain(`found 1\t${"q".repeat(1_200)}`);
  expect(claimTask(comment, { text: "short" })).not.toContain("found by");

  // A cut request could lose its exception. Keep cited source, then whole clauses
  // that fit, and disclose the omission before any optional search results.
  const clauses = [
    `Requested: Report ${"x".repeat(VERIFY_INPUT_CHARS)} unless cancelled.\n`,
    "Excluded: Remote writes.\n",
  ];
  const small = [
    {
      anchor: { ...cited[0]!.anchor, endLine: 3 },
      source: lines("related", 3),
    },
  ];
  const retained = claimTask(
    comment,
    { text: "short" },
    small,
    found,
    undefined,
    clauses,
  );
  expect(retained.length).toBeLessThanOrEqual(VERIFY_INPUT_CHARS);
  expect(body(retained)).toStartWith(
    body(claimTask(comment, { text: "short" }, small)),
  );
  expect(retained).not.toContain("Requested: Report");
  expect(retained).toContain(
    "Excluded: Remote writes.\n[Some request clauses omitted.]",
  );
  // Uneven excerpts leave room after a truncated reading and a truncated
  // source. The additional clauses must not reduce either share.
  const doneWhen = { id: "D1", text: "Retain local writes." };
  const uneven = [...cited, ...small];
  const full = claimTask(comment, reading, uneven, found, doneWhen, [
    ...clauses,
    "[Some request clauses omitted.]\n",
  ]);
  expect(full.length).toBeLessThanOrEqual(VERIFY_INPUT_CHARS);
  expect(full).toContain("D1 Retain local writes.");
  expect(full.match(/\[Some request clauses omitted\.\]/g)).toHaveLength(1);
  expect(full).toContain(`${RELATED} (old) lines 1-900`);
  expect(full).not.toContain("Requested: Report");
  expect(body(full)).toStartWith(
    body(claimTask(comment, reading, uneven, [], doneWhen)),
  );

  // When only one request line fits, identify the cited row before an unrelated clause.
  const free =
    VERIFY_INPUT_CHARS -
    claimTask(comment, { text: "" }, [], [], doneWhen).length;
  const firstClause =
    "Assignment unresolved: [File 1 · hosted.md · Done when] Unrelated work.\n";
  const citedLabel = "D1 from [File 2 · local.md · Done when]\n";
  const narrow = {
    text: "z".repeat(free - firstClause.length - citedLabel.length + 1),
  };
  const citedLast = claimVerifyStep({
    key: "a".repeat(64),
    section: "limit",
    turnLimit: 1,
    comment,
    reading: narrow,
    doneWhen,
    request: {
      branchCycle: 1,
      writtenAt: "cycle-open",
      conditions: ["Unrelated work.", doneWhen.text].map((text, i) => ({
        text,
        conditionId: `c${i}`,
        source: "checklist",
        carriedFrom: null,
        applicableKinds: [],
        sourceRef: {
          path: i === 0 ? "hosted.md" : "local.md",
          section: "Done when",
          sectionId: null,
        },
      })),
      outOfScope: [],
      omitted: { conditions: 0, outOfScope: 0 },
    },
  }).spec.task;
  expect(citedLast.length).toBeLessThanOrEqual(VERIFY_INPUT_CHARS);
  expect(body(citedLast)).toStartWith(
    body(claimTask(comment, narrow, [], [], doneWhen)),
  );
  expect(citedLast).toContain(`${citedLabel}[Some request clauses omitted.]`);
  expect(citedLast).not.toContain("Unrelated work.");
  // When evidence fills the entire task, only the system can signal omissions.
  const saturated = claimVerifyStep({
    key: "a".repeat(64),
    section: "limit",
    turnLimit: 1,
    comment,
    reading,
    evidence: cited,
    found,
    doneWhen,
    request: {
      branchCycle: 1,
      writtenAt: "cycle-open",
      conditions: [],
      outOfScope: [{ itemId: "x", text: "Remote writes.", sourceRef: null }],
      omitted: { conditions: 1, outOfScope: 0 },
    },
  }).spec;
  expect(saturated.task.length).toBe(VERIFY_INPUT_CHARS);
  expect(saturated.task).toBe(claimTask(comment, reading, cited, [], doneWhen));
  expect(saturated.system).toContain(
    "If no clauses follow the cited source, the additional request was omitted",
  );
});
