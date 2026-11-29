// Why: a review stopped by an upgrade may hold a stored `neuve.leads` task. pi never schedules a
// task nothing defines, and the review that owns it would wait for it until its cut-off.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTask,
  Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { retiredLeadsTask } from "../src/pi/stages/retired-leads-task.ts";

const directory = mkdtempSync(join(tmpdir(), "retired-leads-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const older = defineTask<{ manifest: string }, { phase: "run" }, null>({
  name: "neuve.leads",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: { run: async () => {} },
  abort: async () => {},
});

const open = async (task: typeof older | typeof retiredLeadsTask) => {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "test.leads", tasks: [task] }));
  return Harness.open(
    await openNodeSqliteStorage(join(directory, "pi.sqlite")),
    { models: createModels(), registry },
    context,
  );
};

test("a stored leads task of an older build ends at once", async () => {
  // Stored and never run, as a stopped worker leaves it.
  const before = await open(older);
  const root = await before.root(context);
  const id = await before.commit(
    (tx) =>
      tx.createTask(
        older,
        { manifest: "manifest-key" },
        { ownership: { kind: "conversation" }, conversationId: root.id },
      ),
    context,
  );
  await before.close(context);

  const after = await open(retiredLeadsTask);
  after.resume();
  const ended = await after.waitForTask(id, context);
  expect(ended.state.status).toBe("terminal");
  expect(
    ended.state.status === "terminal" ? ended.state.outcome.status : undefined,
  ).toBe("completed");
  await after.close(context);
}, 30_000);
