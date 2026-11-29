import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { VENT_KEY_SQL, VENT_KINDS_SQL } from "./vent-schema.ts";

/**
 * The schema a new store starts from, before the numbered migrations after it. Each statement is
 * the text SQLite stores, so a store built here reads the same as one migrated to this point.
 * `events_one_vent_per_reconciliation` is the one-vent limit `Log.append` relies on; the
 * `worker_claim_*` triggers drop the worker's lock marker on every claim write, and
 * `job_terminal_notice` records each finished job in the transaction that finishes it.
 */
const statements = [
  `CREATE TABLE records_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    envelope TEXT NOT NULL
  )`,
  `CREATE INDEX events_kind ON events (kind, seq)`,
  `CREATE INDEX events_actor ON events (actor_id, seq)`,
  `CREATE TABLE event_units (unit_id TEXT NOT NULL, event_seq INTEGER NOT NULL REFERENCES events (seq), PRIMARY KEY (unit_id, event_seq)) WITHOUT ROWID`,
  `CREATE TABLE event_cycles (cycle_id TEXT NOT NULL, event_seq INTEGER NOT NULL REFERENCES events (seq), PRIMARY KEY (cycle_id, event_seq)) WITHOUT ROWID`,
  `CREATE TRIGGER events_append_only_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events is append-only'); END`,
  `CREATE TRIGGER events_append_only_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'events is append-only'); END`,
  `CREATE TRIGGER event_units_append_only_update BEFORE UPDATE ON event_units BEGIN SELECT RAISE(ABORT, 'event_units is append-only'); END`,
  `CREATE TRIGGER event_units_append_only_delete BEFORE DELETE ON event_units BEGIN SELECT RAISE(ABORT, 'event_units is append-only'); END`,
  `CREATE TRIGGER event_cycles_append_only_update BEFORE UPDATE ON event_cycles BEGIN SELECT RAISE(ABORT, 'event_cycles is append-only'); END`,
  `CREATE TRIGGER event_cycles_append_only_delete BEFORE DELETE ON event_cycles BEGIN SELECT RAISE(ABORT, 'event_cycles is append-only'); END`,
  `CREATE TABLE projection_cycles (
    cycle_id TEXT PRIMARY KEY, base_ref TEXT NOT NULL, base_oid TEXT NOT NULL, head_oid TEXT NOT NULL, event_id TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE projection_batches (
    batch_id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, title TEXT NOT NULL, event_id TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE projection_units (
    unit_id TEXT PRIMARY KEY, cycle_id TEXT, batch_id TEXT, title TEXT,
    owned_range_count INTEGER NOT NULL DEFAULT 0, recorded_event_id TEXT, lane TEXT, assessment_event_id TEXT,
    context_reference_count INTEGER NOT NULL DEFAULT 0, comment_count INTEGER NOT NULL DEFAULT 0
  , grouping_gap_lines INTEGER, grouping_adjustment TEXT, quadrant TEXT, complexity TEXT, validation_gap INTEGER) WITHOUT ROWID`,
  `CREATE TABLE projection_comments (
    event_id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, actor_id TEXT NOT NULL, anchor_path TEXT, unit_count INTEGER NOT NULL
  , finding_kind TEXT, finding_about TEXT, finding_signal TEXT) WITHOUT ROWID`,
  `CREATE TABLE projection_context_references (
    event_id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, marker_kind TEXT NOT NULL, source_kind TEXT NOT NULL, unit_count INTEGER NOT NULL
  , stance TEXT, origin TEXT) WITHOUT ROWID`,
  `CREATE TABLE projection_actors (
    actor_id TEXT PRIMARY KEY, actor_kind TEXT NOT NULL, harness TEXT NOT NULL, session_id TEXT,
    subagent_id TEXT, parent_actor TEXT, agent_type TEXT, display_name TEXT, email TEXT,
    alias_base TEXT NOT NULL, alias TEXT NOT NULL, registered_event_id TEXT NOT NULL, label_event_id TEXT,
    event_id TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX projection_actors_alias_base ON projection_actors (alias_base, registered_event_id)`,
  `CREATE TABLE projection_actor_activity (
    actor_id TEXT PRIMARY KEY, sessions_started INTEGER NOT NULL DEFAULT 0,
    sessions_ended INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0,
    commits INTEGER NOT NULL DEFAULT 0, model TEXT, model_event_id TEXT
  , summaries INTEGER NOT NULL DEFAULT 0, tokens_input INTEGER NOT NULL DEFAULT 0, tokens_cache_creation INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0, api_calls INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, commits_declared INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`,
  `CREATE TABLE projection_dispositions (
    event_id TEXT PRIMARY KEY, unit_id TEXT NOT NULL, cycle_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    verdict TEXT NOT NULL, reviewed_head_oid TEXT NOT NULL
  , rests_on_count INTEGER, proof_count INTEGER) WITHOUT ROWID`,
  `CREATE INDEX projection_dispositions_key ON projection_dispositions (unit_id, cycle_id, actor_id)`,
  `CREATE TABLE projection_supersessions (
    target_id TEXT NOT NULL, by_event_id TEXT NOT NULL, PRIMARY KEY (target_id, by_event_id)
  ) WITHOUT ROWID`,
  `CREATE TABLE projection_commits (
    oid TEXT PRIMARY KEY, tree TEXT NOT NULL, actor_id TEXT NOT NULL, session_id TEXT, event_id TEXT NOT NULL
  , link TEXT NOT NULL DEFAULT 'none', link_source TEXT) WITHOUT ROWID`,
  `CREATE TABLE projection_commit_rewrites (
    from_oid TEXT NOT NULL, to_oid TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY (from_oid, to_oid)
  ) WITHOUT ROWID`,
  `CREATE TABLE "jobs" (
    job_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE,
    event_id TEXT REFERENCES events (id),
    payload TEXT,
    state TEXT NOT NULL DEFAULT 'waiting'
      CHECK (state IN ('waiting', 'delayed', 'active', 'completed', 'failed')),
    run_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    stalls INTEGER NOT NULL DEFAULT 0,
    enqueued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    started_at TEXT,
    finished_at TEXT,
    last_error TEXT
  )`,
  `CREATE INDEX jobs_due ON jobs (state, run_at, job_seq)`,
  `CREATE TABLE worker_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    pid INTEGER NOT NULL,
    socket TEXT NOT NULL,
    started_at TEXT NOT NULL,
    last_progress_at TEXT NOT NULL,
    last_progress TEXT NOT NULL
  )`,
  `CREATE TABLE blobs (
    hash TEXT PRIMARY KEY,
    size INTEGER NOT NULL CHECK (size >= 0),
    media_type TEXT NOT NULL,
    retention TEXT NOT NULL CHECK (retention IN ('durable', 'raw-capture')),
    placement TEXT NOT NULL CHECK (placement IN ('inline', 'file')),
    captured_at TEXT NOT NULL,
    pruned_at TEXT,
    content BLOB,
    CHECK (placement = 'inline' OR content IS NULL),
    CHECK (pruned_at IS NULL OR content IS NULL),
    CHECK (pruned_at IS NULL OR retention = 'raw-capture')
  )`,
  `CREATE INDEX blobs_retention ON blobs (retention, captured_at) WHERE pruned_at IS NULL`,
  `CREATE TRIGGER blobs_no_delete BEFORE DELETE ON blobs BEGIN SELECT RAISE(ABORT, 'blobs keep their row; pruning sets pruned_at'); END`,
  `CREATE TRIGGER blobs_guarded_update BEFORE UPDATE ON blobs
    WHEN NEW.hash IS NOT OLD.hash OR NEW.size IS NOT OLD.size OR NEW.media_type IS NOT OLD.media_type
      OR NEW.placement IS NOT OLD.placement
      OR (OLD.retention = 'durable' AND NEW.retention <> 'durable')
      OR (NEW.pruned_at IS OLD.pruned_at AND (NEW.content IS NOT OLD.content OR NEW.captured_at IS NOT OLD.captured_at))
      OR (NEW.pruned_at IS NOT NULL AND OLD.pruned_at IS NOT NULL)
      OR (NEW.pruned_at IS NOT NULL AND (NEW.captured_at IS NOT OLD.captured_at OR NEW.retention IS NOT OLD.retention))
    BEGIN SELECT RAISE(ABORT, 'a blob changes only by pruning, restoring, or becoming durable'); END`,
  `CREATE TABLE computation_attempts (
    attempt_id TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    n INTEGER NOT NULL CHECK (n >= 1),
    op TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('running', 'succeeded', 'failed', 'abandoned')),
    error_tag TEXT,
    error_message TEXT,
    cause_blob TEXT REFERENCES blobs (hash),
    output_hash TEXT REFERENCES blobs (hash),
    usage TEXT,
    model TEXT,
    UNIQUE (key, n)
  )`,
  `CREATE INDEX computation_attempts_running ON computation_attempts (outcome) WHERE outcome = 'running'`,
  `CREATE TRIGGER computation_attempts_finished BEFORE UPDATE ON computation_attempts
    WHEN OLD.outcome <> 'running' BEGIN SELECT RAISE(ABORT, 'a finished attempt never changes'); END`,
  `CREATE TRIGGER computation_attempts_identity BEFORE UPDATE ON computation_attempts
    WHEN NEW.attempt_id IS NOT OLD.attempt_id OR NEW.key IS NOT OLD.key OR NEW.n IS NOT OLD.n
      OR NEW.op IS NOT OLD.op OR NEW.started_at IS NOT OLD.started_at
    BEGIN SELECT RAISE(ABORT, 'an attempt keeps its key, number, operation and start'); END`,
  `CREATE TRIGGER computation_attempts_no_delete BEFORE DELETE ON computation_attempts
    BEGIN SELECT RAISE(ABORT, 'computation_attempts is append-only'); END`,
  `CREATE TABLE computations (
    key TEXT PRIMARY KEY,
    op TEXT NOT NULL,
    op_version INTEGER NOT NULL CHECK (op_version >= 1),
    material TEXT NOT NULL,
    output_hash TEXT NOT NULL REFERENCES blobs (hash),
    attempt_id TEXT NOT NULL UNIQUE REFERENCES computation_attempts (attempt_id),
    completed_at TEXT NOT NULL
  )`,
  `CREATE TRIGGER computations_append_only_update BEFORE UPDATE ON computations BEGIN SELECT RAISE(ABORT, 'computations is append-only'); END`,
  `CREATE TRIGGER computations_append_only_delete BEFORE DELETE ON computations BEGIN SELECT RAISE(ABORT, 'computations is append-only'); END`,
  `CREATE UNIQUE INDEX events_one_vent_per_reconciliation
    ON events (actor_id, ${VENT_KEY_SQL})
    WHERE ${VENT_KINDS_SQL}`,
  `CREATE TABLE projection_deliveries (
    event_id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, batch_id TEXT NOT NULL, unit_id TEXT,
    content TEXT NOT NULL, verdict_words INTEGER
  ) WITHOUT ROWID`,
  `CREATE TABLE projection_packets (
    event_id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, run_id TEXT NOT NULL, complete INTEGER NOT NULL,
    units INTEGER NOT NULL, gaps INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE projection_gaps (
    event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, cycle_id TEXT NOT NULL, stage TEXT,
    kind TEXT NOT NULL, unit_count INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX projection_gaps_kind ON projection_gaps (kind)`,
  `CREATE INDEX jobs_event ON jobs (event_id)`,
  `CREATE TABLE projection_proofs (
    event_id TEXT PRIMARY KEY, kind TEXT NOT NULL, revision TEXT NOT NULL, base_oid TEXT NOT NULL,
    head_oid TEXT NOT NULL, cycle_id TEXT, actor_id TEXT NOT NULL, session_id TEXT NOT NULL,
    artefact_hash TEXT NOT NULL, media_type TEXT NOT NULL, bytes INTEGER NOT NULL, scope_item TEXT,
    worktree_head TEXT NOT NULL, worktree_scope TEXT NOT NULL, worktree_dirty INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX projection_proofs_revision ON projection_proofs (revision)`,
  `CREATE INDEX projection_proofs_base ON projection_proofs (base_oid)`,
  `CREATE TABLE projection_stages (
    event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, cycle_id TEXT NOT NULL, stage TEXT NOT NULL,
    agent TEXT NOT NULL, batch_id TEXT, status TEXT NOT NULL, wall_ms INTEGER NOT NULL,
    expected_ms INTEGER, model_calls INTEGER NOT NULL, tokens_input INTEGER NOT NULL,
    tokens_cache_write INTEGER NOT NULL, tokens_cache_read INTEGER NOT NULL,
    tokens_output INTEGER NOT NULL, cost_micro_usd INTEGER, turns_used INTEGER,
    turn_limit INTEGER, final_generation INTEGER, ended_by TEXT
  ) WITHOUT ROWID`,
  `CREATE INDEX projection_stages_run ON projection_stages (run_id)`,
  `CREATE TABLE projection_runs (
    run_id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, event_id TEXT NOT NULL, outcome TEXT NOT NULL,
    ended_at TEXT NOT NULL, wall_ms INTEGER NOT NULL, queue_wait_ms INTEGER NOT NULL,
    model_calls INTEGER NOT NULL, retries INTEGER NOT NULL, cost_micro_usd INTEGER,
    tokens_input INTEGER NOT NULL, tokens_output INTEGER NOT NULL,
    unit_count_10 INTEGER, unit_count_20 INTEGER, unit_count_40 INTEGER
  ) WITHOUT ROWID`,
  `CREATE TABLE projection_feedback (
    event_id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    target_kind TEXT NOT NULL, target_event_id TEXT NOT NULL,
    harness_call_visible INTEGER NOT NULL, supersedes_event_id TEXT
  ) WITHOUT ROWID`,
  `CREATE INDEX projection_feedback_target ON projection_feedback (target_event_id, actor_id)`,
  `CREATE INDEX projection_feedback_cycle ON projection_feedback (cycle_id, actor_id)`,
  `CREATE TABLE projection_review_origins (
      event_id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, cycle_id TEXT NOT NULL,
      host TEXT NOT NULL, channel TEXT, chat INTEGER, lane TEXT, origin_json TEXT NOT NULL,
      base_oid TEXT NOT NULL, head_oid TEXT NOT NULL, occurred_at TEXT NOT NULL
    ) WITHOUT ROWID`,
  `CREATE INDEX projection_review_origins_channel ON projection_review_origins (channel, chat)`,
  `CREATE INDEX projection_review_origins_cycle ON projection_review_origins (cycle_id)`,
  `CREATE INDEX events_capture_marks_raw ON events (json_extract(envelope,'$.payload.rawCapture'),json_extract(envelope,'$.payload.detectorVersion'),seq) WHERE kind='capture.marked@1'`,
  `CREATE INDEX events_capture_seals_raw ON events (json_extract(envelope,'$.payload.rawCapture'),json_extract(envelope,'$.payload.detectorVersion'),seq) WHERE kind='capture.sealed@1'`,
  `CREATE INDEX events_capture_seals_record ON events (json_extract(envelope,'$.payload.record'),json_extract(envelope,'$.payload.detectorVersion'),seq) WHERE kind='capture.sealed@1'`,
  `CREATE INDEX computations_op ON computations (op)`,
  `CREATE TABLE worker_lock_claim (id INTEGER PRIMARY KEY CHECK (id = 1))`,
  `CREATE TRIGGER worker_claim_insert AFTER INSERT ON worker_state
      BEGIN DELETE FROM worker_lock_claim; END`,
  `CREATE TRIGGER worker_claim_update AFTER UPDATE OF pid, socket, started_at ON worker_state
      BEGIN DELETE FROM worker_lock_claim; END`,
  `CREATE TRIGGER worker_claim_delete AFTER DELETE ON worker_state
      BEGIN DELETE FROM worker_lock_claim; END`,
  `CREATE TABLE job_notices (job_seq INTEGER PRIMARY KEY REFERENCES jobs(job_seq) ON DELETE CASCADE)`,
  `CREATE TRIGGER job_terminal_notice AFTER UPDATE OF state ON jobs
      WHEN NEW.state IN ('completed', 'failed')
      BEGIN INSERT OR IGNORE INTO job_notices(job_seq) VALUES (NEW.job_seq); END`,
];

export const baselineMigration = Effect.gen(function* () {
  const sql = yield* SqlClient;
  for (const statement of statements) yield* sql.unsafe(statement);
});
