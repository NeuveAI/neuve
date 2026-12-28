import { z } from "zod";
import { ScopeItemId } from "./envelope.ts";

/**
 * The harness's stage and run telemetry as Records holds it:
 * `stage.completed@1` carries one `StageTelemetry`, `run.completed@1` the `RunReceipt`. Both are
 * metadata only: usage, timing, counts and the route, never prompt or tool content. Costs are USD
 * computed from usage and the price table frozen with the route.
 */

const count = z.int().min(0);
const shortText = z.string().min(1).max(512);
const note = z.string().min(1).max(2_000);

/** Completed calls keep their established meaning; errors and aborts are separate attempts. */
export const ModelCallCounts = z.strictObject({
  modelCalls: count,
  failedModelCalls: count,
  abortedModelCalls: count,
});

/** One call's or one stage's token usage with the cache-write durations, from the provider's raw usage; `thinking` is part of `output` when reported. */
export const CallTokenUsage = z.strictObject({
  input: count,
  cacheWrite5m: count,
  cacheWrite1h: count,
  cacheRead: count,
  output: count,
  thinking: count.optional(),
});

/** Thinking is already included in output. */
export function countTokens(usage: CallTokenUsage): number {
  return (
    usage.input +
    usage.output +
    usage.cacheRead +
    usage.cacheWrite5m +
    usage.cacheWrite1h
  );
}

export function hasTokenCounts(usage: CallTokenUsage): boolean {
  return countTokens(usage) > 0;
}

/** A subset needs its own counters only when the other calls supplied partial counts. */
const measured = z
  .strictObject({
    calls: count,
    costUsd: z.number().nonnegative().nullable(),
    usage: CallTokenUsage.optional(),
  })
  .refine((part) =>
    part.usage
      ? hasTokenCounts(part.usage) === part.calls > 0 &&
        (part.calls > 0 || part.costUsd === null)
      : part.calls > 0,
  );

function matchesUsage(
  total: CallTokenUsage,
  part: CallTokenUsage | undefined,
  requireRemainder = true,
) {
  if (!part) return hasTokenCounts(total);
  const fields = [
    "input",
    "cacheRead",
    "cacheWrite5m",
    "cacheWrite1h",
    "output",
  ] as const;
  const thinking = part.thinking ?? 0;
  const otherThinking = (total.thinking ?? 0) - thinking;
  return (
    fields.every((key) => part[key] <= total[key]) &&
    (!requireRemainder || fields.some((key) => part[key] < total[key])) &&
    thinking <= part.output &&
    otherThinking >= 0 &&
    otherThinking <= total.output - part.output
  );
}

/** Completed billing lives on the receipt. An optional subset accounts for mixed coverage. */
export const ModelCallAttempts = ModelCallCounts.extend({
  /** Confirmed Claude plan turns, including retries already in the receipt's usage. */
  subscription: z
    .strictObject({ calls: count, usage: CallTokenUsage })
    .optional(),
  completedMeasured: measured.optional(),
  failedUsage: CallTokenUsage,
  failedCostUsd: z.number().min(0).nullable(),
  failedMeasured: measured.optional(),
  abortedUsage: CallTokenUsage,
  abortedCostUsd: z.number().min(0).nullable(),
  abortedMeasured: measured.optional(),
})
  .refine(
    (attempts) =>
      (!attempts.completedMeasured ||
        attempts.completedMeasured.calls < attempts.modelCalls) &&
      (["failed", "aborted"] as const).every((kind) => {
        const subset = attempts[`${kind}Measured`];
        return (
          !subset ||
          (subset.calls < attempts[`${kind}ModelCalls`] &&
            attempts[`${kind}CostUsd`] === null &&
            matchesUsage(attempts[`${kind}Usage`], subset.usage))
        );
      }),
    "a measured subset must leave incomplete calls and no full cost",
  )
  .refine(
    (attempts) =>
      !attempts.subscription ||
      (hasTokenCounts(attempts.subscription.usage) &&
        attempts.subscription.calls <=
          attempts.modelCalls +
            attempts.failedModelCalls +
            attempts.abortedModelCalls &&
        !attempts.completedMeasured &&
        (["failed", "aborted"] as const).every(
          (kind) =>
            !attempts[`${kind}Measured`] &&
            attempts[`${kind}CostUsd`] === null &&
            !hasTokenCounts(attempts[`${kind}Usage`]),
        )),
    "plan calls share turn usage and cannot also have separate attempt charges",
  );
export type ModelCallAttempts = z.infer<typeof ModelCallAttempts>;

/** Separate counters must describe the same completed calls and never price them twice. */
export function matchesCompletedCalls(
  attempts: ModelCallAttempts,
  completed: Pick<StageTelemetry, "modelCalls" | "usage" | "costUsd">,
) {
  return (
    attempts.modelCalls === completed.modelCalls &&
    (!attempts.subscription ||
      (completed.costUsd === null &&
        matchesUsage(completed.usage, attempts.subscription.usage, false))) &&
    (!attempts.completedMeasured ||
      (completed.costUsd === null &&
        matchesUsage(completed.usage, attempts.completedMeasured.usage)))
  );
}

/** A stage's outcome: its output was computed, found stored, cut off at 9:45, never started, or a stub. */
export const StageStatus = z.enum([
  "computed",
  "reused",
  "interrupted",
  "skipped",
  "stub",
]);

/** What ended an agent's loop. */
export const EndedBy = z.enum([
  "submit",
  "turn-limit",
  "ceiling",
  "continuations",
  "overflow",
  "timeout",
]);

/** An agent's turns against its ruled limit and whether the final generation ran. */
export const AgentTurns = z.strictObject({
  turnsUsed: count,
  turnLimit: z.int().min(1),
  ruledLimit: shortText.optional(),
  limitReached: z.boolean(),
  finalGeneration: z.boolean(),
  endedBy: EndedBy,
  resumedTurns: count,
  restarted: z.boolean(),
});

/** One stage's telemetry: wall time against its expected time, turns, calls, tokens and cost. */
export const StageTelemetry = z.strictObject({
  stage: shortText,
  agent: shortText,
  status: StageStatus,
  wallMs: count,
  expectedMs: count.optional(),
  turns: AgentTurns.optional(),
  modelCalls: count,
  usage: CallTokenUsage,
  /** Null when the route has no per-token price or the token totals are incomplete. */
  costUsd: z.number().min(0).nullable(),
  note: note.optional(),
});

/** Names the condition independently of the unit and the gap's clipped display text. */
export const ConditionGap = z.strictObject({
  conditionId: ScopeItemId,
  reason: z.enum(["missing", "refuted", "unconfirmed"]),
});
export type ConditionGap = z.infer<typeof ConditionGap>;

/** A gap the run recorded, as the receipt lists it; each is also its own `gap.disclosed@1` unless the harness keeps it out of the packet as plumbing. */
export const ReceiptGap = z.strictObject({
  stage: shortText,
  agent: shortText.optional(),
  kind: shortText,
  detail: note,
  condition: ConditionGap.optional(),
});

/**
 * Unit counts at 10, 20 and 40 lines: how many units the range would have at each
 * unchanged-line gap. Only the run knows them, so the receipt carries them. The other review counts
 * (lanes, uncited dispositions, test and proof signs, merges and splits) are facts of the cycle's
 * events, so they have one definition, in the projections, and are read from there
 * (`ReviewStats.reviewStats`), never copied onto the receipt.
 */
export const UnitCounts = z.strictObject({
  at10: count,
  at20: count,
  at40: count,
});

/**
 * The run receipt. The run, its range and its cycle are the event's attribution, not copied
 * here. `stubSettings` is the harness's development configuration, stored without interpretation.
 */
export const RunReceipt = z.strictObject({
  runKey: z.string().regex(/^[0-9a-f]{64}$/),
  generation: z.int().min(0).max(1_000),
  jobSeq: z.int().min(1),
  route: z
    .strictObject({
      provider: shortText,
      model: shortText,
      effort: shortText,
      maxOutputTokens: z.int().min(1),
      contextCeiling: z.int().min(1),
      callsInFlight: z.int().min(1),
      callsInFlightMin: z.int().min(1).optional(),
      callsInFlightMax: z.int().min(1).optional(),
      configuredCallsInFlight: z.int().min(1).optional(),
      budgetFloor: z.boolean().optional(),
      /** The variable that supplied the key, never its value. */
      credentialVariable: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,127}$/)
        .optional(),
      /** A sign-in, a deployment-bound key, or explicitly keyless. */
      credentialSource: z
        .enum(["neuve-sign-in", "endpoint-key", "none"])
        .optional(),
      deployment: shortText.optional(),
      actualModel: shortText.optional(),
      account: z
        .strictObject({
          name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
          kind: z.enum([
            "claude-subscription",
            "anthropic-api-key",
            "chatgpt-subscription",
            "openai-api-key",
          ]),
        })
        .optional(),
      organization: shortText.nullable(),
      price: z.record(z.string().min(1).max(64), z.number().min(0)),
    })
    .refine(
      (route) =>
        route.provider === "compatible"
          ? route.deployment !== undefined &&
            route.credentialVariable === undefined &&
            route.account === undefined &&
            (route.credentialSource === "none" ||
              route.credentialSource === "endpoint-key")
          : route.deployment === undefined &&
            route.actualModel === undefined &&
            (route.credentialSource === undefined ||
              route.credentialSource === "neuve-sign-in") &&
            ((route.provider === "claude" &&
              route.account?.kind === "claude-subscription" &&
              route.credentialVariable === undefined &&
              route.credentialSource === undefined) ||
              (route.credentialVariable === undefined) !==
                (route.credentialSource === undefined)),
      "A route identifies its credential, keyless deployment or Claude subscription account.",
    ),
  outcome: z.enum(["completed", "timed-out"]),
  timeout: z.strictObject({
    lifetimeMs: z.int().min(1),
    cutoffAt: z.iso.datetime(),
    reached: z.boolean(),
    published: z.array(shortText).max(512),
    disclosed: z
      .array(
        z.strictObject({
          stage: shortText,
          status: StageStatus,
          note: note.optional(),
        }),
      )
      .max(512),
  }),
  timing: z.strictObject({
    enqueuedAt: z.iso.datetime(),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime(),
    wallMs: count,
    queueWaitMs: z.int(),
    attempts: count,
  }),
  stages: z.array(StageTelemetry).max(512),
  totals: z.strictObject({
    modelCalls: count,
    retries: count,
    usage: CallTokenUsage,
    /** Null when the route has no per-token price or the token totals are incomplete. */
    costUsd: z.number().min(0).nullable(),
  }),
  gaps: z.array(ReceiptGap).max(256),
  disclosures: z.array(note).max(32),
  /** Absent until Assemble groups units; never reported as zeros. */
  unitCounts: UnitCounts.optional(),
  /** What the receipt cannot measure and why, instead of zeros. */
  notMeasured: z.record(z.string().min(1).max(64), note),
  stubSettings: z.json().optional(),
  /**
   * Set when the receipt's lists would take its event past the 64 KB payload cap: the lists are then
   * empty here and held whole by the event's `lists` blob (`ReceiptLists`), and these are their sizes.
   */
  listsByReference: z
    .strictObject({
      stages: count,
      gaps: count,
      published: count,
      disclosed: count,
    })
    .optional(),
});

/**
 * The receipt's lists, as the `lists` blob of a `run.completed@1` too large to carry them holds them.
 * The blob is not bound by the event's 64 KB payload, so its lists take the receipt's item shapes
 * with caps sized for the largest real pull requests: a timed-out run over a range of 115
 * units disclosed 320 gaps, past the inline cap of 256.
 */
const LIST_MAX = 65_536;
export const ReceiptLists = z.strictObject({
  stages: RunReceipt.shape.stages.element.array().max(LIST_MAX),
  gaps: RunReceipt.shape.gaps.element.array().max(LIST_MAX),
  published: RunReceipt.shape.timeout.shape.published.element
    .array()
    .max(LIST_MAX),
  disclosed: RunReceipt.shape.timeout.shape.disclosed.element
    .array()
    .max(LIST_MAX),
});

export type CallTokenUsage = z.infer<typeof CallTokenUsage>;
export type StageTelemetry = z.infer<typeof StageTelemetry>;
export type RunReceipt = z.infer<typeof RunReceipt>;
export type UnitCounts = z.infer<typeof UnitCounts>;
export type ReceiptLists = z.infer<typeof ReceiptLists>;
