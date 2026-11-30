import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  hostBudget,
  localBudget,
} from "../../../packages/harness/src/budget/local.ts";
import {
  poolAdmission,
  poolsHeld,
} from "../../../packages/harness/src/budget/pool.ts";

test("pool nesting prevents a second lane from deadlocking and lets agents use their parent's grant", () => {
  expect(() => poolAdmission("lane", "agent,lane")).toThrow(
    "A lane build can't start inside a lane build.",
  );
  expect(poolAdmission("agent", "lane")).toBe("inherit");
  expect(poolAdmission("agent", "agent")).toBe("inherit");
  expect(poolAdmission("lane", "agent")).toBe("ask");
  expect(poolAdmission("agent", undefined)).toBe("ask");
  expect(poolsHeld("lane", "agent")).toBe("agent,lane");
  expect(poolsHeld("agent", "agent,lane")).toBe("agent,lane");
});

test("the keeper reports a queued lane before cloning and withdraws its wait when stopped", async () => {
  const root = mkdtempSync(join(tmpdir(), "keeper-"));
  const scratch = mkdtempSync(join(root, "workspace-"));
  const directory = join(root, "b");
  const saved = process.env.NEUVE_LANE_POOL;
  process.env.NEUVE_LANE_POOL = "1";
  const host = await hostBudget({ directory });
  if (!host) throw new Error("Keeper test did not elect a host");
  const budget = localBudget(directory);
  const grant = await budget.admit({
    owner: "existing-build",
    priority: { class: "interactive", position: "new", stage: 0 },
    resource: {
      kind: "pool",
      pool: "lane",
      job: { pid: process.pid, command: "existing build", cwd: root, since: 0 },
    },
  });
  const reported = Promise.withResolvers<string>();
  const workspace = resolve(import.meta.dir, "../src/workspace-lane.ts");
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
      import { writeFileSync } from "node:fs";
      import { keep } from ${JSON.stringify(workspace)};
      const scratch = ${JSON.stringify(scratch)};
      writeFileSync(scratch + "/.neuve-lane-workspace.json", JSON.stringify({
        version: 1, scratch, lane: ${JSON.stringify(root)}, ready: false,
        keeper: { pid: process.pid, start: "test", host: ${JSON.stringify(hostname())} },
      }), { mode: 0o600 });
      await keep(${JSON.stringify(root)}, scratch, "unused");
      process.disconnect?.();
    `,
    ],
    {
      env: {
        ...process.env,
        NEUVE_BUDGET_DIRECTORY: directory,
        NEUVE_POOLS_HELD: "agent",
      },
      stdout: "inherit",
      stderr: "inherit",
      ipc(value: unknown) {
        if (typeof value !== "object" || !value) return;
        if ("waiting" in value && typeof value.waiting === "string")
          reported.resolve(value.waiting);
        if ("failure" in value)
          reported.reject(new Error(String(value.failure)));
      },
    },
  );
  const deadline = setTimeout(
    () => reported.reject(new Error("The keeper did not report waiting")),
    5_000,
  );
  try {
    expect(await reported.promise).toBe("Waiting for a lane build grant.");
    expect(await budget.observe()).toMatchObject({
      laneHeld: 1,
      laneWaiting: 1,
    });
    expect(existsSync(join(scratch, "project"))).toBe(false);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect(await budget.observe()).toMatchObject({
      laneHeld: 1,
      laneWaiting: 0,
    });
    expect(existsSync(join(scratch, "project"))).toBe(false);
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await child.exited;
    await grant.release();
    await host.close();
    if (saved === undefined) delete process.env.NEUVE_LANE_POOL;
    else process.env.NEUVE_LANE_POOL = saved;
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);
