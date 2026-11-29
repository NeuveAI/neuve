// Why: a review asking for hybrid search on a machine that cannot serve it must be refused with
// what is missing, never run without it under its name. Setting hybrid up must change no review
// that does not ask, and preparation stays off unless the settings turn it on, so no model work
// runs at commit time by accident.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Option } from "effect";
import {
  requireHybrid,
  resolveSearch,
  searchRuntimeFrom,
} from "../src/search-config.ts";
import { Settings } from "../src/settings.ts";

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

// Why: `search.hybrid` alone must add nothing to an ordinary request, so its run key stays the one
// it had.
test("setting hybrid up adds nothing to an ordinary request", async () => {
  const runtime = searchRuntimeFrom(settings({ hybrid }), "/store");
  expect(runtime.problem).toBeUndefined();
  expect(runtime.hybrid?.device).toBe("cpu");
  expect(await Effect.runPromise(resolveSearch(runtime))).toBeUndefined();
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
