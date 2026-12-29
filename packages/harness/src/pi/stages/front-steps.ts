import { type Conditions, sha256Hex } from "@neuve/records-core";
import { Effect } from "effect";
import { turnLimitFor } from "../../config.ts";
import {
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
  selectionProblems,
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
} from "../../review-map.ts";
import type { CandidateObligation } from "../../scope-text.ts";
import {
  codeStage,
  lookupContext,
  type RangeView,
  type RunContext,
} from "../../pipeline.ts";
import type { RangeManifest } from "../../manifest.ts";
import { statedFrameScope } from "../../scope.ts";
import { erased, type AgentResult, type AgentStep } from "./agent.ts";
import {
  inferredEarlier,
  inferredHere,
  qualifiedRows,
  type ConditionContext,
  type ReviewConditions,
} from "../../conditions.ts";

/**
 * With stated conditions Frame selects positions. Code assigns the handles in the plan's order
 * and keeps the selected lines verbatim. A cycle whose own first review inferred them keeps the same task, so
 * an unchanged Frame is reused, and its rows are the recorded ones whatever a new answer says. A
 * list an earlier cycle's review inferred is provisional: Frame states its rows again, offered those
 * lines to keep in the same words where they still hold, and `settleConditions` records its answer.
 * A cycle with none infers them, and `settleConditions` records the result.
 */
export const frameStep = (
  ctx: RunContext["Service"],
  precompute: string,
  view: RangeView,
  items: CandidateObligation[],
  recorded?: ReviewConditions | undefined,
  introductions?: ConditionContext["introductions"],
  origins?: ConditionContext["origins"],
) =>
  Effect.gen(function* () {
    const provisional =
      recorded !== undefined && inferredEarlier(ctx.cycleId, recorded);
    const earlier = recorded?.offered ?? [];
    const held = provisional ? [] : (recorded?.conditions ?? []);
    // Given to Frame in its task: every list in force but the one this cycle's own first review
    // inferred, so that review's Frame is reused.
    const atOpening =
      recorded !== undefined &&
      held.length > 0 &&
      !inferredHere(ctx.cycleId, recorded);
    const snapshot =
      atOpening && view.snapshot
        ? statedFrameScope(view.snapshot, recorded)
        : view.snapshot;
    const lookups = lookupContext(ctx, { ...view, snapshot });
    // Recorded lines need exact matches. Only the candidate list offered for inference is clipped.
    const candidates = atOpening
      ? items
      : items.map((item) => ({ ...item, text: item.text.slice(0, 400) }));
    const task = yield* frameTask({
      ctx: lookups,
      candidates,
      conditions: atOpening ? held : undefined,
      carried: recorded?.assignedIn !== ctx.cycleId ? introductions : undefined,
      origins,
      supplied: introductions?.keys(),
      outOfScope: recorded?.outOfScope,
      earlier,
    });
    const checks = {
      candidates,
      statedIn: recorded?.statedIn,
      snapshot:
        atOpening && snapshot
          ? {
              ...snapshot,
              sources: snapshot.sources.filter(
                (s) => !s.contextOnly && s.status === "fetched",
              ),
            }
          : snapshot,
      sections: new Set(task.sectionIds),
    };
    const rows = recordedRows(held, checks);
    // Recorded wording alone can survive a move to the wrong section. Include the
    // resolved citation, even an empty one, where this review has a reference to bind.
    const conditionInputs = held.map((row, i) =>
      row.sourceRef &&
      (row.sourceRef.sectionId || candidates.some((c) => c.text === row.text))
        ? [row, rows[i]!.candidateId, rows[i]!.sectionId]
        : row,
    );
    const fallback = (): Frame => {
      if (atOpening)
        return composeFrame(
          {
            goal: "The requested scope could not be resolved.",
            stratum: "nothing",
            sourceIds: [],
            doneWhen: [],
          },
          task.figures,
          "fallback",
          [
            "The review could not select the applicable stated conditions. They remain unchecked.",
          ],
        );
      const frame = fallbackFrame(
        checks,
        topAreas(lookups),
        view.commits.length,
        task.figures,
      );
      return rows.length === 0
        ? frame
        : composeFrame(
            { ...frame, doneWhen: rows },
            task.figures,
            frame.source,
            frame.gaps,
          );
    };
    ctx.log.write({ type: "frame.inputs", ...task.figures });
    const shared = {
      op: "harness.frame",
      opVersion: FRAME_PROMPT_VERSION,
      inputs: {
        // Precompute's key holds no leads retriever, so it is Frame's basis as it stands.
        precompute: `computation:${precompute}`,
        task: sha256Hex(task.text),
        ...(atOpening
          ? { conditions: sha256Hex(JSON.stringify(conditionInputs)) }
          : {}),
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
      outside?: number[],
    ) => {
      const frame =
        output === undefined || result.status === "backstop"
          ? fallback()
          : composeFrame(
              !atOpening && rows.length > 0
                ? { ...output, doneWhen: rows }
                : output,
              task.figures,
              result.repairedFrom === undefined ? "agent" : "repaired",
              result.repairedFrom === undefined
                ? []
                : ["Frame citations were repaired by code."],
            );
      if (held.length > 0) {
        for (const row of frame.doneWhen) {
          const source = held.find((item) => item.text === row.text)?.source;
          if (source === "checklist" || source === "request-digest")
            row.basis = "done-when";
        }
      }
      if (atOpening && frame.source !== "fallback") {
        frame.outside = outside ?? [];
        if (frame.outside.length > 0)
          frame.gaps.push(
            `The review left stated ${frame.outside.length === 1 ? "condition" : "conditions"} ${frame.outside.join(", ")} unchecked as outside this part of the work.`,
          );
      }
      ctx.log.write({
        type: "frame.result",
        conditions: frame.doneWhen.length,
        doneWhen: frame.doneWhen.map((row) => row.text),
        gaps: frame.gaps.length,
        source: frame.source,
        ...(held.length === 0 ? {} : { recorded: recorded?.writtenAt }),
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
    if (atOpening) {
      const whole = ({
        selected,
        outside: _outside,
        ...goal
      }: FrameGoal): FrameSubmission => ({
        ...goal,
        doneWhen: rows.filter((_, index) => selected.includes(index + 1)),
      });
      const step: AgentStep<FrameGoal, Frame> = {
        ...shared,
        spec: {
          ...spec,
          system: frameGoalSystem,
          submit: {
            schema: FrameGoal,
            description:
              "Submit the goal, the numbers of up to five selected conditions, and the numbers outside this part. Use one-based positions. Use source ids such as S1 in sourceIds.",
          },
          check: (o) => [
            ...selectionProblems(o, rows.length),
            ...frameProblems(whole(o), checks),
          ],
          repair: (o) => {
            const { doneWhen: _rows, ...goal } = repairFrame(whole(o), checks);
            return { ...o, ...goal };
          },
          backstop: () => {
            const { goal, stratum, sourceIds } = fallback();
            return { goal, stratum, sourceIds, selected: [], outside: [] };
          },
        },
        compose: (result) =>
          composed(
            result.output === undefined ? undefined : whole(result.output),
            result,
            result.output?.outside,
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
  recorded: Conditions.Recorded,
  frame: { key: string; value: Frame },
  manifest: { key: string; value: MapManifest },
  hunks?: RangeView["hunks"],
  context?: ConditionContext,
): AgentStep<MapSubmission, ReviewMap> => {
  const rendered = renderMapManifest(manifest.value, hunks);
  const { outside: _outside, ...selected } = frame.value;
  const doneWhen = qualifiedRows(frame.value, recorded, context);
  const task = `Frame:\n${JSON.stringify({ ...selected, doneWhen })}\n\nManifest:\n${rendered}`;
  const fallback = () => fallbackMap(frame.value, manifest.value, frame.key);
  return {
    spec: {
      stage: "map",
      agent: "map",
      turnLimit: turnLimitFor(ctx.config, "map"),
      retries: 1,
      system: mapSystem,
      task,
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
    inputs: {
      frame: `computation:${frame.key}`,
      manifest: sha256Hex(rendered),
      // The stored Frame holds the selected words and citations, but not a carried plan's label.
      ...(doneWhen.some((row) => row.from) ? { task: sha256Hex(task) } : {}),
    },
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
