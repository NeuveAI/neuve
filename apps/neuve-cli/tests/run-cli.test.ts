import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { localBudget } from "../../../packages/harness/src/budget/local.ts";

const cli = resolve(import.meta.dir, "../src/cli.ts");
const scratch = () => mkdtempSync(join(tmpdir(), "run-pool-"));
const run = (directory: string, script: string, ...args: string[]) =>
  Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      cli,
      "run",
      "--pool",
      "agent",
      "--",
      process.execPath,
      "-e",
      script,
      ...args,
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        NEUVE_BUDGET_DIRECTORY: directory,
        NEUVE_AGENT_POOL: "1",
        NEUVE_POOLS_HELD: "",
      },
      stdout: "pipe",
      stderr: "inherit",
    },
  );

async function waitFor(condition: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 5_000;
  while (!(await condition())) {
    if (performance.now() >= deadline)
      throw new Error("Timed out waiting for the pool");
    await Bun.sleep(20);
  }
}

async function cleanup(
  directory: string,
  ...children: ReturnType<typeof run>[]
) {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  }
  await Promise.all(children.map((child) => child.exited));
  await waitFor(() => !existsSync(join(directory, "budget.sock")));
  rmSync(directory, { recursive: true, force: true });
}

test("run gives the child a pool marker and live descriptor and returns its exact exit code", async () => {
  const directory = scratch();
  const child = run(
    directory,
    `
    import { fstatSync } from "node:fs";
    console.log(JSON.stringify({ cwd: process.cwd(), pool: process.env.NEUVE_POOLS_HELD,
      socket: fstatSync(3).isSocket(), arg: process.argv.at(-1) }));
    process.exit(27);
  `,
    "two words",
  );
  try {
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(27);
    expect(JSON.parse(output)).toEqual({
      cwd: directory,
      pool: "agent",
      socket: true,
      arg: "two words",
    });
  } finally {
    await cleanup(directory, child);
  }
}, 10_000);

test("a second run waits at cap one and SIGTERM reaches the first child before its grant is released", async () => {
  const directory = scratch();
  const first = run(
    directory,
    `
    process.on("SIGTERM", () => { console.log("received SIGTERM"); process.exit(29); });
    console.log("ready");
    setInterval(() => {}, 1000);
  `,
  );
  const stream = first.stdout.getReader();
  const read = async () =>
    new TextDecoder().decode((await stream.read()).value);
  let second: ReturnType<typeof run> | undefined;
  try {
    expect(await read()).toBe("ready\n");
    second = run(directory, `console.log("second ran")`);
    const budget = localBudget(directory);
    await waitFor(async () => (await budget.observe()).agentWaiting === 1);
    expect(await budget.observe()).toMatchObject({
      agentHeld: 1,
      agentWaiting: 1,
    });
    first.kill("SIGTERM");
    expect(await read()).toBe("received SIGTERM\n");
    expect(await first.exited).toBe(29);
    expect(await new Response(second.stdout).text()).toBe("second ran\n");
    expect(await second.exited).toBe(0);
  } finally {
    stream.releaseLock();
    await cleanup(directory, first, ...(second ? [second] : []));
  }
}, 10_000);

test("run reports 128 plus the signal when its child terminates by signal", async () => {
  const directory = scratch();
  const child = run(directory, `process.kill(process.pid, "SIGHUP")`);
  try {
    expect(await child.exited).toBe(129);
  } finally {
    await cleanup(directory, child);
  }
}, 10_000);

test("jobs names the surviving child after its run wrapper is killed outright", async () => {
  const directory = scratch();
  expect(Bun.spawnSync(["git", "init", "-q", directory]).exitCode).toBe(0);
  const wrapper = run(
    directory,
    `
    console.log(process.pid);
    setTimeout(() => process.exit(0), 8000);
  `,
  );
  const jobs = async () => {
    const list = Bun.spawn(
      [process.execPath, "--no-env-file", cli, "jobs", "--json"],
      {
        cwd: directory,
        env: { ...process.env, NEUVE_BUDGET_DIRECTORY: directory },
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const [output] = await Promise.all([
      new Response(list.stdout).text(),
      list.exited,
    ]);
    return JSON.parse(output);
  };
  const stream = wrapper.stdout.getReader();
  let childPid: number | undefined;
  try {
    const reported = Number(
      new TextDecoder().decode((await stream.read()).value),
    );
    if (!Number.isSafeInteger(reported) || reported < 2)
      throw new Error("The child did not report its process ID");
    childPid = reported;
    wrapper.kill("SIGKILL");
    await wrapper.exited;
    const budget = localBudget(directory);
    expect(await jobs()).toMatchObject([
      { pid: childPid, pool: "agent", state: "held" },
    ]);
    process.kill(childPid, "SIGTERM");
    childPid = undefined;
    await waitFor(async () => (await budget.observe()).agentHeld === 0);
    expect(await jobs()).toEqual([]);
  } finally {
    if (childPid !== undefined) {
      try {
        process.kill(childPid, "SIGTERM");
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ESRCH"
        ))
          throw error;
      }
    }
    stream.releaseLock();
    await cleanup(directory, wrapper);
  }
}, 10_000);
