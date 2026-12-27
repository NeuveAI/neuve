import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { baselineMigration } from "./baseline-schema.ts";
import { evictableOutputsMigration } from "./computation-schema.ts";
import {
  proofRetentionMigration,
  rawCapturePartsMigration,
} from "./raw-capture-parts.ts";

/**
 * Versions this build declares. `SCHEMA_VERSION` is the newest migration below.
 * `PROJECTOR_VERSION` changes whenever a projector's output changes, and a build ahead of the
 * store's projections rebuilds them on open. Builds whose `WRITER_VERSION` is below a store's
 * minimum writer (`MIN_WRITER_VERSION`) refuse it; every other build uses it.
 */
export const SCHEMA_VERSION = 22;
export const PROJECTOR_VERSION = 11;
export const WRITER_VERSION = 23;

/**
 * The oldest projector whose rows, for the event kinds it knows, are this build's. It is what
 * the store's shared `projector_version` holds, so an older build whose projector reaches it keeps
 * reading and writing; it rises only with a projector that changes the rows of kinds older builds
 * write. This build's own projector is recorded beside it, as `projections_version`.
 */
export const PROJECTOR_BASELINE = 9;

/**
 * The oldest build that can use the store without corrupting it: what migrating stores as the
 * minimum writer. A breaking migration raises it to the build that can follow it; an additive one
 * (a new table or nullable column, new event or job kinds) leaves it alone.
 */
export const MIN_WRITER_VERSION = 13;

/**
 * The oldest schema this build opens. An older store is refused as it stands: no migration here
 * reaches it.
 */
export const OLDEST_SCHEMA_VERSION = 20;

export const MIGRATIONS_TABLE = "records_migrations";

/** Every table Records owns and what kind of data it holds. `stats` reports any table not listed here. */
export const TABLE_ROLES = {
  events: "log",
  event_units: "index",
  event_cycles: "index",
  jobs: "jobs",
  worker_state: "jobs",
  worker_lock_claim: "jobs",
  job_notices: "jobs",
  blobs: "blobs",
  raw_capture_parts: "blobs",
  computations: "computations",
  computation_attempts: "computations",
  computation_kinds: "computations",
  blob_removals: "blobs",
  records_meta: "meta",
  [MIGRATIONS_TABLE]: "meta",
  projection_actors: "projection",
  projection_cycles: "projection",
  projection_batches: "projection",
  projection_units: "projection",
  projection_dispositions: "projection",
  projection_comments: "projection",
  projection_context_references: "projection",
  projection_commits: "projection",
  projection_actor_activity: "projection",
  projection_supersessions: "projection",
  projection_commit_rewrites: "projection",
  projection_deliveries: "projection",
  projection_packets: "projection",
  projection_gaps: "projection",
  projection_stages: "projection",
  projection_runs: "projection",
  projection_proofs: "projection",
  projection_feedback: "projection",
  projection_review_origins: "projection",
} as const;

export type TableRole = (typeof TABLE_ROLES)[keyof typeof TABLE_ROLES];

/**
 * Migrations by `<id>_<name>`, run by the first build ahead of a store to open it, by an
 * explicit migrate, or when a database is first created. A breaking one raises
 * `MIN_WRITER_VERSION`.
 */
export const migrations = {
  "19_baseline": Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* baselineMigration;
    // Written in the migrator's transaction, so a store never exists with migrations but no versions.
    yield* sql`INSERT INTO records_meta (key, value) VALUES ('min_writer_version', ${MIN_WRITER_VERSION}), ('projector_version', ${PROJECTOR_BASELINE}), ('projections_version', ${PROJECTOR_VERSION})`;
  }),
  "20_evictable_outputs": evictableOutputsMigration,
  "21_raw_capture_parts": rawCapturePartsMigration,
  "22_proof_retention": proofRetentionMigration,
};
