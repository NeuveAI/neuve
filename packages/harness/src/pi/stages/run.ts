import { CrossBatchClaim } from "../../readings/answers.ts";
import { readData } from "@neuve/records-core";
import { copyJson, type Context } from "@earendil-works/chord";
import type { DocumentReader, TaskId } from "@earendil-works/pi-durable";
import { Effect } from "effect";
import { z } from "zod";
import { Conditions, Proofs } from "@neuve/records-core";
import { SourcePin } from "@neuve/records-schema";
import {
  FRAME_DEADLINE_MS,
  MAP_DEADLINE_MS,
  type AgentStage,
} from "../../budget.ts";
import { git } from "../../git.ts";
import { rangeCommits, revisionViews } from "../../lookups.ts";
import { RangeManifest } from "../../manifest.ts";
import {
  PrecomputeOutput,
  storedOutput,
  withRecords,
  ventTool,
  type RangeView,
} from "../../pipeline.ts";
import { snapshotByKey } from "../../scope.ts";
import type { ToolSpec } from "../../toolkit.ts";
import {
  type CandidateObligation,
  candidateObligations,
  commitsByPath,
} from "../../scope-text.ts";
import { lookupContext } from "../../pipeline.ts";
import { type AgentStepInput } from "./agent-step.ts";
import { RunSetupDoc, type AgentKind } from "./docs.ts";
import type { StageServices } from "./services.ts";
import { scopeChangeStep } from "./scope-change-step.ts";
import { cycleConditions } from "../../conditions.ts";
import { frameStep, mapStep } from "./front-steps.ts";
import { Frame } from "../../frame.ts";
import { MapManifest } from "../../review-map.ts";
import { erased } from "./agent.ts";
import { stageOfKind, type ResolvedAgent } from "./tools.ts";
import { readConditionContext, readingStep } from "./reading-task.ts";
import { briefingAgent } from "./briefing-task.ts";

/**
 * What the review's tasks know of their run in one process, rebuilt from durable state: the
 * run's setup in `RunSetupDoc`, each step's parameters in its task input and the stored outputs
 * they name. Every preparation is deterministic from those, so a reopened run, or a task another
 * phase reached first, prepares the same agent; the process only caches what it built.
 */

/** The run's setup as Front settled it: what every later stage reads the range through. */
export const RunSetup = z.strictObject({
  precompute: z.string(),
  /** The snapshot every later stage reads: the cycle's, or this run's refresh. */
  scopeKey: z.string().nullable(),
  refreshKey: z.string().nullable(),
  pins: z.array(SourcePin),
  disclosures: z.array(
    z.strictObject({
      kind: z.string(),
      detail: z.string(),
      cause: z.string().optional(),
    }),
  ),
});
export type RunSetup = z.infer<typeof RunSetup>;

/**
 * The effort a reading step sets on its spec, decided when the readings were listed
 * (`readings/effort.ts`); absent from a claim check that runs at its stage's, and from a step a
 * build before it created.
 */
const ReadingStepEffort = z.enum(["off", "low", "medium", "high"]).optional();

/**
 * The stored relation evidence its group was shown (`readings/evidence.ts`), decided once by the
 * reading task and carried by every step of the group: the read, the re-read and the claims'
 * checks prepare from it. Absent from a step a build before it created: that step shows none.
 */
const ReadingEvidence = z.string().optional();

const ClaimParams = z.strictObject({
  plan: z.string(),
  group: z.string(),
  manifest: z.string(),
  frame: z.string().optional(),
  answer: z.string(),
  claim: z.string(),
  effort: ReadingStepEffort,
  evidence: ReadingEvidence,
});

/** Each agent kind's parameters, as its step task's input carries them. */
export const KindParams = {
  frame: z.strictObject({}),
  map: z.strictObject({ frame: z.string(), manifest: z.string() }),
  "scope-change": z.strictObject({
    change: z.strictObject({
      source: z.string(),
      title: z.string(),
      fromSha: z.string(),
      toSha: z.string(),
      region: z.strictObject({
        line: z.int(),
        before: z.string(),
        after: z.string(),
      }),
    }),
  }),
  // The section readings: a group of the stored plan, its rank for the scheduler, and for
  // a re-read the sections to read; a claim's check names the stored Lane review answer it is in.
  // Each carries the effort it runs at (`effort`) and the relation evidence it is shown (`evidence`).
  assess: z.strictObject({
    plan: z.string(),
    group: z.string(),
    rank: z.int().min(0),
    manifest: z.string(),
    part: z.enum(["read", "reread"]),
    only: z.array(z.string()).optional(),
    effort: ReadingStepEffort,
    evidence: ReadingEvidence,
  }),
  "lane-review": z.strictObject({
    plan: z.string(),
    group: z.string(),
    rank: z.int().min(0),
    frame: z.string(),
    map: z.string(),
    manifest: z.string(),
    part: z.enum(["read", "reread"]),
    only: z.array(z.string()).optional(),
    effort: ReadingStepEffort,
    evidence: ReadingEvidence,
    /** The group's stored Assess outputs it is shown (`readings/reading.ts`, `ASSESSED_LEGEND`). */
    assess: z.array(z.string()).optional(),
  }),
  "verify-met": ClaimParams,
  "verify-claim": ClaimParams.extend({
    crossBatch: z
      .strictObject({ section: z.string(), comment: CrossBatchClaim })
      .optional(),
  }),
  // The briefing (`briefing-task.ts`): a part of a reading group's sections in one
  // batch, or the batch's digest, over the stored Assess outputs named (`assess`) and, for a digest,
  // the groups' stored relation evidence. The rank is its group's, for the scheduler.
  brief: z.strictObject({
    plan: z.string(),
    group: z.string(),
    rank: z.int().min(0),
    manifest: z.string(),
    frame: z.string(),
    map: z.string(),
    call: z.enum(["part", "digest"]),
    /** The Map group (batch) it writes for. */
    batch: z.string(),
    /** A part's sections, in part order; empty for a digest. */
    sections: z.array(z.string()),
    /** A part that also writes its batch's digest. */
    digest: z.boolean().optional(),
    assess: z.array(z.string()),
    evidence: z.array(z.string()).optional(),
    effort: ReadingStepEffort,
  }),
} satisfies { readonly [K in AgentKind]: z.ZodType };
export type KindParams<K extends AgentKind> = z.infer<(typeof KindParams)[K]>;

/** A step task's input for one kind, from its typed parameters. */
export const stepInput = <K extends AgentKind>(
  kind: K,
  params: KindParams<K>,
  cutoffAt: number,
  deadline?: number,
): AgentStepInput => {
  const json = copyJson(KindParams[kind].parse(params));
  const limit =
    deadline ??
    (kind === "frame"
      ? Date.now() + FRAME_DEADLINE_MS
      : kind === "map"
        ? Date.now() + MAP_DEADLINE_MS
        : undefined);
  return {
    kind,
    params: json,
    cutoffAt,
    ...(limit === undefined ? {} : { deadline: limit }),
  };
};

export interface StageRun {
  /** Precompute's stored output. */
  readonly facts: (
    key: string,
    signal: AbortSignal | undefined,
  ) => Promise<PrecomputeOutput>;
  /** The run's setup, which Front commits before any agent of the run starts. */
  readonly setup: (read: DocumentReader, context: Context) => Promise<RunSetup>;
  /**
   * The range as an agent reads it: with `setup`, its settled snapshot and pins; without, the
   * cycle's snapshot as Precompute stored it (Front's setup, before the freshness check).
   */
  readonly view: (
    from: {
      readonly precompute: string;
      readonly setup?: RunSetup | undefined;
    },
    signal: AbortSignal | undefined,
  ) => Promise<RangeView>;
  /** Candidate done-when conditions extracted from the scope snapshot. */
  readonly candidates: (
    view: RangeView,
    signal: AbortSignal | undefined,
  ) => Promise<CandidateObligation[]>;
  /** An agent as a step task with `input` would prepare it, built afresh (Front's preflight). */
  readonly preview: (
    input: AgentStepInput,
    read: DocumentReader,
    context: Context,
  ) => Promise<ResolvedAgent>;
  /** The agent of one step task, prepared from its durable input. */
  readonly prepare: (
    taskId: TaskId,
    input: AgentStepInput,
    read: DocumentReader,
    context: Context,
  ) => Promise<ResolvedAgent>;
}

/** Caches one promise per key, dropping it when it fails so a later call tries again. */
const cached = <K, V>() => {
  const held = new Map<K, Promise<V>>();
  return (key: K, make: () => Promise<V>): Promise<V> => {
    const found = held.get(key);
    if (found !== undefined) return found;
    const made = make();
    held.set(key, made);
    made.catch(() => held.delete(key));
    return made;
  };
};

export const stageRun = (
  services: Pick<StageServices, "ctx" | "run">,
): StageRun => {
  const { ctx } = services;
  const run = services.run;
  const facts = cached<string, PrecomputeOutput>();
  const views = cached<string, RangeView>();
  const candidates = cached<RangeView, CandidateObligation[]>();
  const prepared = cached<number, ResolvedAgent>();
  const vents = new Map<AgentStage, ToolSpec<unknown>>();

  const read = <O>(
    key: string,
    schema: z.ZodType<O>,
    signal: AbortSignal | undefined,
  ) => run(storedOutput(ctx, key, schema), signal);

  const factsOf = (key: string, signal: AbortSignal | undefined) =>
    facts(key, () => read(key, PrecomputeOutput, signal));

  const setupOf = async (reader: DocumentReader, context: Context) => {
    const doc = await reader.snapshot(RunSetupDoc, context);
    if (doc === undefined || doc.setup === null)
      throw new Error("the run's setup is not committed yet");
    return readData(RunSetup, copyJson(doc.setup));
  };

  const viewOf: StageRun["view"] = (from, signal) =>
    views(JSON.stringify([from.precompute, from.setup ?? null]), async () => {
      const stored = await factsOf(from.precompute, signal);
      const scopeKey =
        from.setup === undefined ? stored.scope : from.setup.scopeKey;
      const built = await run(
        Effect.gen(function* () {
          const manifest = yield* storedOutput(
            ctx,
            stored.manifest,
            RangeManifest,
          );
          const snapshot =
            scopeKey === null
              ? undefined
              : yield* withRecords(ctx, snapshotByKey(scopeKey));
          const { head, base } = yield* revisionViews(ctx.repository, manifest);
          return {
            manifest,
            snapshot,
            head,
            base,
            hunks: new Map(manifest.hunks.map((hunk) => [hunk.hunkId, hunk])),
            commits: yield* rangeCommits(ctx.repository, manifest),
            byPath: yield* commitsByPath(manifest, (args) =>
              git(ctx.repository, args),
            ),
          };
        }),
        signal,
      );
      const setup = from.setup;
      return {
        ...built,
        ...(setup === undefined
          ? {}
          : {
              pins: setup.pins,
              currency: Proofs.currencyChecker({
                repository: ctx.repository,
                headOid: ctx.range.headOid,
              }),
              ...(setup.refreshKey === null
                ? {}
                : { scopeRefresh: setup.refreshKey }),
            }),
      };
    });

  const candidatesOf: StageRun["candidates"] = (view, signal) =>
    candidates(view, () =>
      run(candidateObligations(lookupContext(ctx, view)), signal),
    );

  const ventOf = (stage: AgentStage) => {
    const held = vents.get(stage);
    if (held !== undefined) return held;
    const made = ventTool(ctx, stage);
    vents.set(stage, made);
    return made;
  };

  const prepareStep = async (
    input: AgentStepInput,
    reader: DocumentReader,
    context: Context,
  ): Promise<ResolvedAgent> => {
    const vent = ventOf(stageOfKind(input.kind));
    const signal = context.abortSignal;
    const view = async () => {
      const setup = await setupOf(reader, context);
      return viewOf({ precompute: setup.precompute, setup }, signal);
    };
    switch (input.kind) {
      case "scope-change": {
        const { change } = readData(KindParams["scope-change"], input.params);
        const step = scopeChangeStep(change);
        return {
          step: erased({
            ...step,
            spec: {
              ...step.spec,
              stage: "frame",
              agent: `frame.scope-change.${change.source}`,
            },
          }),
          vent,
        };
      }
      case "frame": {
        readData(KindParams.frame, input.params);
        const setup = await setupOf(reader, context);
        const view = await viewOf(
          { precompute: setup.precompute, setup },
          signal,
        );
        const recorded = await run(cycleConditions(ctx), signal);
        const pinned =
          recorded.writtenAt === "cycle-open"
            ? await readConditionContext(ctx, run, recorded, signal)
            : undefined;
        const step = await run(
          frameStep(
            ctx,
            setup.precompute,
            view,
            await candidatesOf(view, signal),
            { ...recorded, ...pinned?.request },
            recorded.assignedIn !== ctx.cycleId
              ? pinned?.introductions
              : undefined,
          ),
          signal,
        );
        return { step, vent };
      }
      case "map": {
        const params = readData(KindParams.map, input.params);
        const recorded = await run(
          withRecords(ctx, Conditions.inForce(ctx.cycleId)),
          signal,
        );
        const frame = await read(params.frame, Frame, signal);
        const manifest = await read(params.manifest, MapManifest, signal);
        // Only a successful selection from a stated list records the outside positions.
        const selected =
          frame.outside !== undefined && frame.doneWhen.length > 0;
        const step = mapStep(
          ctx,
          recorded,
          { key: params.frame, value: frame },
          { key: params.manifest, value: manifest },
          selected && manifest.entries.length > 1 && !manifest.rolledUp.length
            ? (await view()).hunks
            : undefined,
          selected
            ? await readConditionContext(ctx, run, recorded, signal)
            : undefined,
        );
        return {
          step: erased({
            ...step,
            spec: { ...step.spec, retries: step.spec.retries ?? 1 },
          }),
          vent,
        };
      }
      case "assess":
      case "lane-review":
      case "verify-met":
      case "verify-claim": {
        return {
          step: await readingStep(
            ctx,
            run,
            view,
            input.kind === "assess"
              ? {
                  kind: "assess",
                  params: readData(KindParams.assess, input.params),
                }
              : input.kind === "lane-review"
                ? {
                    kind: "lane-review",
                    params: readData(KindParams["lane-review"], input.params),
                  }
                : {
                    kind: "verify-claim",
                    params: readData(KindParams[input.kind], input.params),
                  },
            signal,
          ),
          vent,
        };
      }
      case "brief":
        return {
          step: await briefingAgent(
            ctx,
            run,
            readData(KindParams.brief, input.params),
            signal,
          ),
          vent,
        };
    }
  };

  return {
    facts: factsOf,
    setup: setupOf,
    view: viewOf,
    candidates: candidatesOf,
    preview: prepareStep,
    prepare: (taskId, input, reader, context) =>
      prepared(taskId, () => prepareStep(input, reader, context)),
  };
};
