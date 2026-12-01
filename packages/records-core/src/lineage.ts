import { Context, Effect, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Lane, type StoredEvent } from "@neuve/records-schema";
import { dispositionRows } from "./carried-relations.ts";
import { current as dispositionsNow, liveDisposition } from "./dispositions.ts";
import { get, toStored } from "./log.ts";
import { standingPacketId } from "./published-packets.ts";
import { assertCompatible } from "./store.ts";
import { isUnitEvent, unitRanges } from "./unit-ranges.ts";

/**
 * How an earlier unit reaches the units that now hold its work (`lineage.recorded@1`): an old
 * unit link resolves to its successors instead of reading as an unknown unit. A lineage event is
 * attributed to its successor first and then the earlier units, so the unit index finds it from
 * either side.
 */

export interface Successor {
  /** The unit that now holds sections of the earlier one. */
  readonly unitId: string;
  readonly cycleId: string;
  /** `unchanged` when every section of the successor is the same change in the earlier unit. */
  readonly relation: "unchanged" | "changed";
  /** The `lineage.recorded@1` that says so. */
  readonly eventId: string;
}

/**
 * Adds to `found` the successor a lineage event names for `unitId`, unless it is not a lineage
 * event this build reads, names `unitId` as its own successor, names a successor already found, or
 * does not name `unitId` as an earlier unit.
 */
const noteSuccessor = (
  found: Array<Successor>,
  unitId: string,
  held: Option.Option<StoredEvent>,
) => {
  if (Option.isNone(held) || held.value.event.kind !== "lineage.recorded@1")
    return;
  const event = held.value.event;
  const [successor] = event.attribution.unitIds;
  if (
    successor === undefined ||
    successor === unitId ||
    found.some((known) => known.unitId === successor)
  )
    return;
  const entry = event.payload.from.find((from) => from.unitId === unitId);
  if (entry === undefined) return;
  found.push({
    unitId: successor,
    cycleId: event.attribution.cycleId,
    relation: entry.relation,
    eventId: event.id,
  });
};

/**
 * The units lineage names as successors of `unitId`, newest lineage event first, each once, from
 * its newest event about `unitId`. Empty for an ID no lineage names as an earlier unit, including
 * a successor asked about itself. A build that does
 * not know the kind reads nothing here: `Log.get` skips it.
 */
export const successors = (unitId: string) =>
  Effect.gen(function* () {
    yield* assertCompatible;
    const sql = yield* SqlClient;
    const rows = yield* sql<{ id: string }>`SELECT e.id FROM event_units u
      JOIN events e ON e.seq = u.event_seq
      WHERE u.unit_id = ${unitId} AND e.kind = 'lineage.recorded@1'
      ORDER BY e.id DESC`;
    const found: Array<Successor> = [];
    for (const row of rows) noteSuccessor(found, unitId, yield* get(row.id));
    return found;
  }).pipe(Effect.withSpan("records.lineage.successors"));

/**
 * `successors` for each of `unitIds` at once, one read through the unit index per page of 500
 * units, each lineage event decoded once however many of the units it names. Every asked unit is a
 * key, holding exactly what `successors(unitId)` returns for it, in the same order; a unit no
 * lineage names as an earlier unit holds an empty list.
 */
export const successorsMany = (unitIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* assertCompatible;
    const sql = yield* SqlClient;
    const asked = [...new Set(unitIds)];
    const found = new Map<string, Array<Successor>>(
      asked.map((unitId) => [unitId, []]),
    );
    const decoded = new Map<string, Option.Option<StoredEvent>>();
    for (const page of pages(asked)) {
      // `CROSS JOIN` drives from the unit index, as `linked` does below.
      const rows = yield* sql<{
        unitId: string;
        id: string;
        seq: number;
        recordedAt: string;
        kind: string;
        envelope: string;
      }>`SELECT u.unit_id, e.id, e.seq, e.recorded_at, e.kind, e.envelope
        FROM event_units u CROSS JOIN events e ON e.seq = u.event_seq
        WHERE ${sql.in("u.unit_id", page)} AND e.kind = 'lineage.recorded@1'
        ORDER BY u.unit_id, e.id DESC`;
      for (const row of rows) {
        let held = decoded.get(row.id);
        if (held === undefined) {
          held = yield* toStored(row);
          decoded.set(row.id, held);
        }
        noteSuccessor(found.get(row.unitId) ?? [], row.unitId, held);
      }
    }
    return found as ReadonlyMap<string, ReadonlyArray<Successor>>;
  }).pipe(Effect.withSpan("records.lineage.successors-many"));

/** An earlier packet a review compares its units with. */
export interface EarlierPacket {
  readonly packetId: string;
  readonly cycleId: string;
  /** In this cycle: the packet of record another sequence (configuration) published. */
  readonly sameCycle: boolean;
}

/** Whether `ancestor` is `descendant` or in its history; the caller runs git, records-core does not. */
export type IsAncestor<R> = (
  ancestor: string,
  descendant: string,
) => Effect.Effect<boolean, never, R>;

const sameItems = (a: string, b: string) => {
  const itemsOf = (json: string) => {
    try {
      const origin = JSON.parse(json) as {
        kind?: string;
        items?: ReadonlyArray<Record<string, unknown>>;
      };
      return origin.kind === "external"
        ? (origin.items ?? []).map(
            (item) =>
              `${String(item["provider"])}:${String(item["repo"]).toLowerCase()}:${String(item["kind"])}:${String(item["number"])}`,
          )
        : [];
    } catch {
      return [];
    }
  };
  const mine = itemsOf(a);
  return itemsOf(b).some((item) => mine.includes(item));
};

/**
 * Returns this cycle's packet of record, when one stands, and the packet of record from one
 * earlier cycle. In order of preference, choose the newest earlier cycle that shares the review
 * origin, was opened by a read on the same branch, or has the same base ref and an ancestral
 * head. Newest is by cycle ID. Each rule skips cycles without a packet of record.
 */
export const earlierReview = <R>(input: {
  readonly cycleId: string;
  readonly isAncestor: IsAncestor<R>;
}) =>
  Effect.gen(function* () {
    yield* assertCompatible;
    const sql = yield* SqlClient;
    const packets: Array<EarlierPacket> = [];
    const standing = yield* standingPacketId(input.cycleId);
    if (standing !== undefined)
      packets.push({
        packetId: standing,
        cycleId: input.cycleId,
        sameCycle: true,
      });
    const origins = yield* sql<{
      host: string;
      channel: string | null;
      chat: number | null;
      originJson: string;
    }>`SELECT host, channel, chat, origin_json FROM projection_review_origins WHERE cycle_id = ${input.cycleId}`;
    const candidates = new Set<string>();
    for (const host of new Set(origins.map((origin) => origin.host))) {
      const rows = yield* sql<{
        cycleId: string;
        channel: string | null;
        chat: number | null;
        originJson: string;
      }>`SELECT cycle_id, channel, chat, origin_json FROM projection_review_origins
        WHERE host = ${host} AND cycle_id < ${input.cycleId}`;
      for (const row of rows)
        if (
          origins.some(
            (origin) =>
              origin.host === host &&
              ((origin.channel !== null &&
                origin.channel === row.channel &&
                origin.chat === row.chat) ||
                sameItems(origin.originJson, row.originJson)),
          )
        )
          candidates.add(row.cycleId);
    }
    for (const cycleId of [...candidates].sort().reverse()) {
      const packetId = yield* standingPacketId(cycleId);
      if (packetId !== undefined) {
        packets.push({ packetId, cycleId, sameCycle: false });
        return packets;
      }
    }
    const branchCycles = yield* sql<{
      cycleId: string;
    }>`SELECT DISTINCT json_extract(earlier.envelope, '$.attribution.cycleId') AS cycle_id
      FROM events earlier
      WHERE earlier.kind = 'cycle.opened@2'
        AND json_extract(earlier.envelope, '$.attribution.cycleId') < ${input.cycleId}
        AND json_extract(earlier.envelope, '$.payload.branch') = (
          SELECT json_extract(opening.envelope, '$.payload.branch')
          FROM event_cycles current JOIN events opening ON opening.seq = current.event_seq
          WHERE current.cycle_id = ${input.cycleId} AND opening.kind = 'cycle.opened@2'
          ORDER BY opening.seq DESC LIMIT 1
        )
      ORDER BY cycle_id DESC`;
    for (const { cycleId } of branchCycles) {
      const packetId = yield* standingPacketId(cycleId);
      if (packetId !== undefined) {
        packets.push({ packetId, cycleId, sameCycle: false });
        return packets;
      }
    }
    const [cycle] = yield* sql<{
      baseRef: string;
      headOid: string;
    }>`SELECT base_ref, head_oid FROM projection_cycles WHERE cycle_id = ${input.cycleId}`;
    if (cycle === undefined) return packets;
    const cycles = yield* sql<{
      cycleId: string;
      headOid: string;
    }>`SELECT cycle_id, head_oid FROM projection_cycles
      WHERE base_ref = ${cycle.baseRef} AND cycle_id < ${input.cycleId}
      ORDER BY cycle_id DESC LIMIT 200`;
    for (const earlier of cycles) {
      const packetId = yield* standingPacketId(earlier.cycleId);
      if (packetId === undefined) continue;
      if (yield* input.isAncestor(earlier.headOid, cycle.headOid)) {
        packets.push({ packetId, cycleId: earlier.cycleId, sameCycle: false });
        return packets;
      }
    }
    return packets;
  }).pipe(Effect.withSpan("records.lineage.earlier-review"));

/**
 * The most of one person's acts `lastActs` considers for a new unit, newest first. Exceeding the
 * limit before finding an act about the unit makes it `not-known`. Exceeding it during the
 * per-key walk withholds only that person's decision.
 */
export const ACTS_READ_MAX = 4_096;

/** `ACTS_READ_MAX`, which only the tests lower, to reach it without thousands of decisions. */
export const ActsReadMax = Context.Reference<number>(
  "@neuve/records-core/Lineage/ActsReadMax",
  { defaultValue: () => ACTS_READ_MAX },
);

/**
 * For a new unit whose section keys are not known (null or empty): the most units `lastActs`
 * reads as one unchanged change through lineage. A unit reviewed unchanged through C configurations of each of N cycles
 * is connected to about C × N units (more when a cut of the same lines splits it); 4,096 holds 64
 * configurations of 64 cycles, far past any review run so far, and reading that many costs one
 * indexed query per unit. Past it nothing is carried for anyone on a unit connected to them
 * (`not-known`).
 */
export const CONNECTED_UNITS_MAX = 4_096;

/** `CONNECTED_UNITS_MAX`, which only the tests lower, to reach it without thousands of reviews. */
export const ConnectedUnitsMax = Context.Reference<number>(
  "@neuve/records-core/Lineage/ConnectedUnitsMax",
  { defaultValue: () => CONNECTED_UNITS_MAX },
);

/** A decision a person recorded themselves, with its place in the store's append order. */
export interface RecordedDecision {
  readonly id: string;
  readonly seq: number;
}

/**
 * What a registered person's latest decision brings to a new unit (`lastActs`). A person with
 * no act about the unit or a withdrawal as their latest act is omitted.
 */
export type PersonAnswer =
  /**
   * A wholly unchanged unit holds the latest decision or a standing copy. Otherwise a sharing
   * unit holds it and the latest acts cover every key with approvals or a single decision.
   * `eventId` on `unitId` names the decision itself if held, else the newest standing copy.
   */
  | {
      readonly kind: "carry";
      readonly actorId: string;
      readonly decision: RecordedDecision;
      readonly unitId: string;
      readonly eventId: string;
      /** Lowest lane of a regrouped approval's decision units. Null if any has no known lane. */
      readonly lowestLane?: Lane | null;
    }
  /**
   * Their latest decision cannot carry because no compared unit holds it or the regrouped
   * unit lacks complete, compatible decisions within the read limit.
   */
  | {
      readonly kind: "withheld";
      readonly actorId: string;
      readonly decision: RecordedDecision;
    };

/** What a new unit brings forward from people's decisions about its unchanged sections. */
export type UnitAnswer =
  /** Each person with something to bring, by actor ID. */
  | { readonly kind: "known"; readonly people: ReadonlyArray<PersonAnswer> }
  /**
   * A person has more than `ActsReadMax` acts newer than any about the unit, or (keys not known)
   * more than `ConnectedUnitsMax` units are connected: nothing is brought for anyone.
   */
  | { readonly kind: "not-known" };

/** A new unit as `lastActs` is asked of it. */
export interface NewUnit {
  /**
   * Compared units the new unit is wholly unchanged from. These can carry the latest decision
   * without a per-key walk.
   */
  readonly units: ReadonlyArray<string>;
  /**
   * Other compared units that share at least one unchanged section. With known `sectionKeys`, a
   * decision can carry from one of these units when the latest acts cover every key with approvals
   * or a single decision. With unknown keys, these units are starting points for the connected walk.
   */
  readonly sharing?: ReadonlyArray<string> | undefined;
  /**
   * Its section keys: its changes. A person's acts about it are those on every unit in the store
   * that holds at least one of them. Null or empty when not known: the acts on the units connected
   * to `units` and `sharing` through lineage count.
   */
  readonly sectionKeys: ReadonlyArray<string> | null;
  /**
   * The files its changes are in. With `sectionKeys` known, an act on an older-shape unit (owned
   * ranges, no sections) counts only when one of its ranges is in one of these files. Absent, null
   * or empty: every older-shape unit counts.
   */
  readonly paths?: ReadonlyArray<string> | null | undefined;
}

type Act = {
  readonly kind: "decision" | "retraction";
  readonly id: string;
  readonly seq: number;
  /** For a retraction, the disposition it retracted. */
  readonly target: string | null;
  readonly unitId: string;
  readonly cycleId: string;
};

/** One person's acts as read so far, newest first, and where the next page starts. */
type ActsRead = {
  readonly list: Array<Act>;
  /** The `seq` the next page reads below; null once every act is read. */
  below: number | null;
};

/** The units lineage connects (keys not known only), read once, with their acts once read. */
type Component = {
  readonly units: Array<string>;
  known: boolean;
  /** Each registered person's acts on these units, oldest first; read once. */
  acts?: ReadonlyMap<string, ReadonlyArray<Act>>;
};

/** What the store shows a unit holds, for deciding whether an act on it is about a new unit. */
type Holds =
  | { readonly kind: "keys"; readonly keys: ReadonlySet<string> }
  | { readonly kind: "paths"; readonly paths: ReadonlySet<string> }
  | { readonly kind: "not-known" };

const noKeys: ReadonlySet<string> = new Set();

/** Known keys a unit may hold. Null means any key may be held. */
const keysOn = (holds: Holds, paths: ReadonlySet<string> | null) => {
  if (holds.kind === "keys") return holds.keys;
  if (
    holds.kind === "paths" &&
    paths !== null &&
    ![...holds.paths].some((path) => paths.has(path))
  )
    return noKeys;
  return null;
};

/** What a person's walk of their acts for one new unit ends with. */
type Walked =
  | { readonly kind: "act"; readonly act: Act }
  | { readonly kind: "none" }
  | { readonly kind: "not-known" };

const PAGE = 500;
/** A person's acts are read this many at a time, newest first, and only as a walk needs them. */
const ACTS_PAGE = 256;

const pages = <A>(items: ReadonlyArray<A>) => {
  const out: Array<ReadonlyArray<A>> = [];
  for (let n = 0; n < items.length; n += PAGE)
    out.push(items.slice(n, n + PAGE));
  return out;
};

/**
 * The reads one `lastActs` call makes, each done once: which actors are registered people, whether
 * a retraction counted, the recorded decision behind each disposition, each person's acts as far
 * as a walk has read them, each unit's section keys, and each unit's current dispositions.
 */
const reading = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const max = yield* ActsReadMax;
  const connectedMax = yield* ConnectedUnitsMax;

  const humanOf = new Map<string, boolean>();
  const isHuman = (actorId: string) =>
    Effect.gen(function* () {
      const known = humanOf.get(actorId);
      if (known !== undefined) return known;
      const [row] = yield* sql<{
        actorKind: string;
      }>`SELECT actor_kind FROM projection_actors WHERE actor_id = ${actorId}`;
      const human = row?.actorKind === "human";
      humanOf.set(actorId, human);
      return human;
    });

  // A retraction is an act only when it withdrew the person's standing decision: the one
  // `Dispositions.current` would have named for them on its unit on the store as it was just
  // before the retraction was appended. That is the newest by ID of their decisions (carried
  // ones included) appended before it that nothing of theirs appended before it superseded.
  // "Before" is the store's append order (`seq`), not ID order: a carried decision is minted on
  // the publisher's clock, which can run ahead of the clock the person's retraction is minted
  // on, while a retraction is appended only after its target. A retraction of any other
  // decision withdrew nothing.
  const countedOf = new Map<string, boolean>();
  const counts = (actorId: string, act: Act) =>
    Effect.gen(function* () {
      const known = countedOf.get(act.id);
      if (known !== undefined) return known;
      let result = false;
      if (act.target !== null) {
        const [standing] = yield* sql<{
          standing: string | null;
        }>`WITH all_dispositions AS ${sql.literal(dispositionRows)}, retraction AS (SELECT ${act.seq} AS seq)
          SELECT max(d.event_id) AS standing FROM all_dispositions d
            JOIN events de ON de.id = d.event_id, retraction r
          WHERE d.unit_id = ${act.unitId} AND d.cycle_id = ${act.cycleId} AND d.actor_id = ${actorId}
            AND de.seq < r.seq AND ${sql.literal(liveDisposition("d", "r.seq"))}`;
        result = standing?.standing === act.target;
      }
      countedOf.set(act.id, result);
      return result;
    });

  // The recorded decision behind a disposition: itself, or through each carried copy's
  // `from.judgement` the one it copies, followed to its end. A copy enters the store after what it
  // copies, so each step goes to a smaller `seq` and the walk ends; a step that does not, an event
  // that cannot be read, or one that is not a decision, means it is no recorded decision (null).
  const behind = new Map<
    string,
    { readonly seq: number | null; readonly recorded: RecordedDecision | null }
  >();
  const recordedOf = (id: string) =>
    Effect.gen(function* () {
      const path: Array<{ readonly id: string; readonly seq: number }> = [];
      let at = id;
      let result: RecordedDecision | null;
      for (;;) {
        const below = path.at(-1)?.seq;
        const known = behind.get(at);
        if (known !== undefined) {
          result =
            below !== undefined && (known.seq === null || known.seq >= below)
              ? null
              : known.recorded;
          break;
        }
        const held = yield* get(at);
        if (Option.isNone(held)) {
          behind.set(at, { seq: null, recorded: null });
          result = null;
          break;
        }
        const { event, seq } = held.value;
        if (below !== undefined && seq >= below) {
          result = null;
          break;
        }
        if (event.kind === "disposition.recorded@2") {
          result = { id: at, seq };
          behind.set(at, { seq, recorded: result });
          break;
        }
        if (event.kind !== "disposition.carried@1") {
          behind.set(at, { seq, recorded: null });
          result = null;
          break;
        }
        path.push({ id: at, seq });
        at = event.payload.from.judgement;
      }
      for (const step of path)
        behind.set(step.id, { seq: step.seq, recorded: result });
      return result;
    });

  // The registered people, by actor ID: only their own decisions and retractions are acts.
  let peopleRead: ReadonlyArray<string> | undefined;
  const everyone = Effect.gen(function* () {
    if (peopleRead !== undefined) return peopleRead;
    const rows = yield* sql<{
      actorId: string;
    }>`SELECT actor_id FROM projection_actors WHERE actor_kind = 'human'`;
    peopleRead = rows.map((row) => row.actorId).sort();
    for (const actorId of peopleRead) humanOf.set(actorId, true);
    return peopleRead;
  });

  // A person's acts, newest first in the store's append order (`seq`): the decisions they recorded
  // themselves and their retractions, on any unit, read from the event log by actor and kind a
  // page at a time, and only as far as a walk asks. A carried copy is never an act: the publisher
  // wrote it. An act whose attribution names no unit or cycle is about no unit and is skipped.
  //
  // Withdrawing a standing copy is an act on the unit holding the copy, so it counts for keys
  // that unit shares.
  const actsOf = new Map<string, ActsRead>();
  const actAt = (actorId: string, n: number) =>
    Effect.gen(function* () {
      let acts = actsOf.get(actorId);
      if (acts === undefined) {
        acts = { list: [], below: Number.MAX_SAFE_INTEGER };
        actsOf.set(actorId, acts);
      }
      while (acts.list.length <= n && acts.below !== null) {
        const rows = yield* sql<{
          id: string;
          seq: number;
          kind: string;
          target: string | null;
          unitId: string | null;
          cycleId: string | null;
        }>`SELECT e.id, e.seq, e.kind,
            json_extract(e.envelope, '$.causation.supersedes') AS target,
            json_extract(e.envelope, '$.attribution.unitIds[0]') AS unit_id,
            json_extract(e.envelope, '$.attribution.cycleId') AS cycle_id
          FROM events e
          WHERE e.actor_id = ${actorId}
            AND e.kind IN ('disposition.recorded@2', 'disposition.retracted@1')
            AND e.seq < ${acts.below}
          ORDER BY e.seq DESC LIMIT ${ACTS_PAGE}`;
        for (const row of rows)
          if (row.unitId !== null && row.cycleId !== null)
            acts.list.push({
              kind:
                row.kind === "disposition.retracted@1"
                  ? "retraction"
                  : "decision",
              id: row.id,
              seq: row.seq,
              target: row.target,
              unitId: row.unitId,
              cycleId: row.cycleId,
            });
        acts.below = rows.length < ACTS_PAGE ? null : rows.at(-1)!.seq;
      }
      return acts.list[n];
    });
  // Keys not known only. Why the walk stays for this path alone: an old-shape unit has no section
  // keys to match on, so the store-wide rule cannot tell which units hold its change, and the
  // publisher always asks with keys, so it never comes here. The change is then the units
  // connected to the given ones: through lineage links that count
  // at least one unchanged change (`unchanged >= 1`, whatever the entry's `relation`), both ways:
  // a `lineage.recorded@1` is attributed to its successor and then its earlier units, so the unit
  // index finds it from either side. Each unit belongs to one set, read once; a set past
  // `connectedMax` is not known, and so is one that meets a set already cut short. A copy's
  // withdrawal is found here because the publisher writes a unit's lineage and its copies in one
  // append and refuses a copy whose unit's lineage was refused (`appendSettled`,
  // packages/harness/src/publish-sections.ts), so a copy's unit is connected to the unit it copies.
  //
  // Each read here drives from the unit index (`CROSS JOIN` fixes the join order): with a page of
  // unit IDs, SQLite otherwise starts from `events_kind` and reads every event of the kind in the
  // store, so the walk's cost would grow with the store rather than with the change.
  const componentOf = new Map<string, Component>();
  const linked = (units: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const found = new Map<string, Set<string>>();
      for (const page of pages(units)) {
        const rows = yield* sql<{
          unitId: string;
          successor: string | null;
          fromJson: string | null;
        }>`SELECT u.unit_id, json_extract(e.envelope, '$.attribution.unitIds[0]') AS successor,
            json_extract(e.envelope, '$.payload.from') AS from_json
          FROM event_units u CROSS JOIN events e ON e.seq = u.event_seq
          WHERE ${sql.in("u.unit_id", page)} AND e.kind = 'lineage.recorded@1'`;
        for (const row of rows) {
          if (row.successor === null || row.fromJson === null) continue;
          let from: ReadonlyArray<{ unitId?: unknown; unchanged?: unknown }>;
          try {
            const parsed = JSON.parse(row.fromJson) as unknown;
            from = Array.isArray(parsed) ? parsed : [];
          } catch {
            continue;
          }
          const unchanged = from.flatMap((entry) =>
            typeof entry.unchanged === "number" &&
            entry.unchanged >= 1 &&
            typeof entry.unitId === "string"
              ? [entry.unitId]
              : [],
          );
          const next = found.get(row.unitId) ?? new Set<string>();
          if (row.successor === row.unitId)
            for (const earlier of unchanged) next.add(earlier);
          else if (unchanged.includes(row.unitId)) next.add(row.successor);
          found.set(row.unitId, next);
        }
      }
      return found;
    });
  const connect = (start: string) =>
    Effect.gen(function* () {
      if (componentOf.has(start)) return;
      const component: Component = { units: [start], known: true };
      componentOf.set(start, component);
      let frontier: Array<string> = [start];
      while (frontier.length > 0 && component.known) {
        const next: Array<string> = [];
        const links = yield* linked(frontier);
        for (const unitId of frontier)
          for (const other of links.get(unitId) ?? []) {
            const held = componentOf.get(other);
            if (held === component) continue;
            if (held !== undefined) {
              held.known = false;
              component.known = false;
              continue;
            }
            if (component.units.length >= connectedMax) {
              component.known = false;
              break;
            }
            componentOf.set(other, component);
            component.units.push(other);
            next.push(other);
          }
        frontier = next;
      }
    });

  // A set's acts: the decisions registered people recorded themselves on its units and their
  // retractions there, in the store's append order. A carried copy is never an act: the publisher
  // wrote it. One indexed read per page of units.
  const componentActs = (component: Component) =>
    Effect.gen(function* () {
      if (component.acts !== undefined) return component.acts;
      const byActor = new Map<string, Array<Act>>();
      const seen = new Set<string>();
      for (const page of pages(component.units)) {
        const rows = yield* sql<{
          id: string;
          seq: number;
          kind: string;
          actorId: string;
          target: string | null;
          unitId: string | null;
          cycleId: string | null;
        }>`SELECT e.id, e.seq, e.kind, e.actor_id,
            json_extract(e.envelope, '$.causation.supersedes') AS target,
            json_extract(e.envelope, '$.attribution.unitIds[0]') AS unit_id,
            json_extract(e.envelope, '$.attribution.cycleId') AS cycle_id
          FROM event_units u CROSS JOIN events e ON e.seq = u.event_seq
          WHERE ${sql.in("u.unit_id", page)}
            AND e.kind IN ('disposition.recorded@2', 'disposition.retracted@1')`;
        for (const row of rows) {
          if (seen.has(row.id) || row.unitId === null || row.cycleId === null)
            continue;
          seen.add(row.id);
          if (!(yield* isHuman(row.actorId))) continue;
          const list = byActor.get(row.actorId) ?? [];
          list.push({
            kind:
              row.kind === "disposition.retracted@1"
                ? "retraction"
                : "decision",
            id: row.id,
            seq: row.seq,
            target: row.target,
            unitId: row.unitId,
            cycleId: row.cycleId,
          });
          byActor.set(row.actorId, list);
        }
      }
      for (const list of byActor.values()) list.sort((a, b) => a.seq - b.seq);
      component.acts = byActor;
      return byActor;
    });
  // What the store shows a unit holds, from its newest recording: a version 3 unit's section keys,
  // from its sections blob; an older-shape unit's files (`unit.recorded@2` carries its owned
  // ranges in the event, so no blob is read); otherwise nothing known (no recording, or a version
  // 3 unit whose blob is missing, pruned or undecodable: store damage). Read once per unit per
  // call, and only for units a walk reaches. The read drives from the unit index (`CROSS JOIN`
  // fixes the join order): SQLite otherwise starts from `events_kind` and reads every recording in
  // the store.
  const holdsOf = new Map<string, Holds>();
  const readHolds = (units: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const wanted = [...new Set(units)].filter((u) => !holdsOf.has(u));
      for (const page of pages(wanted)) {
        const rows = yield* sql<{
          unitId: string;
          id: string;
          first: string | null;
        }>`SELECT u.unit_id, e.id, json_extract(e.envelope, '$.attribution.unitIds[0]') AS first
          FROM event_units u CROSS JOIN events e ON e.seq = u.event_seq
          WHERE ${sql.in("u.unit_id", page)}
            AND e.kind IN ('unit.recorded@2', 'unit.recorded@3')`;
        const newest = new Map<string, string>();
        for (const row of rows)
          if (
            row.first === row.unitId &&
            (newest.get(row.unitId) ?? "") < row.id
          )
            newest.set(row.unitId, row.id);
        for (const unitId of page) {
          let holds: Holds = { kind: "not-known" };
          const id = newest.get(unitId);
          const held = id === undefined ? Option.none() : yield* get(id);
          if (Option.isSome(held) && isUnitEvent(held.value.event)) {
            const event = held.value.event;
            const ranges = yield* unitRanges(event);
            if (ranges._tag === "Ranges")
              if (event.kind === "unit.recorded@3") {
                if (ranges.sections !== undefined)
                  holds = {
                    kind: "keys",
                    keys: new Set(
                      ranges.sections.map((section) => section.key),
                    ),
                  };
              } else
                holds = {
                  kind: "paths",
                  paths: new Set(ranges.ranges.map((range) => range.path)),
                };
          }
          holdsOf.set(unitId, holds);
        }
      }
    });

  // A person's last act about a new unit: walking their acts newest first, the first decision or
  // counted retraction on a unit that may hold one of the new unit's changes. A unit is passed
  // over only when the store shows it holds none: a version 3 unit whose section keys share none
  // with `keys` (`unchanged` is decided on the same key equality, so an act on it is about changes
  // the new unit does not hold), or an older-shape unit none of whose owned ranges is in a file of
  // `paths` (null: the new unit's files are not given, so it counts). A unit whose holdings cannot
  // be read counts: the store cannot show it does not hold the change. A unit is read only as the
  // walk reaches it, and the walk stops at the first act about the new unit, so older acts are
  // never read. Past `max` acts read without one, the answer is not known.
  const lastOf = (
    actorId: string,
    keys: ReadonlySet<string>,
    paths: ReadonlySet<string> | null,
  ) =>
    Effect.gen(function* () {
      for (let n = 0; ; n++) {
        const act = yield* actAt(actorId, n);
        if (act === undefined) return { kind: "none" } as Walked;
        if (n >= max) return { kind: "not-known" } as Walked;
        yield* readHolds([act.unitId]);
        const heldKeys = keysOn(holdsOf.get(act.unitId)!, paths);
        if (heldKeys !== null && ![...heldKeys].some((key) => keys.has(key)))
          continue;
        if (act.kind === "decision" || (yield* counts(actorId, act)))
          return { kind: "act", act } as Walked;
      }
    });

  const laneOf = new Map<string, Lane | null>();
  const decisionLane = (unitId: string) =>
    Effect.gen(function* () {
      const known = laneOf.get(unitId);
      if (known !== undefined) return known;
      const [unit] = yield* sql<{
        lane: Lane | null;
      }>`SELECT lane FROM projection_units WHERE unit_id = ${unitId}`;
      const lane = unit?.lane ?? null;
      laneOf.set(unitId, lane);
      return lane;
    });

  const regroupedBasis = (
    actorId: string,
    keys: ReadonlySet<string>,
    paths: ReadonlySet<string> | null,
  ) =>
    Effect.gen(function* () {
      const pending = new Set(keys);
      const last: Array<Act> = [];
      for (let n = 0; pending.size > 0; n++) {
        const act = yield* actAt(actorId, n);
        if (act === undefined) break;
        if (n >= max) return undefined;
        yield* readHolds([act.unitId]);
        const heldKeys = keysOn(holdsOf.get(act.unitId)!, paths);
        const matched =
          heldKeys === null
            ? null
            : [...heldKeys].filter((key) => pending.has(key));
        if (matched?.length === 0) continue;
        if (act.kind === "retraction" && !(yield* counts(actorId, act)))
          continue;
        if (matched === null) return undefined;
        for (const key of matched) pending.delete(key);
        last.push(act);
      }
      if (pending.size > 0 || last.some((act) => act.kind === "retraction"))
        return undefined;

      let lowestLane: Lane | null = "human-required";
      for (const act of last) {
        const stored = yield* get(act.id);
        if (
          Option.isNone(stored) ||
          stored.value.event.kind !== "disposition.recorded@2"
        )
          return undefined;
        if (stored.value.event.payload.verdict !== "approve")
          return last.length === 1 ? ("same-decision" as const) : undefined;
        const lane = yield* decisionLane(act.unitId);
        if (
          lane === null ||
          (lowestLane !== null &&
            Lane.options.indexOf(lane) < Lane.options.indexOf(lowestLane))
        )
          lowestLane = lane;
      }
      return lowestLane;
    });

  const currentOf = new Map<
    string,
    ReadonlyArray<{ readonly eventId: string; readonly actorId: string }>
  >();
  const currentOn = (unitId: string) =>
    Effect.gen(function* () {
      const known = currentOf.get(unitId);
      if (known !== undefined) return known;
      const now = (yield* dispositionsNow({ unitId })).map((d) => ({
        eventId: d.eventId,
        actorId: d.actorId,
      }));
      currentOf.set(unitId, now);
      return now;
    });

  /** Prefer the recorded decision itself, then the newest standing copy in append order. */
  const heldBy = (
    units: ReadonlyArray<string>,
    actorId: string,
    decisionId: string,
  ) =>
    Effect.gen(function* () {
      let held:
        | { unitId: string; eventId: string; own: boolean; seq: number }
        | undefined;
      for (const unitId of units)
        for (const d of yield* currentOn(unitId)) {
          if (d.actorId !== actorId) continue;
          const recorded = yield* recordedOf(d.eventId);
          if (recorded?.id !== decisionId) continue;
          const candidate = {
            unitId,
            eventId: d.eventId,
            own: d.eventId === decisionId,
            seq: behind.get(d.eventId)?.seq ?? -1,
          };
          if (
            held === undefined ||
            (candidate.own && !held.own) ||
            (candidate.own === held.own && candidate.seq > held.seq)
          )
            held = candidate;
        }
      return held;
    });

  // Keys not known: a person's last act over the connected sets, their newest decision or counted
  // retraction there.
  const lastConnected = (components: ReadonlyArray<Component>) =>
    Effect.gen(function* () {
      const last = new Map<string, Act>();
      for (const component of components)
        for (const [actorId, acts] of yield* componentActs(component))
          for (let n = acts.length - 1; n >= 0; n--) {
            const act = acts[n]!;
            const known = last.get(actorId);
            if (known !== undefined && known.seq >= act.seq) break;
            if (act.kind === "decision" || (yield* counts(actorId, act))) {
              last.set(actorId, act);
              break;
            }
          }
      return last;
    });

  const answer = (asked: ReadonlyArray<NewUnit>) =>
    Effect.gen(function* () {
      const keysOf = (sectionKeys: ReadonlyArray<string> | null) =>
        sectionKeys === null || sectionKeys.length === 0
          ? null
          : new Set(sectionKeys);
      // Keys not known: every set is connected first, so a set cut short is known as such before
      // any answer.
      for (const { units, sharing = [], sectionKeys } of asked)
        if (keysOf(sectionKeys) === null)
          for (const unitId of [...units, ...sharing]) yield* connect(unitId);
      const answers: Array<UnitAnswer> = [];
      for (const { units, sharing = [], sectionKeys, paths: files } of asked) {
        const keys = keysOf(sectionKeys);
        const paths =
          files === undefined || files === null || files.length === 0
            ? null
            : new Set(files);
        // Each person's last act about the new unit, by actor ID; null when not known.
        let lasts: Array<readonly [string, Act]> | null = [];
        if (keys === null) {
          const components = [
            ...new Set(
              [...units, ...sharing].map((unitId) => componentOf.get(unitId)!),
            ),
          ];
          if (components.some((component) => !component.known)) lasts = null;
          else
            lasts = [...(yield* lastConnected(components))].sort(([a], [b]) =>
              a < b ? -1 : a > b ? 1 : 0,
            );
        } else
          for (const actorId of yield* everyone) {
            const walked = yield* lastOf(actorId, keys, paths);
            if (walked.kind === "not-known") {
              lasts = null;
              break;
            }
            if (walked.kind === "act") lasts.push([actorId, walked.act]);
          }
        if (lasts === null) {
          answers.push({ kind: "not-known" });
          continue;
        }
        const people: Array<PersonAnswer> = [];
        for (const [actorId, last] of lasts) {
          if (last.kind === "retraction") continue;
          const decision = { id: last.id, seq: last.seq };
          let held = yield* heldBy(units, actorId, decision.id);
          let lowestLane: Lane | null | undefined;
          if (held === undefined && keys !== null) {
            const shared = yield* heldBy(sharing, actorId, decision.id);
            if (shared !== undefined) {
              const basis = yield* regroupedBasis(actorId, keys, paths);
              if (basis !== undefined) {
                held = shared;
                if (basis !== "same-decision") lowestLane = basis;
              }
            }
          }
          people.push(
            held === undefined
              ? { kind: "withheld", actorId, decision }
              : {
                  kind: "carry",
                  actorId,
                  decision,
                  unitId: held.unitId,
                  eventId: held.eventId,
                  ...(lowestLane === undefined ? {} : { lowestLane }),
                },
          );
        }
        answers.push({ kind: "known", people });
      }
      return answers;
    });

  return answer;
});

/**
 * What each registered person's decisions bring to each new unit asked of (the earlier units it
 * is unchanged from, the compared units, and its section keys), in the order given. The one
 * answer the publisher carries from and a reader treats a unit as decided by.
 *
 * The rule: a person's last act, in the store's append order (`events.seq`), on the same unchanged
 * change decides. The same change is a section key: their acts about the new unit are those on
 * every unit in the store that holds at least one of its section keys, whether or not any lineage
 * entry joins that unit to the given ones (lineage is written against what was published before,
 * so the order reviews were published in must not decide whose acts count). An older-shape unit
 * (owned ranges, no sections) counts when one of its ranges is in a file of the new unit's
 * `paths` (every one counts when they are not given); a version 3 unit whose sections cannot be
 * read counts, since the store cannot show it does not hold the change. A new unit asked with no keys
 * has nothing to match on: its acts are those on the units connected to `units` and `sharing`
 * through lineage links that count at least one unchanged change, either way. Their acts are the decisions
 * they recorded themselves and their retractions that withdrew what stood for them on its unit
 * just before it; a carried copy is not an act. A withdrawal as the last act, or no act, brings
 * nothing. The latest decision carries when one of `units` holds it or a standing copy. Otherwise,
 * with known keys, it carries from `sharing` only if every key's latest act is an approval or
 * every key's latest act is the same decision. A missing holder withholds the decision. The
 * per-key walk also withholds if it reaches an act whose unit may cover a pending key but whose
 * keys are unknown, finds incomplete coverage or incompatible acts, or exceeds its read limit.
 * If the first walk exceeds `ActsReadMax` before finding any act on the unit, or the connected
 * walk exceeds `ConnectedUnitsMax`, the unit is `not-known`.
 *
 * Cost: the registered people once per call; per person, their acts by actor and kind, newest
 * first, a page at a time and only as far as a walk reaches (shared by every new unit of the
 * call); per unit a walk reaches, one read of its recordings and one event, and for a version 3
 * unit one sections blob, once per call; per person with a decision as their last act, one read of each given unit's
 * current dispositions (shared) and one read per copy followed back; one count query per
 * retraction about the new unit. The per-key walk reuses these reads and reads each contributing
 * decision's verdict and its unit's lane for approvals. With no keys: one read of lineage per
 * page of units reached and one of acts per connected set, each from the unit index and shared
 * by the call.
 */
export const lastActs = (asked: ReadonlyArray<NewUnit>) =>
  Effect.gen(function* () {
    yield* assertCompatible;
    const answer = yield* reading;
    return yield* answer(asked);
  }).pipe(Effect.withSpan("records.lineage.last-acts"));
