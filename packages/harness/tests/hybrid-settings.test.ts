// Why: a review asking for hybrid search on a machine that cannot serve it must be refused with
// what is missing, never run without it under its name. Setting hybrid up must change no review
// that does not ask, and preparation stays off unless the settings turn it on, so no model work
// runs at commit time by accident.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Option } from "effect";
import { PipelineConfig, defaultConfig, runKeyFor } from "../src/config.ts";
import { requireHybrid, searchRuntimeFrom } from "../src/search-config.ts";
import { Settings, settingsPath } from "../src/settings.ts";

/** The real reranker worker: the one file whose SHA-256 this build accepts. */
const RERANKER = fileURLToPath(
  new URL("../../semantic-client/src/reranker_worker.py", import.meta.url),
);

const settings = (search: unknown) =>
  Option.some(Settings.parse({ version: 1, search }));

const folder = mkdtempSync(join(tmpdir(), "hybrid-settings-"));
/** A setup whose every path exists: `/bin/sh` stands for the Python and the Graph engine. */
const hybrid = {
  device: "cpu",
  python: "/bin/sh",
  e0: { snapshot: folder, worker: "/w0.py" },
  reranker: { snapshot: folder, worker: RERANKER },
  graph: { executable: "/bin/sh" },
};

const refusal = async (search: unknown) =>
  String(
    await Effect.runPromise(
      Effect.flip(
        requireHybrid(
          searchRuntimeFrom(
            search === undefined ? Option.none() : settings(search),
            "/store",
          ),
        ),
      ),
    ),
  );

test("hybrid search is refused with what is missing", async () => {
  expect(await refusal(undefined)).toContain(
    "no search.hybrid in your Neuve settings",
  );
  expect(
    await refusal({ hybrid: { ...hybrid, python: "venv/bin/python" } }),
  ).toContain("absolute paths");
  expect(
    await refusal({
      hybrid: { ...hybrid, graph: { executable: "/nowhere/entire-graph" } },
    }),
  ).toContain("no Graph engine");
  expect(
    await refusal({ hybrid: { ...hybrid, python: "/nowhere/python" } }),
  ).toContain("no Python at /nowhere/python");
  expect(
    await refusal({
      hybrid: {
        ...hybrid,
        e0: { ...hybrid.e0, snapshot: "/nowhere/encoder" },
      },
    }),
  ).toContain("no embedding model at /nowhere/encoder");
  expect(
    await refusal({
      hybrid: {
        ...hybrid,
        reranker: { ...hybrid.reranker, snapshot: "/nowhere/reranker" },
      },
    }),
  ).toContain("no reranker model at /nowhere/reranker");
  // A reranker worker that is not this build's is refused, wherever it is.
  const changed = join(folder, "w.py");
  writeFileSync(changed, "print('not the reranker')\n");
  expect(
    await refusal({
      hybrid: {
        ...hybrid,
        reranker: { ...hybrid.reranker, worker: changed },
      },
    }),
  ).toContain("not the one this build expects");
});

// Why: with search off, a review's request (and a commit's, which prepares the same settings)
// must do no search work and add nothing to the run key. The settings name an engine that fails
// when run, so a request that asked it anything would fail.
test("search settings with preparation off add nothing to an ordinary request", () => {
  const prepared = (search: unknown) => {
    const home = mkdtempSync(join(folder, "home-"));
    mkdirSync(dirname(settingsPath(home)), { recursive: true });
    writeFileSync(settingsPath(home), JSON.stringify({ version: 1, search }));
    const script = join(home, "prepare.ts");
    writeFileSync(
      script,
      `import { Effect } from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))};
import { prepareReviewConfig } from ${JSON.stringify(join(import.meta.dir, "../src/request.ts"))};
process.stdout.write(JSON.stringify(await Effect.runPromise(prepareReviewConfig({ deadline: undefined }))));
`,
    );
    const run = Bun.spawnSync([process.execPath, script], {
      env: { ...process.env, HOME: home },
      stderr: "pipe",
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    return JSON.parse(run.stdout.toString());
  };
  const failing = { executable: "/usr/bin/false" };
  expect(
    prepared({
      graph: failing,
      e0: { python: "/p", snapshot: "/s", vectorStore: "/v" },
      hybrid: { ...hybrid, prepare: false, graph: failing },
    }),
  ).toEqual(prepared({}));
});

// Why: a stored request that holds a search block parses with it and its run keys with it, so its
// completed run is still found.
test("a stored request's search block still parses and keys its run", () => {
  const stored = { ...defaultConfig(), search: { graph: null, e0: null } };
  const range = {
    baseRef: "main",
    baseOid: "a".repeat(40),
    headOid: "b".repeat(40),
  };
  expect(PipelineConfig.parse(stored).search).toEqual(stored.search);
  expect(runKeyFor(range, PipelineConfig.parse(stored))).not.toBe(
    runKeyFor(range, PipelineConfig.parse(defaultConfig())),
  );
});

test("hybrid preparation is off unless the settings turn it on", () => {
  const parsed = Settings.parse({
    version: 1,
    search: {
      hybrid: {
        device: "mps",
        python: "/p",
        e0: { snapshot: "/e0" },
        reranker: { snapshot: "/r" },
      },
    },
  });
  expect(parsed.search?.hybrid?.prepare).toBeUndefined();
  expect(() =>
    Settings.parse({
      version: 1,
      search: {
        hybrid: {
          device: "gpu",
          python: "/p",
          e0: { snapshot: "/e0" },
          reranker: { snapshot: "/r" },
        },
      },
    }),
  ).toThrow();
});
