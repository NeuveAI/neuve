// Why: `neuve review --hybrid-search` reads only what was prepared before it, so the person must be
// told, before and after, what that was: refused with the command that prepares it when nothing is,
// the counts when part is, that preparation is still running, and in `review show` what the
// readings were shown. Scratch repository, scratch HOME, a fake Graph engine and no model
// credentials, so no worker starts and no model runs.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { appendFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Layer, Option } from "effect";
import { RunLog, Settings } from "@neuve/harness";
import {
  Blobs,
  Computations,
  JobQueue,
  Store,
  resolveStoreLocation,
} from "@neuve/records-core";
import {
  fakeExecutable,
  removeRoots,
} from "../../../packages/graph-client/tests/graph-client-support.ts";
import { captureOutlineSource } from "../../../packages/harness/src/graph-outline.ts";
import { HunkLeads, leadsSpec } from "../../../packages/harness/src/leads.ts";
import {
  defaultManifestSettings,
  frontManifest,
} from "../../../packages/harness/src/manifest.ts";
import {
  graphConfigFor,
  hybridConfigFor,
  searchRuntimeFrom,
} from "../../../packages/harness/src/search-config.ts";
import {
  indexRecipe,
  jsonComputation,
} from "../../../packages/harness/src/search-index.ts";
import { markSetUp } from "./fixtures/set-up.ts";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const reranker = fileURLToPath(
  new URL(
    "../../../packages/semantic-client/src/reranker_worker.py",
    import.meta.url,
  ),
);

const directories: Array<string> = [];
afterEach(async () => {
  await removeRoots();
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

test("a review with hybrid search says what was prepared for it", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "neuve-hybrid-review-")),
  );
  directories.push(root);
  const repo = join(root, "repo");
  const home = join(root, "home");
  const git = (...args: Array<string>) => {
    const run = Bun.spawnSync(["git", "-C", repo, ...args]);
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  Bun.spawnSync(["git", "init", "-q", repo]);
  git("config", "user.email", "dev@example.com");
  git("config", "user.name", "Dev");
  for (const value of [1, 2]) {
    for (const name of ["a", "b"])
      await writeFile(
        join(repo, `${name}.ts`),
        `export const ${name} = ${value};\n`,
      );
    git("add", "-A");
    git("commit", "-qm", `value ${value}`);
  }
  const range = {
    baseOid: git("rev-parse", "HEAD~1"),
    headOid: git("rev-parse", "HEAD"),
  };
  await markSetUp(repo);
  // `/bin/sh` stands for the Python, and folders for the models: a request reads neither.
  const settings = {
    version: 1,
    search: {
      hybrid: {
        device: "cpu",
        python: "/bin/sh",
        e0: { snapshot: root, worker: join(dirname(reranker), "worker.py") },
        reranker: { snapshot: root, worker: reranker },
        graph: { executable: await fakeExecutable("prepared-valid") },
      },
    },
  };
  mkdirSync(dirname(Settings.settingsPath(home)), { recursive: true });
  await writeFile(Settings.settingsPath(home), JSON.stringify(settings));
  const invoke = (...args: Array<string>) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
    };
    for (const name of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "NEUVE_OPENAI_TOKEN_COMMAND",
      "XDG_CONFIG_HOME",
    ])
      delete env[name];
    const result = Bun.spawnSync([process.execPath, ...args], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
  const neuve = (...args: Array<string>) =>
    invoke(CLI, "review", ...args, "--repo", repo);
  const request = () => neuve("HEAD~1..HEAD", "--hybrid-search", "--detach");

  const refused = request();
  expect(refused.code).not.toBe(0);
  expect(refused.stderr).toContain(
    "no prepared results for any of the range's 2 hunk(s)",
  );
  expect(refused.stderr).toContain("neuve hybrid prepare --range HEAD~1..HEAD");

  // One of the two hunks is prepared, and the range's commit is still queued.
  const location = await Effect.runPromise(resolveStoreLocation(repo));
  const runtime = searchRuntimeFrom(
    Option.some(Settings.Settings.parse(settings)),
    location.directory,
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const retriever = hybridConfigFor(
        runtime.hybrid!,
        yield* graphConfigFor(runtime.hybrid!.graph),
      );
      const source = captureOutlineSource();
      const manifest = yield* frontManifest(
        repo,
        range,
        defaultManifestSettings(1_000_000),
        source,
      );
      const hunk = manifest.value.hunks[0]!;
      yield* jsonComputation(
        leadsSpec(hunk, retriever, indexRecipe(source)),
        HunkLeads,
        Effect.succeed({
          tree: manifest.value.range.baseTree,
          querySha256: hunk.query!.sha256,
          results: [],
          millis: 1,
        }),
      );
      yield* JobQueue.JobQueue.use((queue) =>
        queue.enqueue({
          kind: "commit.hybrid",
          dedupeKey: `commit.hybrid:${range.headOid}`,
          payload: {
            oid: range.headOid,
            tree: git("rev-parse", "HEAD^{tree}"),
            parents: [range.baseOid],
          },
        }),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          JobQueue.layer,
          Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
        ),
      ),
      Effect.provide(Store.layer(location, { create: true })),
      Effect.provide(BunFileSystem.layer),
    ),
  );

  const requested = request();
  expect(requested.code).toBe(0);
  expect(requested.stdout).toContain(
    "Hybrid search: 1 of 2 hunk(s) had prepared results.",
  );
  expect(requested.stdout).toContain(
    "The other 1 get no excerpts. neuve hybrid prepare --range HEAD~1..HEAD",
  );
  expect(requested.stdout).toContain(
    "preparation is still queued or running for 1 of the range's 1 commit(s)",
  );

  const shown = () => neuve("show", "HEAD~1..HEAD").stdout;
  expect(shown()).toContain(
    "hybrid search: 1 of 2 hunk(s) had prepared results, 0 of them without a member; no reading group has recorded its excerpts",
  );
  // Both readings of a group write its row; a group whose results could not be read says so.
  const runId = /, run (\w+),/.exec(requested.stdout)![1]!;
  const path = RunLog.runLogPath(location, runId);
  mkdirSync(dirname(path), { recursive: true });
  const row = (group: string, found: object) =>
    `${JSON.stringify({ at: new Date().toISOString(), type: "search.rows", group, ...found })}\n`;
  await appendFile(
    path,
    row("g1", { shown: 3 }) +
      row("g1", { shown: 3 }) +
      row("g2", { shown: 0, failed: true }),
  );
  expect(shown()).toContain(
    "excerpts shown: 3; results could not be read for 1 group(s)",
  );

  // A saved choice applies without the flag, and one explicit opt-out must leave it saved.
  await writeFile(
    Settings.settingsPath(home),
    JSON.stringify({ ...settings, review: { hybridSearch: true } }),
  );
  const bypass = neuve("HEAD~1..HEAD", "--detach", "--no-hybrid-search");
  expect(bypass.code, bypass.stderr).toBe(0);
  expect(bypass.stdout).not.toContain("Hybrid search:");
  const byDefault = neuve("HEAD~1..HEAD", "--detach");
  expect(byDefault.code, byDefault.stderr).toBe(0);
  expect(byDefault.stdout).toContain("Hybrid search: 1 of 2 hunk(s)");
  expect(
    neuve("HEAD~1..HEAD", "--hybrid-search", "--no-hybrid-search", "--detach")
      .stderr,
  ).toContain("Choose either");

  // Ace must freeze its choice at handoff and recover the same Records request without live search.
  await writeFile(Settings.settingsPath(home), JSON.stringify(settings));
  const ace = invoke(
    join(import.meta.dir, "fixtures/review-settings.ts"),
    root,
    range.baseOid,
    range.headOid,
  );
  expect(ace.code, ace.stderr).toBe(0);
}, 120_000);
