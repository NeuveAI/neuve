// Why: `neuve records stats` exits 1 when a projection table has no declared entity count or holds
// more rows than its entities, and that is how the owner sees a state copy. A projection added
// without its count (proof records, from migration 8, had none) made every store from then on fail
// the check. So a store at the current migration, with a row in every projection, must pass it.
import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  Admin,
  Blobs,
  Feedback,
  HumanCommands,
  Identity,
  Log,
  canonicalJson,
  mintUlid,
} from "../src/index.ts";
import { reviewEvents } from "./review-fixtures.ts";
import {
  actor,
  freshLocation,
  headOid,
  removeTemporaryDirectories,
  runOn,
} from "./support.ts";

afterAll(removeTemporaryDirectories);

test("stats finds no state copy and no undeclared table on a store at the current migration", async () => {
  const location = freshLocation();
  const fixture = reviewEvents();
  const result = await runOn(
    location,
    Effect.gen(function* () {
      yield* Log.append(fixture.all);
      yield* Log.append([
        {
          id: mintUlid(),
          kind: "review.origin-recorded@1",
          idempotencyKey: `origin:${fixture.cycleId}`,
          actor,
          occurredAt: "2026-10-19T10:00:00.000Z",
          attribution: {
            cycleId: fixture.cycleId,
            range: {
              baseRef: "main",
              baseOid: "b".repeat(40),
              headOid,
            },
          },
          payload: {
            identity: "d".repeat(64),
            origin: {
              kind: "channel",
              host: "local",
              channel: "stats",
              chat: 1,
              lane: "fix",
              items: [],
            },
          },
        },
      ]);
      const blobs = yield* Blobs.BlobStore;
      const bytes = new TextEncoder().encode("3 pass\n0 fail\n");
      const stored = yield* blobs.put({
        bytes,
        mediaType: "text/plain; charset=utf-8",
        retention: "raw-capture",
      });
      yield* Log.append([
        {
          id: mintUlid(),
          kind: "proof.recorded@1",
          idempotencyKey: `proof:${mintUlid()}`,
          actor,
          occurredAt: "2026-10-19T10:00:00.000Z",
          attribution: {
            range: {
              baseRef: "main",
              baseOid: "b".repeat(40),
              headOid: "c".repeat(40),
            },
            sessionId: "session-1",
          },
          refs: [{ ref: `blob:${stored.blob.hash}`, role: "artefact" }],
          payload: {
            kind: "test-run",
            revision: "c".repeat(40),
            claim: "The revoke test passes.",
            requirement: { text: "A revoked link stops working" },
            artefact: {
              mediaType: "text/plain; charset=utf-8",
              bytes: bytes.byteLength,
            },
            worktree: {
              head: "c".repeat(40),
              scope: "tracked-tree",
              dirty: false,
            },
          },
        },
      ]);
      // A first answer and its correction: two feedback rows for two events.
      for (const judged of ["unsure", "valid"] as const)
        yield* HumanCommands.recordFeedback({
          person: { email: "owner@example.com" },
          answer: {
            on: "finding",
            target: fixture.comments.defect.id,
            harnessCallVisible: true,
            judged,
          },
        });
      return yield* Admin.stats(location);
    }).pipe(Effect.provide(Blobs.layer(location))),
  );
  const rows = (table: string) =>
    result.tables.find((t) => t.table === table)?.rows;

  expect(rows("projection_proofs")).toBe(1);
  expect(rows("projection_feedback")).toBe(2);
  expect(rows("projection_review_origins")).toBe(1);
  expect(result.stateCopies).toEqual([]);
  expect(result.undeclaredTables).toEqual([]);
});

// Why: a store may hold events in versions this build does not decode, with the rows an earlier
// build projected from them. Reading feedback must leave them out rather than call the store
// corrupt, and their rows are not state copies.
test("rows of undecoded event versions neither break the feedback read nor count as state copies", async () => {
  const location = freshLocation();
  const fixture = reviewEvents();
  const owner = { email: "owner@example.com" };
  const ownerId = Identity.humanFingerprint(owner.email);
  const result = await runOn(
    location,
    Effect.gen(function* () {
      yield* Log.append(fixture.all);
      yield* HumanCommands.recordFeedback({
        person: owner,
        answer: {
          on: "finding",
          target: fixture.comments.defect.id,
          harnessCallVisible: true,
          judged: "valid",
        },
      });
      const sql = yield* SqlClient;
      const stored = (kind: string) =>
        Effect.gen(function* () {
          const id = mintUlid();
          const at = "2026-10-19T10:00:00.000Z";
          yield* sql`INSERT INTO events ${sql.insert({
            id,
            kind,
            idempotency_key: `undecoded:${id}`,
            fingerprint: "0".repeat(64),
            actor_id: ownerId,
            occurred_at: at,
            recorded_at: at,
            envelope: canonicalJson({ id, kind }),
          })}`;
          return id;
        });
      const cycle_id = fixture.cycleId;
      const unit_id = fixture.units[0]!;
      yield* sql`INSERT INTO projection_feedback ${sql.insert({
        event_id: yield* stored("feedback.recorded@1"),
        cycle_id,
        actor_id: ownerId,
        target_kind: "finding",
        target_event_id: fixture.comments.plain.id,
        harness_call_visible: 1,
      })}`;
      yield* sql`INSERT INTO projection_comments ${sql.insert({
        event_id: yield* stored("comment.recorded@1"),
        cycle_id,
        actor_id: ownerId,
        unit_count: 1,
      })}`;
      yield* sql`INSERT INTO projection_context_references ${sql.insert({
        event_id: yield* stored("context.referenced@1"),
        cycle_id,
        marker_kind: "doc",
        source_kind: "doc",
        unit_count: 1,
      })}`;
      yield* sql`INSERT INTO projection_dispositions ${sql.insert({
        event_id: yield* stored("disposition.recorded@1"),
        unit_id,
        cycle_id,
        actor_id: ownerId,
        verdict: "approve",
        reviewed_head_oid: headOid,
      })}`;
      return {
        answers: yield* Feedback.answers({ actorId: ownerId }),
        sheet: yield* Feedback.sheetAnswers({
          actorId: ownerId,
          readAt: "2026-10-19T11:00:00.000Z",
        }),
        stats: yield* Admin.stats(location),
      };
    }).pipe(Effect.provide(Blobs.layer(location))),
  );
  expect(result.answers.map((answer) => answer.target)).toEqual([
    fixture.comments.defect.id,
  ]);
  expect(result.sheet.findings).toBe(1);
  expect(result.stats.stateCopies).toEqual([]);
});
