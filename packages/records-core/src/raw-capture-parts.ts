import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

export const RAW_CAPTURE_DAYS = 30;

// A compatible publisher can append a packet without promoting every proof it cites.
export const UNCHECKED_PACKETS = `kind IN ('packet.published@1', 'packet.published@2')
  AND seq > coalesce((SELECT value FROM records_meta WHERE key = 'proof_checked_through'), 0)`;
const unchecked = `EXISTS (SELECT 1 FROM events WHERE ${UNCHECKED_PACKETS})`;

/** One retention rule for the preview and the writer. Shared bytes outlive every recent use. */
export const rawCaptureFilter = (
  sql: SqlClient,
  cutoff: string,
  preview?: ReadonlyArray<string>,
  parts: ReadonlyArray<string> = [],
) => {
  const live = sql`retention = 'raw-capture' AND pruned_at IS NULL`;
  // A preview accounts for citations without writing. Writers wait for the checked position.
  const pending = preview === undefined ? sql.unsafe(unchecked) : sql`0`;
  const kept = [...(preview ?? []), ...parts];
  const uncited = kept.length
    ? sql`AND hash NOT IN (SELECT value FROM json_each(${JSON.stringify(kept)}))`
    : sql``;
  // Use the time Records accepted the observation. Replaying a proof adds no event.
  const expired = sql`captured_at < ${cutoff} ${uncited} AND NOT EXISTS (
    SELECT 1 FROM projection_proofs p JOIN events e ON e.id = p.event_id
    WHERE p.artefact_hash = blobs.hash AND (e.recorded_at >= ${cutoff} OR ${pending})
  ) AND NOT EXISTS (
    SELECT 1 FROM raw_capture_parts AS parts JOIN blobs AS capture ON capture.hash = parts.capture_hash
    WHERE parts.part_hash = blobs.hash AND capture.pruned_at IS NULL AND capture.captured_at >= ${cutoff}
  )`;
  return {
    due: sql`${live} AND ${expired}`,
    retained: sql`${live} AND NOT (${expired})`,
  };
};

export const rawCapturePartsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS raw_capture_parts (
    capture_hash TEXT NOT NULL REFERENCES blobs(hash) ON DELETE CASCADE,
    part_hash TEXT NOT NULL REFERENCES blobs(hash) ON DELETE CASCADE,
    PRIMARY KEY (capture_hash, part_hash), CHECK (capture_hash <> part_hash)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX IF NOT EXISTS raw_capture_parts_by_blob ON raw_capture_parts(part_hash, capture_hash)`;
  // Older prune workers select by blob age alone.
  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS raw_capture_parts_guard BEFORE UPDATE OF pruned_at ON blobs
    WHEN OLD.pruned_at IS NULL AND NEW.pruned_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM raw_capture_parts AS parts JOIN blobs AS capture ON capture.hash = parts.capture_hash
      WHERE parts.part_hash = OLD.hash AND capture.pruned_at IS NULL
        AND capture.captured_at >= strftime('%Y-%m-%dT%H:%M:%fZ', NEW.pruned_at, '-${RAW_CAPTURE_DAYS} days')
    ) BEGIN SELECT RAISE(IGNORE); END`);
});

/** Compatible older workers can prune without consulting proof records. */
export const proofRetentionMigration = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql`CREATE INDEX IF NOT EXISTS projection_proofs_artefact ON projection_proofs(artefact_hash)`;
  // A restore can come from any compatible writer and need not append an event. SQLite orders
  // it against publications in the same write transaction, even when their timestamps tie.
  // Zero keeps existing citations when an older store has no restoration order.
  yield* sql`ALTER TABLE blobs ADD COLUMN restored_after_seq INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TRIGGER blobs_restored AFTER UPDATE OF pruned_at ON blobs
    WHEN OLD.pruned_at IS NOT NULL AND NEW.pruned_at IS NULL
    BEGIN UPDATE blobs SET restored_after_seq = (SELECT coalesce(max(seq), 0) FROM events)
      WHERE hash = NEW.hash; END`;
  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS proof_retention_guard BEFORE UPDATE OF pruned_at ON blobs
    WHEN OLD.pruned_at IS NULL AND NEW.pruned_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM projection_proofs p JOIN events e ON e.id = p.event_id
      WHERE p.artefact_hash = OLD.hash
        AND (e.recorded_at >= strftime('%Y-%m-%dT%H:%M:%fZ', NEW.pruned_at, '-${RAW_CAPTURE_DAYS} days')
          OR ${unchecked})
    ) BEGIN SELECT RAISE(IGNORE); END`);
});
