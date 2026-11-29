import { indexRecipe } from "../src/search-index.ts";
import { captureOutlineSource } from "../src/graph-outline.ts";
// A review never waits on Graph past its wait (architecture record 0013). Past it, a hunk's Graph
// leads become the keyword search's, said so in the leads' note and counted as a fallback, while
// Graph carries on and its leads are stored. This runs the real engine (a first search on a fresh
// base takes far longer than the 1 ms wait set here) over a small repository, and checks the
// leads, the stored Graph leads and the counts. It runs only where the engine is built
// (`bun run build:graph`).
import { afterAll, expect, test } from "bun:test";
import { graphTestPrerequisite } from "../../../scripts/graph-test-prerequisite.ts";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Context, Effect, Layer, Metric, Option, Tracer } from "effect";
import {
  Blobs,
  Computations,
  Store,
  storeLocationIn,
} from "@neuve/records-core";
import { GRAPH_SEARCH_SPAN } from "../src/graph-search.ts";
import { cachedLeads } from "../src/leads.ts";
import {
  defaultManifestSettings,
  leadsByHunk,
  rangeManifest,
} from "../src/manifest.ts";
import { runLogTracer, type RunLogRecord } from "../src/run-log.ts";
import { graphConfigFor, setSearchRuntime } from "../src/search-config.ts";
import { withAttemptMetrics, writeMetrics } from "../src/telemetry.ts";

const engine = resolve(
  import.meta.dir,
  "../../../apps/neuve-graph/entire-graph",
);
const directory = mkdtempSync(join(tmpdir(), "harness-graph-fallback-"));
afterAll(() => {
  setSearchRuntime({ frozen: new Map(), problems: {} });
  rmSync(directory, { recursive: true, force: true });
});

const repository = join(directory, "repo");
const run = (...args: Array<string>) => {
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
  run("add", "-A");
  run(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.test",
    "commit",
    "-q",
    "-m",
    message,
  );
  return run("rev-parse", "HEAD");
};

const graphPrerequisite = graphTestPrerequisite({
  available: existsSync(engine),
  message:
    "Graph engine is missing at apps/neuve-graph/entire-graph. Run `bun run build:graph` from the workspace root.",
});

test.skipIf(graphPrerequisite.skip)(
  "past the review's wait, Graph's leads fall back, disclosed and counted, while Graph finishes and keeps them",
  async () => {
    graphPrerequisite.require();
    Bun.spawnSync(["git", "init", "-q", repository]);
    const pricing = (rate: string) =>
      `export function applyDiscount(total: number, rate: number): number {\n  return total - total * rate;\n}\n\nexport const defaultRate = ${rate};\n`;
    const checkout = (cents: string) =>
      `import { applyDiscount, defaultRate } from "./pricing.ts";\n\nexport function checkoutTotal(total: number): number {\n  return Math.round(applyDiscount(total, defaultRate) * ${cents}) / ${cents};\n}\n`;
    // Six changed files, so the round's Graph searches queue for the one slot behind each other.
    const extras = ["tax", "shipping", "coupon", "invoice"];
    const extra = (name: string, value: string) =>
      `export function ${name}Amount(total: number): number {
  return total * ${value};
}
`;
    writeFileSync(join(repository, "pricing.ts"), pricing("0.1"));
    writeFileSync(join(repository, "checkout.ts"), checkout("100"));
    for (const name of extras)
      writeFileSync(join(repository, `${name}.ts`), extra(name, "0.2"));
    const base = commit("base");
    writeFileSync(join(repository, "pricing.ts"), pricing("0.15"));
    writeFileSync(join(repository, "checkout.ts"), checkout("1000"));
    for (const name of extras)
      writeFileSync(join(repository, `${name}.ts`), extra(name, "0.25"));
    const head = commit("raise the rates, round finer");
    const runtime = {
      executable: engine,
      workDirectory: join(directory, "store", "graph"),
    };
    setSearchRuntime({ graph: runtime, frozen: new Map(), problems: {} });
    const records: Array<RunLogRecord> = [];
    const log = {
      path: "",
      write: (record: RunLogRecord) => {
        records.push(JSON.parse(JSON.stringify(record)) as RunLogRecord);
      },
      read: () => records,
    };
    const registry: Metric.MetricRegistry = new Map();
    const location = storeLocationIn(join(directory, "store"));
    const poll = <A>(
      check: Effect.Effect<A | undefined, unknown, never>,
      label: string,
    ) =>
      Effect.gen(function* () {
        for (let at = 0; at < 240; at++) {
          const value = yield* check;
          if (value !== undefined) return value;
          yield* Effect.sleep("500 millis");
        }
        return yield* Effect.die(new Error(`${label} never arrived`));
      });
    const attemptRegistry: Metric.MetricRegistry = new Map();
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* Store.prepareForWrite;
        const config = yield* graphConfigFor(runtime);
        // The review's attempt: the manifest. It ends, and its metrics are written, while the
        // round's Graph searches still run.
        const { manifest, leads, records } = yield* Effect.gen(function* () {
          const prepared = yield* rangeManifest(
            repository,
            { baseOid: base, headOid: head },
            {
              ...defaultManifestSettings(1_000_000),
              retriever: config,
              graphWaitMs: 1,
            },
            captureOutlineSource(),
          );
          const records = yield* Effect.context<
            Blobs.BlobStore | Computations.ComputationStore
          >();
          return {
            manifest: prepared.value,
            leads: leadsByHunk(prepared.leads.value),
            records,
          };
        }).pipe(withAttemptMetrics(log, attemptRegistry));
        // Graph's leads, stored after the review stopped waiting for them.
        const graphLeads = yield* Effect.forEach(manifest.hunks, (hunk) =>
          poll(
            Effect.map(
              cachedLeads(
                hunk,
                config,
                indexRecipe(captureOutlineSource()),
              ).pipe(Effect.provide(records)),
              Option.getOrUndefined,
            ),
            `Graph's leads for ${hunk.path}`,
          ),
        );
        return { manifest, leads, graphLeads };
      }).pipe(
        Effect.provide(
          Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
        ),
        Effect.provide(Store.layer(location, { create: true })),
        Effect.provide(BunFileSystem.layer),
        Effect.provideService(Tracer.Tracer, runLogTracer(log)),
        Effect.provideService(Metric.MetricRegistry, registry),
      ),
    );
    writeMetrics(log, registry);
    // Every hunk went on with the keyword search's leads, and says so.
    expect(outcome.manifest.hunks.length).toBe(6);
    for (const hunk of outcome.manifest.hunks) {
      const leads = outcome.leads.get(hunk.hunkId);
      expect(leads?.note).toContain("the keyword search's");
      expect(
        leads?.results.every((result) => result.retrieval.retriever === "bm25"),
      ).toBe(true);
    }
    // Graph kept going: its own leads were stored.
    for (const leads of outcome.graphLeads)
      expect(
        leads.results.every((result) => result.retrieval.retriever === "graph"),
      ).toBe(true);
    // The fallback rate's two counts, by caller and reason.
    const metrics = records.filter((record) => record.type === "metric");
    const series = (name: string) =>
      metrics
        .filter((record) => record["name"] === name)
        .map((record) => ({
          attributes: record["attributes"],
          count: (record["state"] as { count?: number }).count,
        }));
    expect(series("harness.graph.fallback")).toContainEqual({
      attributes: {
        "harness.graph.caller": "leads",
        "harness.graph.fallback_reason": "deadline",
      },
      count: 6,
    });
    expect(series("harness.graph.calls")).toContainEqual({
      attributes: { "harness.graph.caller": "leads" },
      count: 6,
    });
    expect(series("harness.leads.hunks")).toContainEqual({
      attributes: {
        "harness.leads.source": "fallback",
        "harness.retriever": "graph",
      },
      count: 6,
    });
    // Every Graph search ran under one of the round's six lead searches, and each answered.
    const spans = records.filter((record) => record.type === "span");
    const spansById = new Map(
      spans.map((record) => [record["spanId"], record] as const),
    );
    const searches = spans.filter((span) => span["name"] === GRAPH_SEARCH_SPAN);
    const leadOf = (span: RunLogRecord) => {
      for (
        let parent = spansById.get(span["parentSpanId"]);
        parent !== undefined;
        parent = spansById.get(parent["parentSpanId"])
      )
        if (parent["name"] === "harness.leads.search") return parent;
      return undefined;
    };
    expect(searches.filter((span) => leadOf(span) === undefined)).toEqual([]);
    expect(searches).toHaveLength(6);
    for (const span of searches) expect(span["status"]).toBe("ok");
    // Every Graph search call's measures were recorded exactly once, whenever it ended: in the
    // attempt's records (which its OTLP copy reads) when it ended within the attempt, in records of
    // their own, written after the attempt's, when it ended later.
    const matches = (
      found: Record<string, unknown> | undefined,
      wanted: Record<string, unknown> | undefined,
    ) =>
      wanted === undefined ||
      Object.entries(wanted).every(([key, value]) => found?.[key] === value);
    const rows = (name: string, attributes?: Record<string, unknown>) =>
      records.flatMap((record) =>
        record.type === "metric" &&
        record["name"] === name &&
        matches(record["attributes"] as Record<string, unknown>, attributes)
          ? [(record["state"] as { count: number }).count]
          : [],
      );
    const total = (counts: ReadonlyArray<number>) =>
      counts.reduce((sum, count) => sum + count, 0);
    // What the attempt's own registry held when it wrote its records (and what its OTLP copy reads).
    const inAttempt = (name: string, attributes?: Record<string, unknown>) =>
      Metric.snapshotUnsafe(
        Context.make(
          Metric.MetricRegistry,
          attemptRegistry,
        ) as Context.Context<never>,
      )
        .filter(
          (snapshot) =>
            snapshot.id === name &&
            matches(
              snapshot.attributes as Record<string, unknown> | undefined,
              attributes,
            ),
        )
        .reduce(
          (sum, snapshot) =>
            sum + ((snapshot.state as { count?: number }).count ?? 0),
          0,
        );
    for (const name of [
      "harness.graph.search.duration",
      "harness.graph.search.cpu",
    ])
      expect(total(rows(name, { "harness.status": "answered" }))).toBe(6);
    expect(total(rows("harness.graph.search.duration"))).toBe(6);
    expect(
      total(
        rows("harness.leads.search.duration", { "harness.retriever": "graph" }),
      ),
    ).toBe(6);
    expect(
      inAttempt("harness.leads.search.duration", {
        "harness.retriever": "graph",
      }),
    ).toBeLessThan(6);
  },
  300_000,
);
