// Why: mixed builds on one machine. A newer client must be admitted by every older host, an older client by the new one, and a refusal from a host that knows readings must stand.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { clientBudget, hostBudget, localBudget } from "../src/budget/local.ts";
import type { Request } from "../src/budget/scheduler.ts";
import { reviewPriority } from "../src/pi/priority.ts";
import { FrozenRequest, frozenHost } from "./fixtures/budget-host-v1.ts";

const account = "a".repeat(64);
const reading: Request = {
  owner: "run-1",
  priority: reviewPriority("lane-review", false, 7),
  resource: { kind: "provider", account },
};
const stripped = FrozenRequest.parse({
  owner: "run-1",
  priority: { class: "interactive", position: "new", stage: 50 },
  resource: { kind: "provider", account },
});
const scratch = () => mkdtempSync(join(tmpdir(), "budget-generations-"));
const lane: Request = {
  owner: "build",
  priority: { class: "interactive", position: "new", stage: 0 },
  resource: {
    kind: "pool",
    pool: "lane",
    job: { pid: 101, command: "bun workspace lane", cwd: "/lane", since: 0 },
  },
};
const cli = resolve(import.meta.dir, "../../../apps/neuve-cli/src/cli.ts");

async function untilObserved(ready: () => boolean) {
  const deadline = performance.now() + 5_000;
  while (!ready()) {
    if (performance.now() >= deadline)
      throw new Error("Budget state did not arrive");
    await Bun.sleep(20);
  }
}

const poolLine = z.object({
  at: z.number(),
  pool: z.literal("lane"),
  held: z.number(),
  waiting: z.number(),
  cap: z.number(),
});
const engineLog = (directory: string) => {
  const log = join(directory, "engine.log");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => poolLine.parse(JSON.parse(line)));
};

test("an older strict host admits a reading after asking its capacity, without the reading key", async () => {
  const directory = scratch();
  const host = await frozenHost(directory, "strict");
  try {
    const grant = await localBudget(directory).admit(reading);
    await grant.release();
    expect(host.exchanges).toEqual(["admit", "capacity", "admit"]);
    expect(host.admitted).toEqual([stripped]);
  } finally {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a compatible-read host admits a reading in one exchange", async () => {
  const directory = scratch();
  const host = await frozenHost(directory, "compatible");
  try {
    const grant = await localBudget(directory).admit(reading);
    await grant.release();
    expect(host.exchanges).toEqual(["admit"]);
    expect(host.admitted).toEqual([stripped]);
  } finally {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

// A resent reading would get in as a turn and pass every waiting reading, just when the queue is full.
test("a host that knows readings and refuses one is asked its capacity, and the refusal stands", async () => {
  const directory = scratch();
  const host = await frozenHost(directory, "refusing");
  try {
    await expect(localBudget(directory).admit(reading)).rejects.toThrow(
      "Machine budget refused request",
    );
    expect(host.exchanges).toEqual(["admit", "capacity"]);
    expect(host.admitted).toEqual([]);
  } finally {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a refused request without a reading is not sent again", async () => {
  const directory = scratch();
  const host = await frozenHost(directory, "refusing");
  try {
    await expect(
      localBudget(directory).admit({
        ...reading,
        priority: reviewPriority("find", true),
      }),
    ).rejects.toThrow("Machine budget refused request");
    expect(host.exchanges).toEqual(["admit"]);
  } finally {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an older client's admit, without a reading key, is admitted by the new host", async () => {
  const directory = scratch();
  const host = await hostBudget({ directory, threads: 2, fixed: 4 });
  if (!host) throw new Error("scratch budget host was already claimed");
  const socket = createConnection(join(directory, "budget.sock"));
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("data", (bytes) => resolve(bytes.toString()));
      socket.once("connect", () =>
        socket.write(
          `${JSON.stringify({ version: 1, kind: "admit", request: FrozenRequest.parse(stripped) })}\n`,
        ),
      );
    });
    expect(JSON.parse(reply)).toMatchObject({ kind: "grant", permits: 1 });
    expect((await host.scheduler.observe()).providerHeld).toBe(1);
    expect((await host.scheduler.capacity()).readings).toBe(1);
  } finally {
    socket.destroy();
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pool work reports an older host once and waits until a current host can enforce its cap", async () => {
  const directory = scratch();
  const old = await frozenHost(directory, "strict");
  const abort = new AbortController();
  const reported = Promise.withResolvers<string>();
  const reports: string[] = [];
  const budget = await clientBudget(directory);
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]);
  const pending = budget.admit(lane, signal, (message) => {
    reports.push(message);
    reported.resolve(message);
  });
  void pending.catch(reported.reject);
  let current: Awaited<ReturnType<typeof hostBudget>>;
  let oldClosed = false;
  try {
    expect(await reported.promise).toBe(
      "Waiting for a current runtime engine.",
    );
    expect(old.exchanges).toEqual(["capacity"]);
    expect(old.admitted).toEqual([]);
    await old.close();
    oldClosed = true;
    current = await hostBudget({ directory });
    if (!current) throw new Error("Current host lost its election");
    const grant = await pending;
    expect(grant.permits).toBe(0);
    expect((await localBudget(directory).observe()).laneHeld).toBe(1);
    await grant.release();
    expect(reports).toEqual(["Waiting for a current runtime engine."]);
  } finally {
    abort.abort();
    await pending.catch(() => {});
    await current?.close();
    if (!oldClosed) await old.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a current engine's pool refusal stands so the client cannot bypass it", async () => {
  const directory = scratch();
  const host = await hostBudget({ directory });
  if (!host) throw new Error("Current host lost its election");
  try {
    const budget = await clientBudget(directory);
    const messages: string[] = [];
    await expect(
      budget.admit(
        {
          ...lane,
          priority: { ...lane.priority, class: "preparation" },
        },
        AbortSignal.timeout(2_000),
        (message) => messages.push(message),
      ),
    ).rejects.toThrow("Machine budget refused request");
    expect(messages).toEqual([]);
    expect(await host.scheduler.observe()).toMatchObject({
      laneWaiting: 0,
      laneHeld: 0,
    });
  } finally {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unavailable pool work reports engine startup failure instead of taking the floor", async () => {
  const directory = scratch();
  const saved = process.env.NEUVE_LANE_POOL;
  process.env.NEUVE_LANE_POOL = "0";
  const budget = await clientBudget(directory);
  try {
    await expect(
      budget.admit(lane, AbortSignal.timeout(8_000)),
    ).rejects.toThrow("The runtime engine exited with code 2");
    expect(existsSync(join(directory, "budget.sock"))).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.NEUVE_LANE_POOL;
    else process.env.NEUVE_LANE_POOL = saved;
    rmSync(directory, { recursive: true, force: true });
  }
}, 10_000);

test("concurrent cold askers share one cap and the engine exits after the last holder dies", async () => {
  const directory = scratch();
  const path = join(directory, "budget.sock");
  const saved = process.env.NEUVE_LANE_POOL;
  process.env.NEUVE_LANE_POOL = "1";
  const env = { ...process.env, NEUVE_BUDGET_DIRECTORY: directory };
  const abort = new AbortController();
  const budget = await clientBudget(directory);
  const release = Promise.withResolvers<void>();
  const grants = Array.from({ length: 3 }, async () => {
    const grant = await budget.admit(lane, abort.signal);
    await release.promise;
    await grant.release();
  });
  for (const grant of grants) void grant.catch(() => {});
  let holder: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await untilObserved(() =>
      engineLog(directory).some((row) => row.held === 1 && row.waiting === 2),
    );
    const contender = Bun.spawn(
      [process.execPath, "--no-env-file", cli, "engine"],
      { env, stderr: "inherit" },
    );
    expect(await contender.exited).toBe(0);
    const local = localBudget(directory);
    expect(await local.capacity()).toMatchObject({ pools: 1, laneCap: 1 });
    expect(await local.observe()).toMatchObject({
      laneHeld: 1,
      laneWaiting: 2,
    });

    release.resolve();
    await Promise.all(grants);
    const module = resolve(import.meta.dir, "../src/budget/local.ts");
    holder = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
      import { clientBudget } from ${JSON.stringify(module)};
      const budget = await clientBudget();
      await budget.admit(${JSON.stringify(lane)});
      process.stdout.write("held\\n");
      setInterval(() => {}, 1000);
    `,
      ],
      { env, stdout: "pipe", stderr: "inherit" },
    );
    if (!(holder.stdout instanceof ReadableStream))
      throw new Error("Missing holder output");
    const reader = holder.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(
        "held\n",
      );
    } finally {
      reader.releaseLock();
    }
    const successor = budget.admit(lane, abort.signal);
    void successor.catch(() => {});
    await untilObserved(() => engineLog(directory).at(-1)?.waiting === 1);
    holder.kill("SIGKILL");
    await holder.exited;
    const grant = await successor;
    expect(grant.permits).toBe(0);
    await grant.release();
    await untilObserved(() => !existsSync(path));
    const rows = engineLog(directory);
    expect(rows.every((row) => row.cap === 1 && row.held <= 1)).toBe(true);
    expect(rows.at(-1)).toMatchObject({ held: 0, waiting: 0 });
  } finally {
    abort.abort();
    release.resolve();
    if (holder?.exitCode === null && holder.signalCode === null)
      holder.kill("SIGKILL");
    await holder?.exited;
    await Promise.allSettled(grants);
    if (saved === undefined) delete process.env.NEUVE_LANE_POOL;
    else process.env.NEUVE_LANE_POOL = saved;
    if (existsSync(path)) await untilObserved(() => !existsSync(path));
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);
