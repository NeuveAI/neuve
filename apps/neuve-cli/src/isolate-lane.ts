import { resolveRequester } from "@neuve/harness/request";
import type { StoreLocation } from "@neuve/records-core";
import { usageFailure } from "@neuve/runtime/failure";
import { Effect } from "effect";
import { GitOid, ProofWorktree } from "@neuve/records-schema";
import { z } from "zod";

const lane = z.strictObject({
  branch: z.string().min(1),
  headRef: z.string().regex(/^refs\/neuve\/agents\/[\w-]+$/),
  head: GitOid,
  scope: z.array(z.string()),
  reviews: z.array(z.int().nonnegative()).optional(),
  worktree: ProofWorktree.optional(),
});

/** Only the channel worker sets this for its CLI child. A worker the CLI wakes must not inherit it. */
const value = process.env.NEUVE_ISOLATE_LANE;
delete process.env.NEUVE_ISOLATE_LANE;
export const isolated = value !== undefined;
export const hostSetup =
  "Neuve isn't set up for this project. Ask the person to run neuve setup in the project on the workspace host.";
export const isolateLane = value ? lane.parse(JSON.parse(value)) : undefined;

/** A failed chat lookup must never attribute the request to the host's Git user. */
export const cliRequester = (location: StoreLocation, repository: string) =>
  Effect.gen(function* () {
    const caller = yield* resolveRequester(location, repository);
    if (isolated && caller._tag !== "Agent")
      return yield* Effect.fail(
        usageFailure("Records could not identify this chat."),
      );
    return caller;
  });
