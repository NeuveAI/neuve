import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  budgetDirectory,
  hostBudget,
} from "../../../packages/harness/src/budget/local.ts";
import { Pool } from "../../../packages/harness/src/budget/scheduler.ts";

const IDLE_GRACE_MS = 1_000;

export async function runEngineCli(): Promise<number> {
  const directory = budgetDirectory();
  const log = join(directory, "engine.log");
  const host = await hostBudget({
    directory,
    idleGraceMs: IDLE_GRACE_MS,
    emit: (numbers) => {
      for (const pool of Pool.options) {
        const cap = numbers[`${pool}Cap`];
        if (cap === undefined) continue;
        const held = numbers[`${pool}Held`];
        const waiting = numbers[`${pool}Waiting`];
        try {
          appendFileSync(
            log,
            `${JSON.stringify({ at: Date.now(), pool, held, waiting, cap })}\n`,
            { mode: 0o600 },
          );
        } catch (error) {
          console.error(error);
        }
      }
    },
  });
  if (host) {
    process.send?.("ready");
    await host.closed;
  }
  return 0;
}
