import { expect, test } from "bun:test";
import { Computations } from "@neuve/records-core";
import { defaultConfig, type PipelineConfig } from "../src/config.ts";
import { agentStageSpec } from "../src/pipeline.ts";
import { erased, type AgentStep } from "../src/pi/stages/agent.ts";
import { KindParams } from "../src/pi/stages/run.ts";
import {
  claimStepInput,
  readingStepInput,
  withStepEffort,
  type ReadingTaskInput,
} from "../src/pi/stages/reading-task.ts";
import { claimVerifyStep } from "../src/readings/claims.ts";
import { planSpec, readingTaskInputs } from "../src/readings/collect.ts";
import {
  READING_EFFORT,
  readingCallEffort,
  readingEfforts,
  readingStepEffort,
  type ReadingStepKind,
} from "../src/readings/effort.ts";
import {
  planReadings,
  READING_RECIPE,
  type ReadingPlan,
} from "../src/readings/plan.ts";
import { renderReading } from "../src/readings/reading.ts";
import {
  READING_STORED_VERSION,
  assessStep,
  laneReviewStep,
} from "../src/readings/steps.ts";
import {
  OPUS_ROUTE,
  SOL_ROUTE,
  routeAtEffort,
  stepEffortOf,
  type AnyRouteConfig,
  type RouteEffort,
} from "../src/route.ts";
import { mixedRange, riskRange } from "./fixtures/readings.ts";

const mixed = mixedRange();
const mixedHunks = new Map(mixed.hunks.map((hunk) => [hunk.hunkId, hunk]));
const mixedPlan = planReadings({
  hunks: mixed.hunks,
  structures: mixed.structures,
  excluded: mixed.excluded,
});

const KEYS = {
  manifestKey: "manifest-key",
  frameKey: "frame-key",
  mapKey: "map-key",
  cutoffAt: 1_000_000,
};

/**
 * The first group's Assess, Lane review and one claim check, each prepared from the step parameters
 * its reading task gives it (`readingStepInput`, `claimStepInput`) as `readingStep` prepares it: the
 * step, then the effort its parameters carry (`withStepEffort`).
 */
const stepsOf = (tasks: ReadonlyArray<{ input: ReadingTaskInput }>) => {
  const group = mixedPlan.groups[0]!.id;
  const of = (kind: ReadingTaskInput["kind"]) =>
    tasks.find((t) => t.input.kind === kind && t.input.group === group)!.input;
  const assessParams = readingStepInput(of("assess"), "read", undefined);
  const reviewInput = of("lane-review");
  const reviewParams = readingStepInput(reviewInput, "read", {
    frame: "frame-key",
    map: "map-key",
  });
  const claimParams = claimStepInput(reviewInput, {
    key: "c".repeat(64),
    answer: "answer-key",
  });
  // Every one is what its kind's parameters accept, as run.ts reads them.
  const effort = (input: { kind: string; params: unknown }) =>
    KindParams[input.kind as "assess" | "lane-review" | "verify-claim"].parse(
      input.params,
    ).effort;
  const section = mixedPlan.groups[0]!.keys[0]!;
  return {
    assess: withStepEffort(
      erased(
        assessStep({
          stage: "verify",
          reading: renderReading(mixedPlan, group, {
            for: "assess",
            hunks: mixedHunks,
            structures: mixed.structures,
          }),
        }),
      ),
      effort(assessParams),
    ),
    laneReview: withStepEffort(
      erased(
        laneReviewStep({
          stage: "verify",
          reading: renderReading(mixedPlan, group, {
            for: "lane-review",
            hunks: mixedHunks,
            structures: mixed.structures,
          }),
          goal: { goal: "Let callers count parsed items.", doneWhen: [] },
          tools: [],
          keys: { frame: "frame-key", manifest: "manifest-key" },
        }),
      ),
      effort(reviewParams),
    ),
    claim: withStepEffort(
      erased(
        claimVerifyStep({
          key: "c".repeat(64),
          section,
          comment: {
            path: "src/parse.ts",
            side: "new",
            startLine: 2,
            endLine: 2,
            text: "The count is off by one.",
            fails: "Counting skips the last item.",
          },
          reading: renderReading(mixedPlan, group, {
            for: "lane-review",
            hunks: mixedHunks,
            structures: mixed.structures,
            only: [section],
          }),
          turnLimit: 1,
        }),
      ),
      effort(claimParams),
    ),
  };
};

type Step = AgentStep<unknown, unknown>;
const keyOf = (config: PipelineConfig, step: Step, inputs = step.inputs) =>
  Computations.computationKey(
    agentStageSpec(config, step.spec, {
      op: step.op,
      opVersion: step.opVersion,
      inputs,
    }),
  ).key;

test("reading keys include the offered tools and prompt and distinguish recipe and stored format changes", () => {
  for (const route of [OPUS_ROUTE, SOL_ROUTE]) {
    const config = defaultConfig(undefined, route);
    const tasks = readingTaskInputs(
      mixedPlan,
      "plan-key",
      KEYS,
      config.route,
      undefined,
    );
    const steps = stepsOf(tasks);
    // Every reading sets its kind's effort, the route's here; the claim check sets none.
    expect(tasks.map(({ input }) => [input.effort, input.claimEffort])).toEqual(
      mixedPlan.groups.flatMap(() => [
        [route.effort, undefined],
        [route.effort, undefined],
      ]),
    );
    expect([
      steps.assess.spec.effort,
      steps.laneReview.spec.effort,
      steps.claim.spec.effort,
    ]).toEqual([route.effort, route.effort, undefined]);
    for (const step of Object.values(steps)) {
      const { offered, ...rest } = step.inputs;
      expect(offered).toBeDefined();
      expect(keyOf(config, step)).not.toBe(keyOf(config, step, rest));
    }
    for (const step of [steps.assess, steps.laneReview]) {
      expect(step.inputs["recipe"]).toBe(READING_RECIPE);
      expect(step.inputs["stored"]).toBe(READING_STORED_VERSION);
      const key = keyOf(config, step);
      expect(keyOf(config, step, { ...step.inputs, recipe: "other" })).not.toBe(
        key,
      );
      expect(
        keyOf(config, step, {
          ...step.inputs,
          stored: READING_STORED_VERSION + 1,
        }),
      ).not.toBe(key);
    }
    expect("stored" in steps.claim.inputs).toBe(false);
  }
});

// A step at another effort keys apart, and only that step.
test("an Assess at its kind's own step effort, and effort by risk's levels, key apart only the steps whose effort moved", () => {
  const route = { ...SOL_ROUTE, stepEffort: { assess: "high" } } as const;
  const config = defaultConfig(undefined, route);
  const plain = stepsOf(
    readingTaskInputs(mixedPlan, "plan-key", KEYS, SOL_ROUTE, undefined),
  );
  const steps = stepsOf(
    readingTaskInputs(mixedPlan, "plan-key", KEYS, route, undefined),
  );
  expect(steps.assess.spec.effort).toBe("high");
  expect(keyOf(config, steps.assess)).not.toBe(
    keyOf(
      defaultConfig(undefined, SOL_ROUTE),
      plain.assess,
      plain.assess.inputs,
    ),
  );
  // The step's key is the one a step setting no effort has on a plain route at high: only the
  // effort it runs at counts.
  const { effort: _effort, ...unset } = plain.assess.spec;
  expect(keyOf(config, steps.assess)).toBe(
    keyOf(
      defaultConfig(undefined, routeAtEffort(SOL_ROUTE, "high")),
      { ...plain.assess, spec: unset },
      plain.assess.inputs,
    ),
  );
  for (const kind of ["laneReview", "claim"] as const)
    expect(keyOf(config, steps[kind])).toBe(
      keyOf(
        defaultConfig(undefined, SOL_ROUTE),
        plain[kind],
        plain[kind].inputs,
      ),
    );

  // By risk, on a medium route: Assess at medium keys as plain, the claim check at high apart.
  const byRisk = readingEfforts(mixedPlan, mixedHunks);
  const risky = stepsOf(
    readingTaskInputs(mixedPlan, "plan-key", KEYS, SOL_ROUTE, byRisk),
  );
  const sol = defaultConfig(undefined, SOL_ROUTE);
  expect(risky.assess.spec.effort).toBe("medium");
  expect(keyOf(sol, risky.assess)).toBe(keyOf(sol, plain.assess));
  expect(risky.claim.spec.effort).toBe("high");
  expect(keyOf(sol, risky.claim)).not.toBe(keyOf(sol, plain.claim));
  expect(stepEffortOf(sol.route, "verify", risky.claim.spec.effort)).toBe(
    "high",
  );
});

/** The step efforts a review sets, by the name the tables below use. */
const ENTRIES = {
  none: undefined,
  assess: { assess: "high" },
  both: { assess: "high", "lane-review": "high" },
} as const;
const routeOf = (
  base: Exclude<AnyRouteConfig, { provider: "compatible" }>,
  effort: Exclude<RouteEffort, "off">,
  entries: keyof typeof ENTRIES,
): AnyRouteConfig => ({
  ...base,
  effort,
  ...(ENTRIES[entries] === undefined ? {} : { stepEffort: ENTRIES[entries] }),
});

// A default never overrides what a person set, and never raises a review above its own route.
test("without effort by risk, a reading runs at its kind's entry, else at the lower of the route's effort and medium; a claim check sets none and runs at its stage's", () => {
  expect(READING_EFFORT).toBe("medium");
  // [route effort, entries] -> [Assess, Lane review]; the claim check sets none and runs at the
  // route's, as no `verify` entry is named here.
  const table: ReadonlyArray<
    readonly [
      Exclude<RouteEffort, "off">,
      keyof typeof ENTRIES,
      RouteEffort,
      RouteEffort,
    ]
  > = [
    ["high", "none", "medium", "medium"],
    ["high", "assess", "high", "medium"],
    ["high", "both", "high", "high"],
    ["medium", "none", "medium", "medium"],
    ["medium", "assess", "high", "medium"],
    ["medium", "both", "high", "high"],
    ["low", "none", "low", "low"],
    ["low", "assess", "high", "low"],
    ["low", "both", "high", "high"],
  ];
  const group = mixedPlan.groups[0]!.id;
  for (const base of [OPUS_ROUTE, SOL_ROUTE])
    for (const [effort, entries, assess, laneReview] of table) {
      const route = routeOf(base, effort, entries);
      const of = (kind: ReadingStepKind) => [
        readingStepEffort(route, undefined, kind, group),
        readingCallEffort(route, undefined, kind, group),
      ];
      expect([of("assess"), of("lane-review"), of("verify-claim")]).toEqual([
        [assess, assess],
        [laneReview, laneReview],
        [undefined, effort],
      ]);
      // What `prepare` lists carries the same, for every group.
      expect(
        readingTaskInputs(mixedPlan, "plan-key", KEYS, route, undefined).map(
          ({ input }) => [input.kind, input.effort, input.claimEffort],
        ),
      ).toEqual(
        mixedPlan.groups.flatMap(() => [
          ["assess", assess, undefined],
          ["lane-review", laneReview, undefined],
        ]),
      );
    }
  // A `verify` entry is what a claim check runs at; it still sets none of its own.
  const verify = {
    ...SOL_ROUTE,
    effort: "high",
    stepEffort: { verify: "low" },
  } as const;
  expect(readingStepEffort(verify, undefined, "verify-claim", group)).toBe(
    undefined,
  );
  expect(readingCallEffort(verify, undefined, "verify-claim", group)).toBe(
    "low",
  );
  // By risk, the fixed levels stand on every route, whatever the entries say.
  const byRisk = readingEfforts(mixedPlan, mixedHunks);
  for (const effort of ["low", "medium", "high"] as const)
    for (const entries of ["none", "assess", "both"] as const) {
      const route = routeOf(SOL_ROUTE, effort, entries);
      expect(
        mixedPlan.groups.map((g) => [
          readingStepEffort(route, byRisk, "assess", g.id),
          readingStepEffort(route, byRisk, "lane-review", g.id),
          readingStepEffort(route, byRisk, "verify-claim", g.id),
        ]),
      ).toEqual(
        mixedPlan.groups.map((g) => [
          "medium",
          byRisk.groups.get(g.id)!.laneReview,
          "high",
        ]),
      );
    }
});

test("a high route and a medium route share keys for readings that run at the same effort", () => {
  for (const base of [OPUS_ROUTE, SOL_ROUTE]) {
    const keys = (effort: "high" | "medium", entries: keyof typeof ENTRIES) => {
      const route = routeOf(base, effort, entries);
      const config = defaultConfig(undefined, route);
      const steps = stepsOf(
        readingTaskInputs(mixedPlan, "plan-key", KEYS, route, undefined),
      );
      return {
        assess: keyOf(config, steps.assess),
        laneReview: keyOf(config, steps.laneReview),
        claim: keyOf(config, steps.claim),
      };
    };
    const high = keys("high", "none");
    const medium = keys("medium", "none");
    const assess = keys("high", "assess");
    expect(high.assess).toBe(medium.assess);
    expect(high.laneReview).toBe(medium.laneReview);
    expect(high.claim).not.toBe(medium.claim);
    expect(assess.assess).not.toBe(high.assess);
    expect(assess.laneReview).toBe(high.laneReview);
    expect(assess.claim).toBe(high.claim);
    expect(keys("high", "both").laneReview).not.toBe(high.laneReview);
  }
});

const risk = riskRange();
const riskHunks = new Map(risk.hunks.map((hunk) => [hunk.hunkId, hunk]));
const riskPlan = (split: boolean): ReadingPlan =>
  planReadings({
    hunks: risk.hunks,
    structures: risk.structures,
    ...(split ? { split: "by-risk" as const } : {}),
  });

test("splitting by risk changes the groups and their effort without changing the sections", () => {
  const ordinary = riskPlan(false);
  expect(ordinary.groups).toHaveLength(1);
  const individual = planReadings({
    hunks: risk.hunks,
    structures: risk.structures,
    bounds: { maxItems: 1 },
  });
  expect(individual.groups.flatMap((group) => group.keys)).toEqual(
    ordinary.groups[0]!.keys,
  );
  for (const group of individual.groups) expect(group.keys).toHaveLength(1);

  const on = riskPlan(true);
  const facts = readingEfforts(on, riskHunks);
  const sectionOf = new Map(on.sections.map((s) => [s.key, s]));
  const names = (keys: ReadonlyArray<string>) =>
    keys.map((k) => `${sectionOf.get(k)!.path}:${sectionOf.get(k)!.name}`);
  expect(on.sections).toEqual(ordinary.sections);
  expect(on.groups.map((g) => names(g.keys))).toEqual([
    ["src/old.test.ts:drop", "src/strings.ts:f1", "src/strings.ts:f2"],
    ["f3", "f4", "f5", "f6", "f7", "f8", "f9"].map(
      (n) => `src/strings.ts:${n}`,
    ),
  ]);
  // The source file sits in both groups, under two IDs.
  expect(on.groups.every((g) => g.paths.includes("src/strings.ts"))).toBe(true);
  expect(new Set(on.groups.map((g) => g.id)).size).toBe(2);
  expect(on.groups.map((g) => facts.groups.get(g.id))).toEqual([
    { laneReview: "high", why: ["top-quarter", "removal", "public-surface"] },
    { laneReview: "medium", why: [] },
  ]);
  // A group's rank is still its highest section's.
  expect(on.groups.map((g) => g.rank)).toEqual([870_002, 750_002]);
  // The cut is floor(10 / 4) = 2 sections: f1 (the highest rank) and f2 (first of the tied body
  // edits in plan order).
  const factsOf = (path: string, name: string) =>
    facts.sections.get(
      on.sections.find((s) => s.path === path && s.name === name)!.key,
    );
  expect(factsOf("src/strings.ts", "f1")).toEqual({
    removal: false,
    publicSurface: true,
    topQuarter: true,
  });
  expect(factsOf("src/strings.ts", "f2")).toEqual({
    removal: false,
    publicSurface: false,
    topQuarter: true,
  });
  expect(factsOf("src/old.test.ts", "drop")).toEqual({
    removal: true,
    publicSurface: false,
    topQuarter: false,
  });
  expect(factsOf("src/strings.ts", "f5")).toEqual({
    removal: false,
    publicSurface: false,
    topQuarter: false,
  });
  expect(facts.counts).toEqual({
    sections: { high: 3, medium: 7 },
    groups: { high: 1, medium: 1 },
    groupsBy: { "top-quarter": 1, removal: 1, "public-surface": 1 },
    highSectionsBy: {
      "top-quarter+public-surface": 1,
      "top-quarter": 1,
      removal: 1,
    },
  });
  // Fixed levels whatever the route's effort: on a low route too.
  for (const route of [SOL_ROUTE, { ...OPUS_ROUTE, effort: "low" }] as const)
    expect(
      readingTaskInputs(
        on,
        "plan-key",
        KEYS,
        route as AnyRouteConfig,
        facts,
      ).map(({ input }) => [input.kind, input.effort, input.claimEffort]),
    ).toEqual([
      ["assess", "medium", undefined],
      ["lane-review", "high", "high"],
      ["assess", "medium", undefined],
      ["lane-review", "medium", "high"],
    ]);
  // The split plan keys apart; off, the plan spec carries no `effort` input.
  const spec = (effort?: "by-risk") =>
    Computations.computationKey(
      planSpec({
        manifestKey: "m",
        mapKey: "map",
        bounds: { maxFiles: 16, maxCharacters: 48_000, maxItems: 40 },
        source: { sha256: "s" },
        ...(effort === undefined ? {} : { effort }),
      }),
    ).key;
  expect(spec("by-risk")).not.toBe(spec());
  expect(
    "effort" in
      (planSpec({
        manifestKey: "m",
        mapKey: "map",
        bounds: { maxFiles: 16, maxCharacters: 48_000, maxItems: 40 },
        source: { sha256: "s" },
      }).inputs as Record<string, unknown>),
  ).toBe(false);
});
