// Why: account status sentences must reach both CLI surfaces intact, while direct routes
// retain the credential wording. The store and held file are real; only worker IPC is faked.
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Option } from "effect";
import {
  JobQueue,
  Log,
  sha256Hex,
  Starter,
  Worker,
  mintUlid,
  resolveStoreLocation,
} from "@neuve/records-core";
import { heldReviewsPath, type HeldReview } from "@neuve/harness/held-reviews";
import { execute, withStore } from "../src/records-cli.ts";
import { receipt } from "../../../packages/records-core/tests/review-fixtures.ts";
import { follow, showOutput } from "../src/review-cli.ts";
import { runJobsCli } from "../src/worker-cli.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

for (const provider of ["claude", "openai"] as const)
  test(`${provider} held wording in review follow and jobs`, async () => {
    const root = mkdtempSync(join(tmpdir(), "held-wording-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const previousHome = process.env.HOME;
    process.env.HOME = root;
    cleanups.push(() => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    });
    const repo = join(root, "repo");
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    const { job } = await execute(
      withStore(
        repo,
        "create",
        JobQueue.JobQueue.use((queue) =>
          queue.enqueue({
            kind: "review.run@2",
            dedupeKey: "review.run:held-wording:0",
          }),
        ).pipe(Effect.provide(JobQueue.layer)),
      ),
    );
    const location = await Effect.runPromise(resolveStoreLocation(repo));
    const db = new Database(join(location.directory, "records.sqlite"));
    cleanups.push(() => db.close());
    const at = new Date().toISOString();
    db.query(
      "INSERT INTO worker_state (id, pid, socket, started_at, last_progress_at, last_progress) VALUES (1, ?, ?, ?, ?, ?)",
    ).run(process.pid, "fixture", at, at, "holding review");
    const credential =
      provider === "claude"
        ? "Claude Code sign-in is unknown. Run neuve auth status claude --check"
        : "the Neuve sign-in";
    const held: HeldReview = {
      seq: job.seq,
      pid: process.pid,
      at,
      provider,
      route: `${provider}/opus`,
      credential,
    };
    const path = heldReviewsPath(location);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify([held]));
    const output: string[] = [];
    const write = spyOn(Bun, "write").mockImplementation(
      async (_destination, data) => {
        output.push(String(data));
        return Buffer.byteLength(String(data));
      },
    );
    cleanups.push(() => write.mockRestore());
    const inspect = async (seq: number) => {
      output.length = 0;
      expect(
        await runJobsCli(["inspect", String(seq), "--json", "--repo", repo]),
      ).toBe(0);
      return JSON.parse(output.join(""));
    };
    // A matching claim and file can outlive the socket. Neither proves a worker is alive.
    const { reach: absent } = await Effect.runPromise(
      Worker.reachStoreWorker(location, "status"),
    );
    expect(absent._tag).toBe("Absent");
    expect((await inspect(job.seq)).note).toBe(
      "Wait reason unknown. Check neuve worker status.",
    );
    output.length = 0;
    // A responding older worker can explain its holds only through the file.
    const status = {
      pid: process.pid,
      startedAt: at,
      socket: "fixture",
      slots: { interactive: null as { seq: number } | null },
      holds: undefined as Worker.WorkerStatusReply["holds"],
    };
    const reach = spyOn(Worker, "reachStoreWorker").mockImplementation(() =>
      Effect.succeed({
        socket: "fixture",
        reach: { _tag: "Answered" as const, reply: JSON.stringify(status) },
      }),
    );
    cleanups.push(() => reach.mockRestore());
    expect(await runJobsCli(["--repo", repo])).toBe(0);
    expect(output.join("")).toContain(
      provider === "claude"
        ? `held: worker pid ${process.pid} holds it for claude/opus. ${credential}`
        : `held: worker pid ${process.pid} lacks the Neuve sign-in for openai/opus; a worker that has it picks the job up`,
    );
    output.length = 0;
    const starter = spyOn(Starter, "ensureWorker").mockReturnValue(
      Effect.succeed({ status: "running", socket: "fixture" }),
    );
    cleanups.push(() => starter.mockRestore());
    let notices = 0;
    let closed = false;
    const subscribe = spyOn(Worker, "subscribeJob").mockImplementation(
      async () => ({
        next: async () => {
          if (++notices <= 2) return "held";
          db.query("UPDATE jobs SET state = 'completed' WHERE job_seq = ?").run(
            job.seq,
          );
          return "changed";
        },
        close: () => {
          closed = true;
        },
      }),
    );
    cleanups.push(() => subscribe.mockRestore());
    expect(await follow(repo, location, job.seq, mintUlid())).toBe(0);
    const line =
      provider === "claude"
        ? `Waiting: the running worker (pid ${process.pid}) holds this job for claude/opus. ${credential}.`
        : `Waiting: the running worker (pid ${process.pid}) lacks the Neuve sign-in for openai/opus, so it holds this job; a worker that has it picks it up.`;
    expect(output.filter((part) => part.includes("Waiting:"))).toEqual([
      `${line}\n`,
    ]);
    expect(closed).toBe(true);
    // Terminal state wins even with an old status file. A later waiting job uses live slot and hold data.
    expect((await inspect(job.seq)).note).toBeUndefined();
    // A worker can stop after recording the result but before completing the queue job.
    const runId = mintUlid();
    const runKey = sha256Hex(runId);
    const attribution = {
      cycleId: mintUlid(),
      range: {
        baseRef: "main",
        baseOid: "1".repeat(40),
        headOid: "2".repeat(40),
      },
    };
    const event = { actor: "a".repeat(64), occurredAt: at };
    const next = await execute(
      withStore(
        repo,
        "write",
        Effect.gen(function* () {
          yield* Log.append([
            {
              ...event,
              id: runId,
              kind: "review.requested@1",
              idempotencyKey: `request:${runId}`,
              attribution,
              payload: {
                runKey,
                generation: 0,
                pipeline: { version: 10, config: {} },
              },
            },
          ]);
          const queue = yield* JobQueue.JobQueue;
          const taken = Option.getOrThrow(yield* queue.take(["review.run@2"]));
          yield* Log.append([
            {
              ...event,
              id: mintUlid(),
              kind: "run.completed@1",
              idempotencyKey: `review:${runId}:run.completed`,
              attribution: { ...attribution, runId },
              payload: { ...receipt(runKey, 0), jobSeq: taken.seq },
            },
          ]);
          yield* queue.recoverStalled;
          return { job: taken };
        }).pipe(Effect.provide(JobQueue.layer)),
      ),
    );
    writeFileSync(
      path,
      JSON.stringify([{ ...held, seq: next.job.seq, pid: held.pid + 1 }]),
    );
    status.slots.interactive = { seq: 44 };
    status.holds = [];
    expect((await inspect(next.job.seq)).note).toContain(
      "Queued behind job 44",
    );
    status.holds = [{ seq: next.job.seq, phase: "handler", reason: "runtime" }];
    expect((await inspect(next.job.seq)).note).toContain(
      "held by the running handler",
    );
    status.holds = [
      { seq: next.job.seq, phase: "admission", reason: "newer-build" },
    ];
    expect((await inspect(next.job.seq)).note).toContain(
      "held before start. Start a newer Neuve worker.",
    );
    // A live refusal describes an account check, even on a direct route. Its file can contain a private path.
    writeFileSync(
      path,
      JSON.stringify([
        {
          ...held,
          seq: next.job.seq,
          credential: "/private/fixture/accounts could not be read.",
        },
      ]),
    );
    status.holds = [
      { seq: next.job.seq, phase: "admission", reason: "account-unreadable" },
    ];
    const action =
      "The worker could not check the account. Run neuve auth status <account> --check for a named account.";
    const note = (await inspect(next.job.seq)).note;
    expect(note).toContain(`held before start. ${action}`);
    expect(note.includes("neuve auth status openai")).toBe(
      provider === "openai",
    );
    output.length = 0;
    expect(await runJobsCli(["--repo", repo])).toBe(0);
    expect(output.join("")).toContain(action);
    expect(output.join("")).not.toContain("/private/fixture");
    // A handler can be waiting on another account. Never direct it to an earlier admission's account.
    for (const reason of ["account-unreadable", "sign-in"] as const) {
      status.holds = [{ seq: next.job.seq, phase: "handler", reason }];
      const message = (await inspect(next.job.seq)).note;
      expect(message).toContain("held by the running handler");
      expect(message).not.toContain("/private/fixture");
      if (reason === "account-unreadable") {
        expect(message).toContain(action);
        expect(message).toContain("neuve auth status openai");
      } else {
        expect(message).toContain("neuve auth login <account>");
        expect(message).toContain("neuve auth login openai");
      }
    }
    const specific =
      provider === "claude"
        ? "The Claude Code sign-in of account fixture is not-signed-in; run `neuve auth login fixture`"
        : "the Neuve sign-in (neuve auth login openai)";
    writeFileSync(
      path,
      JSON.stringify([{ ...held, seq: next.job.seq, credential: specific }]),
    );
    status.holds = [
      {
        seq: next.job.seq,
        phase: "admission",
        reason: provider === "claude" ? "sign-in" : "credential",
      },
    ];
    expect((await inspect(next.job.seq)).note).toContain(specific);
    const checkShow = async (state: string, reason?: string) => {
      const shown = await showOutput(repo, runId, true);
      const text = await showOutput(repo, runId, false);
      if (!("json" in shown) || !("lines" in text))
        throw new Error("Missing review output");
      const saved = JSON.parse(shown.json);
      expect(saved.outcome).toBe("completed");
      expect(text.lines.join("\n")).toContain(
        `Run ${runId} (generation 0, job ${next.job.seq}): completed`,
      );
      if (state === "completed") {
        expect(saved.job).toBeUndefined();
        expect(text.lines.join("\n")).not.toContain(`Job ${next.job.seq} `);
        return;
      }
      expect(saved.job).toMatchObject({ seq: next.job.seq, state });
      if (reason) expect(saved.job.note).toContain(reason);
      expect(text.lines).toContain(
        `Job ${next.job.seq} ${state}${reason ? `: ${saved.job.note}` : ""}`,
      );
    };
    await checkShow("waiting", specific);
    status.pid++;
    expect((await inspect(next.job.seq)).note).toContain("reason unknown");
    // Exercise both possible endings of the recovered job.
    const change = <A, E>(work: Effect.Effect<A, E, JobQueue.JobQueue>) =>
      execute(
        withStore(repo, "write", work.pipe(Effect.provide(JobQueue.layer))),
      );
    if (provider === "claude") {
      await change(JobQueue.JobQueue.use((queue) => queue.drop(next.job.seq)));
      await checkShow("failed", "Dropped");
    } else {
      const claimed = Option.getOrThrow(
        await change(
          JobQueue.JobQueue.use((queue) => queue.take(["review.run@2"])),
        ),
      );
      await checkShow("active");
      await change(
        JobQueue.JobQueue.use((queue) =>
          queue.complete(claimed.seq, claimed.attempts),
        ),
      );
      await checkShow("completed");
    }
  });
