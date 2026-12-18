import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  hostBudget,
  localBudget,
} from "../../../packages/harness/src/budget/local.ts";
import { frozenHost } from "../../../packages/harness/tests/fixtures/budget-host-v1.ts";
import { markSetUp } from "./fixtures/set-up.ts";

const cli = resolve(import.meta.dir, "../src/cli.ts");

// A channel can hold a grant after setup and before the first query creates Records.
test("jobs lists live grants with or without Records and reads older or absent engines without starting one", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jobs-cli-")));
  const directory = join(root, "b");
  const env = {
    ...process.env,
    GIT_CEILING_DIRECTORIES: dirname(root),
    NEUVE_BUDGET_DIRECTORY: directory,
  };
  const runJobs = async (...args: string[]) => {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", cli, "jobs", ...args],
      { cwd: root, env, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };
  const jobs = async (...args: string[]) => {
    const result = await runJobs(...args);
    expect(result.code, result.stderr).toBe(0);
    return result;
  };
  try {
    const outside = await runJobs("--json");
    expect({
      code: outside.code,
      stdout: outside.stdout,
      failure: JSON.parse(outside.stderr),
    }).toEqual({
      code: 1,
      stdout: "",
      failure: {
        status: "error",
        class: "refused",
        reason: "not_a_repository",
        message: "--repo must name a folder inside a Git repository.",
      },
    });
    expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
    await jobs("enqueue", "worker.probe", "--no-start");
    const records = JSON.parse((await jobs("--json")).stdout);
    expect(records).toMatchObject([{ kind: "worker.probe", state: "waiting" }]);
    expect(existsSync(directory)).toBe(false);
    const plain = join(root, "plain");
    expect(Bun.spawnSync(["git", "init", "-q", plain]).exitCode).toBe(0);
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
        const { stdout, stderr, code } = await runJobs(
          "--json",
          "--repo",
          plain,
        );
        expect(code).toBe(1);
        expect(JSON.parse(stderr)).toEqual({
          status: "error",
          class: "refused",
          reason: "setup_required",
          message: `Neuve isn't set up in ${plain}.`,
          next: [
            {
              command: expect.any(String),
              argv: ["neuve", "setup", "--repo", plain],
              when: "To set up the repository",
            },
          ],
        });
        expect(JSON.parse(stdout)).toEqual([
          { ...job, pool: "agent", state: "held" },
        ]);
        await markSetUp(plain);
        const fresh = await jobs("--json", "--repo", plain);
        expect(fresh.stdout).toBe(stdout);
        expect(fresh.stderr).toBe("");
      } finally {
        await grant.release();
      }
    } finally {
      await host.close();
    }
    expect((await jobs("--repo", plain)).stdout.trim()).toBe("No jobs.");
    const old = await frozenHost(directory, "strict");
    try {
      const { stdout, stderr } = await jobs("--json");
      expect(JSON.parse(stdout)).toEqual(records);
      expect(stderr).toContain(
        "The running engine is older and can't list its jobs.",
      );
      const fresh = await jobs("--json", "--repo", plain);
      expect(JSON.parse(fresh.stdout)).toEqual([]);
      expect(fresh.stderr).toBe(stderr);
      expect(old.exchanges).toEqual(["jobs", "jobs"]);
      expect(existsSync(join(plain, ".git/neuve/records.sqlite"))).toBe(false);
    } finally {
      await old.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
