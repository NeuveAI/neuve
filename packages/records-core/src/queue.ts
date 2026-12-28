import { safeRead } from "@neuve/records-schema";
import { preserveUnknown } from "@neuve/records-schema/preserve-unknown";
import { dirname } from "node:path";
import { storeLocationIn } from "./location.ts";
import {
  hasLegacyWorkerClaim,
  holderGone,
  jobChanged,
  reachStoreWorker,
} from "./worker-socket.ts";
import { captureMarkState } from "./capture-marks.ts";
import {
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Option,
  Schedule,
} from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { z } from "zod";
import type { SqlError } from "effect/sql/SqlError";
import {
  CommitHybridPayload,
  PreparationPayload,
  JobCause,
  JobRow,
  RetentionPrunePayload,
  TranscriptCapturePayload,
  WorkerProbePayload,
  type JobKind,
  JobState,
} from "@neuve/records-schema";
import { canonicalJson } from "./canonical.ts";
import {
  KNOWN_JOB_KINDS,
  RETIRED_JOB_KINDS,
  isKnownJobKind,
  isRetiredJobKind,
} from "./codec.ts";
import {
  CorruptRecord,
  MigrationRequired,
  StoreNewer,
  StoreNotInitialized,
  StoreTooOld,
  WriterTooOld,
} from "./errors.ts";
import { JOB_POLICIES, type JobPolicy } from "./jobs.ts";
import { assertCompatible } from "./store.ts";

/** A job as the queue reports it: the stored row with its payload and last cause decoded. */
export interface Job {
  readonly seq: number;
  readonly kind: JobKind;
  readonly dedupeKey: string;
  readonly eventId: string | null;
  readonly payload: unknown;
  readonly state: JobState;
  readonly runAt: string | null;
  readonly attempts: number;
  readonly stalls: number;
  readonly enqueuedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly lastError: JobCause | null;
}

/** A job of a retired kind, as far as this build reads it. */
export interface RetiredJob {
  readonly seq: number;
  readonly kind: string;
  readonly state: JobState;
}

export interface EnqueueRequest {
  readonly kind: JobKind;
  /** A second request returns the existing job; failed commit.prepare@2 jobs are revived. */
  readonly dedupeKey: string;
  readonly payload?: unknown;
  /** The event that enqueues the job; absent for a job enqueued by hand. */
  readonly eventId?: string | undefined;
}

export interface EnqueueResult {
  readonly status: "enqueued" | "existing";
  readonly job: Job;
}

/** What a failed attempt led to: another attempt at `runAt`, or the final failed state. */
export type FailOutcome =
  | { readonly state: "delayed"; readonly runAt: string; readonly job: Job }
  | { readonly state: "failed"; readonly job: Job };

/** A job found active when the worker started, and what recovery did with it. */
export interface RecoveredJob {
  readonly job: Job;
  readonly state: "waiting" | "failed";
}

/** The worker's view of outstanding work, for its idle decision. */
export interface Outstanding {
  /** Waiting or delayed jobs of the kinds asked about. */
  readonly queued: number;
  readonly active: number;
  /** The earliest `runAt` among those delayed jobs. */
  readonly nextRunAt: string | null;
}

/** The cause of a failed attempt, before the queue stamps it with attempt and time. */
export interface AttemptFailure {
  readonly tag: string;
  readonly message: string;
  readonly detail?: unknown;
  /** No later attempt can succeed (the job's input is refused): fail at once, without retries. */
  readonly final?: boolean;
  /**
   * The attempt paused on the machine rather than failed (hybrid leads past their disk or swap
   * limit): the job waits this long and runs again, and the attempt is not counted, so a pause
   * never uses up the kind's attempts.
   */
  readonly pauseMs?: number;
}

export class JobNotFound extends Data.TaggedError("JobNotFound")<{
  readonly seq: number;
}> {}

/** The job is not in a state the operation applies to, for example dropping an active job. */
export class JobStateConflict extends Data.TaggedError("JobStateConflict")<{
  readonly seq: number;
  readonly state: JobState;
  readonly message: string;
}> {}

/**
 * A job this build leaves to the newer build: its kind is unknown, or replacing its
 * metadata would remove newer fields.
 */
export class JobHeldByNewerBuild extends Data.TaggedError(
  "JobHeldByNewerBuild",
)<{
  readonly seq: number;
  readonly kind: string;
  readonly state: string;
  readonly message: string;
}> {}

export class InvalidJobPayload extends Data.TaggedError("InvalidJobPayload")<{
  readonly kind: JobKind;
  readonly message: string;
}> {}

/** Storage and version-gate failures any queue operation can meet. */
export type QueueError =
  | JobHeldByNewerBuild
  | SqlError
  | CorruptRecord
  | MigrationRequired
  | StoreNewer
  | StoreNotInitialized
  | StoreTooOld
  | WriterTooOld;

/**
 * The job queue over the Records `jobs` table. Callers see only this service, so a
 * shared or hosted setup can put `PersistedQueue` or BullMQ behind it. Every mutation is one write
 * transaction (`BEGIN IMMEDIATE`). There is no lock, lease or visibility timeout: only the singleton
 * worker takes jobs, so a job is active exactly while that worker runs it, and a job left active
 * by a dead worker is recovered by `recoverStalled` when the next worker starts.
 */
export class JobQueue extends Context.Service<
  JobQueue,
  {
    readonly enqueue: (
      request: EnqueueRequest,
    ) => Effect.Effect<
      EnqueueResult,
      QueueError | InvalidJobPayload | JobHeldByNewerBuild
    >;
    /** The next waiting job, without starting an attempt. Admission runs outside the write. */
    readonly candidate: (
      kinds: ReadonlyArray<JobKind>,
      except: ReadonlyArray<number>,
    ) => Effect.Effect<Option.Option<Job>, QueueError>;
    /**
     * Makes due delayed jobs waiting, then moves the most urgent waiting job of `kinds` to active:
     * the lowest `JOB_POLICIES` priority first, then oldest or newest first as the kind's order says.
     * The worker asks once per slot, with that slot's kinds. Jobs in `except` are passed
     * over: the worker holds them while what they need is missing.
     * A failed `beforeClaim` leaves the selected job untouched. With an admitted sequence, a
     * drop or a change of priority during admission leaves the new front for the next turn.
     */
    readonly take: <E = never>(
      kinds: ReadonlyArray<JobKind>,
      except?: ReadonlyArray<number>,
      beforeClaim?: Effect.Effect<void, E>,
      admitted?: number,
    ) => Effect.Effect<Option.Option<Job>, QueueError | E>;
    /**
     * Records the outcome of attempt `attempt`, the `attempts` value `take` returned. Each outcome
     * applies only while the job is active in that same attempt, so the outcome of an earlier attempt
     * can never overwrite a later one; a mismatch is a `JobStateConflict`.
     */
    readonly complete: (
      seq: number,
      attempt: number,
    ) => Effect.Effect<Job, QueueError | JobNotFound | JobStateConflict>;
    /**
     * Applies the kind's policy: delayed by its backoff, or failed with the cause kept. A `final`
     * failure ends the job at once.
     */
    readonly fail: (
      seq: number,
      attempt: number,
      failure: AttemptFailure,
    ) => Effect.Effect<
      FailOutcome,
      QueueError | JobNotFound | JobStateConflict
    >;
    /**
     * Puts an active job back to waiting when the worker is asked to stop: the interrupted attempt
     * is not counted, and it is not a stall.
     */
    readonly release: (
      seq: number,
      attempt: number,
    ) => Effect.Effect<Job, QueueError | JobNotFound | JobStateConflict>;
    /**
     * At worker start: every active job was left by a dead worker. Each goes back to waiting,
     * or fails when it is past its stall limit or the stalled attempt was its last.
     */
    readonly recoverStalled: Effect.Effect<
      ReadonlyArray<RecoveredJob>,
      QueueError
    >;
    readonly list: (filter: {
      readonly states: ReadonlyArray<JobState>;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<Job>, QueueError>;
    /** Returns no job when it is absent or its kind belongs to a newer build. */
    readonly inspect: (
      by: number | { readonly dedupeKey: string },
    ) => Effect.Effect<Option.Option<Job>, QueueError>;
    /**
     * Ends a waiting or delayed job as failed with cause `Dropped`; an active job is refused. A
     * retired kind's job also ends while active once no worker holds the store, since a running
     * older worker owns its attempt. A newer build's job is refused.
     */
    readonly drop: (
      seq: number,
    ) => Effect.Effect<
      Job | RetiredJob,
      QueueError | JobNotFound | JobStateConflict | JobHeldByNewerBuild
    >;
    /** Explicitly return a failed scan to waiting after its cause has been fixed. */
    readonly retryFailedScan: (
      seq: number,
      rawFileHashes: ReadonlyArray<string>,
      recoveryMark?: string,
    ) => Effect.Effect<Job, QueueError | JobNotFound | JobStateConflict>;
    readonly failedScans: (
      afterSeq: number,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<Job>, QueueError>;
    /** Waiting and delayed jobs of `kinds`, except the held ones in `except`. */
    readonly outstanding: (
      kinds: ReadonlyArray<JobKind>,
      except?: ReadonlyArray<number>,
    ) => Effect.Effect<Outstanding, QueueError>;
  }
>()("@neuve/records-core/JobQueue") {}

/**
 * The fields the object at `path` takes, as a refusal's ending. A union takes the option the payload's
 * literal fields name, so each kind of payload lists its own fields; empty where there is no object.
 */
const acceptedFields = (
  schema: z.ZodType,
  payload: unknown,
  path: ReadonlyArray<PropertyKey>,
): string => {
  type Node = { shape?: Record<string, z.ZodType>; options?: z.ZodType[] };
  let current = schema as Node;
  let value = payload as Record<PropertyKey, unknown> | undefined;
  const choose = () => {
    if (!Array.isArray(current.options)) return;
    current = (current.options.find((option) =>
      Object.entries((option as Node).shape ?? {}).every(
        ([key, field]) =>
          !(field instanceof z.ZodLiteral) || value?.[key] === field.value,
      ),
    ) ?? current.options[0]) as Node;
  };
  choose();
  for (const key of path) {
    const field = current.shape?.[String(key)];
    if (field === undefined) return "";
    current = field as Node;
    value = value?.[key] as Record<PropertyKey, unknown> | undefined;
    choose();
  }
  const names = Object.keys(current.shape ?? {});
  return names.length === 0 ? "" : `; it takes ${names.join(", ")}`;
};

/**
 * Payload schemas for jobs enqueued through this service (by hand); a kind without one takes any JSON
 * value. Jobs an event enqueues in its append transaction carry no payload: they read their event.
 */
const PAYLOAD_SCHEMAS: Partial<Record<JobKind, z.ZodType>> = {
  "transcript.capture": TranscriptCapturePayload,
  "retention.prune": RetentionPrunePayload,
  "worker.probe": WorkerProbePayload,
  "commit.hybrid": CommitHybridPayload,
  "commit.prepare@2": PreparationPayload,
};

/**
 * The take query's kind filter and ordering, read from `JOB_POLICIES` rather than stored on the row:
 * priority ascending, then sequence, negated for kinds taken newest first. Every value is
 * a bound parameter.
 */
const takeOrder = (kinds: ReadonlyArray<JobKind>) => {
  const newest = kinds.filter((kind) => JOB_POLICIES[kind].order === "newest");
  const marks = (count: number) =>
    Array.from({ length: count }, () => "?").join(", ");
  return {
    kinds: marks(kinds.length),
    by: [
      `CASE kind ${kinds.map(() => "WHEN ? THEN ?").join(" ")} END`,
      newest.length === 0
        ? "job_seq"
        : `CASE WHEN kind IN (${marks(newest.length)}) THEN -job_seq ELSE job_seq END`,
    ].join(", "),
    params: [
      ...kinds,
      ...kinds.flatMap((kind) => [kind, JOB_POLICIES[kind].priority]),
      ...newest,
    ],
  };
};

const parseJson = (text: string, what: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => new CorruptRecord({ message: `${what} is not JSON` }),
  });

const decode = (row: unknown) =>
  Effect.gen(function* () {
    const parsed = safeRead(JobRow, row);
    if (!parsed.success)
      return yield* new CorruptRecord({
        message: `job row: ${parsed.error.message}`,
      });
    const stored = parsed.data;
    let payload =
      stored.payload === null
        ? null
        : yield* parseJson(stored.payload, `job ${stored.jobSeq} payload`);
    const schema = PAYLOAD_SCHEMAS[stored.kind];
    if (schema !== undefined && stored.payload !== null) {
      const read = safeRead(schema, payload ?? {});
      if (!read.success)
        return yield* new CorruptRecord({
          message: `job ${stored.jobSeq} payload: ${read.error.message}`,
        });
      payload = read.data;
    }
    let lastError: JobCause | null = null;
    if (stored.lastError !== null) {
      const cause = safeRead(
        JobCause,
        yield* parseJson(stored.lastError, `job ${stored.jobSeq} last error`),
      );
      if (!cause.success)
        return yield* new CorruptRecord({
          message: `job ${stored.jobSeq} last error: ${cause.error.message}`,
        });
      lastError = cause.data;
    }
    const job: Job = {
      seq: stored.jobSeq,
      kind: stored.kind,
      dedupeKey: stored.dedupeKey,
      eventId: stored.eventId,
      payload,
      state: stored.state,
      runAt: stored.runAt,
      attempts: stored.attempts,
      stalls: stored.stalls,
      enqueuedAt: stored.enqueuedAt,
      startedAt: stored.startedAt,
      finishedAt: stored.finishedAt,
      lastError,
    };
    return job;
  });

const COLUMNS =
  "job_seq, kind, dedupe_key, event_id, payload, state, run_at, attempts, stalls, enqueued_at, started_at, finished_at, last_error";

const nowIso = Effect.map(Clock.currentTimeMillis, (millis) =>
  new Date(millis).toISOString(),
);

/**
 * The delay after the `attempts`th failed attempt: the policy's schedule stepped that many times.
 * `None` when the schedule ends first, which stops retrying.
 */
export const backoffDelay = (policy: JobPolicy, attempts: number) =>
  Effect.gen(function* () {
    const step = yield* Schedule.toStep(policy.backoff);
    const now = yield* Clock.currentTimeMillis;
    let delay = Duration.zero;
    for (let n = 0; n < attempts; n += 1) {
      const result = yield* Effect.result(step(now, undefined));
      if (result._tag === "Failure") return Option.none<Duration.Duration>();
      delay = result.success[1];
    }
    return Option.some(delay);
  });

const cause = (failure: AttemptFailure, attempt: number, at: string) =>
  canonicalJson({
    tag: failure.tag,
    message: failure.message,
    attempt,
    at,
    ...(failure.detail === undefined ? {} : { detail: failure.detail }),
  });

/**
 * How many runs of a key have ended, whatever their job kind, as the dedupe key prefix and state
 * say: a newer build's run of the key (`review.run@2`) is an earlier generation too. Unknown
 * rows are counted, never decoded.
 */
export const endedWithPrefix = (prefix: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM jobs
      WHERE state IN ('failed', 'completed')
        AND substr(dedupe_key, 1, ${prefix.length}) = ${prefix}`;
    return row?.n ?? 0;
  });

/**
 * A job a newer build enqueued under a kind this build does not know, by its dedupe key or
 * sequence: its sequence, kind and state, which is all this build reads of it. A request whose job
 * key that build already holds joins its job, which that build's worker runs.
 */
export const newerJob = (
  by: { readonly dedupeKey: string } | { readonly seq: number },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{
      seq: number;
      kind: string;
      state: string;
    }>`SELECT job_seq AS seq, kind, state FROM jobs
      WHERE ${"seq" in by ? sql`job_seq = ${by.seq}` : sql`dedupe_key = ${by.dedupeKey}`}
        AND NOT ${sql.in("kind", KNOWN_JOB_KINDS)}`;
    return Option.fromNullishOr(row);
  });

/** Inspect one job by ID. Unknown kinds expose only their ID, kind and state. */
export const inspectAny = Effect.fnUntraced(function* (seq: number) {
  const job = yield* (yield* JobQueue).inspect(seq);
  if (Option.isSome(job)) return job.value;
  const other = Option.getOrUndefined(yield* newerJob({ seq }));
  if (other === undefined) return undefined;
  const state = JobState.safeParse(other.state);
  return isRetiredJobKind(other.kind) && state.success
    ? { ...other, retired: true as const, state: state.data }
    : { ...other, retired: false as const };
});

/** The jobs of retired kinds in these states, by sequence; `drop` ends one. */
export const retiredJobs = (states: ReadonlyArray<JobState>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql<RetiredJob>`SELECT job_seq AS seq, kind, state FROM jobs
      WHERE ${sql.in("kind", RETIRED_JOB_KINDS)} AND ${sql.in("state", states)}
      ORDER BY job_seq`;
  });

/** The worker schedules its one notice drain; other writers poke its socket after committing. */
export const LocalJobPublication = Context.Reference<
  Effect.Effect<void> | undefined
>("@neuve/records-core/LocalJobPublication", {
  defaultValue: () => undefined,
});

/** Drain only on a worker event. Pushes are idempotent if the delivery transaction rolls back. */
export const deliverJobNotices = (
  path: string,
  onTerminal?: (seq: number) => void,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    // Linux can report the WAL write before its writer publishes the commit in shared memory.
    // BEGIN IMMEDIATE waits behind that writer before taking the read snapshot. With no DML,
    // this transaction changes no bytes, so a quiet notification cannot wake its own drain.
    const pending = yield* sql.withTransaction(
      sql`SELECT job_seq FROM job_notices LIMIT 1`,
    );
    const delivered =
      pending.length === 0
        ? 0
        : yield* sql.withTransaction(
            Effect.gen(function* () {
              const notices = yield* sql<{
                jobSeq: number;
              }>`SELECT job_seq FROM job_notices`;
              for (const notice of notices) {
                onTerminal?.(notice.jobSeq);
                jobChanged(path, notice.jobSeq);
              }
              if (notices.length > 0) yield* sql`DELETE FROM job_notices`;
              return notices.length;
            }),
          );
    yield* Effect.logDebug("job notices drained", {
      type: "job.notices-drained",
      delivered,
    });
  });

export const layer = Layer.effect(
  JobQueue,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [main] = yield* sql<{
      file: string;
    }>`SELECT file FROM pragma_database_list WHERE name = 'main'`;
    const location = storeLocationIn(dirname(dirname(main?.file ?? "")));
    const publish = (job: Pick<Job, "seq" | "state">) =>
      Effect.gen(function* () {
        if (job.state !== "completed" && job.state !== "failed") return;
        const local = yield* LocalJobPublication;
        if (local !== undefined) yield* local;
        else
          yield* reachStoreWorker(location, `publish ${job.seq}`, "500 millis");
      }).pipe(Effect.ignore);
    const write = <A, E, R>(program: Effect.Effect<A, E, R>) =>
      sql.withTransaction(Effect.andThen(assertCompatible, program));

    const read = (by: number | { readonly dedupeKey: string }) =>
      Effect.gen(function* () {
        const [row] = yield* sql`SELECT ${sql.literal(COLUMNS)} FROM jobs
          WHERE ${typeof by === "number" ? sql`job_seq = ${by}` : sql`dedupe_key = ${by.dedupeKey}`}
            AND ${sql.in("kind", KNOWN_JOB_KINDS)}`;
        if (row === undefined) return Option.none<Job>();
        return Option.some(yield* decode(row));
      });

    const readExisting = (seq: number) =>
      Effect.flatMap(read(seq), (job) =>
        Option.isSome(job)
          ? Effect.succeed(job.value)
          : Effect.fail(new JobNotFound({ seq })),
      );

    const updateCause = (seq: number, next: string | null) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          lastError: string | null;
          kind: string;
          state: string;
        }>`SELECT last_error, kind, state FROM jobs WHERE job_seq=${seq}`;
        const stored = row?.lastError;
        if (stored == null || row === undefined) return next;
        const original = yield* parseJson(stored, `job ${seq} last error`);
        const read = safeRead(JobCause, original);
        if (!read.success)
          return yield* new CorruptRecord({
            message: `job ${seq} last error: ${read.error.message}`,
          });
        return yield* Effect.try({
          try: () => {
            const merged = preserveUnknown(
              JobCause.nullable(),
              original,
              next === null ? null : JSON.parse(next),
            );
            return merged === null ? null : canonicalJson(merged);
          },
          catch: () =>
            new JobHeldByNewerBuild({
              seq,
              kind: row.kind,
              state: row.state,
              message: `job ${seq}: this update cannot preserve newer last-error fields; leave it to a newer build`,
            }),
        });
      });

    const activeJob = (seq: number, attempt: number) =>
      Effect.gen(function* () {
        const job = yield* readExisting(seq);
        if (job.state !== "active")
          return yield* new JobStateConflict({
            seq,
            state: job.state,
            message: `job ${seq} is ${job.state}, not active in attempt ${attempt}`,
          });
        if (job.attempts !== attempt)
          return yield* new JobStateConflict({
            seq,
            state: job.state,
            message: `job ${seq} is active in attempt ${job.attempts}, not ${attempt}`,
          });
        return job;
      });

    const enqueue = (request: EnqueueRequest) =>
      Effect.gen(function* () {
        const schema = PAYLOAD_SCHEMAS[request.kind];
        let payload = request.payload;
        if (
          schema !== undefined &&
          !(request.kind === "commit.prepare@2" && payload === undefined)
        ) {
          const parsed = schema.safeParse(payload ?? {});
          if (!parsed.success)
            return yield* new InvalidJobPayload({
              kind: request.kind,
              // Each problem names the expected field, never a key or value the payload supplied.
              message: parsed.error.issues
                .map((issue) =>
                  issue.code === "unrecognized_keys"
                    ? `${issue.path.join(".") || "The payload"} has fields ${request.kind} doesn't take${acceptedFields(schema, payload, issue.path)}.`
                    : `${issue.path.join(".") || "The payload"}: ${issue.message}`,
                )
                .join("\n"),
            });
          payload = parsed.data;
        }
        const at = yield* nowIso;
        return yield* write(
          Effect.gen(function* () {
            // Looked up first, inside the write lock, so a duplicate does not consume a job ID.
            const [prior] = yield* sql<{
              jobSeq: number;
              kind: string;
              state: string;
              payload: string | null;
            }>`SELECT job_seq, kind, state, payload FROM jobs WHERE dedupe_key = ${request.dedupeKey}`;
            if (prior !== undefined && !isKnownJobKind(prior.kind))
              return yield* new JobHeldByNewerBuild({
                seq: prior.jobSeq,
                kind: prior.kind,
                state: prior.state,
                message: `job ${prior.jobSeq} already holds the key ${request.dedupeKey} as ${prior.kind} (${prior.state}), a kind this build does not know; it is the newer build's job, which this build leaves to it`,
              });
            const revive =
              prior?.kind === "commit.prepare@2" &&
              request.kind === prior.kind &&
              prior.state === "failed";
            // Preserve the monotonic attempt number so a late old attempt cannot finish the retry.
            if (revive) {
              const original =
                prior.payload === null
                  ? null
                  : yield* parseJson(
                      prior.payload,
                      `job ${prior.jobSeq} payload`,
                    );
              const checked = safeRead(PreparationPayload.nullable(), original);
              if (!checked.success)
                return yield* new CorruptRecord({
                  message: `job ${prior.jobSeq} payload: ${checked.error.message}`,
                });
              const revivedPayload = yield* Effect.try({
                try: () =>
                  preserveUnknown(
                    PreparationPayload.nullable(),
                    original,
                    payload ?? null,
                  ),
                catch: () =>
                  new JobHeldByNewerBuild({
                    seq: prior.jobSeq,
                    kind: prior.kind,
                    state: prior.state,
                    message: `job ${prior.jobSeq}: revival cannot preserve newer payload fields; leave it to a newer build`,
                  }),
              });
              const lastError = yield* updateCause(prior.jobSeq, null);
              yield* sql`UPDATE jobs SET state = 'waiting', stalls = 0,
              run_at = NULL, started_at = NULL, finished_at = NULL, last_error = ${lastError},
              enqueued_at = ${at}, event_id = ${request.eventId ?? null},
              payload = ${revivedPayload === null ? null : canonicalJson(revivedPayload)}
              WHERE job_seq = ${prior.jobSeq}`;
            }
            const status: EnqueueResult["status"] =
              prior === undefined || revive ? "enqueued" : "existing";
            const [held] =
              prior !== undefined
                ? [prior]
                : yield* sql<{ jobSeq: number }>`INSERT INTO jobs ${sql.insert({
                    kind: request.kind,
                    dedupe_key: request.dedupeKey,
                    event_id: request.eventId ?? null,
                    payload:
                      payload === undefined ? null : canonicalJson(payload),
                    enqueued_at: at,
                  })} RETURNING job_seq`;
            if (held === undefined)
              return yield* new CorruptRecord({
                message: `job ${request.dedupeKey} returned no ID`,
              });
            const job = yield* readExisting(held.jobSeq).pipe(
              Effect.catchTag("JobNotFound", () =>
                Effect.fail(
                  new CorruptRecord({ message: `job ${held.jobSeq} missing` }),
                ),
              ),
            );
            const result: EnqueueResult = { status, job };
            return result;
          }),
        );
      });

    const promoteDue = (
      at: string,
    ) => sql`UPDATE jobs SET state = 'waiting', run_at = NULL
      WHERE state = 'delayed' AND run_at <= ${at} AND ${sql.in("kind", KNOWN_JOB_KINDS)}`;

    const nextWaiting = (
      kinds: ReadonlyArray<JobKind>,
      except: ReadonlyArray<number>,
      at: string,
    ) =>
      Effect.gen(function* () {
        const order = takeOrder(kinds);
        const [next] = yield* sql.unsafe<{ jobSeq: number; state: string }>(
          `SELECT job_seq, state FROM jobs WHERE (state = 'waiting' OR (state = 'delayed' AND run_at <= ?))
          AND kind IN (${order.kinds})${except.length === 0 ? "" : ` AND job_seq NOT IN (${except.map(() => "?").join(", ")})`}
          ORDER BY ${order.by} LIMIT 1`,
          [
            at,
            ...order.params.slice(0, kinds.length),
            ...except,
            ...order.params.slice(kinds.length),
          ],
        );
        return next;
      });

    const candidate = (
      kinds: ReadonlyArray<JobKind>,
      except: ReadonlyArray<number>,
    ) =>
      Effect.gen(function* () {
        if (kinds.length === 0) return Option.none<Job>();
        yield* assertCompatible;
        const at = yield* nowIso;
        const next = yield* nextWaiting(kinds, except, at);
        if (next === undefined) return Option.none<Job>();
        if (next.state === "delayed") yield* write(promoteDue(at));
        const job = yield* read(next.jobSeq);
        return Option.filter(job, (job) => job.state === "waiting");
      });

    const take = <E = never>(
      kinds: ReadonlyArray<JobKind>,
      except: ReadonlyArray<number> = [],
      beforeClaim: Effect.Effect<void, E> = Effect.void,
      admitted?: number,
    ) =>
      Effect.gen(function* () {
        if (kinds.length === 0) return Option.none<Job>();
        const at = yield* nowIso;
        return yield* write(
          Effect.gen(function* () {
            yield* promoteDue(at);
            const seq = (yield* nextWaiting(kinds, except, at))?.jobSeq;
            if (
              seq === undefined ||
              (admitted !== undefined && seq !== admitted)
            )
              return Option.none<Job>();
            yield* beforeClaim;
            yield* sql`UPDATE jobs SET state = 'active', attempts = attempts + 1,
              started_at = ${at}, finished_at = NULL WHERE job_seq = ${seq}`;
            return yield* read(seq);
          }),
        );
      });

    /** Every outcome update repeats the attempt check in SQL, so it cannot touch a later attempt. */
    const sameAttempt = (seq: number, attempt: number) =>
      sql`job_seq = ${seq} AND state = 'active' AND attempts = ${attempt}`;

    const complete = (seq: number, attempt: number) =>
      Effect.gen(function* () {
        const at = yield* nowIso;
        return yield* write(
          Effect.gen(function* () {
            yield* activeJob(seq, attempt);
            yield* sql`UPDATE jobs SET state = 'completed', finished_at = ${at}
              WHERE ${sameAttempt(seq, attempt)}`;
            return yield* readExisting(seq);
          }),
        );
      });

    const fail = (seq: number, attempt: number, failure: AttemptFailure) =>
      Effect.gen(function* () {
        const at = yield* nowIso;
        const now = yield* Clock.currentTimeMillis;
        return yield* write(
          Effect.gen(function* () {
            const job = yield* activeJob(seq, attempt);
            const policy = JOB_POLICIES[job.kind];
            const lastError = yield* updateCause(
              seq,
              cause(failure, job.attempts, at),
            );
            if (
              failure.final !== true &&
              failure.pauseMs !== undefined &&
              failure.pauseMs > 0
            ) {
              const runAt = new Date(now + failure.pauseMs).toISOString();
              yield* sql`UPDATE jobs SET state = 'delayed', run_at = ${runAt},
                started_at = NULL, attempts = max(attempts - 1, 0),
                last_error = ${lastError} WHERE ${sameAttempt(seq, attempt)}`;
              const outcome: FailOutcome = {
                state: "delayed",
                runAt,
                job: yield* readExisting(seq),
              };
              return outcome;
            }
            const delay =
              failure.final !== true && job.attempts < policy.maxAttempts
                ? yield* backoffDelay(policy, job.attempts)
                : Option.none<Duration.Duration>();
            if (Option.isSome(delay)) {
              const runAt = new Date(
                now + Duration.toMillis(delay.value),
              ).toISOString();
              yield* sql`UPDATE jobs SET state = 'delayed', run_at = ${runAt},
                last_error = ${lastError} WHERE ${sameAttempt(seq, attempt)}`;
              const outcome: FailOutcome = {
                state: "delayed",
                runAt,
                job: yield* readExisting(seq),
              };
              return outcome;
            }
            yield* sql`UPDATE jobs SET state = 'failed', run_at = NULL, finished_at = ${at},
              last_error = ${lastError} WHERE ${sameAttempt(seq, attempt)}`;
            const outcome: FailOutcome = {
              state: "failed",
              job: yield* readExisting(seq),
            };
            return outcome;
          }),
        );
      });

    const release = (seq: number, attempt: number) =>
      write(
        Effect.gen(function* () {
          yield* activeJob(seq, attempt);
          yield* sql`UPDATE jobs SET state = 'waiting', started_at = NULL,
            attempts = max(attempts - 1, 0) WHERE ${sameAttempt(seq, attempt)}`;
          return yield* readExisting(seq);
        }),
      );

    const recoverStalled = Effect.gen(function* () {
      const at = yield* nowIso;
      return yield* write(
        Effect.gen(function* () {
          // A newer build's active job is its own to recover, as its worker left it.
          const rows = yield* sql`SELECT ${sql.literal(COLUMNS)} FROM jobs
            WHERE state = 'active' AND ${sql.in("kind", KNOWN_JOB_KINDS)} ORDER BY job_seq`;
          const recovered: Array<RecoveredJob> = [];
          for (const row of rows) {
            const job = yield* decode(row);
            const policy = JOB_POLICIES[job.kind];
            const stalls = job.stalls + 1;
            // A stalled attempt counts (see `JobPolicy.maxAttempts`): at the last one, none remain.
            const failure =
              stalls > policy.stallLimit
                ? {
                    tag: "StallLimit",
                    message: `left active by a dead worker ${stalls} times; the limit is ${policy.stallLimit}`,
                  }
                : job.attempts >= policy.maxAttempts
                  ? {
                      tag: "Stalled",
                      message: `attempt ${job.attempts} of ${policy.maxAttempts} was left active by a dead worker; no attempts remain`,
                    }
                  : undefined;
            if (failure !== undefined) {
              const lastError = yield* updateCause(
                job.seq,
                cause(failure, job.attempts, at),
              );
              yield* sql`UPDATE jobs SET state = 'failed', stalls = ${stalls}, run_at = NULL,
                finished_at = ${at}, last_error = ${lastError} WHERE job_seq = ${job.seq}`;
              recovered.push({
                job: yield* readExisting(job.seq),
                state: "failed",
              });
            } else {
              yield* sql`UPDATE jobs SET state = 'waiting', stalls = ${stalls}, started_at = NULL
                WHERE job_seq = ${job.seq}`;
              recovered.push({
                job: yield* readExisting(job.seq),
                state: "waiting",
              });
            }
          }
          return recovered as ReadonlyArray<RecoveredJob>;
        }),
      ).pipe(
        Effect.catchTag("JobNotFound", (error) =>
          Effect.fail(
            new CorruptRecord({ message: `job ${error.seq} vanished` }),
          ),
        ),
      );
    });

    const list = (filter: {
      readonly states: ReadonlyArray<JobState>;
      readonly limit: number;
    }) =>
      Effect.gen(function* () {
        yield* assertCompatible;
        if (filter.states.length === 0) return [];
        // A newer build's job kinds are not listed: this build cannot decode or run them.
        const rows = yield* sql`SELECT ${sql.literal(COLUMNS)} FROM jobs
          WHERE ${sql.in("state", filter.states)} AND ${sql.in("kind", KNOWN_JOB_KINDS)}
          ORDER BY job_seq LIMIT ${filter.limit}`;
        return yield* Effect.forEach(rows, decode);
      });

    const inspect = (by: number | { readonly dedupeKey: string }) =>
      Effect.andThen(assertCompatible, read(by));

    /** Whether no worker holds the store; false when that cannot be told. */
    const unheld = Effect.gen(function* () {
      const { reach } = yield* reachStoreWorker(location, "status");
      const legacy = yield* hasLegacyWorkerClaim(location);
      return yield* holderGone(location, reach, legacy);
    }).pipe(Effect.orElseSucceed(() => false));

    const drop = (seq: number) =>
      Effect.gen(function* () {
        const at = yield* nowIso;
        // Asked before the write lock, which a live worker may be waiting on before it answers.
        const [stored] = yield* sql<{
          kind: string;
        }>`SELECT kind FROM jobs WHERE job_seq = ${seq}`;
        const ownerless =
          stored !== undefined &&
          isRetiredJobKind(stored.kind) &&
          (yield* unheld);
        return yield* write(
          Effect.gen(function* () {
            const known = yield* read(seq);
            const [row] = yield* sql<
              RetiredJob & { attempts: number }
            >`SELECT job_seq AS seq, kind, state, attempts FROM jobs WHERE job_seq = ${seq}`;
            if (row === undefined) return yield* new JobNotFound({ seq });
            const retired = isRetiredJobKind(row.kind);
            if (Option.isNone(known) && !retired)
              return yield* new JobHeldByNewerBuild({
                seq,
                kind: row.kind,
                state: row.state,
                message: `job ${seq} is ${row.kind}, a kind this build does not know; leave it to a newer build`,
              });
            const job = Option.getOrElse(known, () => row);
            if (
              job.state !== "waiting" &&
              job.state !== "delayed" &&
              !(ownerless && job.state === "active")
            )
              return yield* new JobStateConflict({
                seq,
                state: job.state,
                message:
                  job.state === "active"
                    ? `job ${seq} is active; the worker owns it until it ends or meets its deadline`
                    : `job ${seq} is already ${job.state}`,
              });
            const lastError = yield* updateCause(
              seq,
              cause(
                {
                  tag: "Dropped",
                  message: `dropped while ${job.state}`,
                },
                job.attempts,
                at,
              ),
            );
            yield* sql`UPDATE jobs SET state = 'failed', run_at = NULL, finished_at = ${at},
              last_error = ${lastError} WHERE job_seq = ${seq}`;
            return retired
              ? { seq, kind: job.kind, state: "failed" as const }
              : yield* readExisting(seq);
          }),
        );
      });

    const retryFailedScan = (
      seq: number,
      rawFileHashes: ReadonlyArray<string>,
      recoveryMark?: string,
    ) =>
      write(
        Effect.gen(function* () {
          const job = yield* readExisting(seq);
          const refuse = (message: string) =>
            Effect.fail(
              new JobStateConflict({ seq, state: job.state, message }),
            );
          if (
            job.kind !== "capture.scan" ||
            (job.state !== "failed" &&
              !(job.state === "completed" && recoveryMark !== undefined)) ||
            job.eventId === null
          )
            return yield* refuse(
              "only failed capture.scan jobs can be sent back",
            );
          const [filing] = yield* sql<{
            rawCapture: string;
          }>`SELECT json_extract(envelope,'$.payload.rawCapture') AS raw_capture FROM events WHERE id=${job.eventId} AND kind='capture.filed@1'`;
          if (
            filing === undefined ||
            !rawFileHashes.includes(filing.rawCapture)
          )
            return yield* refuse(
              "raw capture inventory is required before sending back",
            );
          const state = yield* captureMarkState(filing.rawCapture);
          if (state.mark !== undefined && recoveryMark === undefined)
            return yield* refuse("capture already has a scan mark");
          if (
            recoveryMark !== undefined &&
            (!state.conflicted || state.mark?.id !== recoveryMark)
          )
            return yield* refuse(
              "capture mark recovery requires the current conflicted mark",
            );
          const [pending] =
            yield* sql`SELECT 1 FROM jobs WHERE kind='capture.scan' AND event_id=${job.eventId} AND state IN ('waiting','delayed','active') LIMIT 1`;
          if (pending !== undefined)
            return yield* refuse("capture already has a pending scan job");
          for (let i = 0; i < rawFileHashes.length; i += 128) {
            const batch = rawFileHashes.slice(i, i + 128);
            const rows = yield* sql<{
              hash: string;
            }>`SELECT hash FROM blobs WHERE ${sql.in("hash", batch)} AND pruned_at IS NULL`;
            if (
              new Set(rows.map((row) => row.hash)).size !== new Set(batch).size
            )
              return yield* refuse(
                "raw capture was pruned; it cannot be sent back",
              );
          }
          const [newer] =
            yield* sql`SELECT 1 FROM jobs WHERE kind='capture.scan' AND event_id=${job.eventId} AND job_seq>${job.seq} LIMIT 1`;
          if (newer !== undefined)
            return yield* refuse(
              "capture scan was already sent back; use its latest failed job",
            );
          const key = `capture.scan:${job.eventId}:requeue:${job.seq}`;
          const [inserted] = yield* sql<{
            jobSeq: number;
          }>`INSERT INTO jobs(kind,dedupe_key,event_id,payload) VALUES('capture.scan',${key},${job.eventId},${recoveryMark === undefined ? null : JSON.stringify({ recoveryMark })}) ON CONFLICT(dedupe_key) DO UPDATE SET dedupe_key=excluded.dedupe_key RETURNING job_seq`;
          if (inserted === undefined)
            return yield* refuse("capture scan requeue returned no job");
          return yield* readExisting(inserted.jobSeq);
        }),
      );
    const failedScans = (afterSeq: number, limit: number) =>
      Effect.gen(function* () {
        yield* assertCompatible;
        const rows =
          yield* sql`SELECT ${sql.literal(COLUMNS)} FROM jobs WHERE kind = 'capture.scan'
        AND state = 'failed' AND NOT EXISTS (SELECT 1 FROM jobs newer WHERE newer.kind='capture.scan' AND newer.event_id=jobs.event_id AND newer.job_seq>jobs.job_seq) AND job_seq > ${afterSeq} ORDER BY job_seq LIMIT ${Math.min(256, Math.max(1, limit))}`;
        return yield* Effect.forEach(rows, decode);
      });

    const outstanding = (
      kinds: ReadonlyArray<JobKind>,
      except: ReadonlyArray<number> = [],
    ) =>
      Effect.gen(function* () {
        const [active] = yield* sql<{
          n: number;
        }>`SELECT count(*) AS n FROM jobs WHERE state = 'active'`;
        if (kinds.length === 0)
          return { queued: 0, active: active?.n ?? 0, nextRunAt: null };
        const [queued] = yield* sql<{
          n: number;
          nextRunAt: string | null;
        }>`SELECT count(*) AS n, min(CASE WHEN state = 'delayed' THEN run_at END) AS next_run_at
          FROM jobs WHERE state IN ('waiting', 'delayed') AND ${sql.in("kind", kinds)}
            AND ${except.length === 0 ? sql.literal("1 = 1") : sql`NOT ${sql.in("job_seq", except)}`}`;
        const result: Outstanding = {
          queued: queued?.n ?? 0,
          active: active?.n ?? 0,
          nextRunAt: queued?.nextRunAt ?? null,
        };
        return result;
      });

    const bound =
      <Args extends ReadonlyArray<unknown>, A, E>(
        f: (...args: Args) => Effect.Effect<A, E, SqlClient>,
      ) =>
      (...args: Args) =>
        Effect.provideService(f(...args), SqlClient, sql);
    return JobQueue.of({
      enqueue: bound(enqueue),
      candidate: bound(candidate),
      take: bound(take),
      complete: (seq, attempt) =>
        bound(complete)(seq, attempt).pipe(
          Effect.tap(publish),
          Effect.uninterruptible,
        ),
      fail: (seq, attempt, failure) =>
        bound(fail)(seq, attempt, failure).pipe(
          Effect.tap((outcome) => publish(outcome.job)),
          Effect.uninterruptible,
        ),
      release: bound(release),
      recoverStalled: Effect.provideService(
        recoverStalled,
        SqlClient,
        sql,
      ).pipe(
        Effect.tap((jobs) => Effect.forEach(jobs, ({ job }) => publish(job))),
        Effect.uninterruptible,
      ),
      list: bound(list),
      inspect: bound(inspect),
      drop: (seq) =>
        bound(drop)(seq).pipe(Effect.tap(publish), Effect.uninterruptible),
      outstanding: bound(outstanding),
      retryFailedScan: bound(retryFailedScan),
      failedScans: bound(failedScans),
    });
  }),
);
