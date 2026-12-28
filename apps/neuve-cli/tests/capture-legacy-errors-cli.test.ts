// Legacy inventory failures belong to one capture; a pruned source is never reported as retryable.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { SqlClient } from "effect/sql/SqlClient";
import {
  Blobs,
  ByteStorage,
  Log,
  Retention,
  storeLocationIn,
} from "@neuve/records-core";
import {
  auditCapture,
  CaptureRecords,
  legacyCaptures,
  captureRunDump,
  exportCapturedDump,
  readCapturedDump,
  exportSnapshot,
  openCaptureJournal,
  DUMP_MEDIA_TYPE,
} from "@neuve/harness/session-dump";
import {
  encodeManifest,
  readDump,
} from "../../../packages/harness/src/pi/capture/archive.ts";
import {
  runIn,
  value,
} from "../../../packages/harness/tests/pi/capture/fixture.ts";
const command = [
  process.execPath,
  "--no-env-file",
  join(import.meta.dir, "../src/cli.ts"),
];
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "capture-legacy-errors-"));
  const location = storeLocationIn(join(root, "store")),
    run = runIn(location);
  const source = (runId: string) => {
    const journal = openCaptureJournal(join(root, runId), runId);
    journal.capture({
      type: "run.start",
      scope: { runId },
      runKind: "scored",
      sourceRevision: "a".repeat(40),
      route: "openai",
      pricing: "subscription",
    });
    journal.capture({ type: "run.end", scope: { runId }, status: "completed" });
    journal.close();
    return journal.directory;
  };
  const legacy = async (runId: string, padding = 0, at = Date.now()) => {
    const journal = source(runId);
    // A current filing would protect the same files from the legacy prune below.
    const snapshot = await exportSnapshot({
      runId,
      journal,
      root,
      retention: { policy: "synthetic" },
    });
    const {
      manifest,
      manifestBytes: encoded,
      files,
    } = await readDump(snapshot.directory);
    const manifestBytes = Buffer.concat([encoded, Buffer.alloc(padding, 32)]);
    const blob = value(
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(at);
          const blobs = yield* Blobs.BlobStore;
          for (const file of manifest.files)
            yield* blobs.put({
              bytes: files.get(file.name)!,
              mediaType: file.mediaType,
              retention: "raw-capture",
            });
          return yield* blobs.put({
            bytes: manifestBytes,
            mediaType: DUMP_MEDIA_TYPE,
            retention: "raw-capture",
          });
        }).pipe(Effect.provide(TestClock.layer())),
      ),
    );
    return { manifest, manifestBytes, files, hash: blob.blob.hash };
  };
  const review = async (...args: string[]) => {
    const child = Bun.spawn(
      [...command, "review", ...args, "--store", location.directory],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { out, code, err };
  };
  const audit = async (...args: string[]) => {
    const { out, code, err } = await review("audit", ...args);
    return { results: JSON.parse(out), code, err };
  };
  const expire = async (cutoff: number) =>
    value(
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(cutoff + 30 * 86400000);
          const preview = yield* Retention.plan;
          const removed = yield* (yield* Blobs.BlobStore).prune({
            cutoff: new Date(cutoff).toISOString(),
            limit: 128,
          });
          expect(removed).toHaveLength(preview.due.blobs);
          return removed;
        }).pipe(Effect.provide(TestClock.layer())),
      ),
    );
  return { root, location, run, source, legacy, audit, review, expire };
};
test("audit continues after an unreadable legacy blob and reports a pruned legacy source", async () => {
  const { root, location, run, legacy, audit, expire } = fixture();
  try {
    const pruned = await legacy("prunedlegacy");
    const bytes = Buffer.concat([
      encodeManifest(pruned.manifest),
      Buffer.alloc(200000, 32),
    ]);
    const broken = value(
      await run(
        Effect.flatMap(Blobs.BlobStore, (b) =>
          b.put({
            bytes,
            mediaType: DUMP_MEDIA_TYPE,
            retention: "raw-capture",
          }),
        ),
      ),
    );
    rmSync(ByteStorage.blobPath(location, broken.blob.hash));
    const cutoff = Date.now();
    const later = await legacy("laterlegacy");
    const file = pruned.manifest.files.find(
      (file) => file.name === "run.json",
    )!;
    const removed = value(
      await run(
        Effect.flatMap(
          SqlClient,
          (sql) =>
            sql`UPDATE blobs SET pruned_at='2026-11-02T00:00:00.000Z',content=NULL WHERE hash=${file.sha256} RETURNING hash`,
        ),
      ),
    );
    expect(removed).toEqual([{ hash: file.sha256 }]);
    const { results, err, code } = await audit("--all", "--repair");
    expect(code, err).toBe(1);

    expect(results).toContainEqual(
      expect.objectContaining({
        rawCapture: broken.blob.hash,
        observed: "failed",
      }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({
        rawCapture: pruned.hash,
        observed: "pruned",
        reason: "raw capture pruned on 2026-11-02T00:00:00.000Z",
        retryable: false,
      }),
    );
    expect(results).toContainEqual(
      expect.objectContaining({
        rawCapture: later.hash,
        observed: "clean",
        repaired: true,
      }),
    );
    // A repair must retain shared files even when the queued scan sees a mark and exits.
    value(await run(readCapturedDump(later.hash)));
    await expire(cutoff);
    expect(value(await run(readCapturedDump(later.hash))).run.runId).toBe(
      "laterlegacy",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);

// A new journal can carry an entire old dump as data, even before its first audit.
test.each(["filed", "unfiled"])(
  "reused bytes cannot authorize the %s legacy capture after expiry",
  async (state) => {
    const { root, run, legacy, source, audit, review, expire } = fixture();
    try {
      const old = await legacy("expired");
      const args = ["--capture", old.hash];
      if (state === "filed") {
        await audit(...args, "--repair");
        value(await run(readCapturedDump(old.hash)));
      }
      const removed = await expire(Date.now() + 1);
      expect(removed.some((row) => row.hash === old.hash)).toBe(true);
      // A physical tombstone still has a public pruning date before any byte is reused.
      if (state === "filed") {
        const denied = await review("export-dump", ...args, "--root", root);
        expect(denied.code).toBe(1);
        expect(denied.err.trim()).toMatch(
          /^neuve: raw capture pruned on [0-9TZ:.+-]+$/,
        );
      }
      const journal = source("fresh");
      const objects = join(journal, "objects");
      mkdirSync(objects, { recursive: true });
      writeFileSync(join(objects, old.hash), old.manifestBytes);
      for (const file of old.manifest.files)
        writeFileSync(join(objects, file.sha256), old.files.get(file.name)!);
      value(await run(captureRunDump({ runId: "fresh", journal })));
      for (const flags of [[], ["--repair"]]) {
        const { results } = await audit(...args, ...flags);
        expect(results).toContainEqual(
          expect.objectContaining({
            rawCapture: old.hash,
            observed: "pruned",
            retryable: false,
          }),
        );
      }
      // The public error must explain expiry without exposing private scanner details.
      if (state === "filed") {
        const denied = await review("export-dump", ...args, "--root", root);
        expect(denied.code).toBe(1);
        expect(denied.err.trim()).toBe("neuve: raw capture was pruned");
      }
      expect(Exit.isFailure(await run(readCapturedDump(old.hash)))).toBe(true);
      expect(
        Exit.isFailure(
          await run(
            exportCapturedDump({
              capture: old.hash,
              root,
              retention: { policy: "synthetic" },
            }),
          ),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120000,
);

// A repair may finish discovery before another caller files the same legacy source.
test("a concurrent legacy repair seals the filing Records kept", async () => {
  const { root, run, legacy, location } = fixture();
  try {
    const source = await legacy("concurrent");
    const discover = async () => {
      const [entry] = value(await run(legacyCaptures())).captures;
      if (entry?._tag !== "Filed") throw new Error("expected legacy source");
      return entry.event;
    };
    const first = await discover();
    const next = await discover();
    expect(next.id).not.toBe(first.id);
    value(await run(Log.append([first])));
    expect(
      value(
        await run(
          auditCapture({ location, command, event: next, repair: true }),
        ),
      ),
    ).toMatchObject({ observed: "clean", repaired: true });
    const filed = value(await run(CaptureRecords.rawCaptures()));
    expect(filed).toMatchObject([{ event: { id: first.id } }]);
    expect(value(await run(readCapturedDump(source.hash))).run.runId).toBe(
      "concurrent",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);

// The new certificate is a different blob. A missing original must still invalidate the scan.
test.each(["missing", "changed"])(
  "a %s legacy manifest before seal keeps the export closed",
  async (change) => {
    const { inspectRawCapture } =
      await import("../../../packages/harness/src/pi/capture/export.ts");
    const { sealScan } =
      await import("../../../packages/harness/src/pi/capture/job.ts");
    const { root, location, run, legacy } = fixture();
    try {
      const { hash: rawCapture, manifestBytes } = await legacy(
        change,
        Blobs.INLINE_MAX_BYTES + 1,
      );
      const [item] = value(await run(legacyCaptures())).captures;
      if (item?._tag !== "Filed") throw new Error("expected legacy filing");
      value(await run(Log.append([item.event])));
      const verdict = value(
        await run(inspectRawCapture(location, rawCapture, () => {})),
      );
      const path = ByteStorage.blobPath(location, rawCapture);
      if (change === "missing") rmSync(path);
      else writeFileSync(path, manifestBytes.fill(33));
      const seal = sealScan(
        { rawCapture, filing: item.event.id },
        { ...verdict, type: "verdict", outcome: "clean", rss: 0 },
        undefined,
      );
      expect(value(await run(seal.pipe(Effect.result)))).toMatchObject({
        _tag: "Failure",
        failure: { retryable: false },
      });
      expect(
        value(await run(CaptureRecords.markFor(rawCapture))),
      ).toBeUndefined();
      expect(Exit.isFailure(await run(readCapturedDump(rawCapture)))).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120000,
);

// The daily sweep also expires legacy sources that have no filing event until their first audit.
test("a retained legacy manifest expires before its first repair", async () => {
  const { JobQueue } = await import("@neuve/records-core");
  const { root, run, source, legacy, audit } = fixture();
  try {
    const old = await legacy("older");
    const journal = source("fresh");
    const objects = join(journal, "objects");
    mkdirSync(objects, { recursive: true });
    writeFileSync(join(objects, old.hash), old.manifestBytes);
    for (const file of old.manifest.files)
      writeFileSync(join(objects, file.sha256), old.files.get(file.name)!);
    const cutoff = Date.now() + 1;
    value(
      await run(
        Effect.andThen(
          TestClock.setTime(cutoff),
          captureRunDump({ runId: "fresh", journal }),
        ).pipe(Effect.provide(TestClock.layer())),
      ),
    );
    value(
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(cutoff + 30 * 86400000);
          expect((yield* Retention.plan).due.blobs).toBe(0);
          expect(
            (yield* Retention.schedulePrune(yield* JobQueue.JobQueue))._tag,
          ).toBe("Some");
          expect((yield* Retention.prune).pruned.blobs).toBe(0);
        }).pipe(
          Effect.provide(JobQueue.layer),
          Effect.provide(TestClock.layer()),
        ),
      ),
    );
    const { results } = await audit("--capture", old.hash, "--repair");
    expect(results).toContainEqual(
      expect.objectContaining({
        rawCapture: old.hash,
        observed: "pruned",
        retryable: false,
      }),
    );
    expect(Exit.isFailure(await run(readCapturedDump(old.hash)))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);

// An unchanged repair writes the certificate without replacing a clean older mark.
test("rechecking an older legacy certificate preserves all shared files", async () => {
  const { root, run, legacy, audit, expire } = fixture();
  try {
    const older = await legacy("older");
    const cutoff = Date.now();
    const current = await legacy("current");
    const args = ["--capture", current.hash, "--repair"];
    expect((await audit(...args)).results).toContainEqual(
      expect.objectContaining({ observed: "clean", repaired: true }),
    );
    value(await run(readCapturedDump(current.hash)));
    // A previous scanner did not link the clean inventory to its files.
    value(
      await run(
        Effect.flatMap(
          SqlClient,
          (sql) =>
            sql`DELETE FROM raw_capture_parts WHERE capture_hash=${current.hash}`,
        ),
      ),
    );
    expect((await audit(...args)).results).toContainEqual(
      expect.objectContaining({
        observed: "clean",
        repaired: false,
        disagrees: false,
      }),
    );
    expect((await expire(cutoff)).some((row) => row.hash === older.hash)).toBe(
      true,
    );
    expect(value(await run(readCapturedDump(current.hash))).run.runId).toBe(
      "current",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);

// A read-only audit can precede a legacy source's first filing by an entire cleanup.
test.each([
  "original",
  "restored before the first event",
  "restored after an earlier filing",
])(
  "a legacy source awaiting its first repair retains shared files (%s)",
  async (history) => {
    const { root, run, legacy, audit, expire } = fixture();
    try {
      const day = 86400000;
      const start = Date.now() - 64 * day;
      // A previous cleanup can have removed the same files before either live source existed.
      if (history !== "original") {
        const first = await legacy("first", 0, start);
        if (history === "restored after an earlier filing")
          expect(
            (await audit("--capture", first.hash, "--repair")).results,
          ).toContainEqual(
            expect.objectContaining({ observed: "clean", repaired: true }),
          );
        expect(
          (await expire(start + day)).some((row) => row.hash === first.hash),
        ).toBe(true);
      }
      const older = await legacy("older", 0, start + 32 * day);
      const cutoff = start + 34 * day;
      const current = await legacy("current", 0, start + 39 * day);
      const args = ["--capture", current.hash];
      expect((await audit(...args)).results).toContainEqual(
        expect.objectContaining({ observed: "clean", repaired: false }),
      );
      const removed = await expire(cutoff);
      expect(removed.some((row) => row.hash === older.hash)).toBe(true);
      for (const file of current.manifest.files)
        expect(removed.some((row) => row.hash === file.sha256)).toBe(false);
      expect((await audit(...args, "--repair")).results).toContainEqual(
        expect.objectContaining({ observed: "clean", repaired: true }),
      );
      expect(value(await run(readCapturedDump(current.hash))).run.runId).toBe(
        "current",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120000,
);

const withReads = (
  location: ReturnType<typeof storeLocationIn>,
  before: (
    hash: string,
  ) => Effect.Effect<unknown, ByteStorage.ByteStorageFailed>,
) => {
  const storage = Layer.effect(
    ByteStorage.ByteStorage,
    Effect.map(ByteStorage.ByteStorage, (local) => ({
      ...local,
      get: (hash) => Effect.andThen(before(hash), local.get(hash)),
    })),
  ).pipe(Layer.provide(ByteStorage.localFileSystem(location)));
  return Blobs.layerOnStorage(location).pipe(Layer.provide(storage));
};

// The first repair can file a legacy source while cleanup is reading another inventory.
test("a legacy filing during cleanup keeps all current files", async () => {
  const { root, run, source, legacy, location } = fixture();
  try {
    await legacy("older", 0, Date.now() - 31 * 86400000);
    const current = await legacy("current", 0, Date.now() - 3 * 86400000);
    const [pending] = value(await run(legacyCaptures(0, "current"))).captures;
    if (pending?._tag !== "Filed") throw new Error("expected legacy source");
    const other = value(
      await run(
        captureRunDump({
          runId: "other",
          journal: source("other"),
          declared: ["x".repeat(Blobs.INLINE_MAX_BYTES + 1)],
        }),
      ),
    );
    const preview = value(await run(Retention.plan));
    let filed = false;
    const storage = withReads(location, (hash) =>
      Effect.gen(function* () {
        if (!filed && hash === other.capture) {
          filed = true;
          yield* Effect.promise(async () =>
            value(await run(Log.append([pending.event]))),
          );
        }
      }),
    );
    const removed = value(
      await run(
        Effect.flatMap(Blobs.BlobStore, (store) =>
          store.prune({ cutoff: preview.cutoff, limit: 128 }),
        ).pipe(Effect.provide(storage)),
      ),
    );
    expect(filed).toBe(true);
    expect(removed).toHaveLength(preview.due.blobs);
    expect(
      value(
        await run(
          auditCapture({
            location,
            command,
            event: pending.event,
            repair: true,
          }),
        ),
      ),
    ).toMatchObject({ observed: "clean", repaired: true });
    expect(value(await run(readCapturedDump(current.hash))).run.runId).toBe(
      "current",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);

// An empty sweep cannot certify an unreadable inventory for a later destructive one.
test("unreadable inventory stops cleanup until shared files can be checked", async () => {
  const { root, run, legacy, location, expire } = fixture();
  try {
    const day = 86400000,
      now = Date.now();
    await legacy("older", 0, now - 20 * day);
    const current = await legacy(
      "current",
      Blobs.INLINE_MAX_BYTES + 1,
      now - 3 * day,
    );
    const [pending] = value(await run(legacyCaptures(0, "current"))).captures;
    if (pending?._tag !== "Filed") throw new Error("expected legacy source");
    value(await run(Log.append([pending.event])));
    const offline = withReads(location, (hash) =>
      hash === current.hash
        ? Effect.fail(
            new ByteStorage.ByteStorageFailed({
              operation: "get",
              hash,
              message: "storage unavailable",
              cause: undefined,
            }),
          )
        : Effect.void,
    );
    const prune = (at: number) =>
      Effect.flatMap(Blobs.BlobStore, (store) =>
        store.prune({ cutoff: Retention.cutoffAt(at), limit: 128 }),
      ).pipe(Effect.provide(offline));
    expect(value(await run(prune(now)))).toEqual([]);
    const later = now + 11 * day;
    const preview = Effect.andThen(
      TestClock.setTime(later),
      Retention.plan,
    ).pipe(Effect.provide(TestClock.layer()), Effect.provide(offline));
    const failure = {
      _tag: "Failure",
      failure: {
        _tag: "CorruptRecord",
        message: expect.stringContaining("capture inventory"),
      },
    };
    expect(value(await run(Effect.result(preview)))).toMatchObject(failure);
    expect(value(await run(Effect.result(prune(later))))).toMatchObject(
      failure,
    );
    const removed = await expire(later - 30 * day);
    for (const file of current.manifest.files)
      expect(removed.some((row) => row.hash === file.sha256)).toBe(false);
    expect(
      value(
        await run(
          auditCapture({
            location,
            command,
            event: pending.event,
            repair: true,
          }),
        ),
      ),
    ).toMatchObject({ observed: "clean", repaired: true });
    expect(value(await run(readCapturedDump(current.hash))).run.runId).toBe(
      "current",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);
