import { Effect } from "effect";
import type { PacketConditions } from "@neuve/records-schema";
import { Conditions, type Proofs } from "@neuve/records-core";
import { conditionOverall } from "@neuve/review-rules";
import { DONE_WHEN_LIMIT, type Frame, sourceQualifier } from "./frame.ts";
import type { RunLogRecord } from "./run-log.ts";
import { harnessActor, withRecords, type RunContext } from "./pipeline.ts";
import { PROOF_WEAKEST, servesRow } from "./proof-state.ts";
import type { ScopeSnapshot } from "./scope.ts";
import type { FrameLine } from "./scope-text.ts";

/**
 * A review's side of the done-when conditions in force for its cycle (`Conditions` in
 * records-core): reading the list before Frame, recording what the first review inferred, naming
 * each Frame row's condition, and saying which conditions an earlier review attached on a file.
 * `D1` to `D5` are handles inside one review; the condition id is what a proof record names and
 * what a review publishes and logs.
 */

/** The conditions in force for a review, and the attachments its files' units are shown. */
export interface ReviewConditions extends Conditions.InForce {
  /**
   * What the branch's earlier cycles attached to units, for conditions in force: a unit of the
   * same file is shown the condition's row to judge, whatever this review's Map links and whether
   * or not the file changed since. A retired condition is never among them.
   */
  readonly attached: ReadonlyArray<Conditions.Attachment>;
  /**
   * The lines an earlier cycle's review inferred, when they were in force as this cycle opened:
   * offered to this cycle's Frame, which states its rows again. Empty where a stated list was in
   * force, or none.
   */
  readonly offered: ReadonlyArray<string>;
}

/**
 * The conditions in force for this review: those its cycle records, or else the latest list an
 * earlier cycle of its branch recorded (`Conditions.inForce`), with what those cycles attached for
 * them. The same for every step of the review
 * once its first review has settled the list, since only earlier cycles' attachments count.
 */
export const cycleConditions = (ctx: RunContext["Service"]) =>
  withRecords(
    ctx,
    Effect.gen(function* () {
      const held = yield* Conditions.inForce(ctx.cycleId);
      const ids = new Set(held.conditions.map((entry) => entry.conditionId));
      const attached = (yield* Conditions.attachedFor(ctx.cycleId)).filter(
        (entry) => entry.cycleId < ctx.cycleId && ids.has(entry.conditionId),
      );
      // What was in force as the cycle opened, read again once this cycle's review has inferred its
      // own, so every Frame task of the cycle is offered the same lines.
      const opened = inferredHere(ctx.cycleId, held)
        ? yield* Conditions.inForce(ctx.cycleId, true)
        : held;
      const offered = inferredEarlier(ctx.cycleId, opened)
        ? opened.conditions.map((entry) => entry.text)
        : [];
      return { ...held, attached, offered } satisfies ReviewConditions;
    }),
  );

/**
 * The in-force conditions an earlier review attached on each file, by path: a reading of that
 * file is given their rows, and its units show them, whatever this review's Map links.
 */
export const attachedByPath = (
  conditions: Pick<ReviewConditions, "attached">,
): ReadonlyMap<string, ReadonlySet<string>> => {
  const held = new Map<string, Set<string>>();
  for (const attachment of conditions.attached)
    held.set(
      attachment.path,
      (held.get(attachment.path) ?? new Set()).add(attachment.conditionId),
    );
  return held;
};

/** Whether this cycle's own first review wrote the list in force: then it is Frame's own answer. */
export const inferredHere = (
  cycleId: string,
  conditions: Pick<Conditions.InForce, "statedIn" | "writtenAt">,
) => conditions.statedIn === cycleId && conditions.writtenAt === "first-review";

/**
 * Whether the list in force was inferred by an earlier cycle's review: it is provisional, so this
 * review's Frame is asked for rows again, offered those lines, and its answer replaces them.
 */
export const inferredEarlier = (
  cycleId: string,
  conditions: Pick<Conditions.InForce, "statedIn" | "writtenAt">,
) =>
  conditions.statedIn !== null &&
  conditions.statedIn !== cycleId &&
  Conditions.isProvisional(conditions);

/** Whether Frame must keep the list in force, including IDs an earlier cycle stated. */
export const conditionsFixed = (cycleId: string, held: Conditions.InForce) =>
  held.conditions.length > 0 && !inferredEarlier(cycleId, held);

const draftsOf = (
  frame: Frame,
  snapshot: ScopeSnapshot | undefined,
): ReadonlyArray<Conditions.ConditionDraft> =>
  frame.doneWhen.map((row) => {
    const source = snapshot?.sources.find((entry) =>
      entry.sections.some((section) => section.id === row.sectionId),
    );
    return {
      text: row.text,
      // A row that quotes a checklist line is stated; every other row is the review's inference.
      source: row.basis === "done-when" ? "checklist" : "commit-text",
      sourceRef:
        source === undefined || row.sectionId === null
          ? null
          : {
              path: source.ref.path ?? source.title,
              section:
                source.sections.find((section) => section.id === row.sectionId)
                  ?.title ?? null,
              sectionId: row.sectionId,
            },
    };
  });

/**
 * The list in force once this review's Frame is known. A cycle with none in force, or whose list in
 * force an earlier cycle's review inferred (`inferredEarlier`), records what the model's Frame
 * inferred, once: a line inferred again in the same words keeps its id, and one not inferred again
 * is retired. The code fallback's rows are never recorded, since they state no condition, and a
 * Frame that states none leaves the earlier list in force. A stated list in force from an earlier
 * cycle is never inferred over: it stays until a read records another.
 */
export const settleConditions = (
  ctx: RunContext["Service"],
  frame: Frame,
  snapshot: ScopeSnapshot | undefined,
) =>
  Effect.gen(function* () {
    const held = yield* cycleConditions(ctx);
    if (conditionsFixed(ctx.cycleId, held) || frame.source === "fallback")
      return held;
    const recorded = yield* withRecords(
      ctx,
      Conditions.recordFirstReview({
        cycleId: ctx.cycleId,
        actor: harnessActor(ctx.runId, "frame"),
        conditions: draftsOf(frame, snapshot),
      }),
    );
    if (recorded.conditions.length === 0) return held;
    const ids = new Set(recorded.conditions.map((entry) => entry.conditionId));
    return {
      ...recorded,
      statedIn: ctx.cycleId,
      attached: held.attached.filter((entry) => ids.has(entry.conditionId)),
      offered: held.offered,
    } satisfies ReviewConditions;
  }).pipe(
    Effect.tap((recorded) =>
      Effect.sync(() => {
        // Once a run: every task that reads the Frame settles the list, and the answer is one.
        if (ctx.log.read().some((row) => row.type === "conditions.recorded"))
          return;
        ctx.log.write({
          type: "conditions.recorded",
          cycleId: ctx.cycleId,
          branchCycle: recorded.branchCycle,
          writtenAt: recorded.writtenAt ?? null,
          statedIn: recorded.statedIn,
          conditions: recorded.conditions.length,
          attachedEarlier: new Set(
            recorded.attached.map((entry) => entry.conditionId),
          ).size,
          judged: conditionIdsOf(frame, recorded).size,
        });
      }),
    ),
  );

export interface ConditionContext {
  readonly request?: Conditions.Recorded | undefined;
  readonly missingPlan?: boolean;
  readonly introductions?: ReadonlyMap<string, string> | undefined;
  readonly origins?: readonly FrameLine[] | undefined;
}

/** Keep a selected line's source separate from its wording. A listed row also has its recorded ID. */
export const selectedSource = (
  recorded: Conditions.Recorded,
  { origins = [], introductions, request = recorded }: ConditionContext = {},
) => {
  const qualify = sourceQualifier(request, undefined, introductions?.keys());
  const stated = Conditions.isProvisional(request) ? [] : request.conditions;
  return (text: string, id?: string) => {
    const condition = stated.find(
      (entry) =>
        entry.text === text && (id === undefined || entry.conditionId === id),
    );
    if (!condition) return {};
    const subjects = new Set(
      origins.filter((row) => row.text === text).map(qualify),
    );
    const from =
      subjects.size > 1 ? [...subjects].join(" AND ") : qualify(condition);
    return from ? { from } : {};
  };
};

export const qualifiedRows = (
  frame: Frame,
  recorded: Conditions.Recorded,
  context?: ConditionContext,
) => {
  const source = selectedSource(recorded, context);
  return frame.doneWhen.map((row) => ({ ...row, ...source(row.text) }));
};

/** Each Frame row's condition id, by its wording; a row the cycle's list does not hold has none. */
export const conditionIdsOf = (
  frame: Pick<Frame, "doneWhen">,
  recorded: Pick<Conditions.Recorded, "conditions">,
): ReadonlyMap<string, string> =>
  new Map(
    frame.doneWhen.flatMap((row) => {
      const condition = recorded.conditions.find(
        (entry) => entry.text === row.text,
      );
      return condition === undefined
        ? []
        : [[row.id, condition.conditionId] as const];
    }),
  );

type Selection = Pick<Frame, "doneWhen" | "outside">;
/** A missing selection establishes neither an exclusion nor that the limit was reached. */
export const unselectedAt = (frame: Selection | undefined, position: number) =>
  frame?.outside?.includes(position + 1)
    ? "outside"
    : frame?.outside !== undefined && frame.doneWhen.length === DONE_WHEN_LIMIT
      ? "past-the-limit"
      : "unresolved";

const skippedAt = (
  frame: Selection,
  position: number,
): "past-the-limit" | "no-frame-row" =>
  unselectedAt(frame, position) === "past-the-limit"
    ? "past-the-limit"
    : "no-frame-row";

/** The files a record naming this condition must remain current on across reviews. */
export const attachedPathsByCondition = (
  conditions: Pick<ReviewConditions, "attached">,
) => {
  const paths = new Map<string, Set<string>>();
  for (const { conditionId, path } of conditions.attached)
    paths.set(conditionId, (paths.get(conditionId) ?? new Set()).add(path));
  return paths;
};

/** The ordered list before any batch publishes. A candidate is a link, never a proof judgment. */
export const packetConditions = (
  recorded: ReviewConditions,
  frame: Selection,
  proofs: ReadonlyArray<Proofs.ProofRecordView>,
): PacketConditions => {
  const handles = new Set(conditionIdsOf(frame, recorded).values());
  const attached = attachedPathsByCondition(recorded);
  const named = new Set(proofs.map((p) => p.requirement.scopeItem));
  const unmatched = new Set(proofs);
  const rows = recorded.conditions.map(({ conditionId, text }, position) => ({
    conditionId,
    text,
    ...(named.has(conditionId) && attached.has(conditionId)
      ? { attachedPaths: [...attached.get(conditionId)!].sort() }
      : {}),
    ...(!handles.has(conditionId)
      ? { skipped: skippedAt(frame, position) }
      : {}),
    proofIds: proofs.flatMap((proof) => {
      const { id, requirement } = proof;
      if (
        !servesRow(
          {
            id,
            requirement: requirement.text,
            scopeItem: requirement.scopeItem,
          },
          { conditionId, text, row: conditionId, requirements: [] },
        )
      )
        return [];
      unmatched.delete(proof);
      return [id];
    }),
  }));
  return {
    inferred: Conditions.isProvisional(recorded),
    omitted: recorded.omitted.conditions,
    rows,
    ...(unmatched.size === 0
      ? {}
      : {
          unmatched: [...unmatched].map(({ id, requirement }) => ({
            proofId: id,
            reason:
              requirement.scopeItem == null
                ? ("wording-differs" as const)
                : ("names-no-condition-in-force" as const),
          })),
        }),
  };
};

/** The statuses a unit's row takes, and the proof states weakest first, for the overall figure. */
const STATUS_WORST = ["not-met", "no-evidence", "met"] as const;

/** One unit's published row for a condition, in IDs and labels only. */
export interface JudgedOnUnit {
  readonly row: string;
  readonly unitKey: string;
  readonly path: string;
  readonly status: (typeof STATUS_WORST)[number];
  readonly proofState: (typeof PROOF_WEAKEST)[number] | null;
  readonly proofIds: ReadonlyArray<string>;
}

/**
 * A condition reads not met if any unit showing it reads not met, met if at least one unit shows it
 * and all read met, and no evidence otherwise. The proof state is the weakest across the units
 * the condition is attached to, now (its row there read met or not met)
 * or by an earlier review (on the unit's file). A unit where the row read no evidence and that holds
 * no attachment does not count while any of them does. Where none does, the condition is attached
 * nowhere yet, and every unit that showed it counts.
 */
export const overallFigure = (
  shown: ReadonlyArray<Pick<JudgedOnUnit, "path" | "status" | "proofState">>,
  attachedPaths: ReadonlySet<string>,
) => {
  const found = shown.filter(
    (unit) => unit.status !== "no-evidence" || attachedPaths.has(unit.path),
  );
  const attached = found.length === 0 ? shown : found;
  return {
    status: conditionOverall(shown).status,
    proofState:
      PROOF_WEAKEST.find((state) =>
        attached.some((unit) => unit.proofState === state),
      ) ?? null,
  };
};

/**
 * The run log's `conditions.judged` row: `rows`, one for every condition in force for the cycle, by
 * its id. A judged condition lists each unit that showed it with that unit's own status, proof
 * state and proof records (`units`), and `overall`, the condition's overall figure across them
 * (`overallFigure`), which is only a summary. A condition this review did not judge has
 * `judged: false` and says why: it lies past the rows one review judges (`past-the-limit`), this
 * review's Frame holds no row with its words (`no-frame-row`), or no unit showed its row
 * (`shown-on-no-unit`). A Frame row the cycle's list does not hold, as the code fallback's, has a
 * row with a null id. `statedIn` is the cycle whose record states the list. IDs and labels only,
 * never a condition's words.
 */
export const conditionsJudged = (input: {
  readonly decision: string;
  readonly cycleId: string;
  readonly recorded: Conditions.Recorded & {
    readonly statedIn?: string | null | undefined;
    /** What earlier reviews attached, for the overall figure's proof state. */
    readonly attached?: ReadonlyArray<Conditions.Attachment> | undefined;
  };
  readonly frame: Selection;
  readonly judged: ReadonlyArray<JudgedOnUnit>;
  readonly judgedBy: { readonly step: string; readonly model: string };
}): RunLogRecord => {
  const handles = conditionIdsOf(input.frame, input.recorded);
  const handleOf = new Map([...handles].map(([row, id]) => [id, row]));
  const entry = (
    conditionId: string | null,
    row: string | undefined,
    position: number,
  ) => {
    const shown = input.judged.filter((judged) => judged.row === row);
    if (shown.length === 0)
      return {
        conditionId,
        row: row ?? null,
        judged: false,
        why:
          row !== undefined
            ? "shown-on-no-unit"
            : skippedAt(input.frame, position),
        units: [],
        overall: null,
        judgedBy: null,
      };
    return {
      conditionId,
      row: row ?? null,
      judged: true,
      units: shown.map((judged) => ({
        unitKey: judged.unitKey,
        path: judged.path,
        status: judged.status,
        proofState: judged.proofState,
        proofIds: [...judged.proofIds].sort(),
      })),
      overall: overallFigure(
        shown,
        new Set(
          (input.recorded.attached ?? [])
            .filter((attachment) => attachment.conditionId === conditionId)
            .map((attachment) => attachment.path),
        ),
      ),
      judgedBy: input.judgedBy,
    };
  };
  return {
    type: "conditions.judged",
    decision: input.decision,
    cycleId: input.cycleId,
    statedIn: input.recorded.statedIn ?? null,
    branchCycle: input.recorded.branchCycle,
    writtenAt: input.recorded.writtenAt ?? null,
    limit: DONE_WHEN_LIMIT,
    omitted: input.recorded.omitted.conditions,
    rows: [
      ...input.recorded.conditions.map((condition, position) =>
        entry(
          condition.conditionId,
          handleOf.get(condition.conditionId),
          position,
        ),
      ),
      ...input.frame.doneWhen
        .filter((row) => !handles.has(row.id))
        .map((row) => entry(null, row.id, 0)),
    ],
  };
};
