import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  type Endpoint,
  type RouteRef,
  RoutingConfig,
  destinationRefusal,
  emptyRouting,
  endpointRef,
  isEndpoint,
  retryAfterAt,
  routingVersion,
  sameRoute,
} from "./routing.ts";
import {
  neuveFolder,
  missing,
  privateDirectory,
  privateParents,
  privatePath,
  readStoredJson,
  refuseCredentials,
  unlinkIfPresent,
  writeJson,
} from "./store/files.ts";
export { endpointTools } from "./endpoint-tools.ts";
export { endpointUsage } from "./endpoint-usage.ts";

// The isolated workspace's commands and host share its Records registry and keychain.
function isolatedSettings() {
  const registry = process.env.NEUVE_RECORDS_REGISTRY;
  const settings = process.env.ACE_CONFIG_HOME;
  return registry &&
    settings &&
    settings === join(dirname(registry), "neuve-host", "settings")
    ? settings
    : undefined;
}

const policyPath = (home: string) =>
  join(neuveFolder(home), "routing", "policy.json");
const managed = z.strictObject({
  version: z.literal(1),
  managed: z.string().refine(isAbsolute),
});
const stored = z.union([RoutingConfig, managed]);

function policy<S extends z.ZodType>(
  home: string,
  schema: S,
): z.output<S> | undefined {
  const path = policyPath(home);
  try {
    privateParents(home, dirname(path));
    privatePath(path, false);
    if (lstatSync(path).size > 1024 * 1024) throw new Error();
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    refuseCredentials(data, "routing");
    return schema.parse(data);
  } catch (error) {
    if (missing(error)) return undefined;
    throw new Error(
      "Cannot read the routing policy. Restore a valid private routing/policy.json before continuing.",
    );
  }
}

export function routingSettings(home = homedir()) {
  const main = policy(home, stored);
  if (main && "managed" in main) {
    try {
      const file = lstatSync(main.managed);
      if (
        !file.isFile() ||
        (file.mode & 0o022) !== 0 ||
        file.size > 1024 * 1024 ||
        (file.uid !== 0 && process.getuid && file.uid !== process.getuid())
      )
        throw new Error();
      const value: unknown = JSON.parse(readFileSync(main.managed, "utf8"));
      refuseCredentials(value, "routing");
      return { config: RoutingConfig.parse(value), managed: true };
    } catch {
      throw new Error(
        "The required managed routing policy is unavailable or invalid. Ask your administrator to restore it.",
      );
    }
  }
  const isolated = isolatedSettings();
  const config = isolated ? policy(isolated, RoutingConfig) : main;
  return { config: config ?? emptyRouting(), managed: false };
}

export const readRouting = (home = homedir()): RoutingConfig =>
  routingSettings(home).config;

/** Present only tested destinations granted by the operator. Dispatch rechecks the same policy. */
export function hostedModels({ config, managed } = routingSettings()) {
  const { allowedModels, defaultModel } = config.policy;
  if (
    !managed ||
    !defaultModel ||
    !allowedModels?.some((ref) => sameRoute(ref, defaultModel))
  ) {
    throw new Error(
      "Hosted work requires a managed routing policy with a permitted default model.",
    );
  }
  const models = allowedModels.map((ref) => {
    const endpoint = config.endpoints.find((e) =>
      sameRoute(endpointRef(e), ref),
    );
    if (!endpoint?.verified?.tools || !endpoint.verified.usage)
      throw new Error(
        "Hosted models must have a verified tool and usage response.",
      );
    enforceRoute(ref, config);
    return { ...ref, efforts: [] };
  });
  return { defaultModel, models };
}

/** Reading a hosted channel needs no model. An unavailable policy grants no destinations. */
export function hostedRouting(): RoutingConfig {
  try {
    const settings = routingSettings();
    const { models } = hostedModels(settings);
    const { config } = settings;
    return {
      ...config,
      endpoints: config.endpoints.filter((endpoint) =>
        models.some((ref) => sameRoute(ref, endpointRef(endpoint))),
      ),
    };
  } catch {
    const closed = emptyRouting();
    closed.policy.allowedModels = [];
    return closed;
  }
}

/** Reject an unpublishable change before it can modify a credential. */
export function checkedRouting(config: RoutingConfig) {
  refuseCredentials(config, "routing");
  const next = RoutingConfig.parse(config);
  if (Buffer.byteLength(JSON.stringify(next)) >= 1024 * 1024)
    throw new Error("The routing policy is too large.");
  return next;
}

export function writeRouting(config: RoutingConfig, home = homedir()) {
  if (routingSettings(home).managed)
    throw new Error("An administrator manages routing.");
  const root = isolatedSettings() ?? home;
  writeJson(root, policyPath(root), checkedRouting(config));
}

type Destination = Pick<Endpoint, "baseUrl" | "id">;
export function endpointKeyName(endpoint: Destination) {
  const digest = createHash("sha256")
    .update(JSON.stringify([endpoint.id, endpoint.baseUrl]))
    .digest("hex");
  return "NEUVE_ENDPOINT_" + digest.toUpperCase() + "_API_KEY";
}

export function endpointSecret(endpoint: Destination) {
  const service = isolatedSettings()
    ? process.env.ACE_KEYCHAIN_SERVICE
    : "neuve-routing";
  if (!service) throw new Error("The workspace keychain is unavailable.");
  return { service, name: endpointKeyName(endpoint) };
}

export function checkEndpointKey(value: string) {
  if (
    !value.trim() ||
    value.length > 8192 ||
    /[\s\p{Cc}]/u.test(value) ||
    value.startsWith("sk-ant-oat")
  )
    throw new Error("Use an API key issued for this endpoint.");
  return value;
}

export async function resolveEndpointKey(
  endpoint: Destination & Pick<Endpoint, "auth">,
): Promise<string | undefined> {
  if (endpoint.auth === "none") return undefined;
  const value = await Bun.secrets.get(endpointSecret(endpoint)).catch(() => {
    throw new Error(
      "Cannot read the endpoint key. Unlock the keychain and retry.",
    );
  });
  return value ? checkEndpointKey(value) : undefined;
}

/** Re-evaluate the hard boundary at each call, including calls inside a resumed tool loop. */
export function enforceRoute(ref: RouteRef, config = readRouting()) {
  const endpoint = config.endpoints.find((e) => sameRoute(endpointRef(e), ref));
  if (isEndpoint(ref.provider) && !endpoint?.verified)
    throw new Error(
      "This endpoint changed or was removed. Select a tested endpoint in a new session.",
    );
  const refusal = destinationRefusal(config.policy, ref, endpoint);
  if (refusal) throw new Error(refusal);
}

export function endpointModel(endpoint: Endpoint) {
  return {
    api: "openai-completions" as const,
    provider: endpointRef(endpoint).provider,
    id: endpoint.modelId,
    name: endpoint.modelId + " · " + endpoint.id,
    baseUrl: endpoint.baseUrl,
    input: ["text"] as "text"[],
    reasoning: false,
    contextWindow: endpoint.contextWindow,
    maxTokens: endpoint.maxOutputTokens,
    cost: endpoint.rates ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens" as const,
      sendSessionAffinityHeaders: false,
      supportsStrictMode: false,
    },
  };
}

export function endpointHeaders(
  endpoint: Endpoint,
): Record<string, string | null> {
  return {
    "OpenAI-Organization": null,
    "OpenAI-Project": null,
    ...(endpoint.auth === "none" ? { authorization: null } : {}),
  };
}

// llama.cpp's grammar compiler limits the expansion of a repetition to fewer than 2,000 rules.
const repetitionBounds = new Set([
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);

const schemaMaps = new Set([
  "properties",
  "patternProperties",
  "definitions",
  "$defs",
  "dependencies",
  "dependentSchemas",
]);
const subschemas = new Set([
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "items",
  "prefixItems",
  "contains",
  "if",
  "then",
  "else",
  "additionalItems",
  "additionalProperties",
  "propertyNames",
  "unevaluatedItems",
  "unevaluatedProperties",
]);

/** The server may accept more than the local validator, but must never reject a valid argument by relaxing a constraint. */
export function endpointSchema(schema: unknown): unknown {
  let stripped = false;
  function visit(node: unknown, widen: () => void): unknown {
    if (Array.isArray(node)) return node.map((item) => visit(item, widen));
    if (!node || typeof node !== "object") return node;

    const wire: Record<string, unknown> = Object.create(null);
    const changed = new Set<string>();
    for (const [key, value] of Object.entries(node)) {
      if (
        key === "pattern" ||
        (typeof value === "number" &&
          value >= 2000 &&
          repetitionBounds.has(key))
      ) {
        stripped = true;
        widen();
        continue;
      }
      if (key === "$ref" || key === "$dynamicRef" || key === "$recursiveRef") {
        // A relaxed target can change what counts as evaluated here. Only paths
        // through named schemas are guaranteed to survive a branch rewrite.
        changed.add(key);
        if (
          typeof value !== "string" ||
          !/^#(?:\/(?:\$defs|definitions|properties)\/[^/%]*)*$/.test(value)
        )
          continue;
      }
      const child = (item: unknown) => visit(item, () => changed.add(key));
      if (schemaMaps.has(key) && value && typeof value === "object") {
        wire[key] = Object.fromEntries(
          Object.entries(value).map(([field, sub]) => [field, child(sub)]),
        );
      } else {
        wire[key] = subschemas.has(key) ? child(value) : value;
      }
    }

    if (changed.size) {
      // Removed branches can no longer mark their properties and items as evaluated.
      delete wire.unevaluatedProperties;
      delete wire.unevaluatedItems;
      widen();
    }
    // More matches can invalidate a negation, change branches or exceed a match count.
    if (changed.has("not")) delete wire.not;
    if (changed.has("if")) {
      delete wire.if;
      delete wire.then;
      delete wire.else;
    }
    if (changed.has("oneOf")) {
      wire.anyOf ??= wire.oneOf;
      delete wire.oneOf;
    }
    if (changed.has("contains")) delete wire.maxContains;
    return wire;
  }
  const wire = visit(schema, () => {});
  return stripped ? wire : schema;
}

const retryFolder = (home: string, model: RouteRef) =>
  join(
    neuveFolder(home),
    "routing",
    "retry",
    routingVersion([model.provider, model.modelId]),
  );

function deadlines(home: string, folder: string) {
  privateParents(home, folder);
  try {
    return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const time = Number(entry.name);
      return entry.isFile() &&
        Number.isSafeInteger(time) &&
        time > 0 &&
        String(time) === entry.name
        ? [time]
        : [];
    });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

/** Publish each distinct deadline before retiring shorter waits. Concurrent workers cannot shorten one another's hold. */
function rememberRetry(home: string, model: RouteRef, until: number) {
  const folder = retryFolder(home, model);
  privateDirectory(home, folder);
  try {
    writeFileSync(join(folder, String(until)), "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
      throw error;
  }
  const times = deadlines(home, folder);
  const latest = Math.max(...times);
  for (const time of times) {
    if (time < latest) unlinkIfPresent(join(folder, String(time)));
  }
}

/** The server's wait belongs to the deployment, independent of the version of the routing policy. */
export function endpointRetryAt(
  model: RouteRef,
  home = isolatedSettings() ?? homedir(),
) {
  if (!isEndpoint(model.provider)) return;
  const folder = retryFolder(home, model);
  const previous = readStoredJson(
    home,
    folder + ".json",
    z.int().positive(),
  )?.data;
  return Math.max(previous ?? 0, ...deadlines(home, folder)) || undefined;
}

/** A bad server clock or a duration in the wrong unit must not disable a deployment indefinitely. */
const MAX_SERVER_WAIT_MS = 24 * 60 * 60 * 1_000;

type WrapTransport = (send: typeof fetch) => typeof fetch;
const atWire = Symbol("transport inside capture");
type ObservedFetch = typeof fetch & {
  [atWire]?: (wrap: WrapTransport) => typeof fetch;
};

/** Keep request recording outside the last access check and response recording outside throttle publication. */
export function observeTransport(
  send: ObservedFetch,
  observe: WrapTransport,
): typeof fetch {
  return Object.assign(observe(send), {
    [atWire]: (wrap: WrapTransport) =>
      observe(send[atWire]?.(wrap) ?? wrap(send)),
  });
}

/** Keep the SDK and the capture transport on the approved path. Redirects require a new explicit destination. */
export function endpointFetch(
  endpoint: Endpoint,
  fetcher: ObservedFetch = globalThis.fetch,
  home = isolatedSettings() ?? homedir(),
  beforeSend?: () => void,
): typeof fetch {
  const wire: WrapTransport = (send) =>
    Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        init?.signal?.throwIfAborted();
        beforeSend?.();
        const result = await send(input, init);
        if (!result.ok) {
          const received = Date.now();
          void result.body?.cancel().catch(() => {});
          const requested = retryAfterAt(
            result.headers.get("retry-after"),
            received,
          );
          const until =
            requested === undefined
              ? undefined
              : Math.min(requested, received + MAX_SERVER_WAIT_MS);
          const delay =
            until && until > received
              ? Math.ceil((until - received) / 1000)
              : 0;
          if (
            delay &&
            until &&
            endpoint.verified &&
            (result.status === 429 || result.status === 503)
          ) {
            rememberRetry(home, endpointRef(endpoint), Math.ceil(until));
          }
          return new Response(null, {
            status: result.status,
            headers: delay ? { "retry-after": String(delay) } : {},
          });
        }
        return result;
      },
      { preconnect: send.preconnect },
    );
  const transport = fetcher[atWire]?.(wire) ?? wire(fetcher);
  return Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const request = new Request(input, init);
      if (
        request.url !== endpoint.baseUrl + "/chat/completions" ||
        request.method !== "POST"
      )
        throw new Error("Unexpected request destination for this endpoint.");
      const headers = new Headers();
      for (const name of [
        "content-type",
        "accept",
        ...(endpoint.auth === "key" ? ["authorization"] : []),
      ]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
      if (endpoint.auth === "key" && !headers.has("authorization"))
        throw new Error("An endpoint API key is required.");
      return transport(request.url, {
        method: request.method,
        body: await request.text(),
        signal: request.signal,
        headers,
        redirect: "error",
        credentials: "omit",
      });
    },
    { preconnect: fetcher.preconnect },
  );
}
