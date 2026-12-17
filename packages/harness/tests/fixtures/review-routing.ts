import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  emptyRouting,
  type Endpoint,
  type RoutingConfig,
} from "@neuve/runtime/routing";
import { endpointFetch, writeRouting } from "@neuve/runtime/routing-store";

export const reviewEndpoint: Endpoint = {
  id: "workstation",
  baseUrl: "http://127.0.0.1:8081/prefix/v1",
  auth: "none",
  location: "local",
  modelId: "review-alias",
  revision: "revision-1",
  contextWindow: 65_536,
  maxOutputTokens: 4096,
  verified: {
    at: "2026-01-01T00:00:00Z",
    modelId: "served-model",
    tools: true,
    usage: true,
    structured: true,
  },
};

/** Record a real retry hint in the isolated registry without contacting a server. */
export const delayReview = async (endpoint: Endpoint) => {
  const delay = Object.assign(
    async () =>
      new Response(null, { status: 429, headers: { "retry-after": "300" } }),
    { preconnect: fetch.preconnect },
  );
  await endpointFetch(endpoint, delay)(endpoint.baseUrl + "/chat/completions", {
    method: "POST",
  });
};

export async function withReviewRouting(
  test: (config: RoutingConfig, save: () => void) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "review-compatible-"));
  const { ACE_CONFIG_HOME, NEUVE_RECORDS_REGISTRY } = process.env;
  const settings = join(root, "neuve-host", "settings");
  const config = emptyRouting();
  config.policy.localOnly = true;
  config.endpoints.push(reviewEndpoint);
  try {
    mkdirSync(settings, { recursive: true });
    process.env.ACE_CONFIG_HOME = settings;
    process.env.NEUVE_RECORDS_REGISTRY = join(root, "registry.json");
    await test(config, () => writeRouting(config, root));
  } finally {
    if (ACE_CONFIG_HOME === undefined) delete process.env.ACE_CONFIG_HOME;
    else process.env.ACE_CONFIG_HOME = ACE_CONFIG_HOME;
    if (NEUVE_RECORDS_REGISTRY === undefined)
      delete process.env.NEUVE_RECORDS_REGISTRY;
    else process.env.NEUVE_RECORDS_REGISTRY = NEUVE_RECORDS_REGISTRY;
    rmSync(root, { recursive: true, force: true });
  }
}
