import { Clock, Data, Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type {
  DisagreementCite,
  DisagreementSubject,
  FindingAbout,
  FindingKindV3,
  Range,
  RecordEvent,
} from "@neuve/records-schema";
import { resolveCaller, type CallerResolution } from "./caller.ts";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import { decodeEnvelope } from "./codec.ts";
import * as Conditions from "./conditions.ts";
import { CorruptRecord } from "./errors.ts";
import { registration, type Person } from "./human-commands.ts";
import { ACE_CHANNEL_HARNESS, agentRegistration } from "./identity.ts";
import { ingestSpool } from "./ingest.ts";
import { mintUlid } from "./ids.ts";
import type { StoreLocation } from "./location.ts";
import { append } from "./log.ts";
import { branchOfRange, git, resolveRange } from "./proofs.ts";
import { currentSettlement } from "./rules.ts";
import { readSession, readSubagent } from "./sessions.ts";

/**
 * Disagreements between an implementer and the inner-loop reviewer, recorded by command: an
 * opening on one disputed finding, replies, and settlements. These commands resolve what the
 * agent names against Git and Records before anything is written (cited lines exist at the
 * commit, a condition is in force on the branch, a decision's words are read from its file), tie
 * each record to its session and turn, and leave the ordering and role rules to the append
 * transaction (`checkDisagreementRules`).
 */

/** Something named that does not resolve, or a record the rules refuse; nothing was written. */
export class DisagreementRefused extends Data.TaggedError(
  "DisagreementRefused",
)<{ readonly message: string }> {}

/** A citation as an agent names it; a decision's words are read from the commit. */
export type CiteInput =
  | Extract<DisagreementCite, { kind: "lines" | "condition" }>
  | { readonly kind: "decision"; readonly path: string; readonly line: number };

/** Where a record sits: its range, the branch's newest cycle and the conditions in force there. */
interface Place {
  readonly range: Range;
  readonly cycleId: string | undefined;
  readonly branchCycle: number | null;
  readonly conditions: ReadonlyArray<{
    readonly conditionId: string;
    readonly text: string;
  }>;
}

const placeOf = (repository: string, rangeText: string) =>
  Effect.gen(function* () {
    const range = yield* resolveRange(repository, rangeText).pipe(
      Effect.mapError(
        (failure) => new DisagreementRefused({ message: failure.message }),
      ),
    );
    const branch = yield* Effect.result(
      branchOfRange(repository, rangeText, range.headOid),
    );
    const cycleId =
      branch._tag === "Success"
        ? yield* Conditions.newestCycleOnBranch(branch.success)
        : undefined;
    const inForce =
      cycleId === undefined ? undefined : yield* Conditions.inForce(cycleId);
    return {
      range,
      cycleId,
      branchCycle: inForce?.branchCycle ?? null,
      conditions: inForce?.conditions ?? [],
    } satisfies Place;
  });

const fileLines = (repository: string, headOid: string, path: string) =>
  Effect.gen(function* () {
    const shown = yield* git(repository, ["show", `${headOid}:${path}`]);
    if (shown.exitCode !== 0) return undefined;
    return shown.stdout.split("\n");
  });

/** Checks each citation against the record's head and the branch's conditions; fills a quote. */
const resolveCites = (
  repository: string,
  place: Place,
  cites: ReadonlyArray<CiteInput>,
) =>
  Effect.forEach(cites, (cite) =>
    Effect.gen(function* () {
      const at = place.range.headOid.slice(0, 12);
      if (cite.kind === "condition") {
        if (place.conditions.some((c) => c.conditionId === cite.conditionId))
          return cite as DisagreementCite;
        return yield* new DisagreementRefused({
          message:
            place.conditions.length === 0
              ? `Condition ${cite.conditionId}: no done-when condition is in force on this range's branch.`
              : `Condition ${cite.conditionId} is not in force on this range's branch. In force:\n${place.conditions.map((c) => `${c.conditionId}  ${c.text.replace(/\s+/g, " ").slice(0, 160)}`).join("\n")}`,
        });
      }
      const lines = yield* fileLines(
        repository,
        place.range.headOid,
        cite.path,
      );
      if (lines === undefined)
        return yield* new DisagreementRefused({
          message: `${cite.path} is not a file at ${at}.`,
        });
      const count = lines.at(-1) === "" ? lines.length - 1 : lines.length;
      const last = cite.kind === "lines" ? cite.endLine : cite.line;
      if (last > count)
        return yield* new DisagreementRefused({
          message: `${cite.path} has ${count} lines at ${at}; line ${last} is not one.`,
        });
      if (cite.kind === "lines") return cite as DisagreementCite;
      const quote = (lines[cite.line - 1] ?? "")
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 512);
      if (quote === "")
        return yield* new DisagreementRefused({
          message: `${cite.path} line ${cite.line} is blank at ${at}; cite the decision's own line.`,
        });
      return {
        kind: "decision",
        path: cite.path,
        line: cite.line,
        quote,
      } satisfies DisagreementCite;
    }),
  );

/** The caller as `neuve proof record` ties it, with the open turn its hooks recorded. */
const callerOf = (
  location: StoreLocation,
  options: {
    readonly override?: string | undefined;
    readonly environment?:
      Readonly<Record<string, string | undefined>> | undefined;
  },
) =>
  Effect.gen(function* () {
    const caller = yield* resolveCaller(location, options);
    if (caller._tag !== "Linked") return { caller } as const;
    const open =
      caller.subagentId === undefined
        ? yield* readSession(location, caller.harness, caller.sessionId)
        : yield* readSubagent(
            location,
            caller.harness,
            caller.sessionId,
            caller.subagentId,
          );
    return {
      caller,
      turnKey: open?.turnKey,
      registration:
        caller.harness === ACE_CHANNEL_HARNESS
          ? [agentRegistration(caller)]
          : [],
    } as const;
  });

type Linked = Extract<CallerResolution, { _tag: "Linked" }>;

/** What an agent's command did: written, already written, or not tied to a session. */
export type AgentResult =
  | {
      readonly status: "recorded" | "existing";
      readonly id: string;
      readonly caller: Linked;
      readonly turnKey: string | undefined;
    }
  | {
      readonly status: "unlinked";
      readonly caller: Exclude<CallerResolution, { _tag: "Linked" }>;
    };

/** `conflict` says what an earlier record under the same key means for this one. */
const appendOne = (
  events: ReadonlyArray<unknown>,
  conflict: (existingId: string) => string,
) =>
  append(events).pipe(
    Effect.catchTags({
      WorkflowRuleViolation: (violation) =>
        Effect.fail(new DisagreementRefused({ message: violation.message })),
      IdempotencyConflict: (held) =>
        Effect.fail(
          new DisagreementRefused({ message: conflict(held.existingEventId) }),
        ),
    }),
    Effect.flatMap((results) => {
      const last = results.at(-1);
      return last === undefined
        ? Effect.fail(
            new CorruptRecord({ message: "the append returned nothing" }),
          )
        : Effect.succeed(last);
    }),
  );

const attribution = (
  place: Place,
  linked: { readonly caller: Linked; readonly turnKey: string | undefined },
) => ({
  range: place.range,
  sessionId: linked.caller.sessionId,
  ...(linked.turnKey === undefined ? {} : { turnKey: linked.turnKey }),
  ...(place.cycleId === undefined ? {} : { cycleId: place.cycleId }),
});

const now = Effect.map(Clock.currentTimeMillis, (ms) =>
  new Date(ms).toISOString(),
);

export interface JustifyRequest {
  readonly repository: string;
  /** `<base>..<head>`; the head is the commit the reviewer reviewed. */
  readonly range: string;
  readonly finding: {
    readonly text: string;
    readonly kind: FindingKindV3;
    readonly about: FindingAbout;
    readonly anchor: {
      readonly path: string;
      readonly side: "old" | "new";
      readonly startLine: number;
      readonly endLine: number;
    };
    readonly evidence: ReadonlyArray<CiteInput>;
  };
  /** The finding's id, minted by the caller with the harness's comment-id recipe. */
  readonly findingId: string;
  readonly subject: DisagreementSubject;
  /** The condition (scope) or decision line (decision) the disagreement is over. */
  readonly over?: CiteInput | undefined;
  readonly text: string;
  readonly evidence: ReadonlyArray<CiteInput>;
  readonly mask: (text: string) => string;
  readonly override?: string | undefined;
  readonly environment?:
    Readonly<Record<string, string | undefined>> | undefined;
}

/** The implementer opens a disagreement on one finding and records its justification. */
export const justifyAsCaller = (
  location: StoreLocation,
  request: JustifyRequest,
) =>
  Effect.gen(function* () {
    const linked = yield* callerOf(location, request);
    if (linked.caller._tag !== "Linked")
      return {
        status: "unlinked",
        caller: linked.caller,
      } satisfies AgentResult;
    const caller = linked.caller;
    const place = yield* placeOf(request.repository, request.range);
    const [over] =
      request.over === undefined
        ? [undefined]
        : yield* resolveCites(request.repository, place, [request.over]);
    const evidence = yield* resolveCites(
      request.repository,
      place,
      request.evidence,
    );
    const raisedEvidence = yield* resolveCites(
      request.repository,
      place,
      request.finding.evidence,
    );
    const appended = yield* appendOne(
      [
        ...(linked.registration ?? []),
        {
          id: mintUlid(),
          kind: "review.disagreement-recorded@1",
          idempotencyKey: `disagreement:${place.range.headOid}:${request.findingId}`,
          actor: caller.actorId,
          occurredAt: yield* now,
          attribution: attribution(place, { caller, turnKey: linked.turnKey }),
          payload: {
            source: "inner-loop",
            subject: request.subject,
            target: over ?? { kind: "finding" },
            branchCycle: place.branchCycle,
            positions: {
              raised: {
                by: "reviewer",
                findingId: request.findingId,
                kind: request.finding.kind,
                about: request.finding.about,
                anchor: request.finding.anchor,
                text: request.mask(request.finding.text),
                evidence: raisedEvidence,
              },
              answered: {
                by: "implementer",
                text: request.mask(request.text),
                evidence,
              },
            },
          },
        },
      ],
      (held) =>
        `This finding is already disputed at this commit (${held}); answer there with a reply.`,
    );
    return {
      status: appended.status === "appended" ? "recorded" : "existing",
      id: appended.id,
      caller,
      turnKey: linked.turnKey,
    } satisfies AgentResult;
  });

const openingOf = (disagreementId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{
      actorId: string;
      occurredAt: string;
    }>`SELECT actor_id, occurred_at FROM events
      WHERE id = ${disagreementId} AND kind = 'review.disagreement-recorded@1'`;
    if (row === undefined)
      return yield* new DisagreementRefused({
        message: `${disagreementId} is not a recorded disagreement; list them with neuve loop show <base>..<head>.`,
      });
    return row;
  });

/**
 * The reviewer's own turn that ended before the disagreement was opened: the newest. The spool is
 * ingested first, so a turn its hooks have ended is in the log.
 */
const reviewerTurn = (
  location: StoreLocation,
  actorId: string,
  opening: { readonly occurredAt: string },
) =>
  Effect.gen(function* () {
    yield* ingestSpool(location);
    const sql = yield* SqlClient;
    const [turn] = yield* sql<{ id: string }>`SELECT id FROM events
      WHERE kind = 'turn.ended@1' AND actor_id = ${actorId}
        AND occurred_at < ${opening.occurredAt}
      ORDER BY occurred_at DESC LIMIT 1`;
    if (turn === undefined)
      return yield* new DisagreementRefused({
        message:
          "This session has no turn that ended before the disagreement was opened, so Records cannot show its verdict came first. Only the reviewer whose verdict was disputed answers it.",
      });
    return turn.id;
  });

export interface ReplyRequest {
  readonly repository: string;
  readonly range: string;
  readonly disagreementId: string;
  readonly as: "reviewer" | "implementer";
  readonly text: string;
  readonly evidence: ReadonlyArray<CiteInput>;
  readonly mask: (text: string) => string;
  readonly override?: string | undefined;
  readonly environment?:
    Readonly<Record<string, string | undefined>> | undefined;
}

/** Either side records a later turn of the conversation. */
export const replyAsCaller = (location: StoreLocation, request: ReplyRequest) =>
  Effect.gen(function* () {
    const linked = yield* callerOf(location, request);
    if (linked.caller._tag !== "Linked")
      return {
        status: "unlinked",
        caller: linked.caller,
      } satisfies AgentResult;
    const caller = linked.caller;
    const opening = yield* openingOf(request.disagreementId);
    const place = yield* placeOf(request.repository, request.range);
    const evidence = yield* resolveCites(
      request.repository,
      place,
      request.evidence,
    );
    const statedIn =
      request.as === "reviewer"
        ? yield* reviewerTurn(location, caller.actorId, opening)
        : undefined;
    const payload = {
      by: request.as,
      text: request.mask(request.text),
      evidence,
      ...(statedIn === undefined ? {} : { statedIn }),
    };
    const appended = yield* appendOne(
      [
        ...(linked.registration ?? []),
        {
          id: mintUlid(),
          kind: "review.disagreement-replied@1",
          idempotencyKey: `disagreement-reply:${caller.actorId}:${sha256Hex(canonicalJson([request.disagreementId, place.range.headOid, payload]))}`,
          actor: caller.actorId,
          occurredAt: yield* now,
          attribution: attribution(place, { caller, turnKey: linked.turnKey }),
          causation: { causedBy: request.disagreementId },
          payload,
        },
      ],
      (held) => `This reply is already recorded as ${held}.`,
    );
    return {
      status: appended.status === "appended" ? "recorded" : "existing",
      id: appended.id,
      caller,
      turnKey: linked.turnKey,
    } satisfies AgentResult;
  });

export interface SettleRequest {
  readonly repository: string;
  readonly range: string;
  readonly disagreementId: string;
  readonly resolution: "held" | "withdrawn" | "sent-to-person";
  readonly reason: string;
  readonly evidence: ReadonlyArray<CiteInput>;
  readonly mask: (text: string) => string;
  readonly override?: string | undefined;
  readonly environment?:
    Readonly<Record<string, string | undefined>> | undefined;
}

const settledFirst = (held: string) =>
  `Another settlement (${held}) was recorded first; read it with neuve loop show, and supersede it only if it should change.`;

const settlementKey = (
  disagreementId: string,
  supersedes: string | undefined,
) => `disagreement-settled:${disagreementId}:${supersedes ?? "first"}`;

/** The reviewer settles a disagreement: held, withdrawn, or sent to a person. */
export const settleAsCaller = (
  location: StoreLocation,
  request: SettleRequest,
) =>
  Effect.gen(function* () {
    const linked = yield* callerOf(location, request);
    if (linked.caller._tag !== "Linked")
      return {
        status: "unlinked",
        caller: linked.caller,
      } satisfies AgentResult;
    const caller = linked.caller;
    const opening = yield* openingOf(request.disagreementId);
    const place = yield* placeOf(request.repository, request.range);
    const evidence = yield* resolveCites(
      request.repository,
      place,
      request.evidence,
    );
    const statedIn = yield* reviewerTurn(location, caller.actorId, opening);
    const current = yield* currentSettlement(request.disagreementId);
    const appended = yield* appendOne(
      [
        ...(linked.registration ?? []),
        {
          id: mintUlid(),
          kind: "review.disagreement-settled@1",
          idempotencyKey: settlementKey(request.disagreementId, current?.id),
          actor: caller.actorId,
          occurredAt: yield* now,
          attribution: attribution(place, { caller, turnKey: linked.turnKey }),
          causation: {
            causedBy: request.disagreementId,
            ...(current === undefined ? {} : { supersedes: current.id }),
          },
          payload: {
            resolution: request.resolution,
            settledBy: "reviewer",
            reason: request.mask(request.reason),
            evidence,
            statedIn,
          },
        },
      ],
      settledFirst,
    );
    return {
      status: appended.status === "appended" ? "recorded" : "existing",
      id: appended.id,
      caller,
      turnKey: linked.turnKey,
    } satisfies AgentResult;
  });

/**
 * A person decides a disagreement sent to them, as git names them; the decision supersedes the
 * settlement that sent it. The range is the one the person read it on.
 */
export const decide = (
  location: StoreLocation,
  request: {
    readonly repository: string;
    readonly range: string;
    readonly disagreementId: string;
    readonly person: Person;
    readonly resolution: "held" | "withdrawn";
    readonly reason: string;
    readonly mask: (text: string) => string;
  },
) =>
  Effect.gen(function* () {
    // Only a call with no agent session around it is a person's: one session, several, an Ace
    // channel whose chat is not named, or a process table that could not be read all refuse.
    const caller = yield* resolveCaller(location, {});
    if (caller._tag !== "None" || caller.aceChannel !== undefined)
      return yield* new DisagreementRefused({
        message:
          caller._tag === "Unavailable"
            ? "A person decides, and Neuve could not check that this call runs outside an agent session. Run it from your own terminal."
            : "A person decides; this call runs inside an agent session. Tell the person it waits on them and the command to run.",
      });
    yield* openingOf(request.disagreementId);
    const place = yield* placeOf(request.repository, request.range);
    const person = yield* registration(request.person).pipe(
      Effect.mapError(
        (refused) => new DisagreementRefused({ message: refused.message }),
      ),
    );
    const current = yield* currentSettlement(request.disagreementId);
    const appended = yield* appendOne(
      [
        person.event,
        {
          id: mintUlid(),
          kind: "review.disagreement-settled@1",
          idempotencyKey: settlementKey(request.disagreementId, current?.id),
          actor: person.actor,
          occurredAt: yield* now,
          attribution: {
            range: place.range,
            ...(place.cycleId === undefined ? {} : { cycleId: place.cycleId }),
          },
          causation: {
            causedBy: request.disagreementId,
            ...(current === undefined ? {} : { supersedes: current.id }),
          },
          payload: {
            resolution: request.resolution,
            settledBy: "person",
            reason: request.mask(request.reason),
            evidence: [],
          },
        },
      ],
      settledFirst,
    );
    return {
      status: appended.status === "appended" ? "recorded" : "existing",
      id: appended.id,
    } as const;
  });

type Opening = Extract<RecordEvent, { kind: "review.disagreement-recorded@1" }>;
type Reply = Extract<RecordEvent, { kind: "review.disagreement-replied@1" }>;
type Settlement = Extract<
  RecordEvent,
  { kind: "review.disagreement-settled@1" }
>;

/** One recorded turn as a reader returns it: who, when, in which session and turn, and what. */
export interface Turn<P> {
  readonly id: string;
  readonly seq: number;
  readonly actorId: string;
  readonly occurredAt: string;
  readonly sessionId: string | null;
  readonly turnKey: string | null;
  /** The review cycle the turn was recorded in, where the branch had one. */
  readonly cycleId: string | null;
  readonly reviewedHeadOid: string;
  readonly payload: P;
}

/** A disagreement with its turns in log order and how it ended. */
export interface DisagreementRow {
  readonly disagreementId: string;
  readonly source: "inner-loop";
  readonly subject: Opening["payload"]["subject"];
  readonly target:
    | { readonly kind: "finding"; readonly id: string }
    | Exclude<Opening["payload"]["target"], { kind: "finding" }>;
  readonly cycleId: string | null;
  readonly branchCycle: number | null;
  readonly reviewedHeadOid: string;
  readonly opened: Turn<Opening["payload"]>;
  readonly replies: ReadonlyArray<Turn<Reply["payload"]>>;
  /** Every settlement in order; the last is current, since each supersedes the one before. */
  readonly settlements: ReadonlyArray<Turn<Settlement["payload"]>>;
  /** `unresolved` while no settlement exists; never written. */
  readonly resolution: Settlement["payload"]["resolution"] | "unresolved";
  readonly settledBy: Settlement["payload"]["settledBy"] | null;
  /** The words of each condition a turn cites, from the cycle that turn was recorded in. */
  readonly conditions: Readonly<Record<string, string>>;
}

const turnOf = <E extends Opening | Reply | Settlement>(
  seq: number,
  event: E,
): Turn<E["payload"]> => ({
  id: event.id,
  seq,
  actorId: event.actor,
  occurredAt: event.occurredAt,
  sessionId: event.attribution.sessionId ?? null,
  turnKey: event.attribution.turnKey ?? null,
  cycleId: event.attribution.cycleId ?? null,
  reviewedHeadOid: event.attribution.range.headOid,
  payload: event.payload,
});

/** The commits of `<base>..<head>`, which a disagreement's reviewed commit must be one of. */
const commitsOf = (repository: string, range: Range) =>
  Effect.gen(function* () {
    const listed = yield* git(repository, [
      "rev-list",
      `${range.baseOid}..${range.headOid}`,
    ]);
    if (listed.exitCode !== 0)
      return yield* new DisagreementRefused({
        message: `git rev-list failed: ${listed.stderr.trim().slice(0, 300)}`,
      });
    return new Set(listed.stdout.split("\n").filter((line) => line !== ""));
  });

/**
 * The disagreements opened on commits of `<base>..<head>`, in the order they were opened, each
 * with its replies and settlements. A row holds only what its records hold.
 */
export const list = (repository: string, rangeText: string) =>
  Effect.gen(function* () {
    const range = yield* resolveRange(repository, rangeText).pipe(
      Effect.mapError(
        (failure) => new DisagreementRefused({ message: failure.message }),
      ),
    );
    const commits = yield* commitsOf(repository, range);
    const sql = yield* SqlClient;
    const rows = yield* sql<{
      seq: number;
      envelope: string;
    }>`SELECT seq, envelope FROM events WHERE kind IN
      ('review.disagreement-recorded@1', 'review.disagreement-replied@1', 'review.disagreement-settled@1')
      ORDER BY seq`;
    const openings = new Map<string, { seq: number; event: Opening }>();
    const replies = new Map<string, Array<Turn<Reply["payload"]>>>();
    const settlements = new Map<string, Array<Turn<Settlement["payload"]>>>();
    for (const row of rows) {
      const event = yield* decodeEnvelope(row.envelope, `event seq ${row.seq}`);
      if (event.kind === "review.disagreement-recorded@1") {
        if (commits.has(event.attribution.range.headOid))
          openings.set(event.id, { seq: row.seq, event });
      } else if (event.kind === "review.disagreement-replied@1") {
        const into = replies.get(event.causation.causedBy) ?? [];
        into.push(turnOf(row.seq, event));
        replies.set(event.causation.causedBy, into);
      } else if (event.kind === "review.disagreement-settled@1") {
        const into = settlements.get(event.causation.causedBy) ?? [];
        into.push(turnOf(row.seq, event));
        settlements.set(event.causation.causedBy, into);
      }
    }
    const result: Array<DisagreementRow> = [];
    for (const { seq, event } of openings.values()) {
      const settled = settlements.get(event.id) ?? [];
      const last = settled.at(-1);
      const cycleId = event.attribution.cycleId;
      // Each turn's conditions are read from its own cycle, since a later cycle may hold new ones.
      const citing = [
        {
          cycleId: cycleId ?? null,
          cites: [
            event.payload.target,
            ...event.payload.positions.raised.evidence,
            ...event.payload.positions.answered.evidence,
          ],
        },
        ...[...(replies.get(event.id) ?? []), ...settled].map((turn) => ({
          cycleId: turn.cycleId,
          cites: turn.payload.evidence,
        })),
      ];
      const cited = new Map<string, Set<string>>();
      for (const turn of citing)
        for (const cite of turn.cites)
          if (cite.kind === "condition" && turn.cycleId !== null)
            cited.set(
              turn.cycleId,
              (cited.get(turn.cycleId) ?? new Set()).add(cite.conditionId),
            );
      const conditions: Record<string, string> = {};
      for (const [cycle, ids] of cited)
        for (const condition of (yield* Conditions.inForce(cycle)).conditions)
          if (ids.has(condition.conditionId))
            conditions[condition.conditionId] = condition.text;
      result.push({
        disagreementId: event.id,
        source: event.payload.source,
        subject: event.payload.subject,
        target:
          event.payload.target.kind === "finding"
            ? {
                kind: "finding",
                id: event.payload.positions.raised.findingId,
              }
            : event.payload.target,
        cycleId: cycleId ?? null,
        branchCycle: event.payload.branchCycle,
        reviewedHeadOid: event.attribution.range.headOid,
        opened: turnOf(seq, event),
        replies: replies.get(event.id) ?? [],
        settlements: settled,
        resolution: last?.payload.resolution ?? "unresolved",
        settledBy: last?.payload.settledBy ?? null,
        conditions,
      });
    }
    return result as ReadonlyArray<DisagreementRow>;
  });

/**
 * What a judge is given: each opening and its replies, with the conditions' words, and no
 * settlement, actor or session. Positions keep their side (reviewer or implementer), as the
 * judge needs to know which is the finding.
 */
export const exportForJudging = (rows: ReadonlyArray<DisagreementRow>) =>
  rows.map((row) => ({
    disagreementId: row.disagreementId,
    subject: row.subject,
    target: row.target,
    reviewedHeadOid: row.reviewedHeadOid,
    raised: row.opened.payload.positions.raised,
    answered: row.opened.payload.positions.answered,
    replies: row.replies.map((reply) => ({
      by: reply.payload.by,
      text: reply.payload.text,
      evidence: reply.payload.evidence,
      reviewedHeadOid: reply.reviewedHeadOid,
    })),
    conditions: row.conditions,
  }));
