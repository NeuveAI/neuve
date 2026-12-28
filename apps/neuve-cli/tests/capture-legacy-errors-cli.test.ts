// Legacy inventory failures belong to one capture; a pruned source is never reported as retryable.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Blobs, ByteStorage, storeLocationIn } from "@neuve/records-core";
import {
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
test("audit continues after an unreadable legacy blob and reports a pruned legacy source", async () => {
  const root = mkdtempSync(join(tmpdir(), "capture-legacy-errors-"));
  const location = storeLocationIn(join(root, "store")),
    run = runIn(location);
  const legacy = async (runId: string) => {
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
    // A current filing would protect the same files from the legacy prune below.
    const snapshot = await exportSnapshot({
      runId,
      journal: journal.directory,
      root,
      retention: { policy: "synthetic" },
    });
    const { manifest, manifestBytes, files } = await readDump(
      snapshot.directory,
    );
    const blob = value(
      await run(
        Effect.gen(function* () {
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
        }),
      ),
    );
    return { manifest, hash: blob.blob.hash };
  };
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
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "../src/cli.ts"),
        "review",
        "audit",
        "--all",
        "--repair",
        "--store",
        location.directory,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code, err).toBe(1);
    const results = JSON.parse(out);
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);
