import { judgementCounts } from "./judgement-trace.ts";
import { effectiveCutoffAt } from "./run-schedule.ts";

import { z } from "zod";
import {
  CallUsage as RuntimeCallUsage,
  type RuntimeEvent,
} from "@neuve/runtime";
import { contractUsage } from "./pi/stages/contract-schema.ts";

import { Clock, Effect } from "effect";
import {
  Blobs,
  Identity,
  type IdempotencyConflict,
  type PublishedPackets,
  Log,
  canonicalJson,
  mintUlid,
  sha256Hex,
} from "@neuve/records-core";
import {
  ConditionGap,
  countTokens,
  hasTokenCounts,
  matchesCompletedCalls,
  PAYLOAD_MAX_BYTES,
  ReceiptLists,
  RunReceipt,
  type CallTokenUsage,
  type ModelCallAttempts,
  type Range,
  type StageTelemetry,
} from "@neuve/records-schema";
import { type Stage } from "./budget.ts";
import type { PipelineConfig } from "./config.ts";
type FinderStatus = "completed" | "cutoff" | "stopped" | "skipped" | "failed";
import type { StageRecord } from "./pipeline.ts";
import {
  routeAccount,
  reviewRouteRef,
  addUsage,
  costOf,
  zeroUsage,
  type CallUsage,
} from "./route.ts";
import type { RunLog, RunLogRecord } from "./run-log.ts";

/**
 * The run receipt: route, key
 * variable and organisation; tokens and cost by stage; turns per agent against the ruled limits;
 * whether the final generation ran; actual against expected time; the timeout outcome;
 * queue wait, retries and wall time. Records holds it as `run.completed@1` and each stage as
 * `stage.completed@1`; the run log keeps a copy for telemetry. The counts that are facts of the
 * cycle's events (the signs on test and proof findings, units of high complexity with a gap on
 * ease of validation in human-suggested, and merges and splits) are read from Records' projections
 * (`review-stats.ts`), never copied here. The unit counts at 10, 20 and 40 lines come from the run
 * log's `assemble.grouping` rows; a run without them says they are not measured rather than
 * reporting zeros.
 */

/** The expected time of each code stage; the agent stages have none. */
export const EXPECTED_MS: Readonly<Partial<Record<Stage, number>>> = {
  precompute: 15_000,
  publish: 15_000,
  link: 15_000,
};

/** A receipt with the run, range and cycle its `run.completed@1` event carries as attribution. */
export type CallAttemptCounts = Partial<Omit<ModelCallAttempts, "modelCalls">>;
export type StageCallTelemetry = StageTelemetry & CallAttemptCounts;

export type Receipt = Omit<RunReceipt, "stages" | "totals"> & {
  readonly stages: StageCallTelemetry[];
  readonly totals: RunReceipt["totals"] & CallAttemptCounts;
  readonly type: "receipt";
  readonly runId: string;
  readonly range: Range;
  readonly cycleId: string;
};

export interface ReceiptInput {
  readonly runId: string;
  readonly runKey: string;
  readonly generation: number;
  readonly jobSeq: number;
  readonly range: Range;
  readonly cycleId: string;
  readonly config: PipelineConfig;
  readonly enqueuedAt: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly stages: ReadonlyArray<StageRecord>;
  readonly records: ReadonlyArray<RunLogRecord>;
}

/** Older calls have no dispatch marker. Only a confirmed local stop can be excluded. */
const providerCall = (record: RunLogRecord) =>
  record.type === "model.call" && record["dispatched"] !== false;

/** Refusals consume completed turns; older logs kept only the raw provider stop reason. */
export const isCompletedModelCall = (record: RunLogRecord) =>
  providerCall(record) &&
  record["finishReason"] !== "aborted" &&
  (record["finishReason"] !== "error" ||
    record["refused"] === true ||
    (record["refused"] === undefined &&
      (record["stopReason"] === "refusal" ||
        record["stopReason"] === "incomplete.content_filter")));

function groupCalls(records: readonly RunLogRecord[]) {
  const failed: RunLogRecord[] = [];
  const aborted: RunLogRecord[] = [];
  const completed: RunLogRecord[] = [];
  for (const record of records) {
    if (!providerCall(record)) continue;
    if (isCompletedModelCall(record)) completed.push(record);
    else if (record["finishReason"] === "aborted") aborted.push(record);
    else failed.push(record);
  }
  const counts = {
    modelCalls: completed.length,
    failedModelCalls: failed.length,
    abortedModelCalls: aborted.length,
  };
  return { counts, completed, failed, aborted };
}

export const modelCallCounts = (records: readonly RunLogRecord[]) =>
  groupCalls(records).counts;

const attemptUsage = RuntimeCallUsage.strip();

const callFields = (
  records: readonly RunLogRecord[],
  config: PipelineConfig,
) => {
  const { counts, completed, failed, aborted } = groupCalls(records);
  // Claude's running totals already include retries.
  if (config.route.provider === "claude") {
    return { ...counts, ...turnUsage(records), costUsd: null };
  }
  const amounts = (group: readonly RunLogRecord[]) => {
    let calls = 0;
    let measured = zeroUsage;
    let partial = zeroUsage;
    for (const record of group) {
      const value = attemptUsage.safeParse(record["usage"]).data;
      if (!value || !hasTokenCounts(value)) continue;
      if (record["partialUsage"] === true) {
        partial = addUsage(partial, value);
      } else {
        calls++;
        measured = addUsage(measured, value);
      }
    }
    const complete = calls === group.length;
    const costUsd = calls || complete ? usd(config, measured) : null;
    // Usually the unmeasured calls have no counters. Only split out a subset when they supplied some.
    const subset = hasTokenCounts(partial)
      ? { usage: tokenUsage(measured) }
      : undefined;
    return {
      usage: tokenUsage(addUsage(measured, partial)),
      costUsd: complete ? costUsd : null,
      measured:
        !complete && (calls || subset)
          ? { calls, costUsd, ...subset }
          : undefined,
    };
  };
  const done = amounts(completed);
  const fields = {
    modelCalls: counts.modelCalls,
    usage: done.usage,
    costUsd: done.costUsd,
    ...(done.measured && { completedMeasured: done.measured }),
  };
  if (!failed.length && !aborted.length) return fields;
  const errors = amounts(failed),
    stops = amounts(aborted);
  return {
    ...fields,
    failedModelCalls: counts.failedModelCalls,
    abortedModelCalls: counts.abortedModelCalls,
    failedUsage: errors.usage,
    failedCostUsd: errors.costUsd,
    ...(errors.measured && { failedMeasured: errors.measured }),
    abortedUsage: stops.usage,
    abortedCostUsd: stops.costUsd,
    ...(stops.measured && { abortedMeasured: stops.measured }),
  };
};

export const hasAttemptCounts = (value: CallAttemptCounts) =>
  !!(
    value.subscription ||
    value.completedMeasured ||
    value.failedModelCalls ||
    value.abortedModelCalls
  );

export const callAttemptTelemetry = (
  value: { readonly modelCalls: number } & CallAttemptCounts,
): ModelCallAttempts => ({
  modelCalls: value.modelCalls,
  ...(value.subscription && { subscription: value.subscription }),
  ...(value.completedMeasured && {
    completedMeasured: value.completedMeasured,
  }),
  failedModelCalls: value.failedModelCalls ?? 0,
  abortedModelCalls: value.abortedModelCalls ?? 0,
  failedUsage: value.failedUsage ?? tokenUsage(zeroUsage),
  failedCostUsd: value.failedCostUsd ?? null,
  ...(value.failedMeasured && { failedMeasured: value.failedMeasured }),
  abortedUsage: value.abortedUsage ?? tokenUsage(zeroUsage),
  abortedCostUsd: value.abortedCostUsd ?? null,
  ...(value.abortedMeasured && { abortedMeasured: value.abortedMeasured }),
});
/** Attempt fields live only on the separate counters event, keeping stage and run payloads stable. */
const completedFields = <T extends CallAttemptCounts>({
  subscription: _subscription,
  completedMeasured: _completedMeasured,
  failedModelCalls: _failed,
  abortedModelCalls: _aborted,
  failedUsage: _failedUsage,
  failedCostUsd: _failedCost,
  failedMeasured: _failedMeasured,
  abortedUsage: _abortedUsage,
  abortedCostUsd: _abortedCost,
  abortedMeasured: _abortedMeasured,
  ...completed
}: T) => completed;

export const legacyStageTelemetry = (
  stage: StageCallTelemetry,
): StageTelemetry => completedFields(stage);

const turnUsage = (records: ReadonlyArray<RunLogRecord>) => {
  const ledger = z.object({
    contextKey: z.string(),
    at: z.iso.datetime({ offset: true }),
    turnId: z.string(),
    model: z.string(),
    scope: z.enum(["request", "turn"]),
    revision: z.int().nonnegative(),
    usage: RuntimeCallUsage,
    subscription: z.boolean().optional(),
  });
  const key = (record: RunLogRecord) =>
    JSON.stringify([record["contextKey"], record["turnId"]]);
  const turns = new Map<string, z.infer<typeof ledger>[]>();
  for (const record of records) {
    if (record.type !== "runtime.usage") continue;
    const id = key(record);
    const entries = turns.get(id) ?? [];
    entries.push(ledger.parse(record));
    turns.set(id, entries);
  }
  let total = zeroUsage;
  let plan = zeroUsage;
  const confirmed = new Set<string>();
  for (const [id, entries] of turns) {
    const events = entries
      .sort((a, b) => a.revision - b.revision)
      .map(
        ({
          contextKey: _context,
          revision: _revision,
          ...usage
        }): RuntimeEvent => ({ type: "usage", costUsd: null, ...usage }),
      );
    const amount = contractUsage({ events });
    total = addUsage(total, amount);
    // A snapshot can cover earlier requests. Never assign a mixed or unconfirmed turn to a plan.
    if (entries.every((entry) => entry.subscription === true)) {
      confirmed.add(id);
      plan = addUsage(plan, amount);
    }
  }
  const usage = tokenUsage(total);
  if (!hasTokenCounts(plan)) return { usage };
  const calls = records.filter(
    (record) => providerCall(record) && confirmed.has(key(record)),
  ).length;
  return { usage, subscription: { calls, usage: tokenUsage(plan) } };
};

/** Usage as Records stores it: thinking only when the provider reported it. */
const tokenUsage = (usage: CallUsage): CallTokenUsage => ({
  input: usage.input,
  cacheWrite5m: usage.cacheWrite5m,
  cacheWrite1h: usage.cacheWrite1h,
  cacheRead: usage.cacheRead,
  output: usage.output,
  ...(usage.thinking === undefined ? {} : { thinking: usage.thinking }),
});

const usd = (config: PipelineConfig, usage: CallUsage) =>
  costOf(config.route, usage);

/**
 * One stage's telemetry from its record and the run log's model calls for its agent: what
 * `stage.completed@1` carries and the receipt lists.
 */
export const stageTelemetry = (
  stage: StageRecord,
  records: ReadonlyArray<RunLogRecord>,
  config: PipelineConfig,
): StageCallTelemetry => {
  const agent = stage.agent ?? stage.stage;
  const own = records.filter(
    (record) =>
      (record.type === "model.call" || record.type === "runtime.usage") &&
      record["agent"] === agent,
  );
  const result = stage.agentResult;
  const limit =
    result === undefined
      ? undefined
      : {
          turns: result.turnLimit,
          per:
            stage.stage === "find"
              ? "finder"
              : stage.stage === "verify"
                ? "finding"
                : "agent",
        };
  return {
    stage: stage.stage,
    agent,
    status: stage.status,
    wallMs: Math.max(0, Math.round(stage.wallMs)),
    // A stage's code step beside its agents (the change map, the partition plan) has no expectation.
    ...(stage.agent !== undefined &&
    stage.agent !== stage.stage &&
    stage.agentResult === undefined
      ? {}
      : { expectedMs: EXPECTED_MS[stage.stage] }),
    ...(result === undefined
      ? {}
      : {
          turns: {
            turnsUsed: result.turnsUsed,
            turnLimit: result.turnLimit,
            ...(limit === undefined
              ? {}
              : { ruledLimit: `${limit.turns} per ${limit.per}` }),
            limitReached: result.turnsUsed >= result.turnLimit,
            finalGeneration: result.finalGeneration,
            endedBy: result.endedBy,
            resumedTurns: result.resumedTurns,
            restarted: result.restarted,
          },
        }),
    ...callFields(own, config),
    ...(stage.note === undefined ? {} : { note: stage.note.slice(0, 2_000) }),
  };
};

/**
 * The Verifies the review's stages do not list: each started when its finding was recorded, for a
 * claim its finder's final list does not hold. Its own `stage` row, when it wrote
 * one, is in the run log and its calls are in the totals, but it is no stage of the review, so
 * readers of `stages` (the timeout, what was published) never see it.
 * The receipt says once, in counts only, how much of the totals is theirs; absent when every Verify
 * was used.
 */
const unusedVerifyNote = (
  stages: ReadonlyArray<StageRecord>,
  records: ReadonlyArray<RunLogRecord>,
): string | undefined => {
  const listed = new Set(stages.map((stage) => stage.agent ?? stage.stage));
  // From its `stage` row or its model calls: a step that ends by failing or a thrown fault writes no
  // `stage` row, and its calls are still in the totals (the finder counts them the same way).
  const unused = new Set(
    records.flatMap((record) => {
      const agent = record["agent"];
      return (record.type === "stage" || record.type === "model.call") &&
        typeof agent === "string" &&
        agent.startsWith("verify.") &&
        !listed.has(agent)
        ? [agent]
        : [];
    }),
  );
  if (unused.size === 0) return undefined;
  const counts = modelCallCounts(
    records.filter(
      (record) =>
        record.type === "model.call" &&
        typeof record["agent"] === "string" &&
        unused.has(record["agent"]),
    ),
  );
  const steps =
    unused.size === 1
      ? "1 Verify step ran for a claim its finder's final list does not hold, so it gave no verdict and no stage row lists it"
      : `${unused.size} Verify steps ran for claims their finders' final lists do not hold, so they gave no verdict and no stage row lists them`;
  const attempts =
    counts.failedModelCalls || counts.abortedModelCalls
      ? ` (failed attempts: ${counts.failedModelCalls}, aborted: ${counts.abortedModelCalls})`
      : "";
  return `${steps}; model calls of the totals that are theirs: ${counts.modelCalls}${attempts}`;
};

const text = (value: unknown, fallback: string) =>
  typeof value === "string" && value !== "" ? value.slice(0, 2_000) : fallback;

/**
 * The run's one disclosure that the change's history is not consulted, once per run, never per
 * unit.
 */
export const HISTORY_DISCLOSURE =
  "The change's history (earlier commits, reviews and bugs) wasn't consulted: Neuve doesn't read it yet, so it moves no unit's lane.";
/** How the receipt names a finder's step's end (`FinderStatus`); undefined for no known status. */
const finderStatusLabel = (status: FinderStatus): string => {
  switch (status) {
    case "completed":
      return "completed";
    case "cutoff":
      return "cut at the cut-off";
    case "stopped":
      return "stopped";
    case "skipped":
      return "skipped";
    case "failed":
      return "failed";
  }
};
const labelOf = (value: unknown) =>
  typeof value === "string"
    ? (finderStatusLabel(value as FinderStatus) as string | undefined)
    : undefined;
/**
 * Each finder's end, as the run log's last `finders.ended` row has it (only run logs of the
 * retired whole-range Find stage hold one): one disclosed line,
 * `<lens>: find <status>, Verify <status>` per finder, and whether a follow-on runs it again.
 * Absent without that row.
 */
export const findersEndedLine = (records: ReadonlyArray<RunLogRecord>) => {
  const row = records.filter((r) => r.type === "finders.ended").at(-1);
  const finders = row?.["finders"];
  if (!Array.isArray(finders) || finders.length === 0) return undefined;
  const parts = finders.map((entry: Record<string, unknown>) => {
    const find = labelOf(entry["find"]) ?? "unknown";
    const verify = labelOf(entry["verify"]) ?? "unknown";
    return `${text(entry["lens"], "a finder")}: find ${find}, Verify ${verify}${entry["again"] === true ? " (a follow-on runs it again)" : ""}`;
  });
  return `Finders: ${parts.join("; ")}.`;
};
/**
 * The receipt's line when any finder of the retired Find stage answered at its own time limit (the
 * last `finders.ended` row says `atLimit`); undefined otherwise.
 */
export const findersAtLimitLine = (records: ReadonlyArray<RunLogRecord>) =>
  records.filter((r) => r.type === "finders.ended").at(-1)?.["atLimit"] === true
    ? "The finders answered at their time limit."
    : undefined;
/**
 * The unit counts at 10, 20 and 40 lines from the run log's `assemble.grouping` rows: one per
 * candidate batch, the last one when a resumed attempt wrote it again; absent when no batch was assembled.
 */
const unitCountsOf = (records: ReadonlyArray<RunLogRecord>) => {
  const byCandidate = new Map<string, RunLogRecord>();
  for (const record of records)
    if (record.type === "assemble.grouping")
      byCandidate.set(String(record["candidate"]), record);
  if (byCandidate.size === 0) return undefined;
  const sum = (field: string) =>
    [...byCandidate.values()].reduce(
      (total, record) => total + Number(record[field] ?? 0),
      0,
    );
  return { at10: sum("at10"), at20: sum("at20"), at40: sum("at40") };
};

/** Only a gap with an explicit condition ID and reason can be grouped across units. */
export const conditionGapOf = (
  record: RunLogRecord | Receipt["gaps"][number],
) =>
  (!("type" in record) || record.type === "gap") &&
  record["kind"] === "review-gap"
    ? ConditionGap.safeParse(record["condition"]).data
    : undefined;

/** For a single run, keep one notice per condition and reason, including across resumed attempts. */
export const distinctConditionGaps = (
  shown?: PublishedPackets.PublishedConditions,
) => {
  const seen = new Set(
    shown?.rows.flatMap(({ conditionId, gaps }) =>
      gaps.map(({ reason }) => canonicalJson({ conditionId, reason })),
    ),
  );
  return (record: RunLogRecord | Receipt["gaps"][number]) => {
    const condition = conditionGapOf(record);
    if (!condition) return true;
    const key = canonicalJson(condition);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
};

export const buildReceipt = (input: ReceiptInput): Receipt => {
  const { config, records } = input;
  const observed = records
    .filter((r) => r.type === "budget.receipt")
    .flatMap((r) => {
      const parsed = z
        .object({
          limit: z.number().int().min(1).max(32),
          floor: z.number().min(0).max(1),
        })
        .safeParse(r);
      return parsed.success ? [parsed.data] : [];
    });
  const actualLimit = observed.at(-1)?.limit;
  const usedFloor =
    observed.some((r) => r.floor === 1) ||
    records.some((r) => r.type === "budget.floor" && r.floor === 1);
  const calls = records.filter(providerCall);
  const attempts = records.filter((record) => record.type === "run.started");
  const preflight = [...records]
    .reverse()
    .find((record) => record.type === "preflight");
  const gaps = records
    .filter((record) => record.type === "gap")
    .filter(distinctConditionGaps());
  const cutoff = effectiveCutoffAt(input.startedAt, config.budgets);
  const cutShort = (stage: StageRecord) =>
    stage.status === "interrupted" || stage.status === "skipped";
  const timedOut = input.stages.some(cutShort);
  const organization = preflight?.["organization"];
  const unitCounts = unitCountsOf(records);
  const account = routeAccount(config.route);
  const credential = (() => {
    const route = config.route;
    switch (route.provider) {
      case "anthropic":
        return { credentialVariable: route.credentialVariable };
      case "openai":
        return { credentialSource: route.credentialSource };
      case "compatible":
        return {
          credentialSource:
            route.endpoint.auth === "none"
              ? ("none" as const)
              : ("endpoint-key" as const),
          deployment: reviewRouteRef(route).provider,
          ...(calls.some(isCompletedModelCall)
            ? { actualModel: route.endpoint.verified?.modelId }
            : {}),
        };
      case "claude":
        return {};
      default: {
        const exhaustive: never = route;
        return exhaustive;
      }
    }
  })();
  const findersLine = findersEndedLine(records);
  const limitLine = findersAtLimitLine(records);
  const unusedNote = unusedVerifyNote(input.stages, records);
  return {
    type: "receipt",
    runId: input.runId,
    range: input.range,
    cycleId: input.cycleId,
    runKey: input.runKey,
    generation: input.generation,
    jobSeq: input.jobSeq,
    route: {
      ...(account === undefined
        ? {}
        : { account: { name: account.name, kind: account.kind } }),
      provider: config.route.provider,
      model: config.route.model,
      effort: config.route.effort,
      maxOutputTokens: config.route.maxOutputTokens,
      contextCeiling: config.budgets.contextCeiling,
      callsInFlight: actualLimit ?? config.budgets.callsInFlight,
      ...(actualLimit === undefined
        ? {}
        : {
            callsInFlightMin: Math.min(...observed.map((r) => r.limit)),
            callsInFlightMax: Math.max(...observed.map((r) => r.limit)),
            configuredCallsInFlight: config.budgets.callsInFlight,
          }),
      ...(usedFloor ? { budgetFloor: true } : {}),
      ...credential,
      organization:
        typeof organization === "string" && organization !== ""
          ? organization
          : null,
      // No per-token price (the ChatGPT plan): an empty table, and the cost reads as unknown.
      price: config.route.price ?? {},
    },
    outcome: timedOut ? "timed-out" : "completed",
    timeout: {
      lifetimeMs: config.budgets.lifetimeMs,
      cutoffAt: new Date(cutoff).toISOString(),
      reached: timedOut,
      published: input.stages
        .filter(
          (stage) => stage.status === "computed" || stage.status === "reused",
        )
        .map((stage) => stage.agent ?? stage.stage),
      disclosed: input.stages.filter(cutShort).map((stage) => ({
        stage: stage.agent ?? stage.stage,
        status: stage.status,
        ...(stage.note === undefined
          ? {}
          : { note: stage.note.slice(0, 2_000) }),
      })),
    },
    timing: {
      enqueuedAt: input.enqueuedAt,
      startedAt: new Date(input.startedAt).toISOString(),
      endedAt: new Date(input.endedAt).toISOString(),
      wallMs: input.endedAt - input.startedAt,
      // Queue wait is its own line: the run's clock starts at its first attempt.
      queueWaitMs: input.startedAt - Date.parse(input.enqueuedAt),
      attempts: attempts.length,
    },
    stages: input.stages.map((stage) => stageTelemetry(stage, records, config)),
    totals: {
      ...callFields(records, config),
      retries:
        records.filter(
          (record) =>
            record.type === "model.native-attempt" && record["retry"] === true,
        ).length +
        calls.reduce(
          (sum, record) =>
            sum +
            ((record["retries"] as ReadonlyArray<unknown> | undefined)
              ?.length ?? 0),
          0,
        ),
    },
    gaps: gaps.map((gap) => {
      const condition = conditionGapOf(gap);
      return {
        ...(condition && { condition }),
        stage: text(gap["stage"], "run"),
        ...(typeof gap["agent"] === "string" ? { agent: gap["agent"] } : {}),
        kind: text(gap["kind"], "unnamed"),
        detail: text(gap["detail"], "no detail recorded"),
      };
    }),
    disclosures: [
      HISTORY_DISCLOSURE,
      ...(findersLine === undefined ? [] : [findersLine]),
      ...(limitLine === undefined ? [] : [limitLine]),
    ],
    ...(unitCounts === undefined ? {} : { unitCounts }),
    notMeasured: {
      ...(unitCounts === undefined
        ? {
            unitCounts:
              "unit counts at 10, 20 and 40 lines: no batch was assembled in this run",
          }
        : {}),
      ...(unusedNote === undefined ? {} : { unusedVerifies: unusedNote }),
    },
    ...(config.stub === undefined
      ? {}
      : { stubSettings: JSON.parse(JSON.stringify(config.stub)) }),
  };
};

/** The harness actor for one stage of one run (a fan-out stage is one actor). */
export const harnessActor = (runId: string, stage: Stage) =>
  Identity.agentFingerprint({
    harness: "neuve",
    sessionId: runId,
    subagentId: stage,
  });

/** The registration of a stage's actor, so its vents and records have an alias. */
export const harnessRegistration = (
  runId: string,
  stage: Stage,
  occurredAt: string,
) => {
  const actor = harnessActor(runId, stage);
  const payload = {
    actorKind: "agent",
    harness: "neuve",
    sessionId: runId,
    subagentId: stage,
    agentType: `harness.${stage}`,
  };
  return {
    id: mintUlid(),
    kind: "actor.registered@1",
    idempotencyKey: `actor:${actor}:${sha256Hex(canonicalJson(payload)).slice(0, 16)}`,
    actor,
    occurredAt,
    payload,
  };
};

/**
 * Appends telemetry events one at a time. A replayed stage or Publish (the engine's at-least-once
 * activities, or a later attempt after a crash) records the same key with new timings; the first
 * record stands, and the run log says so. Any other failure fails the attempt, so the queue retries
 * it: Records is the source of truth.
 */
export const appendTelemetry = (
  log: RunLog,
  events: ReadonlyArray<Record<string, unknown>>,
) =>
  Effect.forEach(events, (event) =>
    Log.append([event]).pipe(
      Effect.map(([result]) => result?.status ?? "appended"),
      Effect.catchTag("IdempotencyConflict", (conflict: IdempotencyConflict) =>
        Effect.sync(() => {
          log.write({
            type: "records",
            status: "kept-earlier",
            kind: event["kind"],
            idempotencyKey: conflict.idempotencyKey,
            existingEventId: conflict.existingEventId,
          });
          return "kept-earlier" as const;
        }),
      ),
    ),
  );

/**
 * The receipt as a `run.completed@1` payload and refs. Its lists (stages, gaps, what was published
 * and disclosed) go into one durable blob when they would take the payload past the 64 KB cap;
 * the payload then keeps their sizes, so the receipt's scalars stay in the event.
 */
const receiptPayload = (payload: RunReceipt) =>
  Effect.gen(function* () {
    const bytes = new TextEncoder().encode(canonicalJson(payload)).length;
    // Inline only when the payload fits and its lists are within the event's caps; otherwise the
    // lists go to the blob, checked here against the same schema the readers parse it with.
    if (bytes <= PAYLOAD_MAX_BYTES && RunReceipt.safeParse(payload).success)
      return { payload };
    const lists = ReceiptLists.parse({
      stages: payload.stages,
      gaps: payload.gaps,
      published: payload.timeout.published,
      disclosed: payload.timeout.disclosed,
    });
    const blobs = yield* Blobs.BlobStore;
    const stored = yield* blobs.put({
      bytes: new TextEncoder().encode(canonicalJson(lists)),
      mediaType: "application/json",
      retention: "durable",
    });
    return {
      payload: {
        ...payload,
        stages: [],
        gaps: [],
        timeout: { ...payload.timeout, published: [], disclosed: [] },
        listsByReference: {
          stages: lists.stages.length,
          gaps: lists.gaps.length,
          published: lists.published.length,
          disclosed: lists.disclosed.length,
        },
      } satisfies RunReceipt,
      refs: [{ ref: `blob:${stored.blob.hash}`, role: "lists" }],
    };
  });

/**
 * Publish's receipt step: the run's receipt as `run.completed@1`, with the run's
 * one disclosure that history is not consulted as a `gap.disclosed@1`, appended by the
 * Publish actor. The run log keeps a copy for telemetry. Stage gaps and cut-off stages are recorded
 * as each stage ends (the pipeline's `recordStage`).
 */
export const recordReceipt = (log: RunLog, receipt: Receipt) =>
  Effect.gen(function* () {
    log.write(receipt);
    const { type: _type, runId, range, cycleId, ...receiptFields } = receipt;
    const occurredAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const actor = harnessActor(runId, "publish");
    const event = yield* receiptPayload({
      ...receiptFields,
      totals: completedFields(receiptFields.totals),
      stages: receiptFields.stages.map(legacyStageTelemetry),
    });
    const counts = callAttemptTelemetry(receipt.totals);
    const statuses = yield* appendTelemetry(log, [
      harnessRegistration(runId, "publish", occurredAt),
      {
        id: mintUlid(),
        kind: "judgement.counted@1",
        idempotencyKey: `review:${runId}:judgements`,
        actor,
        occurredAt,
        attribution: { cycleId, range, runId },
        payload: judgementCounts(log.read()),
      },
      {
        id: mintUlid(),
        kind: "gap.disclosed@1",
        idempotencyKey: `review:${runId}:gap:run:history-not-consulted`,
        actor,
        occurredAt,
        attribution: { cycleId, range, runId },
        payload: { kind: "history-not-consulted", detail: HISTORY_DISCLOSURE },
      },
      ...(hasAttemptCounts(counts)
        ? [
            {
              id: mintUlid(),
              kind: "model.calls-counted@2",
              idempotencyKey: `review:${runId}:calls:v2:run`,
              actor,
              occurredAt,
              attribution: { cycleId, range, runId },
              payload: counts,
            },
          ]
        : []),
      {
        id: mintUlid(),
        kind: "run.completed@1",
        idempotencyKey: `review:${runId}:run.completed`,
        actor,
        occurredAt,
        attribution: { cycleId, range, runId, stage: "publish" },
        ...event,
      },
    ]);
    log.write({
      type: "records",
      kind: "run.completed@1",
      status: statuses.at(-1),
    });
  });

/**
 * The receipt a `run.completed@1` holds, with its lists read back from their blob when they went by
 * reference. `readLists` reads that blob's bytes.
 */
export const receiptFromEvent = <E, R>(
  event: {
    readonly attribution: {
      readonly runId: string;
      readonly range: Range;
      readonly cycleId: string;
    };
    readonly payload: RunReceipt;
    readonly refs?: ReadonlyArray<{ readonly ref: string }> | undefined;
  },
  readLists: (hash: string) => Effect.Effect<ReceiptLists, E, R>,
) =>
  Effect.gen(function* () {
    const { runId, range, cycleId } = event.attribution;
    const lists = event.refs?.[0];
    const payload =
      lists === undefined || event.payload.listsByReference === undefined
        ? event.payload
        : yield* Effect.map(
            readLists(lists.ref.slice("blob:".length)),
            (read): RunReceipt => ({
              ...event.payload,
              stages: read.stages,
              gaps: read.gaps,
              timeout: {
                ...event.payload.timeout,
                published: read.published,
                disclosed: read.disclosed,
              },
            }),
          );
    const receipt: Receipt = {
      type: "receipt",
      runId,
      range,
      cycleId,
      ...payload,
    };
    return receipt;
  });

/** Attach only this run's publish counters. Its stage counters are already included. */
export const withAttemptCounts = (receipt: Receipt) =>
  Effect.gen(function* () {
    const { runId, cycleId, totals } = receipt;
    const records = yield* Log.history({
      cycleId,
      actorId: harnessActor(runId, "publish"),
      kind: "model.calls-counted@2",
    });
    for (const { event } of records) {
      if (
        event.kind !== "model.calls-counted@2" ||
        event.attribution.runId !== runId ||
        event.idempotencyKey !== `review:${runId}:calls:v2:run` ||
        event.payload.agent !== undefined ||
        !matchesCompletedCalls(event.payload, totals)
      )
        continue;
      return { ...receipt, totals: { ...totals, ...event.payload } };
    }
    return receipt;
  });

const fmtUsd = (usd: number) =>
  usd > 0 && usd < 0.0001 ? "<$0.0001" : `$${usd.toFixed(4)}`;
const fmtMeasured = (
  part: ModelCallAttempts["completedMeasured"],
  calls: number,
) =>
  part
    ? ` (${part.calls} of ${calls} calls measured${part.costUsd === null ? "" : `, ${fmtUsd(part.costUsd)} estimated`})`
    : "";

const fmtCost = (
  fields: Pick<
    StageCallTelemetry,
    "costUsd" | "usage" | "modelCalls" | "completedMeasured" | "subscription"
  >,
  route: Receipt["route"],
) => {
  const { costUsd, modelCalls, usage, completedMeasured } = fields;
  if (modelCalls > 0 && !hasTokenCounts(usage)) return "USD unknown";
  if (completedMeasured)
    return "USD unknown" + fmtMeasured(completedMeasured, modelCalls);
  if (costUsd !== null) return fmtUsd(costUsd);
  if (Object.keys(route.price).length) return "USD unknown (incomplete counts)";
  if (route.provider === "compatible") return "USD unknown (no endpoint price)";
  if (route.provider === "claude")
    return fields.subscription
      ? `USD unknown (${countTokens(fields.subscription.usage)} tokens on Claude plan)`
      : "USD unknown";
  return "USD unknown (ChatGPT plan usage)";
};
const fmtMs = (ms: number | null | undefined) =>
  ms === null || ms === undefined
    ? "-"
    : ms < 1000
      ? `${ms} ms`
      : `${(ms / 1000).toFixed(1)} s`;
const fmtTokens = (u: CallTokenUsage, calls: number) =>
  calls > 0 && !hasTokenCounts(u)
    ? "missing token counts"
    : `in ${u.input} · cache write ${u.cacheWrite5m + u.cacheWrite1h} · cache read ${u.cacheRead} · out ${u.output}${u.thinking === undefined ? "" : ` (thinking ${u.thinking})`}`;

const fmtAttempts = (totals: Receipt["totals"], kind: "failed" | "aborted") => {
  const calls = totals[`${kind}ModelCalls`] ?? 0;
  const part = totals[`${kind}Measured`];
  const cost = totals[`${kind}CostUsd`];
  const usage = totals[`${kind}Usage`] ?? tokenUsage(zeroUsage);
  const label =
    cost == null || !hasTokenCounts(usage) ? "USD unknown" : fmtUsd(cost);
  return `${label}${fmtMeasured(part, calls)} · ${fmtTokens(usage, calls)}`;
};

/** The receipt as `neuve review show` prints it. */
export const formatReceipt = (receipt: Receipt) => {
  const { route, totals } = receipt;
  const failed = totals.failedModelCalls ?? 0;
  const aborted = totals.abortedModelCalls ?? 0;
  const bundled = route.provider === "claude";
  const covered = totals.modelCalls + (bundled ? failed + aborted : 0);
  const source =
    route.provider === "compatible"
      ? route.credentialSource === "none"
        ? "no API key"
        : "the endpoint's API key"
      : route.provider === "claude" &&
          route.account?.kind === "claude-subscription"
        ? `the Claude Code sign-in of account ${route.account.name}`
        : (route.credentialVariable ??
          "the Neuve sign-in (neuve auth login openai)");
  const lines = [
    `Run ${receipt.runId} (generation ${receipt.generation}, job ${receipt.jobSeq}): ${receipt.outcome}`,
    `range      ${receipt.range.baseRef} ${receipt.range.baseOid.slice(0, 12)}..${receipt.range.headOid.slice(0, 12)}`,
    `route      ${receipt.route.provider}/${receipt.route.model}, effort ${receipt.route.effort}, output cap ${receipt.route.maxOutputTokens.toLocaleString("en")}, ceiling ${receipt.route.contextCeiling.toLocaleString("en")}, ${receipt.route.callsInFlight} calls in flight${receipt.route.callsInFlightMin === undefined ? "" : ` (observed ${receipt.route.callsInFlightMin} to ${receipt.route.callsInFlightMax})`}${receipt.route.budgetFloor ? "; recovery floor used" : ""}`,
    ...(route.deployment
      ? [
          `endpoint   ${route.deployment.split(":")[1]}${route.actualModel ? ", served " + route.actualModel : ""}`,
        ]
      : []),
    `key from   ${source} (value never recorded); organisation ${receipt.route.organization ?? "not named by the provider"}`,
    `time       ${fmtMs(receipt.timing.wallMs)} wall; queue wait ${fmtMs(receipt.timing.queueWaitMs)}; ${receipt.timing.attempts} attempt(s); cut-off ${receipt.timeout.cutoffAt}`,
    `cost       ${fmtCost(receipt.totals, receipt.route)} over ${covered} model call(s), ${receipt.totals.retries} retr${receipt.totals.retries === 1 ? "y" : "ies"}; ${fmtTokens(totals.usage, covered)}`,
    ...(failed || aborted
      ? [
          `attempts   ${failed} failed, ${aborted} aborted${bundled ? " · included in turn usage" : ""}`,
          ...(!bundled && failed
            ? [`failed     ${fmtAttempts(totals, "failed")}`]
            : []),
          ...(!bundled && aborted
            ? [`aborted    ${fmtAttempts(totals, "aborted")}`]
            : []),
        ]
      : []),
    "",
    "stages",
  ];
  for (const stage of receipt.stages) {
    const t = stage.turns;
    const turns =
      t === undefined
        ? ""
        : ` · turns ${t.turnsUsed}/${t.turnLimit} (ruled ${t.ruledLimit ?? "-"})${t.limitReached ? " limit reached" : ""}${t.finalGeneration ? " · final generation" : ""} · ended by ${t.endedBy}${t.resumedTurns ? ` · resumed with ${t.resumedTurns} stored turn(s)` : ""}${t.restarted ? " · RESTARTED: working copy lost" : ""}`;
    lines.push(
      `  ${stage.agent.padEnd(22)} ${stage.status.padEnd(11)} ${fmtMs(stage.wallMs).padStart(8)}${stage.expectedMs === undefined ? "" : ` (expected ${fmtMs(stage.expectedMs)})`}${turns}`,
    );
    if (stage.modelCalls > 0)
      lines.push(
        `  ${"".padEnd(22)} ${stage.modelCalls} call(s), ${fmtCost(stage, receipt.route)}; ${fmtTokens(stage.usage, stage.modelCalls)}`,
      );
    if (stage.note !== undefined)
      lines.push(`  ${"".padEnd(22)} ${stage.note}`);
  }
  if (receipt.unitCounts !== undefined)
    lines.push(
      "",
      `units      at 10/20/40 lines: ${receipt.unitCounts.at10}/${receipt.unitCounts.at20}/${receipt.unitCounts.at40}`,
    );
  lines.push(
    "",
    `timeout    ${receipt.timeout.reached ? "reached: published what completed, disclosed the rest" : "not reached"}`,
  );
  if (receipt.timeout.reached)
    lines.push(
      `  published ${receipt.timeout.published.join(", ") || "nothing"}`,
      ...receipt.timeout.disclosed.map(
        (d) =>
          `  disclosed ${d.stage}: ${d.status}${d.note === undefined ? "" : ` (${d.note})`}`,
      ),
    );
  if (receipt.gaps.length > 0) {
    lines.push("", "gaps");
    for (const gap of receipt.gaps)
      lines.push(
        `  ${gap.agent ?? gap.stage}: ${gap.kind}${gap.condition ? ` ${gap.condition.conditionId} (${gap.condition.reason})` : ""}: ${gap.detail}`,
      );
  }
  lines.push("", "disclosed", ...receipt.disclosures.map((d) => `  ${d}`));
  lines.push(
    ...Object.entries(receipt.notMeasured).map(
      ([k, v]) => `  not measured (${k}): ${v}`,
    ),
  );
  if (receipt.stubSettings !== undefined)
    lines.push("", `stub settings ${JSON.stringify(receipt.stubSettings)}`);
  return lines.join("\n");
};
