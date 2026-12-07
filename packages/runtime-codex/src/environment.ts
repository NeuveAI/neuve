/**
 * Codex's remote environments: the one place Neuve names this part of Codex's experimental
 * app-server surface, which the generated stable types leave out. An agent that works in an isolate
 * has its commands and file edits run by Codex's execution server there, added to each app server
 * Codex starts; every thread and turn then names it, since Codex also keeps this machine as an
 * environment, for the servers that run here.
 */
import type { Effect } from "effect";
import type { SessionPolicy } from "@neuve/runtime";
import type { CodexConnection } from "./client.ts";
import type { CodexFailure } from "./errors.ts";

/** The environment id Neuve gives an isolate's execution server. */
const ISOLATE = "isolate";

type Executor = NonNullable<SessionPolicy["executor"]>;

/** The selection a thread or turn carries, so its work runs only in the isolate's `folder`. */
export const isolateEnvironment = (folder: string) => ({
  environments: [{ environmentId: ISOLATE, cwd: folder }],
});

/** Adds the isolate's execution server to the app server on `connection`. */
export const addIsolate = (
  connection: CodexConnection,
  executor: Executor,
): Effect.Effect<unknown, CodexFailure> =>
  (
    connection.request as unknown as (
      method: string,
      params: unknown,
    ) => Effect.Effect<unknown, CodexFailure>
  )("environment/add", {
    environmentId: ISOLATE,
    execServerUrl: executor.url,
    authBearerToken: executor.token,
  });
