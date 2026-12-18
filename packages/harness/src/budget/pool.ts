import { clientBudget } from "./local.ts";
import { repositoryOwner } from "./owner.ts";
import { POOL_JOB_TEXT_MAX, type Grant, type Pool } from "./scheduler.ts";

export class LanePoolAlreadyHeld extends Error {}

export function poolAdmission(pool: Pool, held: string | undefined) {
  const pools = held?.split(",") ?? [];
  if (pool === "lane" && pools.includes("lane"))
    throw new LanePoolAlreadyHeld(
      "A lane build can't start inside a lane build.",
    );
  return pool === "agent" && (pools.includes("lane") || pools.includes("agent"))
    ? "inherit"
    : "ask";
}

export async function acquirePool(input: {
  pool: Pool;
  owner: string;
  command: readonly string[];
  cwd: string;
  held: string | undefined;
  signal?: AbortSignal;
  onWaiting?: (message: string) => void;
  onQueued?: () => void;
}): Promise<Grant | undefined> {
  input.signal?.throwIfAborted();
  if (poolAdmission(input.pool, input.held) === "inherit") return undefined;
  const since = Date.now();
  const budget = await clientBudget();
  return budget.admit(
    {
      owner: input.owner,
      priority: { class: "interactive", position: "new", stage: 0 },
      resource: {
        kind: "pool",
        pool: input.pool,
        job: {
          pid: process.pid,
          command: input.command.join(" ").slice(0, POOL_JOB_TEXT_MAX),
          cwd: input.cwd.slice(0, POOL_JOB_TEXT_MAX),
          since,
        },
      },
    },
    input.signal,
    (reason) => {
      if (reason === "queued") input.onQueued?.();
      else input.onWaiting?.("Waiting for a current runtime engine.");
    },
  );
}

/** Native agents and their guests draw from the same pool and inherit an enclosing agent or lane. */
export function acquireAgent(input: {
  folder: string;
  command: string;
  signal: AbortSignal;
  onQueued?: () => void;
}) {
  return acquirePool({
    pool: "agent",
    owner: repositoryOwner(input.folder),
    command: [input.command],
    cwd: input.folder,
    held: process.env.NEUVE_POOLS_HELD,
    signal: input.signal,
    ...(input.onQueued && { onQueued: input.onQueued }),
  });
}

export function poolsHeld(pool: Pool, held: string | undefined) {
  return [...new Set([...(held ? held.split(",") : []), pool])].join(",");
}
