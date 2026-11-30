import { hostBudget } from "../../../packages/harness/src/budget/local.ts";

const IDLE_GRACE_MS = 1_000;

export async function runEngineCli(): Promise<number> {
  const host = await hostBudget({ idleGraceMs: IDLE_GRACE_MS });
  if (host) {
    process.send?.("ready");
    await host.closed;
  }
  return 0;
}
