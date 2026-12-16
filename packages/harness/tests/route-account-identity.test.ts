import { expect, test } from "bun:test";
import { Computations } from "@neuve/records-core";
import { DEFAULT_ACCOUNTS } from "@neuve/runtime";
import {
  defaultConfig,
  publishedConfig,
  type PipelineConfig,
  runKeyFor,
} from "../src/config.ts";
import { agentStageSpec } from "../src/pipeline.ts";
import {
  OPUS_ROUTE,
  compatibleRoute,
  costOf,
  zeroUsage,
  SOL_ROUTE,
  ClaudeRouteConfig,
  RouteConfig,
  type AnyRouteConfig,
  credentialName,
  routeCredentialVariable,
  SubscriptionRouteRequiresRuntime,
} from "../src/route.ts";
import { reviewEndpoint } from "./fixtures/review-routing.ts";

const range = {
  baseRef: "main",
  baseOid: "a".repeat(40),
  headOid: "b".repeat(40),
};

// Neither a new probe nor a fresh explanation changes an answer, but a remap can.
test("compatible computation keys bind model revision, upstream, limits and destination", () => {
  const keys = (replacement: Partial<typeof reviewEndpoint>) => {
    const config = defaultConfig(
      undefined,
      compatibleRoute({ ...reviewEndpoint, ...replacement }),
    );
    return [
      runKeyFor(range, config),
      Computations.computationKey(
        agentStageSpec(
          config,
          { stage: "frame", turnLimit: 1, agent: "frame" },
          { op: "test.frame", opVersion: 1, inputs: {} },
        ),
      ).key,
    ];
  };
  const before = keys({});
  expect(
    JSON.stringify(
      publishedConfig(
        defaultConfig(undefined, compatibleRoute(reviewEndpoint)),
      ),
    ),
  ).not.toContain(reviewEndpoint.baseUrl);
  expect(
    keys({
      verified: { ...reviewEndpoint.verified!, at: new Date().toISOString() },
    }),
  ).toEqual(before);
  for (const changed of [
    { revision: "new" },
    { modelId: "other" },
    { baseUrl: "http://127.0.0.1:8082/v1" },
    { maxOutputTokens: 2048 },
    { contextWindow: 65_535 },
    { verified: { ...reviewEndpoint.verified!, modelId: "other" } },
  ]) {
    const after = keys(changed);
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
  }
  const route = compatibleRoute({
    ...reviewEndpoint,
    contextWindow: 4096,
    maxOutputTokens: 3000,
    rates: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 1.5 },
  });
  expect(defaultConfig(undefined, route).budgets.contextCeiling).toBe(1096);
  expect(
    costOf(route, {
      ...zeroUsage,
      input: 100,
      output: 10,
      cacheRead: 40,
      cacheWrite5m: 20,
      thinking: 4,
    }),
  ).toBeCloseTo(0.00016, 8);
  for (const changed of [
    { revision: undefined },
    { verified: undefined },
    { verified: { ...reviewEndpoint.verified!, structured: false } },
  ])
    expect(() => compatibleRoute({ ...reviewEndpoint, ...changed })).toThrow();
});

// Why: who pays separates runs, while identical stage computations remain reusable across accounts.
test("accounts of the same kind share agent-stage keys and have different run keys", () => {
  const stageKey = (config: PipelineConfig) =>
    Computations.computationKey(
      agentStageSpec(
        config,
        { stage: "verify", turnLimit: 15, agent: "dispose.b1.u1" },
        {
          op: "harness.dispose",
          opVersion: 4,
          inputs: { unit: "computation:u" },
        },
      ),
    ).key;

  for (const route of [OPUS_ROUTE, SOL_ROUTE]) {
    const other = RouteConfig.parse({
      ...route,
      account: { ...route.account, name: "other" },
    });
    const config = defaultConfig(undefined, route);
    const otherConfig = defaultConfig(undefined, other);
    expect(stageKey(otherConfig)).toBe(stageKey(config));
    expect(runKeyFor(range, otherConfig)).not.toBe(runKeyFor(range, config));
  }
});

// Why: frozen default routes must name accounts the default directory supplies, with matching kinds.
test("default route accounts match the runtime's default account declarations", () => {
  for (const route of [OPUS_ROUTE, SOL_ROUTE]) {
    expect(
      DEFAULT_ACCOUNTS.some(
        ({ name, kind }) =>
          name === route.account?.name && kind === route.account?.kind,
      ),
    ).toBe(true);
  }
});

// Why: Claude loop identity separates stage keys, independently of the subscription account.
test("Claude stages separate from API stages and reuse across subscription accounts", () => {
  const claude = ClaudeRouteConfig.parse({
    provider: "claude",
    account: { name: "claude", kind: "claude-subscription" },
    model: OPUS_ROUTE.model,
    effort: OPUS_ROUTE.effort,
    window: OPUS_ROUTE.window,
    maxOutputTokens: OPUS_ROUTE.maxOutputTokens,
    price: null,
  });
  const other = ClaudeRouteConfig.parse({
    ...claude,
    account: { ...claude.account, name: "other" },
  });
  const spec = (route: AnyRouteConfig) =>
    agentStageSpec(
      defaultConfig(undefined, route),
      { stage: "verify", turnLimit: 15, agent: "dispose.b1.u1" },
      {
        op: "harness.dispose",
        opVersion: 4,
        inputs: { unit: "computation:u" },
      },
    );
  const key = (route: AnyRouteConfig) =>
    Computations.computationKey(spec(route)).key;
  expect(spec(claude).route).toEqual({
    provider: "claude",
    model: OPUS_ROUTE.model,
    reasoning: "medium",
  });
  expect(spec(claude).config).toMatchObject({ contextCeiling: 500_000 });
  expect(key(claude)).not.toBe(key(OPUS_ROUTE));
  expect(key(claude)).toBe(key(other));
  expect(credentialName(claude)).toBe(
    "the Claude Code sign-in of account claude",
  );
  expect(() => routeCredentialVariable(claude)).toThrow(
    SubscriptionRouteRequiresRuntime,
  );
  expect(routeCredentialVariable(OPUS_ROUTE)).toBe("ANTHROPIC_API_KEY");
  expect(routeCredentialVariable(SOL_ROUTE)).toBeUndefined();
});
