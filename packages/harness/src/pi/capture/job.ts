import { readData } from "@neuve/records-core";
import { safeRead } from "@neuve/records-schema";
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
  CaptureMarkConflict,
  appendMark,
} from "./records.ts";
import {
  runScanProcess,
  ScanAttemptFailed,
  type ScanVerdict,
} from "./process.ts";
import { readRawManifest, RawCapturePruned } from "./raw.ts";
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
  { rawCapture, filing }: { rawCapture: string; filing: string },
  result: ScanVerdict,
  expected: string | undefined,
  claim?: { job: number; attempt: number; diagnostic: string },
) =>
  Effect.gen(function* () {
    const blobs = yield* Blobs.BlobStore;
    const outputs = new Set<string>();
    const inputs = new Set<string>();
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
      const verify = (hash: string) =>
        Effect.gen(function* () {
          const held = yield* blobs.get(hash).pipe(
            Effect.catchTag(["BlobCorrupt", "BlobMissing"], () =>
              Effect.fail(
                new ScanAttemptFailed({
                  reason: "raw capture file unavailable or changed",
                  retryable: false,
                }),
              ),
            ),
          );
          if (held._tag === "Pruned")
            return yield* prunedScan(
              `raw capture pruned on ${held.blob.prunedAt}`,
            );
          return held;
        });
      const header = yield* verify(result.record);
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
      for (const file of manifest.files) outputs.add(file.sha256);
      // The certificate lists the original files, but it does not contain the original manifest.
      if (result.basis === "legacy-certificates") yield* verify(rawCapture);
      const source =
        result.basis === "legacy-certificates"
          ? manifest
          : yield* readRawManifest(rawCapture).pipe(
              Effect.mapError((error) =>
                error instanceof RawCapturePruned
                  ? prunedScan(error.reason)
                  : error,
              ),
            );
      // SQLite protects inline content. Recheck each distinct external object before taking the writer.
      const checked = new Set<string>();
      for (const file of [...source.files, ...manifest.files]) {
        if (file.size <= Blobs.INLINE_MAX_BYTES || checked.has(file.sha256))
          continue;
        yield* verify(file.sha256);
        checked.add(file.sha256);
      }
      for (const file of source.files) inputs.add(file.sha256);
    }
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* markState(rawCapture);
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
        const [source] = yield* sql<{ seq: number }>`SELECT e.seq FROM events e
          JOIN blobs b ON b.hash=${rawCapture} AND b.pruned_at IS NULL AND b.restored_after_seq < e.seq AND NOT ${Blobs.captureExpired(sql)}
          WHERE e.id=${filing} AND e.kind='capture.filed@1' AND json_extract(e.envelope,'$.payload.rawCapture')=b.hash`;
        if (!source) return yield* prunedScan();
        // Another capture can supply an input's bytes again without restoring its original filing.
        const hashes = [...new Set([result.record, ...inputs, ...outputs])];
        for (let i = 0; i < hashes.length; i += 128) {
          const batch = hashes.slice(i, i + 128);
          const rows = yield* sql<{
            hash: string;
            restoredAfterSeq: number;
          }>`SELECT hash, restored_after_seq FROM blobs WHERE ${sql.in("hash", batch)} AND pruned_at IS NULL`;
          if (
            rows.length !== batch.length ||
            rows.some(
              (row) =>
                inputs.has(row.hash) && row.restoredAfterSeq >= source.seq,
            )
          )
            return yield* prunedScan();
          const shared = batch.filter(
            (hash) => inputs.has(hash) && outputs.has(hash),
          );
          if (shared.length)
            yield* sql`INSERT OR IGNORE INTO raw_capture_parts ${sql.insert(shared.map((part_hash) => ({ capture_hash: rawCapture, part_hash })))}`;
        }
        yield* appendMark(
          {
            rawCapture,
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
            yield* sealScan(
              { rawCapture: event.payload.rawCapture, filing: event.id },
              result,
              previous?.id,
              {
                job: job.seq,
                attempt: job.attempts,
                diagnostic: diagnosticBlob.blob.hash,
              },
            );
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
