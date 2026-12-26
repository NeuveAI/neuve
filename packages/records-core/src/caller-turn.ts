import { Effect } from "effect";
import type { CallerResolution } from "./caller.ts";
import { ACE_CHANNEL_HARNESS, agentRegistration } from "./identity.ts";
import type { StoreLocation } from "./location.ts";
import { readSession, readSubagent } from "./sessions.ts";

export type LinkedCaller = Extract<CallerResolution, { _tag: "Linked" }>;

/** The turn recorded by hooks and the registration to append with an Ace chat's event. */
export const callerTurn = (location: StoreLocation, caller: LinkedCaller) =>
  Effect.gen(function* () {
    const { harness, sessionId, subagentId } = caller;
    const open =
      subagentId === undefined
        ? yield* readSession(location, harness, sessionId)
        : yield* readSubagent(location, harness, sessionId, subagentId);
    return {
      caller,
      turnKey: open?.turnKey,
      registration:
        harness === ACE_CHANNEL_HARNESS ? [agentRegistration(caller)] : [],
    };
  });
