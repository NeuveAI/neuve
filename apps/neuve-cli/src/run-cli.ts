import { constants } from "node:os";
import { repositoryOwner } from "../../../packages/harness/src/budget/owner.ts";
import {
  acquirePool,
  poolsHeld,
} from "../../../packages/harness/src/budget/pool.ts";
import {
  Pool,
  type Grant,
} from "../../../packages/harness/src/budget/scheduler.ts";

const HELP = "Usage: neuve run --pool <lane|agent> -- <command> [args...]";
const RELAYED_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export async function runPoolCli(args: readonly string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    await Bun.write(Bun.stdout, `${HELP}\n`);
    return 0;
  }
  const [flag, name, separator, ...command] = args;
  const parsed = Pool.safeParse(name);
  if (flag !== "--pool" || !parsed.success || separator !== "--" || !command[0])
    throw new Error(HELP);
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
      onWaiting: (message) => {
        console.error(message);
      },
    });
    if (interrupted) return 128 + constants.signals[interrupted];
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
    if (interrupted) return 128 + constants.signals[interrupted];
    throw error;
  } finally {
    try {
      await grant?.release();
    } finally {
      for (const { signal, handle } of handlers) process.off(signal, handle);
    }
  }
}
