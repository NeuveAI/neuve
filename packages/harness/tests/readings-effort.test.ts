// Assess and the Lane review set their own effort on their spec, a claim check runs at its stage's
// unless effort by risk sets it, and the plan can be packed by risk class. Turning neither on must
// not move a stored reading's key (else every stored reading is read again) nor the plan's bytes,
// and when the split is asked for it must give groups of one class each, with the efforts the rule
// names.
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { Computations, sha256Hex } from "@neuve/records-core";
import { defaultConfig, type PipelineConfig } from "../src/config.ts";
import { dataBlock } from "../src/data-block.ts";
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
import { planReadings, type ReadingPlan } from "../src/readings/plan.ts";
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

// The stage key covers the context ceiling.
// These pins key the step inputs of the mixed range's first group as an earlier commit keyed them
// (reading recipe v3); `PARENT_TABLE` below pins a later commit's keys (recipe v8).
const PARENT_KEYS = {
  opus: {
    assess: "5371c8a75fea47eb0c4e1f59dded934ecf3d3ad4f7955e5dc36196c8196fae2c",
    laneReview:
      "57e99b27ca024f88c7e909d1d805a109dbd6bd26a5d93c5bb1292d05a9293798",
    claim: "cc62282c9cd2ff3e24d363b97f3264338db19b227b695a2a5ca14d41c709c120",
  },
  sol: {
    assess: "ffe4413a6fe07f1c9893f3a8f37e3dfd498722385745aad4e688f9a517dd42c3",
    laneReview:
      "87db4370e504eb4078b92c1db7442eebac9510ffe995589583011723d4ca9a90",
    claim: "dcb58168ba271b5423012eeca0f5339162074bce78d96a063c0371fe2f60a6d3",
  },
};

/**
 * The sha256 of an earlier commit's plans' JSON for these fixtures (reading recipe v3), computed
 * the same way. With the plan's recipe set back and the section fields added since left out, the
 * bytes are these.
 */
const PARENT_PLANS = {
  risk: "4905bd2c29331b47e3270938d31bed4d9162e23ece8010b6d1af1cfa8b172cfd",
  riskOnePerGroup:
    "875df37c429894d572cb910551ed80c95125bc331288550189c7d1698c439342",
  mixed: "3a53227b9196df98ae9743731d07f4ca2253e2feceef1b496aa530fbd6a232e9",
};

const sha = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** A plan's bytes in the form `PARENT_PLANS` pins: the v3 recipe and none of the fields below. */
const before6 = (plan: ReadingPlan) =>
  sha({
    ...plan,
    recipe: "neuve-reading-v3",
    // Without `symbolRemoved`, `removedAttributed` and `removedHeads`, the bytes are in the form
    // `PARENT_PLANS` pins.
    sections: plan.sections.map(
      ({
        symbolRemoved: _s,
        removedAttributed: _a,
        removedHeads: _h,
        ...rest
      }) => rest,
    ),
    unread: plan.unread.map(
      ({
        symbolRemoved: _s,
        removedAttributed: _a,
        removedHeads: _h,
        ...rest
      }) => rest,
    ),
  });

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

const fullKeyOf = (
  config: PipelineConfig,
  step: Pick<AgentStep<unknown, unknown>, "spec" | "op" | "opVersion">,
  inputs: Record<string, unknown>,
) =>
  Computations.computationKey(
    agentStageSpec(config, step.spec, {
      op: step.op,
      opVersion: step.opVersion,
      inputs,
    }),
  ).key;

/**
 * The key without what the step is offered (`offered`): no key that `PARENT_KEYS` or
 * `PARENT_TABLE` pins has that input, which moves every Assess, Lane review and claim-check key and
 * nothing else, so the comparisons with those pins are made with it set back.
 */
const keyOf = (
  config: PipelineConfig,
  step: Pick<AgentStep<unknown, unknown>, "spec" | "op" | "opVersion">,
  inputs: Record<string, unknown>,
) => {
  const { offered: _offered, ...rest } = inputs;
  return fullKeyOf(config, step, rest);
};

/**
 * The Lane review's inputs as `PARENT_KEYS` and `PARENT_TABLE` key them: its prompt version sixteen
 * lower, its answer version 4 and its turn limit 3.
 */
const beforeRowReading = <
  S extends { readonly opVersion: number; readonly spec: object },
  I extends Record<string, unknown>,
>(
  kind: "assess" | "laneReview",
  step: S,
  inputs: I,
): readonly [S, I] =>
  kind === "laneReview"
    ? [
        {
          ...step,
          opVersion: step.opVersion - 16,
          spec: { ...step.spec, turnLimit: 3 },
        },
        { ...inputs, answer: 4 },
      ]
    : [step, inputs];

/** The step's inputs without the stored form's version, which no key `PARENT_KEYS` pins has. */
const parentInputs = (inputs: Record<string, unknown>) => {
  const { stored: _stored, ...rest } = inputs;
  return rest;
};

/** The claim check's inputs with the excerpt heading used by the parent keys. */
const beforeClaimHeading = (
  step: Pick<AgentStep<unknown, unknown>, "inputs" | "spec">,
) => {
  const { task } = step.spec;
  const body = task.slice(task.indexOf("\n") + 1, task.lastIndexOf("\n"));
  const parentBody = body.replace(
    "The claim's own section and any sections its comment cites",
    "The changed section the claim is about, as the reviewer read it",
  );
  return {
    ...step.inputs,
    task: sha256Hex(dataBlock("verify-evidence", {}, parentBody)),
  };
};

// Turning nothing on must not cold-rebuild every stored reading: against `PARENT_KEYS`, only the
// inputs later commits changed move a key, and setting them back recovers each pin.
test("with default effort settings, the changed reading inputs move their keys and restoring parent inputs recovers them", () => {
  for (const [name, route] of [
    ["opus", OPUS_ROUTE],
    ["sol", SOL_ROUTE],
  ] as const) {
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
    const parent = PARENT_KEYS[name];
    for (const kind of ["assess", "laneReview"] as const) {
      const step = steps[kind];
      expect(step.inputs["stored"]).toBe(READING_STORED_VERSION);
      // With the recipe and the prompt version set back, the stored form's version left out (as
      // above) and the Lane review's further inputs set back (`beforeRowReading`), every other
      // step input, the task text's hash included, is as `PARENT_KEYS` keys it.
      expect(step.inputs["recipe"]).toBe("neuve-reading-v10");
      expect(
        keyOf(
          config,
          // The prompt version seven lower, and the Lane review's further inputs as `PARENT_KEYS`
          // keys them (`beforeRowReading`).
          ...beforeRowReading(
            kind,
            { ...step, opVersion: step.opVersion - 7 },
            { ...parentInputs(step.inputs), recipe: "neuve-reading-v3" },
          ),
        ),
      ).toBe(parent[kind]);
      expect(keyOf(config, step, parentInputs(step.inputs))).not.toBe(
        parent[kind],
      );
      expect(keyOf(config, step, step.inputs)).not.toBe(parent[kind]);
    }
    expect("stored" in steps.claim.inputs).toBe(false);
    expect(keyOf(config, steps.claim, steps.claim.inputs)).not.toBe(
      parent.claim,
    );
    expect(
      keyOf(
        config,
        { ...steps.claim, opVersion: 1 },
        beforeClaimHeading(steps.claim),
      ),
    ).toBe(parent.claim);
    for (const kind of ["assess", "laneReview", "claim"] as const)
      expect(fullKeyOf(config, steps[kind], steps[kind].inputs)).not.toBe(
        keyOf(config, steps[kind], steps[kind].inputs),
      );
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
  expect(keyOf(config, steps.assess, steps.assess.inputs)).not.toBe(
    keyOf(
      defaultConfig(undefined, SOL_ROUTE),
      plain.assess,
      plain.assess.inputs,
    ),
  );
  // The step's key is the one a step setting no effort has on a plain route at high: only the
  // effort it runs at counts.
  const { effort: _effort, ...unset } = plain.assess.spec;
  expect(keyOf(config, steps.assess, steps.assess.inputs)).toBe(
    keyOf(
      defaultConfig(undefined, routeAtEffort(SOL_ROUTE, "high")),
      { ...plain.assess, spec: unset },
      plain.assess.inputs,
    ),
  );
  for (const kind of ["laneReview", "claim"] as const)
    expect(keyOf(config, steps[kind], steps[kind].inputs)).toBe(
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
  expect(keyOf(sol, risky.assess, risky.assess.inputs)).toBe(
    keyOf(sol, plain.assess, plain.assess.inputs),
  );
  expect(risky.claim.spec.effort).toBe("high");
  expect(keyOf(sol, risky.claim, risky.claim.inputs)).not.toBe(
    keyOf(sol, plain.claim, plain.claim.inputs),
  );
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

/**
 * The first group's Assess, Lane review and claim-check keys for every route the tables name, by
 * risk and plain, in the order of the table `PARENT_TABLE` pins. With `before9`, Assess and Lane
 * review are keyed with the reading recipe (v8), prompt versions (each two lower) and stored
 * version (2) that `PARENT_TABLE` pins, and the Lane review also with its further inputs as
 * `beforeRowReading` sets them. Both tables use the parent claim heading to compare effort.
 */
const keyTable = (before9 = false) => {
  const keyed = (
    config: PipelineConfig,
    step: Pick<
      AgentStep<unknown, unknown>,
      "spec" | "op" | "opVersion" | "inputs"
    >,
    kind: "assess" | "laneReview",
  ) =>
    before9
      ? keyOf(
          config,
          // The Lane review's further inputs as `PARENT_TABLE` keys them (`beforeRowReading`).
          ...beforeRowReading(
            kind,
            { ...step, opVersion: step.opVersion - 2 },
            { ...step.inputs, recipe: "neuve-reading-v8", stored: 2 },
          ),
        )
      : keyOf(config, step, step.inputs);
  const out: Record<
    string,
    { assess: string; laneReview: string; claim: string }
  > = {};
  for (const [name, base] of [
    ["opus", OPUS_ROUTE],
    ["sol", SOL_ROUTE],
  ] as const)
    for (const effort of ["low", "medium", "high"] as const)
      for (const entries of ["none", "assess", "both"] as const)
        for (const byRisk of [false, true]) {
          const config = defaultConfig(
            undefined,
            routeOf(base, effort, entries),
          );
          const steps = stepsOf(
            readingTaskInputs(
              mixedPlan,
              "plan-key",
              KEYS,
              config.route,
              byRisk ? readingEfforts(mixedPlan, mixedHunks) : undefined,
            ),
          );
          out[`${name}.${effort}.${entries}.${byRisk ? "by-risk" : "plain"}`] =
            {
              assess: keyed(config, steps.assess, "assess"),
              laneReview: keyed(config, steps.laneReview, "laneReview"),
              claim: keyOf(
                config,
                before9 ? { ...steps.claim, opVersion: 1 } : steps.claim,
                beforeClaimHeading(steps.claim),
              ),
            };
        }
  return out;
};

// `PARENT_TABLE`: a later commit's effort table than `PARENT_KEYS` (reading recipe v8) with the
// current stage key; `PARENT_MOVED`: the entries changed by the medium default. The table pin is
// the sha256 of its JSON.
const PARENT_TABLE =
  "8b8fb9ba8880e1c923595277975050832a6f69f480a8f207596d168ca83cda91";
const PARENT_MOVED = {
  "opus.high.none.plain": {
    assess: "fe53e827ba34b761a63ed2ddefadb21709359ad5b8dac2f30c620187e804a8fc",
    laneReview:
      "04e54a4ed18728f7aa5070e70536e07115e7798757647f19ed1b4a990d0d8646",
  },
  "opus.high.assess.plain": {
    laneReview:
      "04e54a4ed18728f7aa5070e70536e07115e7798757647f19ed1b4a990d0d8646",
  },
  "sol.high.none.plain": {
    assess: "6f643b3956107f369976be24cbfb7bbb935656bad632702e2a55aba3849a2243",
    laneReview:
      "ef486b2814b471e19f11d5e88c5eec1d2f6ead759efb04748ba24ae4eba8d4c8",
  },
  "sol.high.assess.plain": {
    laneReview:
      "ef486b2814b471e19f11d5e88c5eec1d2f6ead759efb04748ba24ae4eba8d4c8",
  },
} as const;

// Stored answers at high are never served for a medium reading, or the reverse; and only the
// readings whose effort moved key apart.
test("on a high route, the medium default moves only the keys of readings whose effort changes", () => {
  // The parent table uses the earlier prompt versions of all three steps.
  const now = keyTable();
  const table = keyTable(true);
  for (const [at, keys] of Object.entries(now)) {
    expect(keys.assess).not.toBe(table[at]!.assess);
    expect(keys.laneReview).not.toBe(table[at]!.laneReview);
    expect(keys.claim).not.toBe(table[at]!.claim);
  }
  for (const [at, moved] of Object.entries(PARENT_MOVED)) {
    const medium = table[at.replace(".high.", ".medium.")]!;
    for (const [kind, parent] of Object.entries(moved) as Array<
      ["assess" | "laneReview", string]
    >) {
      expect(table[at]![kind]).not.toBe(parent);
      // The effort it runs at is all that keys it: a medium reading on a medium route.
      expect(table[at]![kind]).toBe(medium[kind]);
    }
  }
  // An Assess whose entry names high keeps its key.
  expect(table["opus.high.assess.plain"]!.assess).toBe(
    PARENT_MOVED["opus.high.none.plain"].assess,
  );
  // Restoring the moved entries recovers the pinned table.
  const restored = Object.fromEntries(
    Object.entries(table).map(([at, keys]) => [
      at,
      { ...keys, ...(PARENT_MOVED as Record<string, object>)[at] },
    ]),
  );
  expect(sha(restored)).toBe(PARENT_TABLE);
});

const risk = riskRange();
const riskHunks = new Map(risk.hunks.map((hunk) => [hunk.hunkId, hunk]));
const riskPlan = (split: boolean): ReadingPlan =>
  planReadings({
    hunks: risk.hunks,
    structures: risk.structures,
    ...(split ? { split: "by-risk" as const } : {}),
  });

// The split exists only when asked for.
test("off, the plan is the one PARENT_PLANS pins byte for byte; on, a file's flagged and top-quarter sections are packed apart from its plain ones, each group of one class, at the rule's efforts", () => {
  // Off: the bytes `PARENT_PLANS` pins.
  expect(before6(riskPlan(false))).toBe(PARENT_PLANS.risk);
  expect(
    before6(
      planReadings({
        hunks: risk.hunks,
        structures: risk.structures,
        bounds: { maxItems: 1 },
      }),
    ),
  ).toBe(PARENT_PLANS.riskOnePerGroup);
  expect(before6(mixedPlan)).toBe(PARENT_PLANS.mixed);
  // Off, the riskRange is one group.
  expect(riskPlan(false).groups).toHaveLength(1);

  const on = riskPlan(true);
  const facts = readingEfforts(on, riskHunks);
  const sectionOf = new Map(on.sections.map((s) => [s.key, s]));
  const names = (keys: ReadonlyArray<string>) =>
    keys.map((k) => `${sectionOf.get(k)!.path}:${sectionOf.get(k)!.name}`);
  expect(on.sections).toEqual(riskPlan(false).sections);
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
