import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  hostBudget,
  localBudget,
} from "../../../packages/harness/src/budget/local.ts";
import { frozenHost } from "../../../packages/harness/tests/fixtures/budget-host-v1.ts";

const cli = resolve(import.meta.dir, "../src/cli.ts");

// Pool jobs and Records jobs share the CLI list even though their lifetimes differ.
test("jobs lists Records and live grants together and reads older or absent engines without starting one", async () => {
  const root = mkdtempSync(join(tmpdir(), "jobs-cli-"));
  const directory = join(root, "b");
  const env = { ...process.env, NEUVE_BUDGET_DIRECTORY: directory };
  const jobs = async (...args: string[]) => {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", cli, "jobs", ...args],
      { cwd: root, env, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expect(code, stderr).toBe(0);
    return { stdout, stderr };
  };
  try {
    expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
    await jobs("enqueue", "worker.probe", "--no-start");
    const records = JSON.parse((await jobs("--json")).stdout);
    expect(records).toMatchObject([{ kind: "worker.probe", state: "waiting" }]);
    expect(existsSync(directory)).toBe(false);
    const host = await hostBudget({ directory, threads: 1 });
    if (!host) throw new Error("Jobs test did not elect a host");
    const job = {
      pid: process.pid,
      command: "bun run check",
      cwd: root,
      since: 1000,
    };
    try {
      const grant = await localBudget(directory).admit({
        owner: "jobs-cli-test",
        priority: { class: "interactive", position: "new", stage: 0 },
        resource: { kind: "pool", pool: "agent", job },
      });
      try {
        expect(JSON.parse((await jobs("--json")).stdout)).toEqual([
          ...records,
          { ...job, pool: "agent", state: "held" },
        ]);
        expect((await jobs()).stdout.split("\n")).toContain(
          `${process.pid}  agent pool  held  1970-01-01T00:00:01.000Z  "bun run check"  ${JSON.stringify(root)}`,
        );
      } finally {
        await grant.release();
      }
    } finally {
      await host.close();
    }
    const old = await frozenHost(directory, "strict");
    try {
      const { stdout, stderr } = await jobs("--json");
      expect(JSON.parse(stdout)).toEqual(records);
      expect(stderr).toContain(
        "The running engine is older and can't list its jobs.",
      );
      expect(old.exchanges).toEqual(["jobs"]);
    } finally {
      await old.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
