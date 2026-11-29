import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

/**
 * Whether an event names `<prefix><id>` anywhere in its envelope. Events keep their references in
 * the envelope's `refs` (`computation:<key>`, `blob:<hash>`), and no table or index holds them, so
 * the store finds them by scanning the log. Matching the whole envelope, not only `refs`, is never
 * weaker: an event that names the identity anywhere keeps it.
 */
export const eventNames = (prefix: "computation:" | "blob:", id: string) =>
  `EXISTS (SELECT 1 FROM events WHERE instr(envelope, '${prefix}' || ${id}) > 0)`;

/**
 * Migration 20: outputs of a kind its producer declares recomputable may be evicted under a byte
 * cap for that kind. Additive: two tables, three lookup indexes, and the three "never delete"
 * triggers replaced by conditional ones in the same transaction. A build that does not know it
 * never deletes, so the triggers allow it nothing new.
 *
 * A delete is allowed only in the order eviction runs: the computation row first (it names its
 * attempt), then the key's attempts, then the blob, which must already be marked in
 * `blob_removals`. Every condition is checked here, so raw SQL is refused as the code is:
 * - the kind is declared recomputable in `computation_kinds`;
 * - no attempt of the key holds a model or usage;
 * - no event names `computation:<key>` (see `eventNames`);
 * - an attempt goes only once its key has no computation row, and never while running;
 * - a blob goes only when marked for removal, durable and unpruned, named by no computation or
 *   attempt, and by no event as `blob:<hash>`. It can be marked only while it is the output of a
 *   declared kind, and a mark is never changed.
 * A blob row inserted again cancels its pending removal, so its new bytes are never removed.
 */
const evictableStatements = [
  `CREATE TABLE IF NOT EXISTS computation_kinds (
    op TEXT PRIMARY KEY,
    recomputable INTEGER NOT NULL CHECK (recomputable IN (0, 1)),
    cap_bytes INTEGER NOT NULL CHECK (cap_bytes >= 0),
    declared_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  // A blob whose row an eviction deleted, until its file is removed after the commit.
  `CREATE TABLE IF NOT EXISTS blob_removals (hash TEXT PRIMARY KEY, at TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS computations_output ON computations (output_hash)`,
  `CREATE INDEX IF NOT EXISTS computation_attempts_output ON computation_attempts (output_hash) WHERE output_hash IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS computation_attempts_cause ON computation_attempts (cause_blob) WHERE cause_blob IS NOT NULL`,
  `DROP TRIGGER IF EXISTS computations_append_only_delete`,
  `DROP TRIGGER IF EXISTS computation_attempts_no_delete`,
  `DROP TRIGGER IF EXISTS blobs_no_delete`,
  // Each body raises at the first condition that fails, cheapest first.
  `CREATE TRIGGER IF NOT EXISTS computations_evict_only BEFORE DELETE ON computations BEGIN
    SELECT RAISE(ABORT, 'not evictable: computations is append-only except for outputs of a kind declared recomputable')
      WHERE NOT EXISTS (SELECT 1 FROM computation_kinds WHERE op = OLD.op AND recomputable = 1);
    SELECT RAISE(ABORT, 'not evictable: a model produced this computation, so it is permanent')
      WHERE EXISTS (SELECT 1 FROM computation_attempts WHERE key = OLD.key AND (model IS NOT NULL OR usage IS NOT NULL));
    SELECT RAISE(ABORT, 'not evictable: an event names this computation, so it is permanent')
      WHERE ${eventNames("computation:", "OLD.key")};
  END`,
  `CREATE TRIGGER IF NOT EXISTS computation_attempts_evict_only BEFORE DELETE ON computation_attempts BEGIN
    SELECT RAISE(ABORT, 'not evictable: computation_attempts is append-only except for attempts of a kind declared recomputable')
      WHERE NOT EXISTS (SELECT 1 FROM computation_kinds WHERE op = OLD.op AND recomputable = 1);
    SELECT RAISE(ABORT, 'not evictable: a running attempt is never deleted')
      WHERE OLD.outcome = 'running';
    SELECT RAISE(ABORT, 'not evictable: an attempt is deleted only after its computation')
      WHERE EXISTS (SELECT 1 FROM computations WHERE key = OLD.key);
    SELECT RAISE(ABORT, 'not evictable: a model produced this attempt, so it is permanent')
      WHERE OLD.model IS NOT NULL OR OLD.usage IS NOT NULL;
    SELECT RAISE(ABORT, 'not evictable: an event names this computation, so it is permanent')
      WHERE ${eventNames("computation:", "OLD.key")};
  END`,
  `CREATE TRIGGER IF NOT EXISTS blobs_evict_only BEFORE DELETE ON blobs BEGIN
    SELECT RAISE(ABORT, 'blobs keep their row; pruning sets pruned_at, and only an evicted output''s blob marked for removal is deleted')
      WHERE NOT EXISTS (SELECT 1 FROM blob_removals WHERE hash = OLD.hash);
    SELECT RAISE(ABORT, 'not evictable: only a durable, unpruned blob is deleted')
      WHERE OLD.retention <> 'durable' OR OLD.pruned_at IS NOT NULL;
    SELECT RAISE(ABORT, 'not evictable: a computation or attempt still names this blob')
      WHERE EXISTS (SELECT 1 FROM computations WHERE output_hash = OLD.hash)
        OR EXISTS (SELECT 1 FROM computation_attempts WHERE output_hash = OLD.hash)
        OR EXISTS (SELECT 1 FROM computation_attempts WHERE cause_blob = OLD.hash);
    SELECT RAISE(ABORT, 'not evictable: an event names this blob, so it is permanent')
      WHERE ${eventNames("blob:", "OLD.hash")};
  END`,
  `CREATE TRIGGER IF NOT EXISTS blob_removals_evicted_output BEFORE INSERT ON blob_removals BEGIN
    SELECT RAISE(ABORT, 'not evictable: a blob is marked for removal only while it is the output of a kind declared recomputable')
      WHERE NOT EXISTS (SELECT 1 FROM computations c JOIN computation_kinds k ON k.op = c.op
        WHERE c.output_hash = NEW.hash AND k.recomputable = 1);
  END`,
  // A mark names one blob for good: changing its hash would point a pending removal elsewhere.
  `CREATE TRIGGER IF NOT EXISTS blob_removals_no_update BEFORE UPDATE ON blob_removals BEGIN
    SELECT RAISE(ABORT, 'not evictable: a mark for removal is never changed');
  END`,
  `CREATE TRIGGER IF NOT EXISTS blob_removals_cancel AFTER INSERT ON blobs BEGIN
    DELETE FROM blob_removals WHERE hash = NEW.hash;
  END`,
];

export const evictableOutputsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient;
  for (const statement of evictableStatements) yield* sql.unsafe(statement);
});
