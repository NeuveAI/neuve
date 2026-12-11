// Why: settings, environment, and both binary layouts must select the engine hybrid search runs.
import { afterAll, expect, test } from "bun:test";
import {
  accessSync,
  chmodSync,
  constants,
  statSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Option } from "effect";
import { searchRuntimeFrom } from "../src/search-config.ts";
import { Settings } from "../src/settings.ts";

const root = mkdtempSync(join(tmpdir(), "search-config-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const reranker = fileURLToPath(
  new URL("../../semantic-client/src/reranker_worker.py", import.meta.url),
);
const file = (path: string, mode = 0o755) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode });
  return path;
};
const configured = (explicit?: string) =>
  Option.some(
    Settings.parse({
      version: 1,
      search: {
        hybrid: {
          device: "cpu",
          python: "/bin/sh",
          e0: { snapshot: root, worker: "/encoder.py" },
          reranker: { snapshot: root, worker: reranker },
          ...(explicit === undefined
            ? {}
            : { graph: { executable: explicit } }),
        },
      },
    }),
  );

for (const scenario of [
  "explicit",
  "environment",
  "installed",
  "workspace",
] as const)
  test(`Hybrid search's Graph discovery prefers ${scenario}`, () => {
    const directory = join(root, scenario);
    const cli = file(join(directory, "apps/neuve-cli/dist/neuve"));
    const linked = join(directory, "neuve-link");
    symlinkSync(cli, linked);
    const installed = join(dirname(cli), "../lib/neuve/entire-graph");
    const workspace = file(
      join(dirname(cli), "../../neuve-graph/entire-graph"),
    );
    if (scenario !== "workspace") file(installed);
    const override =
      scenario === "explicit" || scenario === "environment"
        ? file(join(directory, "override"))
        : undefined;
    const explicit =
      scenario === "explicit" ? file(join(directory, "explicit")) : undefined;
    const runtime = searchRuntimeFrom(
      configured(explicit),
      join(directory, "store"),
      { override, executable: linked },
    );
    const expected =
      explicit ??
      override ??
      (scenario === "workspace" ? workspace : installed);
    expect(runtime.hybrid?.graph.executable).toBe(expected);
    expect(runtime.problem).toBeUndefined();
  });

/** As the rule decides it: a file the current user can run. */
const runnable = (path: string) => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

for (const scenario of [
  "explicit",
  "environment",
  "missing",
  "non-executable",
] as const)
  test(`Graph discovery discloses ${scenario} engine failure, falling back only to a runnable source engine`, () => {
    const directory = join(root, `bad-${scenario}`);
    const cli = file(join(directory, "bin/neuve"));
    const installed = join(directory, "lib/neuve/entire-graph");
    const sibling = join(directory, "../neuve-graph/entire-graph");
    if (scenario !== "missing") file(installed);
    if (scenario === "non-executable") chmodSync(installed, 0o644);
    const missing = join(directory, "missing");
    const runtime = searchRuntimeFrom(
      configured(scenario === "explicit" ? missing : undefined),
      join(directory, "store"),
      {
        override: scenario === "environment" ? missing : undefined,
        executable: cli,
      },
    );
    // A checkout with the Graph engine built falls back to that engine when running from source.
    const source = fileURLToPath(
      new URL("../../../apps/neuve-graph/entire-graph", import.meta.url),
    );
    if (
      (scenario === "missing" || scenario === "non-executable") &&
      runnable(source)
    ) {
      expect(runtime.hybrid?.graph.executable).toBe(source);
      return;
    }
    expect(runtime.hybrid).toBeUndefined();
    const problem = runtime.problem;
    expect(problem).toContain(
      scenario === "explicit"
        ? "no Graph engine at"
        : scenario === "environment"
          ? "NEUVE_GRAPH_BINARY must name an executable Neuve Graph file. Run neuve doctor to see how to fix it."
          : `The Graph engine is missing. Neuve looked at ${installed}, ${sibling} and, from source, ${source}. Run neuve doctor to see how to fix it.`,
    );
    // The value of NEUVE_GRAPH_BINARY is the person's, so it is never shown.
    if (scenario === "environment") expect(problem).not.toContain(missing);
    else
      expect(problem).toContain(scenario === "explicit" ? missing : installed);
  });
