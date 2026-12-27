// Cross-build metadata updates must keep newer fields while normal work continues.
import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { copyJson } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  Harness,
  createRegistry,
  ToolTask,
  AssistantEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Effect, Layer } from "effect";
import { z } from "zod";
import { SqlClient } from "effect/sql/SqlClient";
import {
  Blobs,
  Computations,
  Store,
  storeLocationIn,
} from "@neuve/records-core";
import { defaultConfig } from "../src/config.ts";
import { mcpClientsLayer } from "../src/mcp-client.ts";
import { authFilePath, readAuth, writeAuth } from "../src/openai-auth.ts";
import { openRouteAdmission } from "../src/pi/providers/route-admission.ts";
import {
  RawCapture,
  readRawManifest,
  RAW_CAPTURE_MEDIA_TYPE,
} from "../src/pi/capture/raw.ts";
import {
  decodeManifest,
  DEFAULT_LIMITS,
  DUMP_FORMAT,
  DumpManifest,
} from "../src/pi/capture/archive.ts";
import { CAPTURE_VERSION } from "../src/pi/capture/types.ts";
import { kindExtension } from "../src/pi/stages/tools.ts";
import { AgentContextDoc } from "../src/pi/stages/docs.ts";
import type { AgentStep } from "../src/pi/stages/agent.ts";
import type { StageRequirements } from "../src/pi/stages/services.ts";
import { ensureRunFolder, runFolder } from "../src/run-folder.ts";
import { snapshotByKey, type ScopeSnapshot } from "../src/scope.ts";
const root = mkdtempSync(join(tmpdir(), "cross-build-preservation-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const location = storeLocationIn(root);
const records = Computations.layer.pipe(
  Layer.provideMerge(Blobs.layer(location)),
  Layer.provideMerge(Store.layer(location, { create: true })),
  Layer.provideMerge(BunFileSystem.layer),
);
const services = Layer.merge(
  records,
  mcpClientsLayer({ status: "absent", path: "(none)" }),
);
const run = <A, E>(effect: Effect.Effect<A, E, StageRequirements>) =>
  Effect.runPromise(
    Effect.andThen(Store.prepareForWrite, effect).pipe(
      Effect.provide(services),
    ),
  );
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

// A split scope key can still point to a full snapshot written before the split.
test("a stored version 2 scope snapshot reads on its own and in split scope", async () => {
  const cycleId = "before-scope-split";
  const baseOid = "a".repeat(40);
  const headOid = "b".repeat(40);
  const legacy = {
    cycleId,
    fetchedAt: "2026-11-01T00:00:00.000Z",
    ms: 7,
    range: { baseOid, headOid: baseOid, mergeBase: baseOid },
    integrations: { file: "absent", detail: null, servers: [] },
    named: [],
    sources: [],
    strata: { strongest: "nothing", present: [] },
    gaps: ["A gap from the stored cycle."],
  } satisfies ScopeSnapshot;
  const range = { baseOid, headOid, mergeBase: baseOid };
  const result = await run(
    Effect.gen(function* () {
      const store = yield* Computations.ComputationStore;
      const cycle = yield* store.run(
        {
          op: "harness.scope-snapshot",
          opVersion: 2,
          inputs: { cycle: `cycle:${cycleId}` },
          config: { recipe: "neuve-scope-v1" },
        },
        Effect.succeed({
          bytes: encode(legacy),
          mediaType: "application/json",
        }),
      );
      const commitRange = yield* store.run(
        {
          op: "harness.range-scope",
          opVersion: 1,
          inputs: {
            base: `git-commit:${baseOid}`,
            head: `git-commit:${headOid}`,
          },
          config: { recipe: "neuve-scope-v1" },
        },
        Effect.succeed({
          bytes: encode({
            fetchedAt: legacy.fetchedAt,
            ms: 3,
            range,
            named: [],
            sources: [],
            gaps: [],
          }),
          mediaType: "application/json",
        }),
      );
      const cycleKey = cycle.computation.key;
      return {
        full: yield* snapshotByKey(cycleKey),
        split: yield* snapshotByKey(
          `scope:${cycleId}:${cycleKey}:${commitRange.computation.key}`,
        ),
      };
    }),
  );
  expect(result.full).toEqual(legacy);
  expect(result.split).toEqual({ ...legacy, range, ms: 10 });
});

const raw = RawCapture.parse({
  version: 1,
  runId: "newer-manifest",
  close: null,
  source: "scratch",
  checkpoint: null,
  counts: { records: 0, bytes: 0, calls: 0, frames: 0 },
  lifecycle: { runEnded: false, workInFlight: false },
  unscannable: null,
  rate: null,
  declared: [],
  backup: { status: "unavailable", reason: "fixture" },
  files: [],
});

test("raw manifest additive fields read through BlobStore but invalid hashes and sizes still fail", async () => {
  const result = await run(
    Effect.gen(function* () {
      const blobs = yield* Blobs.BlobStore;
      const newer = yield* blobs.put({
        bytes: encode({
          ...raw,
          future: true,
          lifecycle: { ...raw.lifecycle, future: true },
        }),
        mediaType: RAW_CAPTURE_MEDIA_TYPE,
        retention: "raw-capture",
      });
      const decoded = yield* readRawManifest(newer.blob.hash);
      const size = yield* Effect.result(
        readRawManifest(newer.blob.hash, {
          ...DEFAULT_LIMITS,
          manifestBytes: 1,
        }),
      );
      const invalid = yield* blobs.put({
        bytes: encode({
          ...raw,
          future: true,
          files: [
            {
              name: "native/pi.sqlite",
              sha256: "bad",
              size: 1,
              mediaType: "application/octet-stream",
            },
          ],
        }),
        mediaType: RAW_CAPTURE_MEDIA_TYPE,
        retention: "raw-capture",
      });
      const hash = yield* Effect.result(readRawManifest(invalid.blob.hash));
      const sql = yield* SqlClient;
      const badHash = "c".repeat(64);
      yield* sql`INSERT INTO blobs (hash,size,media_type,retention,placement,captured_at,pruned_at,content) SELECT ${badHash},size,media_type,retention,placement,captured_at,pruned_at,content FROM blobs WHERE hash=${newer.blob.hash}`;
      const integrity = yield* Effect.result(readRawManifest(badHash));
      return {
        decoded,
        size: size._tag,
        hash: hash._tag,
        integrity: integrity._tag,
      };
    }),
  );
  expect(result).toEqual({
    decoded: raw,
    size: "Failure",
    hash: "Failure",
    integrity: "Failure",
  });
});

test("dump manifests accept additive keys while hashes, sizes and portable inspection requirements remain checked", () => {
  const manifest: DumpManifest = {
    format: DUMP_FORMAT,
    version: CAPTURE_VERSION,
    runId: "newer-manifest",
    runKind: null,
    redaction: "restricted",
    files: [],
  };
  expect(
    decodeManifest(encode({ ...manifest, future: true }), DEFAULT_LIMITS),
  ).toEqual(manifest);
  const file = {
    name: "run.json",
    sha256: "a".repeat(64),
    size: 1,
    mediaType: "application/json",
  };
  expect(
    typeof decodeManifest(
      encode({
        ...manifest,
        files: [{ ...file, sha256: "bad", future: true }],
      }),
      DEFAULT_LIMITS,
    ),
  ).toBe("string");
  expect(
    typeof decodeManifest(
      encode({ ...manifest, files: [{ ...file, size: -1, future: true }] }),
      DEFAULT_LIMITS,
    ),
  ).toBe("string");
  expect(
    typeof decodeManifest(
      encode({
        ...manifest,
        files: [
          { ...file, size: DEFAULT_LIMITS.objectBytes + 1, future: true },
        ],
      }),
      DEFAULT_LIMITS,
    ),
  ).toBe("string");
  expect(
    typeof decodeManifest(
      encode({ ...manifest, redaction: "portable", future: true }),
      DEFAULT_LIMITS,
    ),
  ).toBe("string");
});

test("a real pi tool commit updates used and keeps futureRoot and reading.futureNested", async () => {
  const registry = createRegistry();
  const harness = await Harness.open(
    await openNodeSqliteStorage(join(root, "pi.sqlite")),
    { registry, models: createModels() },
    context,
  );
  try {
    const conversation = await harness.root(context);
    await harness.commit(async (tx) => {
      const doc = await tx.doc(AgentContextDoc, conversation.id);
      doc.state = {
        reading: { used: 0, futureNested: true },
        futureRoot: { keep: "newer data" },
      };
    }, context);
    let used = 0;
    const tool = {
      name: "read_one",
      description: "Read once",
      input: z.strictObject({}),
      hints: {
        readOnly: true,
        destructive: false,
        idempotent: true,
        openWorld: false,
      },
      handle: () =>
        Effect.sync(() => {
          used++;
          return { text: "one" };
        }),
    };
    const step: AgentStep<unknown, unknown> = {
      op: "fixture",
      opVersion: 1,
      inputs: {},
      compose: (result) => result.output,
      schema: z.unknown(),
      spec: {
        stage: "find",
        agent: "find",
        turnLimit: 20,
        system: "",
        task: "",
        tools: [tool],
        submit: {
          description: "submit",
          schema: z.strictObject({}),
          name: "submit_find",
        },
        backstop: () => ({}),
        state: {
          load: (value) => {
            used = value?.reading?.used ?? 0;
          },
          save: () => ({ reading: { used } }),
        },
      },
    };
    const extension = kindExtension(
      "lane-review",
      [
        {
          name: tool.name,
          description: tool.description,
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
          strict: false,
          replay: "safe",
        },
      ],
      {
        route: defaultConfig().route,
        ceiling: 100000,
        log: {
          path: join(root, "tool.jsonl"),
          write: () => {},
          read: () => [],
        },
        run,
        resolve: async () => ({ step, vent: { ...tool, name: "vent" } }),
        endRound: async () => {},
        inputOf: () => tool.input,
      },
    );
    registry.install(extension);
    await conversation.configure({ extensions: [extension] }, context);
    const taskId = await harness.commit(async (tx) => {
      const entry = await tx.appendEntry(AssistantEntry, conversation.id, {
        model: [
          fauxAssistantMessage([fauxToolCall(tool.name, {}, { id: "read" })], {
            stopReason: "toolUse",
          }),
        ],
      });
      return tx.createTask(
        ToolTask,
        { assistant: entry.id, callId: "read" },
        {
          conversationId: conversation.id,
          ownership: { kind: "conversation" },
        },
      );
    }, context);
    harness.resume();
    const outcome = await harness.waitForTask(taskId, context);
    expect(outcome.state.outcome.status).toBe("completed");
    const stored = await harness.commit(
      async (tx) =>
        copyJson((await tx.doc(AgentContextDoc, conversation.id)).state),
      context,
    );
    expect(stored).toEqual({
      reading: { used: 1, futureNested: true },
      futureRoot: { keep: "newer data" },
    });
  } finally {
    await harness.close(context);
  }
});

test("sign-in updates and route-admission writes keep newer durable metadata", () => {
  const directory = join(root, "auth");
  const auth = {
    version: 1 as const,
    issuer: "http://local.test",
    hostId: "urn:uuid:00000000-0000-0000-0000-000000000000",
    registration: { clientId: "client" },
  };
  writeAuth(directory, auth);
  writeFileSync(
    authFilePath(directory),
    JSON.stringify({
      ...auth,
      future: true,
      registration: { ...auth.registration, future: true },
    }),
  );
  const loaded = readAuth(directory);
  if (loaded === undefined) throw new Error("auth absent");
  writeAuth(directory, {
    ...loaded,
    registration: { ...loaded.registration!, name: "updated" },
  });
  expect(
    JSON.parse(readFileSync(authFilePath(directory), "utf8")),
  ).toMatchObject({
    future: true,
    registration: { name: "updated", future: true },
  });
  const path = join(directory, "admission.json");
  const input = { path, route: defaultConfig().route };
  openRouteAdmission(input).observe("1", Date.now(), 429);
  writeFileSync(
    path,
    JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), future: true }),
  );
  openRouteAdmission(input).observe("10", Date.now(), 429);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    future: true,
  });
});

test("ensuring an existing run folder preserves newer manifest fields", async () => {
  const manifest = {
    runId: "preserve",
    runKey: "key",
    pipelineVersion: 1,
    jobSeq: 1,
    range: {
      baseRef: "main",
      baseOid: "a".repeat(40),
      headOid: "b".repeat(40),
    },
  };
  await run(ensureRunFolder(location, manifest));
  const path = join(runFolder(location, manifest.runId), "run.json");
  writeFileSync(
    path,
    JSON.stringify({
      ...manifest,
      future: true,
      range: { ...manifest.range, future: true },
    }),
  );
  await run(ensureRunFolder(location, { ...manifest, jobSeq: 2 }));
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    jobSeq: 2,
    future: true,
    range: { future: true },
  });
});

test("claim cleanup keeps held-review metadata that needed a compatible read", async () => {
  const { onClaim } = await import("../src/handler.ts");
  const { heldReviewsPath } = await import("../src/held-reviews.ts");
  const path = heldReviewsPath(location);
  mkdirSync(join(location.directory, "harness"), { recursive: true });
  const text = JSON.stringify([
    {
      seq: 999,
      pid: 1,
      at: "now",
      provider: "openai",
      route: "fixture",
      credential: "fixture",
      future: true,
    },
  ]);
  writeFileSync(path, text);
  await run(onClaim(location));
  expect(readFileSync(path, "utf8")).toBe(text);
});

test("scope-copy idle retention counts newer event kinds as activity instead of absence", async () => {
  const { scopeCopySweep, scopeFolder } = await import("../src/scope.ts");
  const { mintUlid } = await import("@neuve/records-core");
  const { existsSync } = await import("node:fs");
  const cycleId = mintUlid();
  const folder = scopeFolder(location, cycleId);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "source.txt"), "newer work");
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const old = mintUlid();
      const newer = mintUlid();
      yield* sql`INSERT INTO events(id,kind,idempotency_key,fingerprint,actor_id,occurred_at,recorded_at,envelope) VALUES(${old},'cycle.opened@1',${old},'fixture','fixture','2000-01-01','2000-01-01',${JSON.stringify({ attribution: { cycleId } })})`;
      yield* sql`INSERT INTO event_cycles(event_seq,cycle_id) SELECT seq,${cycleId} FROM events WHERE id=${old}`;
      yield* sql`INSERT INTO events(id,kind,idempotency_key,fingerprint,actor_id,occurred_at,recorded_at,envelope) VALUES(${newer},'review.progress@99',${newer},'fixture','fixture',${new Date().toISOString()},${new Date().toISOString()},${JSON.stringify({ attribution: { cycleId } })})`;
      yield* scopeCopySweep(location).sweep;
    }),
  );
  expect(existsSync(join(folder, "source.txt"))).toBe(true);
});
