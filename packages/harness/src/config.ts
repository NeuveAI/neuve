import { z } from "zod";
import { Computations } from "@neuve/records-core";
import { Sha256, type Range } from "@neuve/records-schema";
import {
  CALLS_IN_FLIGHT,
  RUN_LIFETIME,
  Stage,
  type AgentStage,
  TOOL_RESULT_TOKENS,
  contextCeiling,
  runCutoff,
} from "./budget.ts";
import { Duration, Effect } from "effect";
import type { RuntimeRegistryShape } from "@neuve/runtime";
import { RouteDecision } from "@neuve/runtime/routing";
import { ManifestSettings, defaultManifestSettings } from "./manifest.ts";
import {
  OPUS_ROUTE,
  RouteConfig,
  computationRoute,
  reviewRouteRef,
  activeStepEffort,
  routeAccount,
  routeRuntimeError,
  stageCapabilitiesMissing,
  type AnyRouteConfig,
} from "./route.ts";
import { HybridSearch } from "./readings/found.ts";
import { BLOB_STRUCTURE_RECIPE, SECTIONS_RECIPE } from "./sections.ts";
import { DEFAULT_READING_BOUNDS } from "./reading-groups.ts";
import { READING_RECIPE_SCOPE_AND_TESTS } from "./readings/plan.ts";

/** A new fixed review shape gets a new run key, including for an unfinished older request. */
export const PIPELINE_VERSION = 13;

/**
 * Development settings for stub stages, recorded in the configuration and printed on its receipt.
 * They let a real run show the runtime's limits: holding a stage to reach the 10-minute cut-off,
 * and a lower turn limit to reach the final generation. Every setting that can change an answer
 * (the turn limit, and anything stubbed later) is in the run key and every agent step's key
 * (`keyedStub`), so a real run never reuses a stub's answer; the hold changes only when a stage
 * starts or commits, never what it answers, so it is in no key and a held run and its release are
 * one review.
 */
export const StubSettings = z.strictObject({
  hold: z
    .strictObject({
      stage: Stage,
      seconds: z.int().min(1).max(3_600),
      /** `start` (default): before the stage works; `before-commit`: after it, before its output is stored. */
      at: z.enum(["start", "before-commit"]).optional(),
    })
    .optional(),
  turnLimit: z.int().min(1).max(35).optional(),
  measure: z.boolean().optional(),
});
export type StubSettings = z.infer<typeof StubSettings>;

/**
 * The stub settings as a key holds them: all but the hold, which is timing only; null when nothing
 * else is set, so a run held and one not held share their run key and every step's key.
 */
export const keyedStub = (stub: StubSettings | undefined) => {
  if (stub === undefined) return null;
  const { hold: _hold, ...keyed } = stub;
  return Object.keys(keyed).length === 0
    ? null
    : (JSON.parse(JSON.stringify(keyed)) as Record<string, number | boolean>);
};

/**
 * What a review request freezes about responsibility sections: present unless the user's
 * settings turn them off (`review.responsibilitySections`), so a run with them off keeps its key. The
 * recipes are in it because the units are cut by both, so a recipe change is a new run.
 */
export const SectionsConfig = z.strictObject({
  units: z.literal(true),
  /** How sections are cut from a structure (`SECTIONS_RECIPE`). */
  sections: z.string().min(1),
  /** The stored blob structure's shape (`BLOB_STRUCTURE_RECIPE`). */
  structure: z.string().min(1),
});
export type SectionsConfig = z.infer<typeof SectionsConfig>;

/** The block a request freezes when the setting is on; absent otherwise. */
export const sectionsConfig = (
  on: boolean | undefined,
): SectionsConfig | undefined =>
  on === true
    ? {
        units: true,
        sections: SECTIONS_RECIPE,
        structure: BLOB_STRUCTURE_RECIPE,
      }
    : undefined;

/** The configuration frozen with a review request (`review.requested@1` payload `pipeline.config`). */
const FrozenConfig = z.strictObject({
  externalContext: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  localPlan: Sha256.optional(),
  route: RouteConfig,
  /** Admission facts belong to the request, never the computation identity. */
  decision: RouteDecision.optional(),
  /** Stable review preferences before looking at account limits or server availability. */
  routingIntent: Sha256.optional(),
  budgets: z.strictObject({
    turnLimits: z.strictObject({
      frame: z.int().min(1).optional(),
      map: z.int().min(1).optional(),
      find: z.int().min(1).optional(),
      verify: z.int().min(1).optional(),
      // Read-only compatibility for frozen requests. These keys never schedule a stage.
      understand: z.int().min(1).optional(),
      investigate: z.int().min(1).optional(),
      assemble: z.int().min(1).optional(),
      dispose: z.int().min(1).optional(),
      merge: z.int().min(1).optional(),
    }),
    callsInFlight: z.int().min(1),
    contextCeiling: z.int().min(1),
    toolResultTokens: z.int().min(1),
    lifetimeMs: z.int().min(1),
    cutoffMs: z.int().min(1),
  }),
  stub: StubSettings.optional(),
  /**
   * Precompute's settings: the retriever, the allowance share and floor, and the route's window.
   * Optional so older frozen requests still parse; those runs use the defaults.
   */
  precompute: ManifestSettings.optional(),
  /** No request freezes it; a stored one may hold it, and its run keys with it. */
  search: z.unknown().optional(),
  /** Hybrid search, only in a run asked for with it (`--hybrid-search`); absent, it is off. */
  hybridSearch: HybridSearch.optional(),
  /** No request freezes it; a stored one may hold it, and its run keys with it. */
  stack: z.unknown().optional(),
  /**
   * Responsibility sections in the units stage's fill, present unless the user's settings
   * turn them off (`review.responsibilitySections`). Absent: each file's hunks are one section
   * each, and the block adds nothing to the run key.
   */
  sections: SectionsConfig.optional(),
  /** Section reading configuration. Historical requests may omit the block. */
  readings: z
    .strictObject({
      mode: z.literal("probe"),
      bounds: z.strictObject({
        maxFiles: z.int().positive(),
        maxCharacters: z.int().positive(),
        maxItems: z.int().positive(),
      }),
      recipe: z.string().min(1),
      /** Effort by risk (`review.sectionReadingsEffort`): present only when the settings set it. */
      effort: z.literal("by-risk").optional(),
      /**
       * Scope and tests: every new request freezes it (`readingsConfig`, `defaultConfig`), beside
       * the readings' own recipe for it (`READING_RECIPE_SCOPE_AND_TESTS`); only an older frozen
       * configuration lacks it. Lane review is asked whether a change was asked for, and Assess
       * which shown tests exercise a requirement.
       */
      scopeAndTests: z.literal(true).optional(),
      /**
       * Ignored: the lift is no switch, and no request freezes this (`readingsConfig`). Parsed so
       * an older frozen configuration is not refused.
       */
      callsLiftGap: z.literal(true).optional(),
      /** Ignored: no request freezes it; a stored one may hold it, and its run keys with it. */
      ruleSkips: z.literal(true).optional(),
    })
    .optional(),
});
export const PipelineConfig = FrozenConfig.refine(
  (config) =>
    config.route.provider !== "compatible" ||
    (config.budgets.contextCeiling === contextCeiling(config.route) &&
      config.readings?.effort === undefined),
  "Compatible reviews require the deployment's input ceiling and no explicit reasoning effort.",
);
export type PipelineConfig = z.infer<typeof PipelineConfig>;

/** Refuse a frozen route whose account would run it through a different provider loop. */
export const routeOwnsLoop = (
  route: RouteConfig,
  runtimes: Pick<RuntimeRegistryShape, "capabilities">,
) =>
  Effect.gen(function* () {
    const account = routeAccount(route);
    if (account === undefined) return false;
    const capabilities = yield* runtimes.capabilities(account.name);
    const { ownsLoop } = capabilities;
    const error = routeRuntimeError(
      route,
      ownsLoop,
      stageCapabilitiesMissing(capabilities),
    );
    if (error !== undefined) return yield* error;
    return ownsLoop;
  });

/**
 * The configuration a run of `generation` runs with, from the one its request froze: the test hold
 * applies only to a first run (generation 0). A follow-on's request copies its request's payload
 * whole (`ReviewFollowOn.requestFollowOn`), hold included, so without this every follow-on would be
 * held and cut again up to the cap; it runs unheld instead. The hold is a test seam for a first
 * run's timing, in no key (`keyedStub`), and production never sets one; every other stub setting
 * stays.
 */
export const runConfig = (
  config: PipelineConfig,
  generation: number,
): PipelineConfig => {
  if (generation === 0 || config.stub?.hold === undefined) return config;
  const { hold: _hold, ...stub } = config.stub;
  const { stub: _stub, ...rest } = config;
  return Object.keys(stub).length === 0 ? rest : { ...rest, stub };
};
export type ReadingsConfig = NonNullable<PipelineConfig["readings"]>;

const turnLimits = { frame: 1, map: 1, verify: 1 } satisfies Record<
  Exclude<AgentStage, "find">,
  number
>;

export const defaultConfig = (
  stub?: StubSettings,
  route: RouteConfig = OPUS_ROUTE,
  /**
   * The run's lifetime (`review.deadline`); the 10-minute default when absent. It is in the budgets,
   * so in the run key: a run with more time can produce what a shorter one could not. Agent stages
   * are keyed without it, and the partition plan with the default (`planSpec`), so runs of two
   * lifetimes share every stage both completed.
   */
  lifetime: Duration.Duration = RUN_LIFETIME,
  /** Responsibility sections (`sectionsConfig`); absent leaves the configuration as it was. */
  sections?: SectionsConfig,
  /** Optional settings for the section readings. */
  readings?: ReadingsConfig,
): PipelineConfig => {
  const activeRoute = () => {
    if (route.provider === "compatible") return route;
    const { stepEffort, ...routePolicy } = route;
    const effort = activeStepEffort(stepEffort);
    return {
      ...routePolicy,
      ...(effort === undefined ? {} : { stepEffort: effort }),
    };
  };
  const { hold, ...stubSettings } = stub ?? {};
  const activeStub = {
    ...stubSettings,
    ...(hold === undefined || hold.stage === "find" ? {} : { hold }),
  };
  return {
    route: activeRoute(),
    budgets: {
      turnLimits: { ...turnLimits },
      callsInFlight: CALLS_IN_FLIGHT,
      contextCeiling: contextCeiling(route),
      toolResultTokens: TOOL_RESULT_TOKENS,
      lifetimeMs: Duration.toMillis(lifetime),
      cutoffMs: Duration.toMillis(runCutoff(lifetime)),
    },
    ...(Object.keys(activeStub).length === 0 ? {} : { stub: activeStub }),
    precompute: defaultManifestSettings(route.window),
    ...(sections === undefined ? {} : { sections }),
    readings: {
      mode: "probe",
      bounds: { ...DEFAULT_READING_BOUNDS },
      ...readings,
      recipe: READING_RECIPE_SCOPE_AND_TESTS,
      scopeAndTests: true,
    },
  };
};

/** The run's Precompute settings: frozen with the request, or the defaults for an older request. */
export const precomputeSettings = (config: PipelineConfig) =>
  config.precompute ?? defaultManifestSettings(config.route.window);

// Naming the account its credential already implies must preserve completed runs' keys.
const keyedRoute = (route: AnyRouteConfig) => {
  if (route.provider === "claude") return route;
  if (route.provider === "compatible") {
    const { endpoint, ...frozen } = route;
    return {
      ...frozen,
      deployment: reviewRouteRef(route).provider,
      revision: endpoint.revision,
      actualModel: endpoint.verified?.modelId,
    };
  }
  const { account, ...legacy } = route;
  const implied = routeAccount(legacy);
  return account?.name === implied?.name && account?.kind === implied?.kind
    ? legacy
    : route;
};

/**
 * The run configuration a published manifest stores, with the route keyed as the run key keys it:
 * a route naming only the account its credential implies publishes the bytes an earlier build wrote.
 */
export const publishedConfig = ({
  decision: _decision,
  routingIntent: _routingIntent,
  ...config
}: PipelineConfig): unknown =>
  JSON.parse(JSON.stringify({ ...config, route: keyedRoute(config.route) }));

/**
 * The run's computation key: the range's OIDs (never its branch name), the pipeline
 * version, the configuration and the route. It is the `review.run` job's key, with the generation.
 */
export const runSpec = (
  range: Range,
  config: PipelineConfig,
): Computations.ComputationSpec => ({
  op: "review.run",
  opVersion: PIPELINE_VERSION,
  inputs: { baseOid: range.baseOid, headOid: range.headOid },
  config: JSON.parse(
    JSON.stringify({
      budgets: config.budgets,
      stub: keyedStub(config.stub),
      route: keyedRoute(config.route),
      ...(config.precompute === undefined
        ? {}
        : { precompute: config.precompute }),
      ...(config.search === undefined ? {} : { search: config.search }),
      ...(config.hybridSearch === undefined
        ? {}
        : { hybridSearch: config.hybridSearch }),
      ...(config.stack === undefined ? {} : { stack: config.stack }),
      ...(config.sections === undefined ? {} : { sections: config.sections }),
      ...(config.readings === undefined ? {} : { readings: config.readings }),
      ...(config.externalContext === undefined
        ? {}
        : { externalContext: config.externalContext }),
      ...(config.localPlan === undefined
        ? {}
        : { localPlan: config.localPlan }),
    }),
  ) as never,
  route: computationRoute(config.route),
});

export const runKeyFor = (range: Range, config: PipelineConfig) =>
  Computations.computationKey(runSpec(range, config)).key;

/**
 * What a complete run stores under its run key (the `review.run` computation): which job and
 * generation produced it. Only a run that published every stage stores it, so a timed-out run is
 * retried as a new generation that reuses every stored stage.
 */
export const CompletedRun = z.strictObject({
  runId: z.string().min(1),
  generation: z.int().min(0),
  jobSeq: z.int().min(1),
});
export type CompletedRun = z.infer<typeof CompletedRun>;

/** The turn limit an agent of a stage runs with: the ruled one unless a stub setting lowers it. */
export const turnLimitFor = (config: PipelineConfig, stage: AgentStage) =>
  config.stub?.turnLimit ?? config.budgets.turnLimits[stage] ?? 1;
