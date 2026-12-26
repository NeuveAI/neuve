import { preserveUnknown } from "@neuve/records-schema/preserve-unknown";
import { readData, sha256Hex } from "@neuve/records-core";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import {
  authDirectory,
  TOKEN_COMMAND_VARIABLE,
  type AuthOptions,
} from "../../openai-auth.ts";
import {
  requireDirectRoute,
  routeCredentialVariable,
  type AnyRouteConfig,
} from "../../route.ts";
import { retryAfterAt } from "@neuve/runtime/routing";
import { routeModel } from "./route-model.ts";

const Deadline = z.strictObject({
  version: z.literal(1),
  key: z.string().regex(/^[a-f0-9]{64}$/),
  until: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

/** HTTP admission for one configured route, shared by every model factory in its worker. */
export interface RouteAdmission {
  wait(signal?: AbortSignal): Promise<void>;
  observe(header: string | null, receivedAt: number, status?: number): void;
}

export interface RouteAdmissionInput {
  readonly path: string;
  readonly route: AnyRouteConfig;
  readonly auth?: AuthOptions | undefined;
  readonly baseUrl?: string | undefined;
  readonly onThrottle?: (observation: {
    retryAfter: boolean;
    throttled: boolean;
  }) => void;
}

const routeIdentity = (input: Omit<RouteAdmissionInput, "path">) => {
  const route = requireDirectRoute(input.route);
  if (route.provider === "compatible")
    return {
      provider: route.provider,
      baseUrl: route.endpoint.baseUrl,
      source: [route.endpoint.id, route.endpoint.auth],
    };
  const auth = input.auth ?? {};
  const command =
    auth.tokenCommand === null ||
    (auth.tokenCommand === undefined && auth.directory !== undefined)
      ? undefined
      : (auth.tokenCommand ?? process.env[TOKEN_COMMAND_VARIABLE]);
  const source =
    route.provider === "anthropic"
      ? ["variable", routeCredentialVariable(route)]
      : command
        ? ["command", command]
        : ["directory", auth.directory ?? authDirectory()];
  return {
    provider: route.provider,
    baseUrl: input.baseUrl ?? routeModel(route).baseUrl,
    source,
  };
};

/** Capacity shares credential-source identity across models; no credential value is read. */
export const providerAccountKey = (
  input: Omit<RouteAdmissionInput, "path">,
): string => {
  const { provider, baseUrl, source } = routeIdentity(input);
  return sha256Hex(JSON.stringify([provider, baseUrl, source]));
};

/** The worker owns this file under its channel lock. No token value enters its bytes. */
export const openRouteAdmission = (
  input: RouteAdmissionInput,
): RouteAdmission => {
  const { provider, baseUrl, source } = routeIdentity(input);
  // Persisted deadlines are model-specific even when capacity is shared.
  const key = sha256Hex(
    JSON.stringify([provider, input.route.model, baseUrl, source]),
  );
  const readStored = (): unknown => {
    try {
      return JSON.parse(readFileSync(input.path, "utf8"));
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        return undefined;
      throw cause;
    }
  };
  const initial = readStored();
  const saved =
    initial === undefined
      ? undefined
      : readData(Deadline, initial, { source: input.path });
  let until = saved?.key === key ? saved.until : 0;
  let failed = false;
  const requireHealthy = () => {
    if (failed)
      throw new Error(
        "Route admission persistence failed; restart only after repairing its state",
      );
  };
  return {
    async wait(signal) {
      for (;;) {
        requireHealthy();
        signal?.throwIfAborted();
        const remaining = until - Date.now();
        if (remaining <= 0) return;
        await setTimeout(Math.min(remaining, 2_147_483_647), undefined, {
          signal,
        });
      }
    },
    observe(header, receivedAt, status) {
      requireHealthy();
      const parsed = retryAfterAt(header, receivedAt);
      if (status === 429 || parsed !== undefined)
        input.onThrottle?.({
          throttled: status === 429,
          retryAfter: parsed !== undefined,
        });
      if (parsed === undefined) return;
      const deadline = Math.ceil(parsed);
      if (deadline <= until || deadline <= Date.now()) return;
      until = deadline;
      const temporary = `${input.path}.${randomUUID()}.partial`;
      try {
        const fd = openSync(temporary, "wx", 0o600);
        try {
          const next = { version: 1, key, until };
          const stored = readStored();
          writeFileSync(
            fd,
            JSON.stringify(
              stored === undefined
                ? next
                : preserveUnknown(Deadline, stored, next, {
                    source: input.path,
                  }),
            ),
          );
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(temporary, input.path);
        const directory = openSync(dirname(input.path), "r");
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      } catch (cause) {
        failed = true;
        throw new Error("Route admission deadline could not be persisted", {
          cause,
        });
      } finally {
        rmSync(temporary, { force: true });
      }
    },
  };
};
