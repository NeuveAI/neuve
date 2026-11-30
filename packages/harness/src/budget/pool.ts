import { clientBudget } from "./local.ts";
import type { Grant, Pool } from "./scheduler.ts";

export function poolAdmission(pool: Pool, held: string | undefined) {
  const pools = held?.split(",") ?? [];
  if (pool === "lane" && pools.includes("lane"))
    throw new Error("A lane build can't start inside a lane build.");
  return pool === "agent" && (pools.includes("lane") || pools.includes("agent"))
    ? "inherit"
    : "ask";
}

export async function acquirePool(input: {
  pool: Pool;
  owner: string;
  held: string | undefined;
  signal?: AbortSignal;
  onWaiting?: (message: string) => void;
}): Promise<Grant | undefined> {
  input.signal?.throwIfAborted();
  if (poolAdmission(input.pool, input.held) === "inherit") return undefined;
  const budget = await clientBudget();
  return budget.admit(
    {
      owner: input.owner,
      priority: { class: "interactive", position: "new", stage: 0 },
      resource: { kind: "pool", pool: input.pool },
    },
    input.signal,
    input.onWaiting,
  );
}

export function poolsHeld(pool: Pool, held: string | undefined) {
  return [...new Set([...(held ? held.split(",") : []), pool])].join(",");
}
