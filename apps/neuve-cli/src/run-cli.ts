import { constants } from "node:os";
import { CliFailure, parseCliArgs, usageFailure } from "@neuve/runtime/failure";
import {
  BudgetRefused,
  BudgetUnavailable,
  BudgetWaitTimedOut,
} from "../../../packages/harness/src/budget/local.ts";
import { repositoryOwner } from "../../../packages/harness/src/budget/owner.ts";
import {
  acquirePool,
  LanePoolAlreadyHeld,
  poolsHeld,
} from "../../../packages/harness/src/budget/pool.ts";
import {
  Pool,
  type Grant,
} from "../../../packages/harness/src/budget/scheduler.ts";

const HELP =
  "Usage: neuve run --pool <lane|agent> [--json] -- <command> [args...]";
const RELAYED_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export async function runPoolCli(args: readonly string[]): Promise<number> {
  const separator = args.indexOf("--");
  const { values } = parseCliArgs("neuve run", {
    args: args.slice(0, separator === -1 ? args.length : separator),
    options: {
      pool: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    await Bun.write(Bun.stdout, `${HELP}\n`);
    return 0;
  }
  const command = args.slice(separator + 1);
  if (separator === -1 || !command[0] || values.pool === "")
    throw usageFailure(HELP);
  if (values.pool === undefined)
    throw new CliFailure(
      "usage",
      "pool_required",
      "Choose a pool with --pool <lane|agent>.",
    );
  const parsed = Pool.safeParse(values.pool);
  if (!parsed.success)
    throw new CliFailure(
      "usage",
      "pool_not_found",
      "That pool does not exist. Choose lane or agent.",
    );
  const pool = parsed.data;

  const cwd = process.cwd();
  const git = Bun.which("git");
  const top =
    git &&
    Bun.spawnSync([git, "rev-parse", "--show-toplevel"], {
      cwd,
      stderr: "ignore",
    });
  const repository =
    top && top.success ? top.stdout.toString().replace(/\r?\n$/, "") : cwd;
  const held = process.env.NEUVE_POOLS_HELD;
  const abort = new AbortController();
  let grant: Grant | undefined;
  let child: Bun.Subprocess<"inherit", "inherit", "inherit"> | undefined;
  let interrupted: NodeJS.Signals | undefined;
  const handlers = RELAYED_SIGNALS.map((signal) => ({
    signal,
    handle: () => {
      if (!child) {
        interrupted ??= signal;
        abort.abort();
      } else if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    },
  }));
  for (const { signal, handle } of handlers) process.on(signal, handle);
  try {
    grant = await acquirePool({
      pool,
      owner: repositoryOwner(repository),
      command,
      cwd,
      held,
      signal: abort.signal,
      onWaiting(message) {
        if (!values.json) console.error(message);
      },
    });
    abort.signal.throwIfAborted();
    child = Bun.spawn(command, {
      stdio:
        grant?.descriptor === undefined
          ? ["inherit", "inherit", "inherit"]
          : ["inherit", "inherit", "inherit", grant.descriptor],
      env: { ...process.env, NEUVE_POOLS_HELD: poolsHeld(pool, held) },
    });
    grant?.setPid?.(child.pid);
    const code = await child.exited;
    const signal = child.signalCode;
    if (signal === null) return code;
    return (
      128 + (typeof signal === "number" ? signal : constants.signals[signal])
    );
  } catch (error) {
    if (interrupted)
      throw new CliFailure(
        "interrupted",
        "interrupted",
        `interrupted by ${interrupted}`,
      );
    if (error instanceof LanePoolAlreadyHeld)
      throw new CliFailure("refused", "lane_pool_already_held", error.message);
    if (error instanceof BudgetRefused)
      throw new CliFailure("refused", "pool_admission_refused", error.message);
    if (error instanceof BudgetUnavailable)
      throw new CliFailure("refused", "engine_unavailable", error.message);
    if (error instanceof BudgetWaitTimedOut)
      throw new CliFailure(
        "refused",
        "pool_wait_timeout",
        "Timed out connecting to the runtime engine.",
      );
    throw error;
  } finally {
    try {
      await grant?.release();
    } finally {
      for (const { signal, handle } of handlers) process.off(signal, handle);
    }
  }
}
