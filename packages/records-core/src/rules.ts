import { dispositionRows } from "./carried-relations.ts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { FEEDBACK_TARGET_KINDS, type RecordEvent } from "@neuve/records-schema";
import { WorkflowRuleViolation } from "./errors.ts";

/**
 * Review-workflow rules checked inside the append transaction, against the projections as they stand
 * after every earlier event in the same transaction.
 *
 * - Only a human records an approval on a unit whose current lane is human-required (architecture
 *   record 0009). An approval appended before the unit became human-required is kept; whether it
 *   still closes the unit is judged on read against the current lane (`Dispositions.judge`).
 * - A disposition that supersedes another, and every retraction, must name a disposition already in the
 *   log by the same author on the same unit and cycle: only the author retracts or replaces it.
 * - Every comment a request for changes rests on (`disposition.recorded@2`) must be a comment
 *   already in the log on the same unit and cycle. Publish appends comments before dispositions.
 * - A disagreement (`checkDisagreementRules`) is opened once per finding and reviewed commit, is
 *   answered on the reviewer's side only after a turn of its own that ended before the opening, is
 *   never settled by whoever opened it, and has one current settlement. A person decides only one
 *   sent to a person, never a bug; only that person changes their decision.
 * - Feedback (`checkFeedbackRules`) is recorded only by a registered human, on a target of the kind
 *   it names with the target's own attribution, and corrects only that person's current answer on
 *   the same target, so it can never supersede a disposition, a packet or another person's answer.
 */
export const checkWorkflowRules = (event: RecordEvent) =>
  Effect.gen(function* () {
    if (
      event.kind === "cycle.external-context-selected@1" ||
      event.kind === "cycle.local-scope-selected@1" ||
      event.kind === "cycle.scope-selected@1"
    ) {
      const sql = yield* SqlClient;
      const [held] = yield* sql<{ found: 1 }>`SELECT 1 AS found
        FROM event_cycles c JOIN events e ON c.event_seq = e.seq
        WHERE c.cycle_id = ${event.attribution.cycleId}
          AND e.kind IN ('cycle.opened@1', 'cycle.opened@2', ${event.kind})
        LIMIT 1`;
      if (held !== undefined)
        return yield* new WorkflowRuleViolation({
          eventId: event.id,
          rule: "cycle-scope-already-bound",
          message:
            event.kind === "cycle.scope-selected@1"
              ? "A cycle's explicit scope is selected once, before the cycle opens."
              : event.kind === "cycle.local-scope-selected@1"
                ? "A cycle's local scope is selected once, before the cycle opens."
                : "A cycle's external context is pinned once, before the cycle opens.",
        });
      return;
    }
    if (event.kind === "review.origin-recorded@1") {
      const sql = yield* SqlClient;
      const [cycle] = yield* sql<{
        base: string;
        head: string;
      }>`SELECT base_oid AS base, head_oid AS head FROM projection_cycles WHERE cycle_id = ${event.attribution.cycleId}`;
      if (
        !cycle ||
        cycle.base !== event.attribution.range.baseOid ||
        cycle.head !== event.attribution.range.headOid
      )
        return yield* new WorkflowRuleViolation({
          eventId: event.id,
          rule: "cycle-scope-already-bound",
          message:
            "A review origin must name an existing cycle's exact submitted range.",
        });
      return;
    }
    if (event.kind === "feedback.recorded@2")
      return yield* checkFeedbackRules(event);
    if (
      event.kind === "review.disagreement-recorded@1" ||
      event.kind === "review.disagreement-replied@1" ||
      event.kind === "review.disagreement-settled@1"
    )
      return yield* checkDisagreementRules(event);
    if (
      event.kind !== "disposition.recorded@2" &&
      event.kind !== "disposition.carried@1" &&
      event.kind !== "disposition.retracted@1"
    )
      return;
    const sql = yield* SqlClient;
    const unitId = event.attribution.unitIds[0];
    const cycleId = event.attribution.cycleId;
    const violation = (rule: WorkflowRuleViolation["rule"], message: string) =>
      new WorkflowRuleViolation({ eventId: event.id, rule, message });

    if (
      (event.kind === "disposition.recorded@2" ||
        event.kind === "disposition.carried@1") &&
      event.payload.verdict === "approve"
    ) {
      const [unit] = yield* sql<{
        lane: string | null;
      }>`SELECT lane FROM projection_units WHERE unit_id = ${unitId}`;
      if (unit?.lane === "human-required") {
        const [actor] = yield* sql<{
          actorKind: string;
        }>`SELECT actor_kind FROM projection_actors WHERE actor_id = ${event.actor}`;
        if (actor?.actorKind !== "human") {
          return yield* violation(
            "human-required-approval",
            `Unit ${unitId} is human-required; only a registered human actor approves it`,
          );
        }
      }
    }

    if (
      event.kind === "disposition.recorded@2" ||
      event.kind === "disposition.carried@1"
    ) {
      for (const commentId of event.payload.restsOn) {
        const [comment] = yield* sql<{
          kind: string;
          cycleId: string | null;
          onUnit: number;
        }>`SELECT e.kind, json_extract(e.envelope, '$.attribution.cycleId') AS cycle_id,
          EXISTS (SELECT 1 FROM event_units u WHERE u.event_seq = e.seq AND u.unit_id = ${unitId}) AS on_unit
          FROM events e WHERE e.id = ${commentId}`;
        if (
          comment === undefined ||
          (!comment.kind.startsWith("comment.recorded@") &&
            comment.kind !== "comment.carried@1") ||
          comment.cycleId !== cycleId ||
          comment.onUnit !== 1
        )
          return yield* violation(
            "rests-on-unknown-comment",
            `${commentId} is not a recorded comment on unit ${unitId} in cycle ${cycleId}`,
          );
      }
    }

    const target = event.causation?.supersedes;
    if (target === undefined) return;
    const [disposition] = yield* sql<{
      actorId: string;
      unitId: string;
      cycleId: string;
    }>`SELECT actor_id, unit_id, cycle_id FROM ${sql.literal(dispositionRows)} WHERE event_id = ${target}`;
    if (disposition === undefined) {
      return yield* violation(
        "supersedes-unknown-disposition",
        `${target} is not a recorded disposition`,
      );
    }
    if (disposition.actorId !== event.actor) {
      return yield* violation(
        "supersedes-other-author",
        `Only the author of disposition ${target} may retract or replace it`,
      );
    }
    if (disposition.unitId !== unitId || disposition.cycleId !== cycleId) {
      return yield* violation(
        "supersedes-other-unit",
        `Disposition ${target} belongs to another unit or cycle`,
      );
    }
  });

/**
 * A person's current feedback answer on a target: the newest of theirs that no answer of theirs
 * supersedes. The one definition, used by the rules below and by the feedback command.
 */
export const currentFeedback = (actorId: string, targetEventId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ eventId: string }>`SELECT f.event_id
      FROM projection_feedback f WHERE f.target_event_id = ${targetEventId} AND f.actor_id = ${actorId}
        AND NOT EXISTS (SELECT 1 FROM projection_supersessions s
          JOIN projection_feedback b ON b.event_id = s.by_event_id AND b.actor_id = f.actor_id
          WHERE s.target_id = f.event_id)
      ORDER BY f.event_id DESC LIMIT 1`;
    return row?.eventId;
  });

/**
 * Feedback's rules. Feedback changes nothing in the review, and these keep it that way:
 * the only link it may carry is to the same person's current answer on the same target, so its
 * supersession can never retract a disposition or set aside a packet. One current answer per person
 * and target: a second answer must supersede the first, so first and final stay one chain.
 */
const checkFeedbackRules = (
  event: Extract<RecordEvent, { kind: "feedback.recorded@2" }>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const violation = (rule: WorkflowRuleViolation["rule"], message: string) =>
      new WorkflowRuleViolation({ eventId: event.id, rule, message });
    const [actor] = yield* sql<{
      actorKind: string;
    }>`SELECT actor_kind FROM projection_actors WHERE actor_id = ${event.actor}`;
    if (actor?.actorKind !== "human")
      return yield* violation(
        "feedback-not-human",
        "Feedback is a person's answer; only a registered human actor records it",
      );

    const { on, target } = event.payload;
    const [held] = yield* sql<{
      kind: string;
      cycleId: string | null;
      batchId: string | null;
      unitIds: string | null;
    }>`SELECT kind, json_extract(envelope, '$.attribution.cycleId') AS cycle_id,
      json_extract(envelope, '$.attribution.batchId') AS batch_id,
      json_extract(envelope, '$.attribution.unitIds') AS unit_ids
      FROM events WHERE id = ${target}`;
    const kinds: ReadonlyArray<string> = FEEDBACK_TARGET_KINDS[on];
    if (held === undefined || !kinds.includes(held.kind))
      return yield* violation(
        "feedback-unknown-target",
        `${target} is not a recorded ${on} (${kinds.join(" or ")})`,
      );
    // json_extract returns an array as compact JSON text, as JSON.stringify writes it.
    const { cycleId, batchId, unitIds } = event.attribution;
    if (
      held.cycleId !== cycleId ||
      (held.batchId ?? null) !== (batchId ?? null) ||
      (held.unitIds ?? null) !==
        (unitIds === undefined ? null : JSON.stringify(unitIds))
    )
      return yield* violation(
        "feedback-attribution-mismatch",
        `Feedback on ${target} carries the target's own cycle, batch and units`,
      );

    const current = yield* currentFeedback(event.actor, target);
    const supersedes = event.causation?.supersedes;
    if (supersedes === undefined) {
      if (current !== undefined)
        return yield* violation(
          "feedback-not-superseding",
          `This person already answered on ${target} (${current}); a correction supersedes that answer`,
        );
      return;
    }
    if (current !== supersedes)
      return yield* violation(
        "feedback-supersedes-other",
        `${supersedes} is not this person's current answer on ${target}; feedback corrects only that`,
      );
  });

/**
 * A disagreement's current settlement: the newest that no later settlement supersedes. The one
 * definition, used by the rules below and by the reader.
 */
export const currentSettlement = (disagreementId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{
      id: string;
      actorId: string;
      settledBy: string;
      resolution: string;
    }>`SELECT e.id, e.actor_id, json_extract(e.envelope, '$.payload.settledBy') AS settled_by,
        json_extract(e.envelope, '$.payload.resolution') AS resolution
      FROM events e
      WHERE e.kind = 'review.disagreement-settled@1'
        AND json_extract(e.envelope, '$.causation.causedBy') = ${disagreementId}
        AND NOT EXISTS (SELECT 1 FROM projection_supersessions s
          JOIN events b ON b.id = s.by_event_id AND b.kind = 'review.disagreement-settled@1'
          WHERE s.target_id = e.id)
      ORDER BY e.seq DESC LIMIT 1`;
    return row;
  });

/**
 * Disagreements' rules, for what agents and people record by command. Records knows actors, not
 * roles, so "the reviewer" is held as: another actor than the one who opened it, with a turn of
 * its own that ended before the opening. That shows the reviewer's verdict came before the answer
 * to it was on record; it cannot show what was said in that turn.
 */
const checkDisagreementRules = (
  event: Extract<
    RecordEvent,
    {
      kind:
        | "review.disagreement-recorded@1"
        | "review.disagreement-replied@1"
        | "review.disagreement-settled@1";
    }
  >,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const violation = (rule: WorkflowRuleViolation["rule"], message: string) =>
      new WorkflowRuleViolation({ eventId: event.id, rule, message });
    const [actor] = yield* sql<{
      actorKind: string;
    }>`SELECT actor_kind FROM projection_actors WHERE actor_id = ${event.actor}`;
    const human = actor?.actorKind === "human";

    if (event.kind === "review.disagreement-recorded@1") {
      if (human)
        return yield* violation(
          "disagreement-by-person",
          "A disagreement is opened by the implementer's session, not by a person",
        );
      const [held] = yield* sql<{ id: string }>`SELECT id FROM events
        WHERE kind = 'review.disagreement-recorded@1'
          AND json_extract(envelope, '$.attribution.range.headOid') = ${event.attribution.range.headOid}
          AND json_extract(envelope, '$.payload.positions.raised.findingId') = ${event.payload.positions.raised.findingId}
        LIMIT 1`;
      if (held !== undefined)
        return yield* violation(
          "disagreement-already-open",
          `This finding is already disputed at this commit (${held.id}); answer there with a reply`,
        );
      return;
    }

    const disagreementId = event.causation.causedBy;
    const [opening] = yield* sql<{
      actorId: string;
      occurredAt: string;
      subject: string;
    }>`SELECT actor_id, occurred_at, json_extract(envelope, '$.payload.subject') AS subject
      FROM events
      WHERE id = ${disagreementId} AND kind = 'review.disagreement-recorded@1'`;
    if (opening === undefined)
      return yield* violation(
        "disagreement-unknown",
        `${disagreementId} is not a recorded disagreement`,
      );
    if (
      event.kind === "review.disagreement-settled@1" &&
      event.payload.resolution === "sent-to-person" &&
      opening.subject === "bug"
    )
      return yield* violation(
        "disagreement-bug-not-sent",
        "A bug is always the reviewer's to settle: hold the finding or withdraw it",
      );

    const reviewerSide =
      event.kind === "review.disagreement-replied@1"
        ? event.payload.by === "reviewer"
        : event.payload.settledBy === "reviewer";
    const person =
      event.kind === "review.disagreement-settled@1" &&
      event.payload.settledBy === "person";
    if (human !== person)
      return yield* violation(
        "disagreement-by-person",
        person
          ? "Only a registered person decides as a person"
          : "A person answers a disagreement only by deciding one sent to them",
      );
    if (
      event.actor === opening.actorId &&
      (reviewerSide || event.kind === "review.disagreement-settled@1")
    )
      return yield* violation(
        "disagreement-own-settlement",
        "The session that opened a disagreement answers it only as the implementer, and never settles it",
      );
    const statedIn = event.payload.statedIn;
    if (reviewerSide && statedIn !== undefined) {
      const [turn] = yield* sql<{
        actorId: string;
        occurredAt: string;
      }>`SELECT actor_id, occurred_at FROM events WHERE id = ${statedIn} AND kind = 'turn.ended@1'`;
      if (
        turn === undefined ||
        turn.actorId !== event.actor ||
        turn.occurredAt >= opening.occurredAt
      )
        return yield* violation(
          "disagreement-turn-not-before",
          `${statedIn} is not a turn of this session that ended before the disagreement was opened`,
        );
    }

    if (event.kind !== "review.disagreement-settled@1") return;
    const current = yield* currentSettlement(disagreementId);
    const supersedes = event.causation.supersedes;
    if ((current?.id ?? undefined) !== supersedes)
      return yield* violation(
        "disagreement-settlement-not-current",
        current === undefined
          ? `${disagreementId} has no settlement yet; the first supersedes nothing`
          : `${disagreementId} is settled by ${current.id}; a later settlement supersedes that one`,
      );
    if (
      person &&
      current?.resolution !== "sent-to-person" &&
      current?.settledBy !== "person"
    )
      return yield* violation(
        "disagreement-not-sent-to-person",
        `${disagreementId} was not sent to a person; its reviewer settles it`,
      );
    if (current?.settledBy === "person" && current.actorId !== event.actor)
      return yield* violation(
        "disagreement-not-sent-to-person",
        `A person decided ${disagreementId}; only that person changes their decision`,
      );
  });
