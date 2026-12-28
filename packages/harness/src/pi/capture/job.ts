import { readData } from "@neuve/records-core";
import { type CaptureFiled, safeRead } from "@neuve/records-schema";
import { z } from "zod";
import { DumpManifest } from "./archive.ts";
import { DEFAULT_LIMITS } from "./types.ts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Blobs, type StoreLocation, type Worker } from "@neuve/records-core";
import {
  DETECTOR_VERSION,
  markState,
  scanEvent,
  currentSource,
  CaptureMarkConflict,
  appendMark,
} from "./records.ts";
import {
  runScanProcess,
  ScanAttemptFailed,
  type ScanVerdict,
} from "./process.ts";
import { publicCloseReason } from "./close-diagnostic.ts";

const markConflict = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "IdempotencyConflict";

export const prunedScan = (reason = "raw capture was pruned") =>
  new ScanAttemptFailed({ failureKind: "pruned", reason, retryable: false });

/** Commit a scan or an explicit repair only while the filing, files and observed mark still hold. */
export const sealScan = (
  event: z.infer<typeof CaptureFiled>,
  result: ScanVerdict,
  expected: string | undefined,
  claim?: { job: number; attempt: number; diagnostic: string },
) =>
  Effect.gen(function* () {
    const blobs = yield* Blobs.BlobStore;
    let files: string[] = [];
    if (result.outcome === "clean") {
      const metadata = yield* blobs.inspect(result.record);
      if (
        metadata._tag === "None" ||
        metadata.value.size > DEFAULT_LIMITS.manifestBytes
      )
        return yield* Effect.fail(
          new ScanAttemptFailed({
            reason: "invalid raw capture manifest",
            retryable: false,
          }),
        );
      const header = yield* blobs.get(result.record);
      if (header._tag !== "Present")
        return yield* prunedScan(
          `raw capture pruned on ${header.blob.prunedAt}`,
        );
      const manifest = yield* Effect.try({
        try: () =>
          readData(
            DumpManifest,
            JSON.parse(new TextDecoder().decode(header.bytes)),
          ),
        catch: () =>
          new ScanAttemptFailed({
            reason: "invalid raw capture manifest",
            retryable: false,
          }),
      });
      files = manifest.files.map((file) => file.sha256);
    }
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* markState(event.payload.rawCapture);
        if (claim === undefined && current.conflicted)
          return yield* new CaptureMarkConflict();
        if (current.mark?.id !== expected) {
          if (claim === undefined)
            return {
              repaired: false,
              reason: "capture mark changed during audit; repair not applied",
            };
          return yield* new ScanAttemptFailed({
            reason: "capture mark changed during scan; seal not applied",
            retryable: true,
          });
        }
        const [record] =
          yield* sql`SELECT 1 FROM blobs WHERE hash=${result.record} AND pruned_at IS NULL`;
        if (
          record === undefined ||
          !(yield* currentSource(event.payload.rawCapture, event.id))
        )
          return yield* prunedScan();
        // Legacy files are the original input. Modern output may itself have been restored by this scan.
        const legacy = result.basis === "legacy-certificates";
        const original = legacy
          ? sql`AND restored_after_seq < (SELECT seq FROM events WHERE id=${event.id})`
          : sql``;
        const hashes = [...new Set(files)];
        for (let i = 0; i < hashes.length; i += 128) {
          const batch = hashes.slice(i, i + 128);
          const rows =
            yield* sql`SELECT hash FROM blobs WHERE ${sql.in("hash", batch)} AND pruned_at IS NULL ${original}`;
          if (rows.length !== batch.length) return yield* prunedScan();
          if (legacy)
            yield* sql`INSERT OR IGNORE INTO raw_capture_parts ${sql.insert(batch.map((part_hash) => ({ capture_hash: event.payload.rawCapture, part_hash })))}`;
        }
        yield* appendMark(
          {
            rawCapture: event.payload.rawCapture,
            detectorVersion: DETECTOR_VERSION,
            outcome: result.outcome,
            record: result.record,
            ...(result.reason === undefined ? {} : { reason: result.reason }),
          },
          expected,
          claim?.diagnostic,
          claim,
          result.basis,
        );
        return { repaired: true };
      }),
    );
  });

export const captureScanHandler =
  (options: {
    location: StoreLocation;
    command: ReadonlyArray<string>;
  }): Worker.JobHandler =>
  (job) =>
    Effect.gen(function* () {
      const event = yield* scanEvent(job);
      const state = yield* markState(event.payload.rawCapture);
      const previous = state.mark;
      const recovery = safeRead(
        z.strictObject({ recoveryMark: z.string() }),
        job.payload,
      );
      if (
        state.conflicted &&
        (!recovery.success ||
          recovery.data.recoveryMark !== previous?.id ||
          !job.dedupeKey.includes(":requeue:"))
      )
        return yield* new ScanAttemptFailed({
          reason: "capture scan mark has an idempotency conflict",
          retryable: false,
        });
      if (previous !== undefined && !state.conflicted) return;
      const blobs = yield* Blobs.BlobStore;
      yield* Blobs.captureSource(event.payload.rawCapture).pipe(
        Effect.catchTag("BlobPruned", (error) =>
          Effect.fail(prunedScan(error.message)),
        ),
      );
      yield* runScanProcess({
        ...options,
        event,
        job: { seq: job.seq, attempt: job.attempts },
        seal: (result) =>
          Effect.gen(function* () {
            const diagnostic = new TextEncoder().encode(
              JSON.stringify({
                machine: result.machine,
                rss: result.rss,
                diagnostic: result.diagnostic ?? null,
              }),
            );
            const diagnosticBlob = yield* blobs.put({
              bytes: diagnostic,
              mediaType: "application/vnd.neuve.capture-scan-diagnostic+json",
              retention: "raw-capture",
            });
            yield* sealScan(event, result, previous?.id, {
              job: job.seq,
              attempt: job.attempts,
              diagnostic: diagnosticBlob.blob.hash,
            });
          }),
      });
    }).pipe(
      Effect.catchDefect((defect) =>
        Effect.fail(
          new ScanAttemptFailed({
            reason: publicCloseReason(defect),
            retryable: true,
          }),
        ),
      ),
      Effect.mapError((error) =>
        markConflict(error)
          ? new ScanAttemptFailed({
              reason: "capture scan mark has an idempotency conflict",
              retryable: false,
            })
          : error instanceof ScanAttemptFailed ||
              (typeof error === "object" && error !== null && "hold" in error)
            ? error
            : new ScanAttemptFailed({
                reason: publicCloseReason(error),
                retryable: true,
              }),
      ),
    );
