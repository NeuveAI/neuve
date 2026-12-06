// Why: a commit the host takes from an isolate's door is recorded as `commit.recorded@2`. It must queue
// its preparation as a hook's `commit.recorded@1` does, and stay out of the commits and activity
// tables, which an older build counts by `commit.recorded@1` only. A rebuild must give the same rows.
import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Admin, Log } from "../src/index.ts";
import {
  actor,
  commitEvent,
  freshLocation,
  removeTemporaryDirectories,
  runExisting,
  runOn,
} from "./support.ts";

afterAll(removeTemporaryDirectories);

const doorCommit = (oid: string) => {
  const event = commitEvent(oid);
  return {
    ...event,
    kind: "commit.recorded@2",
    payload: { ...event.payload, link: "door" },
  };
};

const rows = Effect.gen(function* () {
  const sql = yield* SqlClient;
  return {
    commits:
      yield* sql`SELECT oid, actor_id, link FROM projection_commits ORDER BY oid`,
    jobs: yield* sql`SELECT kind, dedupe_key FROM jobs ORDER BY dedupe_key`,
    activity:
      yield* sql`SELECT commits FROM projection_actor_activity WHERE actor_id = ${actor}`,
  };
});

test("a door commit queues its preparation as a hook's commit does, and is left out of the shared tables", async () => {
  const location = freshLocation();
  const door = "1".repeat(40);
  const hook = "2".repeat(40);
  const before = await runOn(
    location,
    Effect.gen(function* () {
      yield* Log.append([doorCommit(door), commitEvent(hook)]);
      return yield* rows;
    }),
  );
  expect(before.commits).toEqual([
    { oid: hook, actorId: actor, link: "none" },
  ]);
  expect(before.jobs).toEqual([
    { kind: "commit.prepare", dedupeKey: `commit.prepare:${door}` },
    { kind: "commit.prepare", dedupeKey: `commit.prepare:${hook}` },
  ]);
  expect(before.activity).toEqual([{ commits: 1 }]);

  const rebuilt = await runExisting(location, Admin.rebuild);
  expect(rebuilt.afterCombined).toBe(rebuilt.beforeCombined);
  expect(await runExisting(location, rows)).toEqual(before);
});
