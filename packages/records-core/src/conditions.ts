import { Clock, Effect, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  MAX_CYCLE_CONDITIONS,
  MAX_CYCLE_CONDITIONS_BYTES,
  type CycleCondition,
  type CycleConditionsRecorded,
  type Range,
  type UnitConditionsAttached,
} from "@neuve/records-schema";
import { sha256Hex, utf8Length } from "./canonical.ts";
import { decodeEnvelope } from "./codec.ts";
import { mintUlid } from "./ids.ts";
import { append, get, history } from "./log.ts";

/**
 * Done-when conditions. A plan owns them: a cycle records the lines its plan, ticket or request
 * digest states (`cycle.conditions-recorded@1`, at its opening or at a later read of the cycle), or,
 * on a branch where nothing stated is in force, what its first review inferred from the change's own
 * text. A stated list stays in force for the branch's later cycles until a cycle records another
 * (`inForce`); an inferred one is provisional, and each later cycle's first review infers again. A
 * review attaches a condition to each unit it found evidence about it on
 * (`unit.conditions-attached@1`). A branch name is one line of work: every cycle on it counts, until
 * a read names another plan, ticket or request digest, whose lines then replace the list in force.
 * This module is the one writer and the one reader of both, so every caller sees the same
 * conditions and the same ids.
 */

type Payload = CycleConditionsRecorded["payload"];

/** A line as its finder read it, before it has an id. */
export interface ConditionDraft {
  readonly text: string;
  readonly source: CycleCondition["source"];
  readonly sourceRef: CycleCondition["sourceRef"];
}

/** What a named plan or ticket stated when the cycle opened. */
export interface StatedScope {
  readonly conditions: ReadonlyArray<ConditionDraft>;
  readonly outOfScope: ReadonlyArray<
    Pick<ConditionDraft, "text" | "sourceRef">
  >;
}

/** A short opaque id that fits a proof record's `requirement.scopeItem`. */
const mintId = () => `c${mintUlid().slice(-12).toLowerCase()}`;

const eventCycle = (sql: SqlClient) =>
  sql`json_extract(envelope, '$.attribution.cycleId')`;

const branchCycles = (sql: SqlClient, branch: string) =>
  sql`SELECT ${eventCycle(sql)} AS cycle_id
      FROM events WHERE kind = 'cycle.opened@2'
        AND json_extract(envelope, '$.payload.branch') = ${branch}`;

const cyclesOf = (branch: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql<{ cycleId: string }>`SELECT DISTINCT cycle_id
      FROM (${branchCycles(sql, branch)}) ORDER BY cycle_id DESC`;
    return rows.map(({ cycleId }) => cycleId);
  });

const conditionRows = (
  branch: string,
  kind: CycleConditionsRecorded["kind"] | UnitConditionsAttached["kind"],
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql<{ seq: number; envelope: string }>`
      SELECT seq, envelope FROM events WHERE kind = ${kind}
        AND ${eventCycle(sql)} IN (${branchCycles(sql, branch)})
      ORDER BY seq ${kind === "cycle.conditions-recorded@1" ? sql`DESC` : sql`ASC`}`;
  });

/**
 * Every condition the branch's cycles recorded, retired ones too, one per wording, the latest
 * writing first. A wording keeps one id across the branch's cycles: the same words are the same
 * record, so a line a later plan states again takes the id it already has.
 */
const idsOnBranch = (branch: string | undefined) =>
  Effect.gen(function* () {
    const held = new Map<string, string>();
    if (branch === undefined) return held;
    const rows = yield* conditionRows(branch, "cycle.conditions-recorded@1");
    for (const row of rows) {
      const event = yield* decodeEnvelope(row.envelope, `event seq ${row.seq}`);
      if (event.kind !== "cycle.conditions-recorded@1") continue;
      for (const { text, conditionId } of event.payload.conditions)
        if (!held.has(text)) held.set(text, conditionId);
    }
    return held;
  });

/** A named assignment can change while the branch keeps its earlier list of conditions. */
const earlierScope = (cycleId: string, view: "cycle" | "branch") =>
  Effect.gen(function* () {
    const branch = yield* branchOf(cycleId);
    if (branch === undefined) return;
    const sql = yield* SqlClient;
    const cycle = eventCycle(sql);
    const [scope] = yield* sql<{
      statedIn: string | null;
      selectedIn: string | null;
    }>`SELECT
      max(${cycle}) FILTER (WHERE kind = 'cycle.conditions-recorded@1'
        AND ${cycle} < ${cycleId} AND json_array_length(envelope, '$.payload.conditions') > 0) AS statedIn,
      max(${cycle}) FILTER (WHERE kind = 'cycle.local-scope-selected@1') AS selectedIn
      FROM events WHERE kind IN ('cycle.conditions-recorded@1', 'cycle.local-scope-selected@1')
        AND ${cycle} IN (${branchCycles(sql, branch)}) AND ${cycle} <= ${cycleId}
        AND (${view} = 'branch' OR seq <= coalesce((
          SELECT binding.seq FROM projection_cycles c JOIN events binding ON binding.id = c.event_id
          WHERE c.cycle_id = ${cycleId}
        ), seq))`;
    return scope;
  });

/** The branch a cycle was opened for, when it names one. */
const branchOf = (cycleId: string) =>
  Effect.map(
    history({ cycleId, kind: "cycle.opened@2", limit: 1 }),
    ([opening]) =>
      opening?.event.kind === "cycle.opened@2"
        ? opening.event.payload.branch
        : undefined,
  );

/** Bytes an event adds to each kept line beyond the line's own fields: its id and fixed keys. */
const STORED_ENTRY_ALLOWANCE = 160;

/**
 * The lines an event keeps, in their order: each whole, a repeated one once, at most
 * `MAX_CYCLE_CONDITIONS`, and only while what is kept so far, measured as the event stores it,
 * stays inside `budget` bytes. A line that does not fit is left out and counted, and the shorter
 * lines after it are still kept.
 */
const fitted = <T extends { readonly text: string }>(
  lines: ReadonlyArray<T>,
  budget: number,
) => {
  const seen = new Set<string>();
  const kept: Array<T> = [];
  let bytes = 0;
  let omitted = 0;
  for (const line of lines) {
    if (seen.has(line.text)) continue;
    seen.add(line.text);
    // The line as the event stores it: its fields escaped, with room for the ids the event adds.
    const size = utf8Length(JSON.stringify(line)) + STORED_ENTRY_ALLOWANCE;
    if (kept.length >= MAX_CYCLE_CONDITIONS || bytes + size > budget) {
      omitted++;
      continue;
    }
    bytes += size;
    kept.push(line);
  }
  return { kept, bytes, omitted };
};

/**
 * The event's two lists from what was stated. Conditions are fitted first, so what a plan leaves
 * out never displaces what it asks for. Each condition takes the id the same wording already has
 * on this branch, else a new one.
 */
const listed = (
  stated: StatedScope,
  known: ReadonlyMap<string, string>,
): Pick<Payload, "conditions" | "outOfScope" | "omitted"> => {
  const conditions = fitted(stated.conditions, MAX_CYCLE_CONDITIONS_BYTES);
  const outOfScope = fitted(
    stated.outOfScope,
    MAX_CYCLE_CONDITIONS_BYTES - conditions.bytes,
  );
  return {
    conditions: conditions.kept.map((draft) => ({
      conditionId: known.get(draft.text) ?? mintId(),
      text: draft.text,
      source: draft.source,
      sourceRef: draft.sourceRef,
      carriedFrom: null,
      applicableKinds: [],
    })),
    outOfScope: outOfScope.kept.map((item) => ({ itemId: mintId(), ...item })),
    omitted: {
      conditions: conditions.omitted,
      outOfScope: outOfScope.omitted,
    },
  };
};

const eventOf = (
  cycleId: string,
  actor: string,
  occurredAt: string,
  payload: Payload,
): CycleConditionsRecorded => ({
  id: mintUlid(),
  kind: "cycle.conditions-recorded@1",
  idempotencyKey: `cycle.conditions:${cycleId}:${payload.writtenAt}`,
  actor,
  occurredAt,
  attribution: { cycleId },
  payload,
});

/**
 * The event a cycle's opening appends beside its opening event: the lines its named plan or ticket
 * states, each with its id, and what the plan says is out of scope. `branch` is the branch the
 * cycle opens on, counted among that branch's cycles; a cycle with no branch has no position.
 */
export const opening = (input: {
  readonly cycleId: string;
  readonly branch: string | undefined;
  readonly actor: string;
  readonly occurredAt: string;
  readonly stated?: StatedScope | undefined;
}) =>
  Effect.gen(function* () {
    const { branch } = input;
    const earlier =
      branch === undefined
        ? []
        : (yield* cyclesOf(branch)).filter((id) => id !== input.cycleId);
    const known = yield* idsOnBranch(branch);
    return eventOf(input.cycleId, input.actor, input.occurredAt, {
      branchCycle: branch === undefined ? null : earlier.length + 1,
      writtenAt: "cycle-open",
      intent: null,
      ...listed(input.stated ?? { conditions: [], outOfScope: [] }, known),
    });
  });

/** What a cycle has recorded: the list a reader takes, and where it was written. */
export interface Recorded {
  readonly branchCycle: number | null;
  /** Undefined while neither event holds a condition. */
  readonly writtenAt: Payload["writtenAt"] | undefined;
  readonly conditions: ReadonlyArray<CycleCondition>;
  readonly outOfScope: Payload["outOfScope"];
  /** The stated lines the list leaves out for its bounds (`omitted` on the event). */
  readonly omitted: Payload["omitted"];
}

/**
 * A cycle's recorded conditions: the opening's when it holds any, otherwise a later read's,
 * otherwise the first review's, otherwise none.
 */
export const recorded = (cycleId: string) =>
  Effect.gen(function* () {
    const events = (yield* history({
      cycleId,
      kind: "cycle.conditions-recorded@1",
      limit: 4,
    })).flatMap(({ event }) =>
      event.kind === "cycle.conditions-recorded@1" ? [event.payload] : [],
    );
    const open = events.find((event) => event.writtenAt === "cycle-open");
    const read = events.find((event) => event.writtenAt === "later-read");
    const review = events.find((event) => event.writtenAt === "first-review");
    const taken = [open, read, review].find(
      (event) => event !== undefined && event.conditions.length > 0,
    );
    return {
      branchCycle: open?.branchCycle ?? review?.branchCycle ?? null,
      writtenAt: taken?.writtenAt,
      conditions: taken?.conditions ?? [],
      outOfScope:
        open !== undefined && open.outOfScope.length > 0
          ? open.outOfScope
          : (read?.outOfScope ?? open?.outOfScope ?? []),
      omitted: {
        conditions: taken?.omitted.conditions ?? 0,
        outOfScope:
          open !== undefined && open.outOfScope.length > 0
            ? open.omitted.outOfScope
            : (read?.omitted.outOfScope ?? open?.omitted.outOfScope ?? 0),
      },
    } satisfies Recorded;
  });

/** Whether a list was inferred by a review rather than stated: then it is provisional. */
export const isProvisional = (list: Pick<Recorded, "writtenAt">) =>
  list.writtenAt === "first-review";

/**
 * Records the conditions a cycle's first review inferred, once, and returns the cycle's own list. A
 * cycle that already holds conditions, or whose branch has a stated list in force, writes nothing.
 * An inferred list in force from an earlier cycle is provisional: this cycle records its own, and a
 * line inferred again in the same words keeps its id, while a line not inferred again is retired.
 * When two reviews write at once, the log keeps the first and both read it.
 */
export const recordFirstReview = (input: {
  readonly cycleId: string;
  readonly actor: string;
  readonly conditions: ReadonlyArray<ConditionDraft>;
}) =>
  Effect.gen(function* () {
    const held = yield* recorded(input.cycleId);
    if (held.conditions.length > 0 || input.conditions.length === 0)
      return held;
    // A stated list an earlier cycle of the branch recorded is still in force: nothing is inferred
    // over it.
    const earlier = yield* inForce(input.cycleId);
    if (earlier.conditions.length > 0 && !isProvisional(earlier)) return held;
    const branch = yield* branchOf(input.cycleId);
    const known = yield* idsOnBranch(branch);
    const event = eventOf(
      input.cycleId,
      input.actor,
      new Date(yield* Clock.currentTimeMillis).toISOString(),
      {
        branchCycle:
          held.branchCycle ??
          (branch === undefined
            ? null
            : (yield* cyclesOf(branch)).filter((id) => id <= input.cycleId)
                .length),
        writtenAt: "first-review",
        intent: null,
        ...listed({ conditions: input.conditions, outOfScope: [] }, known),
      },
    );
    return yield* append([event]).pipe(
      Effect.as<Recorded>({
        branchCycle: event.payload.branchCycle,
        writtenAt: "first-review",
        conditions: event.payload.conditions,
        outOfScope: held.outOfScope,
        omitted: {
          conditions: event.payload.omitted.conditions,
          outOfScope: held.omitted.outOfScope,
        },
      }),
      Effect.catchTag("IdempotencyConflict", (conflict) =>
        Effect.gen(function* () {
          const first = Option.getOrUndefined(
            yield* get(conflict.existingEventId),
          )?.event;
          return first?.kind === "cycle.conditions-recorded@1"
            ? ({
                branchCycle: first.payload.branchCycle,
                writtenAt: "first-review",
                conditions: first.payload.conditions,
                outOfScope: held.outOfScope,
                omitted: {
                  conditions: first.payload.omitted.conditions,
                  outOfScope: held.omitted.outOfScope,
                },
              } satisfies Recorded)
            : held;
        }),
      ),
    );
  });

/**
 * Records what a later read of an open cycle states, when the cycle's opening stated nothing: an
 * implementer whose first read named no plan names it on the next. Written at most once a cycle;
 * a cycle whose opening holds a line, or that already holds a later read's list, writes nothing,
 * so the opening's list is never rewritten. Returns the cycle's own list.
 */
export const recordLaterRead = (input: {
  readonly cycleId: string;
  readonly actor: string;
  readonly occurredAt: string;
  readonly stated: StatedScope;
}) =>
  Effect.gen(function* () {
    const held = yield* recorded(input.cycleId);
    if (
      input.stated.conditions.length === 0 ||
      (held.conditions.length > 0 && held.writtenAt !== "first-review")
    )
      return held;
    const known = yield* idsOnBranch(yield* branchOf(input.cycleId));
    const event = eventOf(input.cycleId, input.actor, input.occurredAt, {
      branchCycle: held.branchCycle,
      writtenAt: "later-read",
      intent: null,
      ...listed(input.stated, known),
    });
    yield* append([event]).pipe(
      Effect.catchTag("IdempotencyConflict", () => Effect.void),
    );
    return yield* recorded(input.cycleId);
  });

/** One condition attached to one unit, as the attaching review recorded it. */
export interface Attachment {
  readonly conditionId: string;
  readonly unitKey: string;
  readonly path: string;
  /** The cycle whose review attached it. */
  readonly cycleId: string;
}

/**
 * Every attachment the branch name's cycles recorded, oldest first, one entry per condition and
 * unit of each event.
 */
export const attachedOnBranch = (branch: string) =>
  Effect.gen(function* () {
    const rows = yield* conditionRows(branch, "unit.conditions-attached@1");
    const found: Array<Attachment> = [];
    for (const row of rows) {
      const event = yield* decodeEnvelope(row.envelope, `event seq ${row.seq}`);
      if (event.kind !== "unit.conditions-attached@1") continue;
      for (const conditionId of event.payload.conditions) {
        found.push({
          conditionId,
          unitKey: event.payload.unitKey,
          path: event.payload.path,
          cycleId: event.attribution.cycleId,
        });
      }
    }
    return found;
  });

/**
 * The attachments of the branch a cycle is on, oldest first, made in that cycle or an earlier one,
 * one entry per condition and unit; none for a cycle with no branch. A review reads them to give a
 * file's units the conditions an earlier review found evidence about on that file.
 */
export const attachedFor = (cycleId: string) =>
  Effect.gen(function* () {
    const branch = yield* branchOf(cycleId);
    if (branch === undefined) return [];
    const seen = new Set<string>();
    return (yield* attachedOnBranch(branch)).filter((entry) => {
      const pair = `${entry.unitKey}:${entry.conditionId}`;
      if (entry.cycleId > cycleId || seen.has(pair)) return false;
      seen.add(pair);
      return true;
    });
  });

/**
 * Attaches conditions to the units a review published, on the cycle's branch: one event for each
 * unit and condition, keyed by the pair and the branch, so the log itself keeps an attachment from
 * being written twice, also when two publishers write at once, and none is ever rewritten. A changed
 * unit has another key, so it gets attachments of its own to the same condition ids. A cycle with no
 * branch attaches nothing, since no later cycle could find it. Returns how many events were written.
 */
export const attach = (input: {
  readonly cycleId: string;
  readonly actor: string;
  readonly range: Range;
  readonly units: ReadonlyArray<{
    readonly unitKey: string;
    readonly path: string;
    readonly conditions: ReadonlyArray<string>;
  }>;
}) =>
  Effect.gen(function* () {
    const branch = yield* branchOf(input.cycleId);
    if (branch === undefined) return 0;
    const held = new Set(
      (yield* attachedFor(input.cycleId)).map(
        (entry) => `${entry.unitKey}:${entry.conditionId}`,
      ),
    );
    const occurredAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    let written = 0;
    for (const unit of input.units)
      for (const conditionId of [...new Set(unit.conditions)].sort()) {
        if (held.has(`${unit.unitKey}:${conditionId}`)) continue;
        const event: UnitConditionsAttached = {
          id: mintUlid(),
          kind: "unit.conditions-attached@1",
          idempotencyKey: `unit.condition:${sha256Hex(branch).slice(0, 16)}:${unit.unitKey}:${conditionId}`,
          actor: input.actor,
          occurredAt,
          attribution: { cycleId: input.cycleId, range: input.range },
          payload: {
            unitKey: unit.unitKey,
            path: unit.path,
            conditions: [conditionId],
          },
        };
        written += yield* append([event]).pipe(
          // Counted only when it is new: the same content written again is `existing`.
          Effect.map(
            (results) =>
              results.filter((result) => result.status === "appended").length,
          ),
          // Another writer attached the same condition to the same unit first: it stands.
          Effect.catchTag("IdempotencyConflict", () => Effect.succeed(0)),
        );
      }
    return written;
  });

/** The conditions in force for a cycle, and the cycle whose record states them. */
export interface InForce extends Recorded {
  /**
   * The cycle that recorded the list: this cycle, or the branch's latest earlier cycle that
   * recorded any. Null while no list is in force.
   */
  readonly statedIn: string | null;
  /** The cycle supplying the assignment and exclusions. Defaults to the list's origin. */
  readonly assignedIn?: string;
}

/**
 * The conditions in force for a cycle: its own recorded list when it holds any, otherwise the
 * latest list an earlier cycle of its branch recorded before this range was bound. The branch
 * itself stays current for new requests and proof. So a plan's lines stay in force,
 * under their ids, through every later cycle that states nothing (a review request, a read that
 * names no plan), and a later cycle that records a list replaces the whole of it: a line it no
 * longer holds is retired, and a line it holds in the same words keeps its id. A list a review
 * inferred is in force the same way until the next cycle's first review infers again
 * (`isProvisional`, `recordFirstReview`) or a read records a stated one. A named assignment without
 * conditions changes the scope of a stated list while keeping its lines and their ids.
 */
export const inForce = (cycleId: string, view: "cycle" | "branch" = "cycle") =>
  Effect.gen(function* () {
    const own = yield* recorded(cycleId);
    if (own.conditions.length > 0)
      return {
        ...own,
        statedIn: cycleId,
        assignedIn: cycleId,
      } satisfies InForce;
    return yield* inherited(cycleId, own, view);
  });

const inherited = (cycleId: string, own: Recorded, view: "cycle" | "branch") =>
  Effect.gen(function* () {
    const prior = yield* earlierScope(cycleId, view);
    if (!prior?.statedIn)
      return { ...own, statedIn: null, assignedIn: cycleId } satisfies InForce;
    const { statedIn, selectedIn } = prior;
    const held = yield* recorded(statedIn);
    // An earlier inference offers only its rows. A stated list keeps its latest named assignment.
    const assignedIn = isProvisional(held)
      ? cycleId
      : selectedIn && selectedIn > statedIn
        ? selectedIn
        : statedIn;
    const request =
      assignedIn === cycleId
        ? own
        : assignedIn === statedIn
          ? held
          : yield* recorded(assignedIn);
    return {
      ...held,
      branchCycle: own.branchCycle,
      statedIn,
      assignedIn,
      outOfScope: request.outOfScope,
      omitted: { ...held.omitted, outOfScope: request.omitted.outOfScope },
    } satisfies InForce;
  });

/** Admission and Frame use the same inputs even after the review records its answer. */
export const atRequest = (cycleId: string, held: InForce) =>
  held.statedIn === cycleId && isProvisional(held)
    ? inherited(
        cycleId,
        {
          ...held,
          writtenAt: undefined,
          conditions: [],
          omitted: { ...held.omitted, conditions: 0 },
        },
        "cycle",
      )
    : Effect.succeed(held);

/**
 * The conditions in force on a branch now: those in force for its newest cycle. It is what a proof
 * recorded on the branch may name and what the branch's next review judges, read by one rule.
 */
export const inForceOnBranch = (branch: string) =>
  Effect.gen(function* () {
    const newest = yield* newestCycleOnBranch(branch);
    return newest === undefined ? undefined : yield* inForce(newest, "branch");
  });

/** The branch's newest cycle, the one its next record belongs to; none when no read opened one. */
export const newestCycleOnBranch = (branch: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ cycleId: string }>`SELECT cycle_id
      FROM (${branchCycles(sql, branch)}) ORDER BY cycle_id DESC LIMIT 1`;
    return row?.cycleId;
  });
