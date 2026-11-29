import { existsSync } from "node:fs";
import { graphTestPrerequisite } from "../../../scripts/graph-test-prerequisite.ts";
import {
  captureOutlineSource,
  outlineExecutable,
} from "../src/graph-outline.ts";
// A lookup waits at most a short bound on the one shared build of a tree's search index, and the
// build carries on when its only waiter stops waiting (record 0016). The build is held with a
// deferred so each wait is deterministic:
// - `uses` git greps the tree with the reason `index-building` while the build is held, and a later
//   lookup takes the index the same build made;
// - `uses` waits at most one bound for the enclosing regions of the files it shows: a file whose
//   chunk computation is held shows its matches as ten-line windows, the computation runs once and
//   completes, and a later call names the regions;
// - with every shown file's chunks ready, `uses` answers the same on the git-grep and index routes;
// - a failed build still answers `index-unavailable`;
// - `defs` answers with a disclosed gap, keeps it for the same call in the attempt, and gives the
//   real answer in a later turn once the build has ended.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Context, Deferred, Effect, Fiber, Layer, Tracer } from "effect";
import {
  Blobs,
  Computations,
  Store,
  storeLocationIn,
} from "@neuve/records-core";
import * as L from "../src/lookups.ts";
import { defaultManifestSettings, rangeManifest } from "../src/manifest.ts";
import { runLogTracer, type RunLogRecord } from "../src/run-log.ts";
import { searchRuntime, setSearchRuntime } from "../src/search-config.ts";

const directory = mkdtempSync(join(tmpdir(), "harness-index-wait-"));
const runtimeBefore = searchRuntime();
afterAll(() => {
  setSearchRuntime(runtimeBefore);
  rmSync(directory, { recursive: true, force: true });
});

/** A fresh repository per test: an index is published per repository and tree. */
const repositoryFor = (name: string) => {
  const repository = join(directory, name);
  const git = (...args: Array<string>) => {
    const result = Bun.spawnSync(["git", "-C", repository, ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        // Fixed dates, so a test's commits, and the answers that name them, are the same each run.
        GIT_AUTHOR_DATE: "2026-11-13T12:00:00Z",
        GIT_COMMITTER_DATE: "2026-11-13T12:00:00Z",
      },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const commit = (message: string) => {
    git("add", "-A");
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
  Bun.spawnSync(["git", "init", "-q", repository]);
  mkdirSync(join(repository, "src"), { recursive: true });
  writeFileSync(
    join(repository, "src", "count.ts"),
    "export function widgetCount() {\n  return 1;\n}\n",
  );
  // The test's name in the trees: an index built in this process is kept in memory by tree.
  writeFileSync(
    join(repository, "README.md"),
    `# Widgets for ${name}\n\nNothing yet.\n`,
  );
  const base = commit("base");
  writeFileSync(
    join(repository, "src", "use.ts"),
    "import { widgetCount } from './count';\n\nexport const total = () => widgetCount() + 1;\n",
  );
  writeFileSync(
    join(repository, "README.md"),
    `# Widgets for ${name}\n\nCall \`widgetCount\` for the count.\n`,
  );
  const head = commit("use it");
  // A later commit no manifest names, so no lead search has built its tree's index, and a file
  // in it no index or range has stored chunks for.
  writeFileSync(
    join(repository, "src", "more.ts"),
    "import { widgetCount } from './count';\n\nexport const more = () => widgetCount() * 2;\n",
  );
  const later = commit("more");
  return {
    repository,
    base,
    head,
    later,
    laterTree: git("rev-parse", `${later}^{tree}`),
  };
};

class TreeReadFailed extends Error {
  readonly _tag = "TreeReadFailed";
  constructor() {
    super("tree read failed");
  }
}

/**
 * A store whose multi-key reads, which a tree's index build makes and a single file's chunks
 * never do, wait on `release` while `holding`, or fail while `failing`. Every multi-key read's
 * keys are kept, so a build that ran twice shows its first read twice. The chunk computation of the
 * blob at `chunkPath`, once it runs, waits on `chunkRelease`; `chunkRuns` counts its runs.
 */
const heldStore = (store: Computations.ComputationStore["Service"]) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const chunkEntered = yield* Deferred.make<void>();
    const chunkRelease = yield* Deferred.make<void>();
    const hold = {
      holding: true,
      failing: false,
      reads: [] as Array<string>,
      entered,
      release,
      chunkPath: undefined as string | undefined,
      chunkRuns: 0,
      chunkEntered,
      chunkRelease,
    };
    const wrapped: Computations.ComputationStore["Service"] = {
      ...store,
      run: (spec, compute) =>
        spec.op === "harness.blob-chunks" &&
        hold.chunkPath !== undefined &&
        (spec.config as { path?: unknown }).path === hold.chunkPath
          ? store.run(
              spec,
              Effect.gen(function* () {
                hold.chunkRuns++;
                yield* Deferred.succeed(chunkEntered, undefined);
                yield* Deferred.await(chunkRelease);
                return yield* compute;
              }),
            )
          : store.run(spec, compute),
      lookupMany: (keys) =>
        keys.length < 2
          ? store.lookupMany(keys)
          : Effect.gen(function* () {
              hold.reads.push(JSON.stringify(keys));
              if (hold.failing)
                return yield* Effect.fail(new TreeReadFailed() as never);
              if (hold.holding) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return yield* store.lookupMany(keys);
            }),
    };
    return { hold, wrapped };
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

/**
 * A lookup context over a held store, in one attempt of a run, with its gaps kept. The manifest's
 * lead search builds the base's index, so `unbuiltBase` sets the context's base to a later commit
 * whose index nothing has built.
 */
const setup = (name: string, unbuiltBase = false) =>
  Effect.gen(function* () {
    const { repository, base, head, later, laterTree } = repositoryFor(name);
    const location = storeLocationIn(join(directory, `${name}-store`));
    const manifest = (yield* rangeManifest(
      repository,
      { baseOid: base, headOid: head },
      defaultManifestSettings(1_000_000),
      captureOutlineSource(),
    )).value;
    const views = yield* L.revisionViews(
      repository,
      unbuiltBase
        ? {
            ...manifest,
            range: { ...manifest.range, mergeBase: later, baseTree: laterTree },
          }
        : manifest,
    );
    const records = yield* Effect.context<
      Blobs.BlobStore | Computations.ComputationStore
    >();
    const { hold, wrapped } = yield* heldStore(
      Context.get(records, Computations.ComputationStore),
    );
    const gaps: Array<string> = [];
    const ctx: L.LookupContext = {
      source: captureOutlineSource(),
      repository,
      location,
      cycleId: "cycle",
      manifest,
      head: views.head,
      base: views.base,
      hunks: new Map(manifest.hunks.map((hunk) => [hunk.hunkId, hunk])),
      commits: yield* L.rangeCommits(repository, manifest),
      snapshot: undefined,
      records: Context.add(records, Computations.ComputationStore, wrapped),
      handles: new L.HandleRegistry(),
      attempt: { runId: "run-1", agent: "find.correctness" },
      onGap: (detail) => gaps.push(detail),
    };
    /** The tree's index with no bound, joined as any other caller joins its one build. */
    const built = (tree: string) =>
      L.sharedTreeIndex(repository, tree, ctx.source).pipe(
        Effect.provide(ctx.records),
      );
    return { ctx, hold, gaps, built };
  });

const traced = <A extends object>(
  name: string,
  program: (
    records: Array<RunLogRecord>,
  ) => Effect.Effect<
    A,
    unknown,
    Blobs.BlobStore | Computations.ComputationStore
  >,
) => {
  const records: Array<RunLogRecord> = [];
  const log = {
    path: "",
    write: (record: RunLogRecord) => {
      records.push(JSON.parse(JSON.stringify(record)) as RunLogRecord);
    },
    read: () => records,
  };
  return Effect.runPromise(
    program(records).pipe(
      Effect.map((value) => ({ ...value, records })),
      Effect.provide(storeLayer(storeLocationIn(join(directory, name)))),
      Effect.provideService(Tracer.Tracer, runLogTracer(log)),
    ),
  );
};

/** A step that names itself when it hangs, so a held wait shows where it is. */
const step = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: 40_000,
      orElse: () => Effect.die(new Error(`hung at: ${label}`)),
    }),
  );

const spans = (records: Array<RunLogRecord>, name: string) =>
  records
    .filter((record) => record.type === "span" && record["name"] === name)
    .map((span) => span["attributes"] as Record<string, unknown>);

// These cases read declarations from the built Graph engine; without it every structure is
// unavailable, so they need it (`bun run build:graph`).
const graphPrerequisite = graphTestPrerequisite({
  available: existsSync(outlineExecutable()),
  message:
    "Graph engine is missing at apps/neuve-graph/entire-graph. Run `bun run build:graph` from the workspace root.",
});

test.skipIf(graphPrerequisite.skip)(
  "uses answers within its bounds while the build and a shown file's chunks are held, and both carry on",
  async () => {
    graphPrerequisite.require();
    const result = await traced("uses-layer", () =>
      Effect.gen(function* () {
        // The base is the later commit, whose index nothing has built.
        const { ctx, hold, built } = yield* setup("uses", true);
        // In neither the range nor an index built so far, so nothing stored its chunks: the call
        // reads them itself. The other files' chunks are stored.
        hold.chunkPath = "src/more.ts";
        const tool = L.usesTool(ctx);
        const uses = (params: Record<string, unknown>) =>
          tool
            .handle(tool.input?.parse(params))
            .pipe(Effect.withSpan("harness.test.ask"));
        // The tree's build is held inside its own run, and so is the one file's chunk computation;
        // the lookup answers without either.
        const started = Date.now();
        const asked = yield* Effect.forkChild(
          uses({ identifier: "widgetCount", rev: "base" }),
          { startImmediately: true },
        );
        yield* step("build held", Deferred.await(hold.entered));
        const held = yield* step("held answer", Fiber.join(asked));
        const heldMs = Date.now() - started;
        // The chunk computation the call stopped waiting on still runs, and is held.
        yield* step("chunks held", Deferred.await(hold.chunkEntered));
        const stillHeld =
          !(yield* Deferred.isDone(hold.release)) &&
          !(yield* Deferred.isDone(hold.chunkRelease));
        const firstRead = hold.reads[0];
        // Released, the same build and the same chunk computation end; joining starts no second one.
        hold.holding = false;
        yield* Deferred.succeed(hold.release, undefined);
        yield* Deferred.succeed(hold.chunkRelease, undefined);
        yield* step("build ended", built(ctx.base.tree));
        const indexed = yield* step(
          "later call",
          uses({ identifier: "widgetCount", rev: "base" }),
        );
        const buildReads = hold.reads.filter((keys) => keys === firstRead);
        // A failed build still answers by git grep, saying the index is unavailable (a base whose
        // index the manifest's lead search has not built).
        const other = yield* setup("uses-failed", true);
        other.hold.holding = false;
        other.hold.failing = true;
        const otherTool = L.usesTool(other.ctx);
        const failed = yield* otherTool.handle(
          otherTool.input?.parse({ identifier: "more", rev: "base" }),
        );
        return {
          held,
          heldMs,
          stillHeld,
          indexed,
          failed,
          buildReads: buildReads.length,
          chunkRuns: hold.chunkRuns,
        };
      }),
    );
    expect(result.stillHeld).toBe(true);
    // Within the two bounds, with room for the grep and a loaded machine.
    expect(result.heldMs).toBeLessThan(
      L.USES_INDEX_WAIT_MS + L.USES_ENCLOSING_WAIT_MS + 5_000,
    );
    expect(result.held.error).toBeUndefined();
    expect(result.indexed.error).toBeUndefined();
    // The held file's match is the ten lines around it, with no capability or enclosing name, and
    // one bracketed line says how many files were not ready; the later call names the region.
    const NOTE =
      "[enclosing regions not ready yet in 1 file(s): their matches show ten lines around them; ask again later for the enclosing symbol]";
    expect(result.held.text).toMatch(
      /\nsrc\/more\.ts\n {2}1 h[0-9a-z]+: import \{ widgetCount \} from '\.\/count';\n {2}3 h[0-9a-z]+: export const more = \(\) => widgetCount\(\) \* 2;\n/,
    );
    expect(result.held.text).toContain(NOTE);
    expect(result.indexed.text).toMatch(
      /\nsrc\/more\.ts \(parsed by [^)\n]+\)\n {2}1 [^\n]+\n {2}3 in more h[0-9a-z]+: export const more = \(\) => widgetCount\(\) \* 2;\n/,
    );
    expect(result.indexed.text).not.toContain("not ready yet");
    // Every other file's lines are the same, byte for byte, with their enclosing regions. The data
    // block's tag names a hash of its body, so it is left out with the held file's lines.
    const others = (text: string) => {
      let held = false;
      return text.split("\n").filter((line) => {
        if (!line.startsWith("  ")) held = line.startsWith("src/more.ts");
        return !held && line !== NOTE && !/^<\/?data-/.test(line);
      });
    };
    expect(others(result.held.text)).toEqual(others(result.indexed.text));
    expect(result.held.text).toContain("src/count.ts (parsed by");
    expect(result.held.text).toContain("1 in widgetCount");
    // One build and one chunk computation, each run once and completed.
    expect(result.buildReads).toBe(1);
    expect(result.chunkRuns).toBe(1);
    expect(spans(result.records, L.USES_SPAN)).toHaveLength(3);
    expect(spans(result.records, L.USES_SPAN)[0]).toMatchObject({
      "harness.lookup.route": "git-grep",
      "harness.lookup.fallback_reason": "index-building",
    });
    expect(spans(result.records, L.USES_SPAN)[1]).toMatchObject({
      "harness.lookup.route": "index",
    });
    expect(spans(result.records, L.USES_SPAN)[2]).toMatchObject({
      "harness.lookup.route": "git-grep",
      "harness.lookup.fallback_reason": "index-unavailable",
    });
    expect(spans(result.records, "harness.test.ask")[0]).toMatchObject({
      "harness.lookup.enclosing_not_ready": 1,
    });
    expect(spans(result.records, "harness.test.ask")[1]).not.toHaveProperty(
      "harness.lookup.enclosing_not_ready",
    );
    expect(result.failed.text).toContain("1 occurrence(s) of more");
    expect(result.failed.text).toContain("src/more.ts");
  },
  90_000,
);

test.skipIf(graphPrerequisite.skip)(
  "uses with every shown file's chunks ready answers as before, on both routes",
  async () => {
    graphPrerequisite.require();
    const result = await traced("ready-layer", () =>
      Effect.gen(function* () {
        const { ctx, hold, built } = yield* setup("ready");
        const tool = L.usesTool(ctx);
        // Both files are in the range, so the manifest stored their chunks: nothing waits on Graph.
        const uses = () =>
          tool.handle(
            tool.input?.parse({
              identifier: "widgetCount",
              paths: ["src/use.ts", "README.md"],
            }),
          );
        const asked = yield* Effect.forkChild(uses(), {
          startImmediately: true,
        });
        yield* step("build held", Deferred.await(hold.entered));
        const grepped = yield* step("held answer", Fiber.join(asked));
        hold.holding = false;
        yield* Deferred.succeed(hold.release, undefined);
        yield* step("build ended", built(ctx.head.tree));
        const indexed = yield* step("later call", uses());
        return { grepped, indexed };
      }),
    );
    // What `a52a4846`, before the bound on enclosing regions, answered for this call on this fixture.
    const before = {
      text: [
        '<data-315ba123e37cbf3e064ec1bc91a80d588937d9d2df27f0c0bff05f5649d3c595 kind="occurrences" identifier="widgetCount">',
        "3 occurrence(s) of widgetCount in 2 file(s) at head a6ac8d465d2e:",
        "README.md (parsed by markdown-sections)",
        "  3 in Widgets for ready h0d8cd3c13: Call `widgetCount` for the count.",
        "src/use.ts (parsed by graph-symbols)",
        "  1 in total h5e4d02d4c: import { widgetCount } from './count';",
        "  3 in total h5e4d02d4c: export const total = () => widgetCount() + 1;",
        "</data-315ba123e37cbf3e064ec1bc91a80d588937d9d2df27f0c0bff05f5649d3c595>",
      ].join("\n"),
      paged: false,
    };
    expect(result.grepped).toEqual(before);
    expect(result.indexed).toEqual(before);
    expect(spans(result.records, L.USES_SPAN)).toHaveLength(2);
    expect(spans(result.records, L.USES_SPAN)[0]).toMatchObject({
      "harness.lookup.route": "git-grep",
      "harness.lookup.fallback_reason": "index-building",
    });
    expect(spans(result.records, L.USES_SPAN)[1]).toMatchObject({
      "harness.lookup.route": "index",
    });
  },
  90_000,
);

test.skipIf(graphPrerequisite.skip)(
  "defs answers a disclosed gap while the build runs, keeps it for the call, and answers in a later turn",
  async () => {
    graphPrerequisite.require();
    const result = await traced("defs-layer", () =>
      Effect.gen(function* () {
        const { ctx, hold, gaps, built } = yield* setup("defs");
        const tool = L.defsTool(ctx);
        const defs = () =>
          tool
            .handle(tool.input?.parse({ identifier: "widgetCount" }))
            .pipe(Effect.withSpan("harness.test.ask"));
        const asked = yield* Effect.forkChild(defs(), {
          startImmediately: true,
        });
        yield* step("build held", Deferred.await(hold.entered));
        const first = yield* step("held answer", Fiber.join(asked));
        const stillHeld = !(yield* Deferred.isDone(hold.release));
        hold.holding = false;
        yield* Deferred.succeed(hold.release, undefined);
        yield* step("build ended", built(ctx.head.tree));
        // The same call in the same turn, after the build: what the model saw.
        const again = yield* step("same call", defs());
        ctx.handles.turn = 1;
        const later = yield* step("later turn", defs());
        return {
          first,
          again,
          later,
          stillHeld,
          gaps: [...gaps],
        };
      }),
    );
    expect(result.stillHeld).toBe(true);
    expect(result.first.error).toBe("IndexPending");
    expect(result.first.text).toContain("is still being built");
    expect(result.first.text).toContain("use uses");
    expect(result.again).toEqual(result.first);
    expect(result.later.error).toBeUndefined();
    expect(result.later.text).toContain("1 declaration(s) of widgetCount");
    expect(result.later.text).toContain("src/count.ts");
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0]).toContain("defs: the index for head");
    expect(spans(result.records, "harness.test.ask")[0]).toMatchObject({
      "harness.lookup.fallback_reason": "index-building",
    });
    expect(spans(result.records, "harness.test.ask")[2]).not.toHaveProperty(
      "harness.lookup.fallback_reason",
    );
  },
  90_000,
);
