// Why: the job queue's state lives in SQLite and outlives every process that touches it, so its
// transitions are a contract between the CLI, hooks and successive workers. These tests pin the
// transitions a later worker relies on and cannot observe going wrong: de-duplication, backoff
// written to run_at, the final failed state with its cause, and stall recovery with its limit.
import { afterAll, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { JobKind } from "@neuve/records-schema";
import { Admin, JobQueue } from "../src/index.ts";
import { freshLocation, removeTemporaryDirectories, runOn } from "./support.ts";
import { claimWorkerLock, workerPathsFor } from "../src/worker-socket.ts";

afterAll(removeTemporaryDirectories);

const withQueue = <A, E, R>(
  program: (queue: JobQueue.JobQueue["Service"]) => Effect.Effect<A, E, R>,
) => Effect.provide(JobQueue.JobQueue.use(program), JobQueue.layer);

const makeDue = (seq: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`UPDATE jobs SET run_at = '2000-01-01T00:00:00.000Z' WHERE job_seq = ${seq}`;
  });

const delayMs = (outcome: JobQueue.FailOutcome, before: number) =>
  outcome.state === "delayed" ? Date.parse(outcome.runAt) - before : -1;

test("a job is de-duplicated, retried with exponential jittered backoff, then failed with its cause", async () => {
  const location = freshLocation();
  const result = await runOn(
    location,
    withQueue((queue) =>
      Effect.gen(function* () {
        const first = yield* queue.enqueue({
          kind: "worker.probe",
          dedupeKey: "probe:a",
          payload: { failAttempts: 9 },
        });
        const again = yield* queue.enqueue({
          kind: "worker.probe",
          dedupeKey: "probe:a",
          payload: { sleepMs: 5 },
        });
        const invalid = yield* Effect.flip(
          queue.enqueue({
            kind: "worker.probe",
            dedupeKey: "probe:b",
            payload: { sleepMs: "x" },
          }),
        );
        const failure = { tag: "ProbeFailed", message: "no" };
        const delays: Array<number> = [];
        const takes: Array<number> = [];
        let outcome: JobQueue.FailOutcome | undefined;
        let staleOutcome: unknown;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const job = Option.getOrThrow(yield* queue.take(["worker.probe"]));
          takes.push(job.attempts);
          // An earlier attempt's outcome must never land on the current one (it would if a second
          // worker ever ran the job): the queue refuses it.
          if (attempt === 2)
            staleOutcome = (yield* Effect.flip(
              queue.complete(first.job.seq, 1),
            ))._tag;
          const before = Date.now();
          outcome = yield* queue.fail(first.job.seq, job.attempts, failure);
          if (outcome.state === "delayed") {
            delays.push(delayMs(outcome, before));
            // Not due yet: nothing to take until run_at passes.
            expect(Option.isNone(yield* queue.take(["worker.probe"]))).toBe(
              true,
            );
            yield* makeDue(first.job.seq);
          }
        }
        const dropFinal = yield* Effect.flip(queue.drop(first.job.seq));
        return {
          first,
          again,
          invalid,
          delays,
          takes,
          outcome,
          dropFinal,
          staleOutcome,
        };
      }),
    ),
  );

  expect(result.first.status).toBe("enqueued");
  expect(result.again).toMatchObject({
    status: "existing",
    job: {
      seq: result.first.job.seq,
      payload: { sleepMs: 0, failAttempts: 9 },
    },
  });
  expect(result.invalid._tag).toBe("InvalidJobPayload");
  expect(result.takes).toEqual([1, 2, 3]);
  expect(result.staleOutcome).toBe("JobStateConflict");
  // worker.probe: 1 s doubling, each jittered to 80-120 %; a little slack for the clock between calls.
  expect(result.delays).toHaveLength(2);
  expect(result.delays[0]).toBeGreaterThanOrEqual(790);
  expect(result.delays[0]).toBeLessThanOrEqual(1_210);
  expect(result.delays[1]).toBeGreaterThanOrEqual(1_590);
  expect(result.delays[1]).toBeLessThanOrEqual(2_410);
  expect(result.outcome).toMatchObject({
    state: "failed",
    job: {
      state: "failed",
      attempts: 3,
      runAt: null,
      lastError: { tag: "ProbeFailed", message: "no", attempt: 3 },
    },
  });
  expect(result.dropFinal._tag).toBe("JobStateConflict");
});

test("jobs left active by a dead worker go back to waiting, then fail past the stall limit or at their last attempt; a stop does not count", async () => {
  const location = freshLocation();
  const result = await runOn(
    location,
    withQueue((queue) =>
      Effect.gen(function* () {
        const { job } = yield* queue.enqueue({
          kind: "worker.probe",
          dedupeKey: "probe:stalls",
        });
        const recoveries: Array<ReadonlyArray<JobQueue.RecoveredJob>> = [];
        for (let round = 0; round < 3; round += 1) {
          yield* queue.take(["worker.probe"]);
          recoveries.push(yield* queue.recoverStalled);
        }
        const other = yield* queue.enqueue({
          kind: "worker.probe",
          dedupeKey: "probe:released",
        });
        const taken = Option.getOrThrow(yield* queue.take(["worker.probe"]));
        const released = yield* queue.release(other.job.seq, taken.attempts);
        yield* queue.drop(other.job.seq);
        // A stalled attempt counts toward maxAttempts: two failures, then a stall at attempt 3.
        const last = yield* queue.enqueue({
          kind: "worker.probe",
          dedupeKey: "probe:last-attempt",
        });
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          yield* queue.take(["worker.probe"]);
          yield* queue.fail(last.job.seq, attempt, { tag: "T", message: "" });
          yield* makeDue(last.job.seq);
        }
        yield* queue.take(["worker.probe"]);
        const lastRecovery = yield* queue.recoverStalled;
        const final = Option.getOrThrow(yield* queue.inspect(job.seq));
        return { recoveries, released, final, lastRecovery };
      }),
    ),
  );

  expect(
    result.recoveries.map((round) =>
      round.map((r) => [r.state, r.job.stalls, r.job.attempts]),
    ),
  ).toEqual([[["waiting", 1, 1]], [["waiting", 2, 2]], [["failed", 3, 3]]]);
  expect(result.final.lastError?.tag).toBe("StallLimit");
  expect(
    result.lastRecovery.map((r) => [
      r.state,
      r.job.attempts,
      r.job.lastError?.tag,
    ]),
  ).toEqual([["failed", 3, "Stalled"]]);
  expect(result.released).toMatchObject({
    state: "waiting",
    attempts: 0,
    stalls: 0,
  });
});

// Why: which job a slot takes next is read from JOB_POLICIES, not stored. A wrong order is
// silent: a review would wait behind a burst, or a burst would drain oldest commit first. This pins
// priority across kinds, newest first for commit preparation, oldest first otherwise, and that a
// slot never takes another slot's kind.
test("each slot takes its most urgent job: priority first, then the kind's order", async () => {
  const location = freshLocation();
  const taken = await runOn(
    location,
    withQueue((queue) =>
      Effect.gen(function* () {
        const enqueue = (kind: JobKind, dedupeKey: string) =>
          queue.enqueue({ kind, dedupeKey, payload: {} });
        yield* enqueue("worker.probe", "probe:1");
        yield* enqueue("retention.prune", "prune:1");
        yield* enqueue("commit.prepare", "prepare:1");
        yield* enqueue("commit.prepare", "prepare:2");
        yield* enqueue("review.run", "review:1");
        yield* enqueue("worker.probe", "probe:2");
        yield* enqueue("commit.prepare", "prepare:3");
        yield* enqueue("review.run", "review:2");
        const background = [
          "commit.prepare",
          "retention.prune",
          "worker.probe",
        ] as const;
        const order: Array<string> = [];
        for (;;) {
          const job = yield* queue.take(background);
          if (Option.isNone(job)) break;
          order.push(job.value.dedupeKey);
        }
        const interactive: Array<string> = [];
        for (;;) {
          const job = yield* queue.take(["review.run"]);
          if (Option.isNone(job)) break;
          interactive.push(job.value.dedupeKey);
        }
        return { order, interactive };
      }),
    ),
  );
  expect(taken.order).toEqual([
    "prepare:3",
    "prepare:2",
    "prepare:1",
    "probe:1",
    "probe:2",
    "prune:1",
  ]);
  expect(taken.interactive).toEqual(["review:1", "review:2"]);
});

// Why: a WAL event may arrive before commit. The notification must wait for the in-flight writer,
// even when the first committed snapshot has no notices; otherwise there is no second wake-up.
test("a notice drain waits for the writer that raised its WAL event", async () => {
  const location = freshLocation();
  await runOn(
    location,
    withQueue((queue) =>
      queue.enqueue({
        kind: "worker.probe",
        dedupeKey: "commit-fence",
        payload: {},
      }),
    ),
  );
  await runOn(
    location,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const written = Promise.withResolvers<void>();
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "--eval",
          `
      const { Database } = require("bun:sqlite");
      const db = new Database(process.argv.at(-1));
      db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      db.exec("UPDATE jobs SET state='failed', run_at=NULL");
      process.send("uncommitted");
      setTimeout(() => { db.exec("COMMIT"); db.close(); process.exit(0); }, 250);
    `,
          location.database,
        ],
        {
          stdout: "ignore",
          stderr: "pipe",
          ipc(message: unknown) {
            if (message === "uncommitted") written.resolve();
          },
        },
      );
      const detail = new Response(child.stderr).text();
      void child.exited.then(async (code) =>
        written.reject(new Error(`writer exited ${code}: ${await detail}`)),
      );
      try {
        yield* Effect.promise(() => written.promise);
        yield* JobQueue.deliverJobNotices("/unused-test-socket");
        const pending = yield* sql`SELECT job_seq FROM job_notices`;
        expect(pending).toEqual([]);
        expect(yield* sql`SELECT state FROM jobs`).toEqual([
          { state: "failed" },
        ]);
        expect(yield* Effect.promise(() => child.exited)).toBe(0);
      } finally {
        child.kill();
        yield* Effect.promise(() => child.exited);
      }
    }),
  );
});

// Why: a store keeps the jobs of a kind an upgrade removed; no worker of this build claims them,
// so only a drop ends them. An older worker may still be running one, and it exits if its row ends
// under it.
test("a retired kind's job drops while waiting or delayed, and while active only once no worker holds the store", async () => {
  const location = freshLocation();
  const states = ["waiting", "delayed", "active"] as const;
  const result = await runOn(
    location,
    Effect.provide(
      Effect.gen(function* () {
        const queue = yield* JobQueue.JobQueue;
        const sql = yield* SqlClient;
        const seqs: Array<number> = [];
        for (const state of states) {
          const { job } = yield* queue.enqueue({
            kind: "worker.probe",
            dedupeKey: `retired:${state}`,
          });
          yield* sql`UPDATE jobs SET kind = 'stack.fetch', state = ${state} WHERE job_seq = ${job.seq}`;
          seqs.push(job.seq);
        }
        const [waiting, delayed, active] = seqs;
        const open = yield* JobQueue.retiredJobs(states);
        for (const job of open)
          expect(yield* JobQueue.inspectAny(job.seq)).toEqual({
            ...job,
            retired: true,
          });
        const whileHeld = yield* Effect.scoped(
          Effect.gen(function* () {
            const paths = yield* workerPathsFor(location);
            const lock = yield* claimWorkerLock(paths.lock);
            yield* Effect.addFinalizer(() => Effect.sync(() => lock?.close()));
            return {
              dropped: [
                yield* queue.drop(waiting!),
                yield* queue.drop(delayed!),
              ],
              refused: yield* Effect.flip(queue.drop(active!)),
            };
          }),
        );
        const afterWorker = yield* queue.drop(active!);
        const again = yield* Effect.flip(queue.drop(waiting!));
        const checks = yield* Admin.fsck(location);
        return { seqs, open, whileHeld, afterWorker, again, checks };
      }),
      JobQueue.layer,
    ),
  );
  expect(result.open.map((job) => job.seq)).toEqual(result.seqs);
  expect(result.whileHeld.dropped.map((job) => job.state)).toEqual([
    "failed",
    "failed",
  ]);
  expect(result.whileHeld.refused).toMatchObject({
    _tag: "JobStateConflict",
    state: "active",
  });
  expect(result.afterWorker.state).toBe("failed");
  expect(result.again).toMatchObject({ _tag: "JobStateConflict" });
  expect(
    result.checks.find((check) => check.name.startsWith("jobs match")),
  ).toMatchObject({
    status: "ok",
    detail: "0 jobs; 3 of kinds this build no longer runs, all ended",
  });
});

// A retry must reach admission only when due and retain its attempt count if held.
test("a due retry can wait for admission without starting another attempt", async () => {
  await runOn(
    freshLocation(),
    withQueue((queue) =>
      Effect.gen(function* () {
        const kinds = ["review.run@2"] as const;
        yield* queue.enqueue({ kind: kinds[0], dedupeKey: "retry-review" });
        const job = Option.getOrThrow(yield* queue.take(kinds));
        yield* queue.fail(job.seq, job.attempts, {
          tag: "Unavailable",
          message: "retry later",
        });
        expect(Option.isNone(yield* queue.candidate(kinds, []))).toBe(true);
        yield* makeDue(job.seq);
        const waiting = Option.getOrThrow(yield* queue.candidate(kinds, []));
        expect(waiting).toMatchObject({
          seq: job.seq,
          state: "waiting",
          attempts: 1,
        });
        expect(Option.isNone(yield* queue.candidate(kinds, [job.seq]))).toBe(
          true,
        );
        expect(
          Option.getOrThrow(
            yield* queue.take(kinds, [], Effect.void, waiting.seq),
          ),
        ).toMatchObject({ seq: job.seq, attempts: 2, state: "active" });
      }),
    ),
  );
});
