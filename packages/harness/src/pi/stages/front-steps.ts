import { createHash } from "node:crypto";
import { Effect } from "effect";
import { turnLimitFor } from "../../config.ts";
import {
  DONE_WHEN_LIMIT,
  FRAME_PROMPT_VERSION,
  Frame,
  FrameGoal,
  FrameSubmission,
  composeFrame,
  fallbackFrame,
  frameGoalSystem,
  frameProblems,
  frameSystem,
  frameTask,
  recordedRows,
  repairFrame,
  topAreas,
} from "../../frame.ts";
import {
  MAP_MANIFEST_TOKENS,
  MAP_LOCKFILES,
  MAP_MAX_ENTRIES,
  MAP_PROMPT_VERSION,
  MapManifest,
  MapSubmission,
  ReviewMap,
  buildMapManifest,
  composeMap,
  fallbackMap,
  mapAdvice,
  mapProblems,
  mapSystem,
  renderMapManifest,
  repairMap,
  type ChangeMap,
} from "../../review-map.ts";
import {
  codeStage,
  lookupContext,
  type RangeView,
  type RunContext,
} from "../../pipeline.ts";
import type { RangeManifest } from "../../manifest.ts";
import { erased, type AgentResult, type AgentStep } from "./agent.ts";
import {
  inferredEarlier,
  inferredHere,
  type ReviewConditions,
} from "../../conditions.ts";

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
/**
 * The Frame step. Stated conditions in force (recorded at this cycle's opening or a later read of
 * it, or by an earlier cycle of the branch) are given to Frame as its rows, word for word, and the
 * model states only the goal. A cycle whose own first review recorded them keeps the same task, so
 * an unchanged Frame is reused, and its rows are the recorded ones whatever a new answer says. A
 * list an earlier cycle's review inferred is provisional: Frame states its rows again, offered those
 * lines to keep in the same words where they still hold, and `settleConditions` records its answer.
 * A cycle with none infers them, and `settleConditions` records the result.
 */
export const frameStep = (
  ctx: RunContext["Service"],
  precompute: string,
  view: RangeView,
  candidates: ChangeMap["candidates"],
  recorded?: ReviewConditions | undefined,
) =>
  Effect.gen(function* () {
    const lookups = lookupContext(ctx, view);
    const provisional =
      recorded !== undefined && inferredEarlier(ctx.cycleId, recorded);
    const earlier = recorded?.offered ?? [];
    const held = (provisional ? [] : (recorded?.conditions ?? [])).map(
      (condition) => ({
        text: condition.text,
        sectionId: condition.sourceRef?.sectionId ?? null,
        stated:
          condition.source === "checklist" ||
          condition.source === "request-digest",
      }),
    );
    // Given to Frame in its task: every list in force but the one this cycle's own first review
    // inferred, so that review's Frame is reused.
    const atOpening =
      held.length > 0 &&
      (recorded === undefined || !inferredHere(ctx.cycleId, recorded));
    const task = yield* frameTask({
      ctx: lookups,
      candidates,
      conditions: atOpening
        ? held.slice(0, DONE_WHEN_LIMIT).map((row) => row.text)
        : undefined,
      earlier,
    });
    const checks = {
      candidates,
      snapshot: view.snapshot,
      sections: new Set(task.sectionIds),
    };
    const rows = held.length === 0 ? undefined : recordedRows(held, checks);
    /** The recorded rows in place of a Frame's own, each stated line on the done-when basis. */
    const withRecorded = (frame: Frame): Frame =>
      rows === undefined
        ? frame
        : {
            ...frame,
            doneWhen: composeFrame(
              { ...frame, doneWhen: rows },
              frame.inputs,
            ).doneWhen.map((row, index) =>
              held[index]?.stated === true
                ? { ...row, basis: "done-when" as const }
                : row,
            ),
          };
    const fallback = () =>
      withRecorded(
        fallbackFrame(
          checks,
          topAreas(lookups),
          view.commits.length,
          task.figures,
        ),
      );
    ctx.log.write({ type: "frame.inputs", ...task.figures });
    const shared = {
      op: "harness.frame",
      opVersion: FRAME_PROMPT_VERSION,
      inputs: {
        // Precompute's key holds no leads retriever, so it is Frame's basis as it stands.
        precompute: `computation:${precompute}`,
        task: sha256(task.text),
        ...(view.scopeRefresh === undefined
          ? {}
          : { scope: `computation:${view.scopeRefresh}` }),
      },
      schema: Frame,
      partial: () => fallback(),
    };
    const composed = (
      output: FrameSubmission | undefined,
      result: Pick<AgentResult<unknown>, "status" | "repairedFrom">,
    ) => {
      const frame =
        output === undefined || result.status === "backstop"
          ? fallback()
          : withRecorded(
              composeFrame(
                output,
                task.figures,
                result.repairedFrom === undefined ? "agent" : "repaired",
                result.repairedFrom === undefined
                  ? []
                  : ["Frame citations were repaired by code."],
              ),
            );
      ctx.log.write({
        type: "frame.result",
        conditions: frame.doneWhen.length,
        doneWhen: frame.doneWhen.map((row) => row.text),
        gaps: frame.gaps.length,
        source: frame.source,
        ...(rows === undefined ? {} : { recorded: recorded?.writtenAt }),
      });
      return frame;
    };
    const spec = {
      stage: "frame" as const,
      agent: "frame",
      turnLimit: turnLimitFor(ctx.config, "frame"),
      retries: 1,
      task: task.text,
      tools: [],
    };
    if (atOpening && rows !== undefined) {
      const whole = (goal: FrameGoal): FrameSubmission => ({
        ...goal,
        doneWhen: rows,
      });
      const step: AgentStep<FrameGoal, Frame> = {
        ...shared,
        spec: {
          ...spec,
          system: frameGoalSystem,
          submit: {
            schema: FrameGoal,
            description:
              "Submit the goal. sourceIds takes source ids such as S1, not section ids.",
          },
          check: (o) => frameProblems(whole(o), checks),
          repair: (o) => {
            const { doneWhen: _rows, ...goal } = repairFrame(whole(o), checks);
            return goal;
          },
          backstop: () => {
            const { goal, stratum, sourceIds } = fallback();
            return { goal, stratum, sourceIds };
          },
        },
        compose: (result) =>
          composed(
            result.output === undefined ? undefined : whole(result.output),
            result,
          ),
      };
      return erased(step);
    }
    const step: AgentStep<FrameSubmission, Frame> = {
      ...shared,
      spec: {
        ...spec,
        system: frameSystem,
        submit: {
          schema: FrameSubmission,
          description:
            "Submit the goal and done-when conditions. sourceIds takes source ids such as S1, not section ids. Each doneWhen item takes a sectionId such as S1.1 and, when quoting a candidate, its candidateId such as O1. Use null for uncited condition fields.",
        },
        check: (o) => frameProblems(o, checks),
        repair: (o) => repairFrame(o, checks),
        backstop: () => fallback(),
      },
      compose: (result) => composed(result.output, result),
    };
    return erased(step);
  });
export const mapManifestStage = (
  ctx: RunContext["Service"],
  manifestKey: string,
  manifest: RangeManifest,
) =>
  codeStage(
    ctx,
    "map",
    {
      op: "harness.map-manifest",
      opVersion: 1,
      inputs: { manifest: `computation:${manifestKey}` },
      config: {
        tokens: MAP_MANIFEST_TOKENS,
        entries: MAP_MAX_ENTRIES,
        lockfiles: MAP_LOCKFILES,
      },
    },
    Effect.sync(() => buildMapManifest(manifest)),
    {
      agent: "map.manifest",
      schema: MapManifest,
      afterCutoff: true,
      note: (m) => {
        ctx.log.write({
          type: "map.manifest",
          entries: m.entries.length,
          excluded: m.excluded.length,
          rolledUp: m.rolledUp.length,
          tokens: m.tokens,
        });
        return `${m.entries.length} entries; ${m.tokens} tokens; ${m.excluded.length} excluded; ${m.rolledUp.length} rolled up`;
      },
    },
  );
export const mapStep = (
  ctx: RunContext["Service"],
  _view: RangeView,
  frame: { key: string; value: Frame },
  manifest: { key: string; value: MapManifest },
): AgentStep<MapSubmission, ReviewMap> => {
  const rendered = renderMapManifest(manifest.value);
  const fallback = () => fallbackMap(frame.value, manifest.value, frame.key);
  return {
    spec: {
      stage: "map",
      agent: "map",
      turnLimit: turnLimitFor(ctx.config, "map"),
      retries: 1,
      system: mapSystem,
      task: `Frame:\n${JSON.stringify(frame.value)}\n\nManifest:\n${rendered}`,
      tools: [],
      submit: {
        schema: MapSubmission,
        description: "Submit groups of manifest entry ids.",
      },
      check: (o) => mapProblems(o, frame.value, manifest.value),
      advise: (o) => mapAdvice(o, frame.value),
      repair: (o) => repairMap(o, frame.value, manifest.value),
      backstop: () => ({ groups: [] }),
    },
    op: "harness.map",
    opVersion: MAP_PROMPT_VERSION,
    inputs: { frame: `computation:${frame.key}`, manifest: sha256(rendered) },
    schema: ReviewMap,
    compose: (result) => {
      const map =
        result.output === undefined || result.status === "backstop"
          ? fallback()
          : composeMap(
              result.output,
              frame.value,
              manifest.value,
              frame.key,
              result.repairedFrom === undefined ? "agent" : "repaired",
              result.repairedFrom ?? result.output,
            );
      const paths = map.groups.flatMap((g) => g.files.map((f) => f.path));
      const placed = new Set(paths);
      const expected = manifest.value.entries.flatMap((e) =>
        e.files.map((f) => f.path),
      );
      ctx.log.write({
        type: "map.groups",
        entries: manifest.value.entries.length,
        files: paths.length,
        missingFiles: expected.filter((path) => !placed.has(path)).length,
        duplicateFiles: paths.length - placed.size,
        groups: map.groups.length,
        core: map.groups.filter((g) => g.tier === "core").length,
        supporting: map.groups.filter((g) => g.tier === "supporting").length,
        mechanical: map.groups.filter((g) => g.tier === "mechanical").length,
        codePlaced: map.groups
          .flatMap((g) => g.files)
          .filter((f) => f.placedBy === "code").length,
        unlinked: map.unlinkedDoneWhen.length,
        source: map.source,
      });
      return map;
    },
    partial: () => fallback(),
  };
};
