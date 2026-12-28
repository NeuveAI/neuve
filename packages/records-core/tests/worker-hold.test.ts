// Why: a review job whose route's credential the worker lacks waits, says why, and is never failed
// for good; that is a per-job question, since each request freezes its own route. Only the worker
// loop and the queue together decide whether such a job is taken, counted, failed or left waiting,
// and whether it keeps the worker alive. This runs the real loop on a real store with an `admit`
// that refuses, and one that starts refusing after an attempt fails. Binding the worker's Unix
// socket needs a host that allows it; the Claude sandbox does not.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Clock, Data, Effect, Layer, Logger, Option } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { SqlClient } from "effect/sql/SqlClient";
import {
  Blobs,
  Computations,
  JobQueue,
  Log,
  Store,
  Worker,
  mintUlid,
} from "../src/index.ts";
import { serve } from "../src/worker-socket.ts";
import { actor, freshLocation, removeTemporaryDirectories } from "./support.ts";

afterAll(removeTemporaryDirectories);

const canBind = await Effect.runPromise(
  Effect.gen(function* () {
    const location = freshLocation();
    mkdirSync(location.directory, { recursive: true });
    const path = yield* Worker.socketPathFor(location);
    yield* Effect.scoped(serve(`${path}.probe`, () => ""));
    return true;
  }).pipe(Effect.catch(() => Effect.succeed(false))),
);

class CredentialGone extends Data.TaggedError("CredentialGone")<{
  readonly hold: true;
  readonly holdReason?: string;
  readonly waitForReplacement?: true;
}> {}

const runWorker = (
  location: ReturnType<typeof freshLocation>,
  options: Pick<Worker.WorkerOptions, "handlers" | "admit" | "eachTurn">,
  keys: ReadonlyArray<string> = ["r1"],
  interval: "short" | "default" | "controlled" = "short",
) =>
  Effect.runPromise(
    Effect.andThen(
      Store.prepareForWrite,
      Effect.gen(function* () {
        const queue = yield* JobQueue.JobQueue;
        const jobs = [];
        for (const dedupeKey of keys)
          jobs.push(
            (yield* queue.enqueue({ kind: "review.run", dedupeKey })).job,
          );
        if (options.handlers?.["worker.probe"])
          jobs.push(
            (yield* queue.enqueue({ kind: "worker.probe", dedupeKey: "probe" }))
              .job,
          );
        // The final attempt count alone hides a claim and release while admission was denied.
        const sql = yield* SqlClient;
        yield* sql`CREATE TEMP TABLE transitions (seq INTEGER, state TEXT)`;
        yield* sql`CREATE TEMP TRIGGER observe_job AFTER UPDATE OF state ON jobs
          BEGIN INSERT INTO transitions VALUES (new.job_seq, new.state); END`;
        let holds: Worker.WorkerStatusReply["holds"];
        const worker = Worker.run({
          eachTurn: Effect.gen(function* () {
            if (holds?.length) return;
            const { reach } = yield* Worker.reachStoreWorker(
              location,
              "status",
            );
            if (reach._tag === "Answered")
              holds = JSON.parse(reach.reply).holds;
          }),
          location,
          ...options,
          ...(interval === "controlled" ? {} : { idleTimeout: "300 millis" }),
          ...(interval === "short" ? { pollInterval: "50 millis" } : {}),
        });
        const exit = yield* interval === "controlled"
          ? worker.pipe(
              Effect.provide(TestClock.layer()),
              Effect.timeout("3 seconds"),
            )
          : interval === "default"
            ? worker.pipe(Effect.timeout("8 seconds"))
            : worker;
        const all = new Map<string, JobQueue.Job>();
        for (const job of jobs)
          all.set(
            job.dedupeKey,
            Option.getOrThrow(yield* queue.inspect(job.seq)),
          );
        const changes = yield* sql<{
          seq: number;
          state: string;
        }>`SELECT * FROM transitions`;
        return { exit, after: all.get(keys[0]!)!, all, changes, holds };
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          JobQueue.layer,
          Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
        ),
      ),
      Effect.provide(Store.layer(location, { create: true })),
      Effect.provide(
        Layer.merge(BunFileSystem.layer, Logger.layer([Logger.make(() => {})])),
      ),
    ),
  );

test.skipIf(!canBind)(
  "a job the worker cannot run is held: never run, never counted, and the worker still idles out",
  async () => {
    let runs = 0;
    let asked = 0;
    const { exit, after, changes, holds } = await runWorker(freshLocation(), {
      handlers: { "review.run": () => Effect.sync(() => (runs += 1)) },
      admit: () => Effect.sync(() => (asked += 1) < 0),
    });
    expect(exit.reason).toBe("idle");
    expect(runs).toBe(0);
    // Asked once, then passed over (no take-and-release spin) until the recheck.
    expect(asked).toBe(1);
    expect(changes).toEqual([]);
    expect(holds).toEqual([
      { seq: after.seq, phase: "admission", reason: "unknown" },
    ]);
    expect(after.state).toBe("waiting");
    expect(after.attempts).toBe(0);
  },
);

test.skipIf(!canBind)(
  "a handler that reports the credential gone (hold: true) has the job held, not failed",
  async () => {
    let asked = 0;
    const { after, holds } = await runWorker(freshLocation(), {
      handlers: {
        "review.run": () =>
          Effect.fail(
            new CredentialGone({
              hold: true,
              holdReason: "untrusted account detail",
            }),
          ),
      },
      admit: () => Effect.sync(() => (asked += 1) > 0),
    });
    expect(after.state).toBe("waiting");
    expect(after.attempts).toBe(0);
    expect(after.lastError).toBeNull();
    expect(holds).toEqual([
      { seq: after.seq, phase: "handler", reason: "unknown" },
    ]);
    // The handler's own check decided; admission was asked only before the run.
    expect(asked).toBe(1);
  },
);

const firstNotice = async (
  location: ReturnType<typeof freshLocation>,
  seq: number,
) => {
  const sub = await Worker.subscribeJob(location, seq);
  try {
    return await sub.next();
  } finally {
    sub.close();
  }
};

// A saved incompatible contract cannot resume here. An account refusal with the same reason can.
test.skipIf(!canBind).each(["replacement", "drop", "account"])(
  "only an incompatible contract waits for a replacement (%s)",
  async (scenario) => {
    const durable = scenario !== "account";
    let dropped = false;
    let permanentNotice: string | undefined;
    const location = freshLocation();
    const starts: number[] = [];
    let held: Worker.WorkerStatusReply["holds"];
    const { exit, after, changes } = await runWorker(
      location,
      {
        handlers: {
          "review.run": () =>
            Effect.gen(function* () {
              starts.push(yield* Clock.currentTimeMillis);
              if (durable || starts.length === 1)
                return yield* new CredentialGone({
                  hold: true,
                  holdReason: "newer-build",
                  ...(durable && { waitForReplacement: true as const }),
                });
            }),
        },
        admit: () => Effect.succeed(true),
        eachTurn: Effect.gen(function* () {
          const { reach } = yield* Worker.reachStoreWorker(location, "status");
          if (reach._tag !== "Answered") return;
          const status: Worker.WorkerStatusReply = JSON.parse(reach.reply);
          if (status.holds?.length) held = status.holds;
          else if (!dropped && (durable || starts.length < 2)) return;
          if (scenario === "drop" && held?.[0] && !dropped) {
            const seq = held[0].seq;
            yield* JobQueue.JobQueue.use((queue) => queue.drop(seq)).pipe(
              Effect.provide(JobQueue.layer),
            );
            dropped = true;
          }
          yield* TestClock.adjust("30 seconds");
          if (scenario === "replacement" && held?.[0] && !permanentNotice) {
            const seq = held[0].seq;
            permanentNotice = yield* Effect.promise(() =>
              firstNotice(location, seq),
            );
          }
          yield* Worker.reachStoreWorker(
            location,
            (yield* Clock.currentTimeMillis) >= 120000 ? "stop" : "wake",
          );
        }),
      },
      ["one"],
      "controlled",
    );
    expect({ starts, states: changes.map((row) => row.state) }).toEqual(
      durable
        ? {
            starts: [0],
            states: dropped
              ? ["active", "waiting", "failed"]
              : ["active", "waiting"],
          }
        : {
            starts: [0, 30000],
            states: ["active", "waiting", "active", "completed"],
          },
    );
    expect(held).toEqual([
      { seq: after.seq, phase: "handler", reason: "newer-build" },
    ]);
    expect(exit.reason).toBe("idle");
    if (!durable) return;
    if (scenario === "drop") {
      expect(after).toMatchObject({
        state: "failed",
        attempts: 0,
        lastError: { tag: "Dropped" },
      });
      return;
    }
    expect(permanentNotice).toBe("held");
    expect(after).toMatchObject({ state: "waiting", attempts: 0 });
    const replacement = await runWorker(
      location,
      { handlers: { "review.run": () => Effect.void } },
      ["one"],
    );
    expect(replacement.after).toMatchObject({
      seq: after.seq,
      state: "completed",
      attempts: 1,
    });
  },
);

test.skipIf(!canBind)("a held job leaves the other jobs runnable", async () => {
  const ran: Array<string> = [];
  const { all } = await runWorker(
    freshLocation(),
    {
      handlers: {
        "review.run": (job) => Effect.sync(() => ran.push(job.dedupeKey)),
      },
      admit: (job) => Effect.succeed(job.dedupeKey !== "held"),
    },
    ["held", "r2", "r3"],
  );
  expect(ran.sort()).toEqual(["r2", "r3"]);
  expect(all.get("held")?.state).toBe("waiting");
  expect(all.get("r2")?.state).toBe("completed");
  expect(all.get("r3")?.state).toBe("completed");
});

// The same three holds become due together twice. Only real work should restart the idle interval.
test.skipIf(!canBind)(
  "due holds are rechecked through the idle deadline without keeping the worker alive",
  async () => {
    const keys = ["a", "b", "c"];
    const checked: string[] = [];
    const location = freshLocation();
    let turns = 0;
    const { exit, changes } = await runWorker(
      location,
      {
        handlers: { "review.run": () => Effect.die("held job ran") },
        admit: (job) =>
          Effect.sync(() => {
            checked.push(job.dedupeKey);
            return false;
          }),
        eachTurn: Effect.gen(function* () {
          turns++;
          if (turns === 3 || turns === 6) yield* TestClock.adjust("30 seconds");
          if (turns === 10) yield* Worker.reachStoreWorker(location, "stop");
        }),
      },
      keys,
      "controlled",
    );
    expect(checked).toEqual([...keys, ...keys, ...keys]);
    expect(changes).toEqual([]);
    expect(exit.reason).toBe("idle");
  },
);

// A late wake can arrive before a hold is due again, even though its next check falls after idle.
test.skipIf(!canBind).each([true, false])(
  "wakes near idle preserve the next recheck without extra admissions (ready: %p)",
  async (recovered) => {
    const location = freshLocation();
    const checks: number[] = [];
    const replies: string[] = [];
    let ready = false;
    let turns = 0;
    let runs = 0;
    const { exit, after, changes } = await runWorker(
      location,
      {
        handlers: { "review.run": () => Effect.sync(() => runs++) },
        admit: () =>
          Effect.gen(function* () {
            checks.push(yield* Clock.currentTimeMillis);
            return ready;
          }),
        eachTurn: Effect.gen(function* () {
          turns++;
          if (turns === 1) return yield* TestClock.adjust(30300);
          if (turns === 2) ready = recovered;
          if (turns <= 4) {
            yield* TestClock.adjust(
              turns === 2 ? 29600 : turns === 3 ? 100 : 300,
            );
            const { reach } = yield* Worker.reachStoreWorker(location, "wake");
            replies.push(reach._tag === "Answered" ? reach.reply : reach._tag);
          } else if (ready) yield* TestClock.adjust("60 seconds");
        }),
      },
      ["one"],
      "controlled",
    );
    expect(checks).toEqual([0, 30300, 60300]);
    expect(replies).toEqual(["ok", "ok", "ok"]);
    expect(exit.reason).toBe("idle");
    expect(runs).toBe(Number(recovered));
    expect(after.state).toBe(recovered ? "completed" : "waiting");
    expect(changes).toHaveLength(recovered ? 2 : 0);
  },
);

// A busy slot delays the next check, so a previous denial can expire before the next admission.
test.skipIf(!canBind).each([true, false])(
  "a busy worker stops reporting a timed hold when its recheck is due (recovered: %p)",
  async (recovered) => {
    const location = freshLocation();
    const starts: string[] = [];
    const checks: string[] = [];
    const snapshots: Worker.WorkerStatusReply[] = [];
    let ready = false;
    let waiting: Promise<{ message: string; checked: number }> | undefined;
    let notice: Awaited<typeof waiting>;

    const snapshot = Effect.gen(function* () {
      const { reach } = yield* Worker.reachStoreWorker(location, "status");
      if (reach._tag === "Answered") snapshots.push(JSON.parse(reach.reply));
    });
    const { exit, after, all, changes } = await runWorker(
      location,
      {
        admit: (job) =>
          Effect.sync(() => {
            checks.push(job.dedupeKey);
            return job.dedupeKey === "busy" || ready
              ? true
              : ("sign-in" as const);
          }),
        handlers: {
          "review.run": (job) =>
            Effect.gen(function* () {
              starts.push(job.dedupeKey);
              if (job.dedupeKey !== "busy") return;
              ready = recovered;
              yield* Worker.reachStoreWorker(location, "wake");
              yield* TestClock.adjust(29999);
              yield* snapshot;
              yield* TestClock.adjust(1);
              yield* snapshot;
              const seq = snapshots[0]!.holds![0]!.seq;
              const sub = yield* Effect.promise(() =>
                Worker.subscribeJob(location, seq),
              );
              waiting = sub
                .next()
                .then((message) => ({ message, checked: checks.length }))
                .finally(() => sub.close());
            }),
        },
        eachTurn: Effect.gen(function* () {
          if (checks.length === 3 && waiting) {
            const pending = waiting;
            notice = yield* Effect.promise(() => pending);
            if (!recovered) yield* Worker.reachStoreWorker(location, "stop");
            else yield* TestClock.adjust("60 seconds");
          }
        }),
      },
      ["held", "busy"],
      "controlled",
    );
    expect(snapshots.map((s) => s.slots.interactive?.seq)).toEqual([
      all.get("busy")!.seq,
      all.get("busy")!.seq,
    ]);
    expect(snapshots.map((s) => s.holds)).toEqual([
      [{ seq: after.seq, phase: "admission", reason: "sign-in" }],
      [],
    ]);
    expect(checks).toEqual(["held", "busy", "held"]);
    expect(notice).toEqual({
      message: recovered ? "changed" : "held",
      checked: 3,
    });
    expect(starts).toEqual(recovered ? ["busy", "held"] : ["busy"]);
    expect(changes).toHaveLength(recovered ? 4 : 2);
    expect(exit.reason).toBe(recovered ? "idle" : "stopped");
  },
);

// With one second between candidates, the first hold expires before the 31st review is considered.
test.skipIf(!canBind)(
  "a free slot reaches a runnable review behind 30 holds before the first recheck",
  async () => {
    const keys = Array.from({ length: 30 }, (_, index) => `held-${index}`);
    const checked: string[] = [];
    const ran: string[] = [];
    const run: Worker.JobHandler = (job) =>
      Effect.sync(() => ran.push(job.dedupeKey));
    const { exit, all, changes } = await runWorker(
      freshLocation(),
      {
        handlers: { "review.run": run, "worker.probe": run },
        admit: (job) =>
          Effect.sync(() => {
            checked.push(job.dedupeKey);
            return !keys.includes(job.dedupeKey);
          }),
      },
      [...keys, "ready"],
      "default",
    );
    expect(exit.reason).toBe("idle");
    expect(checked.filter((key) => key !== "probe")).toEqual([
      ...keys,
      "ready",
    ]);
    expect(ran).toEqual(["probe", "ready"]);
    expect(changes).toHaveLength(4);
    for (const key of keys)
      expect(all.get(key)).toMatchObject({ state: "waiting", attempts: 0 });
    expect(all.get("ready")).toMatchObject({ state: "completed", attempts: 1 });
  },
  10000,
);

// Why: a review reads its whole cycle. A worker whose build does not know every kind in that
// cycle would review it with events missing, so it must leave the job waiting for a newer build,
// say so once, and still run reviews of cycles it fully knows.
test.skipIf(!canBind).each(["before", "during"])(
  "a newer event %s admission leaves its review waiting without an attempt, with one line",
  async (timing) => {
    const location = freshLocation();
    const ran: Array<string> = [];
    const lines: Array<string> = [];
    const opened = (cycleId: string) => ({
      id: mintUlid(),
      kind: "cycle.opened@1",
      idempotencyKey: `cycle:${cycleId}`,
      actor,
      occurredAt: "2026-11-01T09:00:00.000Z",
      attribution: {
        cycleId,
        range: {
          baseRef: "refs/heads/main",
          baseOid: "b".repeat(40),
          headOid: "a".repeat(40),
        },
      },
      payload: {},
    });
    const newer = opened(mintUlid());
    const known = opened(mintUlid());
    const all = await Effect.runPromise(
      Effect.andThen(
        Store.prepareForWrite,
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* Log.append([newer, known]);
          const addNewer = Effect.gen(function* () {
            const futureId = mintUlid();
            const [row] = yield* sql.unsafe<{ seq: number }>(
              `INSERT INTO events (id, kind, idempotency_key, fingerprint, actor_id, occurred_at, recorded_at, envelope)
              VALUES (?, 'review.future-recorded@1', ?, ?, ?, '2026-11-01T09:00:01.000Z', '2026-11-01T09:00:01.000Z', ?)
              RETURNING seq`,
              [
                futureId,
                `future:${futureId}`,
                "f".repeat(64),
                actor,
                JSON.stringify({
                  id: futureId,
                  kind: "review.future-recorded@1",
                }),
              ],
            );
            yield* sql.unsafe(
              `INSERT INTO event_cycles (cycle_id, event_seq) VALUES (?, ?)`,
              [newer.attribution.cycleId, row?.seq],
            );
          });
          if (timing === "before") yield* addNewer;
          const queue = yield* JobQueue.JobQueue;
          const jobs = [];
          for (const [dedupeKey, eventId] of [
            ["newer", newer.id],
            ["known", known.id],
          ] as const) {
            const { job } = yield* queue.enqueue({
              kind: "review.run",
              dedupeKey,
            });
            yield* sql.unsafe(
              `UPDATE jobs SET event_id = ? WHERE job_seq = ?`,
              [eventId, job.seq],
            );
            jobs.push(job);
          }
          yield* Worker.run({
            location,
            admit: (job) =>
              Effect.gen(function* () {
                if (job.dedupeKey === "newer") {
                  expect(timing).toBe("during");
                  expect(job.state).toBe("waiting");
                  yield* addNewer;
                }
                return true;
              }),
            handlers: {
              "review.run": (job) => Effect.sync(() => ran.push(job.dedupeKey)),
            },
            idleTimeout: "300 millis",
            pollInterval: "50 millis",
          });
          const after = new Map<string, JobQueue.Job>();
          for (const job of jobs)
            after.set(
              job.dedupeKey,
              Option.getOrThrow(yield* queue.inspect(job.seq)),
            );
          return after;
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            JobQueue.layer,
            Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
          ),
        ),
        Effect.provide(Store.layer(location, { create: true })),
        Effect.provide(
          Layer.merge(
            BunFileSystem.layer,
            Logger.layer([
              Logger.make((options) => lines.push(String(options.message))),
            ]),
          ),
        ),
      ),
    );
    expect(ran).toEqual(["known"]);
    expect(all.get("newer")?.state).toBe("waiting");
    expect(all.get("newer")?.attempts).toBe(0);
    expect(all.get("known")?.state).toBe("completed");
    expect(
      lines.filter((line) => line.includes("left for a newer build")),
    ).toHaveLength(1);
  },
);

// Why: the whole-cycle check guards a review against running without every event of its cycle, so
// when the check itself cannot be made, the review must wait, not run (fail closed), and say so once.
test.skipIf(!canBind)(
  "a review whose cycle cannot be checked is held, with one line",
  async () => {
    const location = freshLocation();
    const ran: Array<string> = [];
    const lines: Array<string> = [];
    const cycleId = mintUlid();
    const opened = {
      id: mintUlid(),
      kind: "cycle.opened@1",
      idempotencyKey: `cycle:${cycleId}`,
      actor,
      occurredAt: "2026-11-01T09:00:00.000Z",
      attribution: {
        cycleId,
        range: {
          baseRef: "refs/heads/main",
          baseOid: "b".repeat(40),
          headOid: "a".repeat(40),
        },
      },
      payload: {},
    };
    const after = await Effect.runPromise(
      Effect.andThen(
        Store.prepareForWrite,
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* Log.append([opened]);
          const queue = yield* JobQueue.JobQueue;
          const { job } = yield* queue.enqueue({
            kind: "review.run@2",
            dedupeKey: "unreadable",
          });
          yield* sql.unsafe(`UPDATE jobs SET event_id = ? WHERE job_seq = ?`, [
            opened.id,
            job.seq,
          ]);
          // The cycle index is gone, so the check's query fails.
          yield* sql.unsafe(`DROP TABLE event_cycles`);
          yield* Worker.run({
            location,
            handlers: {
              "review.run@2": (job) =>
                Effect.sync(() => ran.push(job.dedupeKey)),
            },
            idleTimeout: "300 millis",
            pollInterval: "50 millis",
          });
          return Option.getOrThrow(yield* queue.inspect(job.seq));
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            JobQueue.layer,
            Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
          ),
        ),
        Effect.provide(Store.layer(location, { create: true })),
        Effect.provide(
          Layer.merge(
            BunFileSystem.layer,
            Logger.layer([
              Logger.make((options) => lines.push(String(options.message))),
            ]),
          ),
        ),
      ),
    );
    expect(ran).toEqual([]);
    expect(after.state).toBe("waiting");
    expect(after.attempts).toBe(0);
    expect(
      lines.filter((line) => line.includes("its cycle could not be checked")),
    ).toHaveLength(1);
  },
);

// A terminal drop during readiness must not transfer permission to the next job.
test.skipIf(!canBind)(
  "a drop during admission leaves the next review to its own decision",
  async () => {
    const keys = ["dropped", "blocked"];
    const location = freshLocation();
    const ran: string[] = [];
    const handlers = {
      "review.run": (job: JobQueue.Job) =>
        Effect.sync(() => ran.push(job.dedupeKey)),
    };
    const { after, all, changes } = await runWorker(
      location,
      {
        handlers,
        admit: (job) =>
          job.dedupeKey === "blocked"
            ? Effect.succeed("sign-in" as const)
            : JobQueue.JobQueue.use((queue) => queue.drop(job.seq)).pipe(
                Effect.provide(JobQueue.layer),
                Effect.as(true),
              ),
      },
      keys,
    );
    expect(changes).toEqual([{ seq: after.seq, state: "failed" }]);
    expect(after.lastError?.tag).toBe("Dropped");
    expect(all.get("blocked")).toMatchObject({ state: "waiting", attempts: 0 });
    expect(ran).toEqual([]);
    // A replacement worker starts the same waiting job once, never the dropped job.
    const resumed = await runWorker(
      location,
      { handlers, admit: () => Effect.succeed(true) },
      keys,
    );
    expect(resumed.all.get("blocked")).toMatchObject({
      state: "completed",
      attempts: 1,
      seq: all.get("blocked")?.seq,
    });
    expect(ran).toEqual(["blocked"]);
  },
);
