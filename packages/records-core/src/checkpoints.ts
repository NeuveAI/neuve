import { Effect, Option } from "effect";
import type {
  AssessedSection,
  CheckpointState,
  Citation,
  CycleCondition,
  ProofKind,
  RecordEvent,
} from "@neuve/records-schema";
import { get } from "./log.ts";
import {
  currencyChecker,
  type Currency,
  type ProofGitFailed,
  type ProofRefused,
} from "./proofs.ts";

/**
 * Checkpoints (vocabulary: Checkpoint): each validation requirement as the
 * reviewer sees it, with its proof state. The state is set here, by code, from the proof records it
 * rests on and their currency for its unit, never by an agent; the harness sets the state it
 * assesses lanes on with `proofState` (`coverageOf` in its proof-state.ts), and the read model sets
 * the state a reader sees with the same rule when a packet is read, so currency is decided at each
 * read and never stored.
 */

type Of<K extends RecordEvent["kind"]> = Extract<RecordEvent, { kind: K }>;

/** Why a state is what it is, for the words a reader or an agent is given. */
export type StateReason =
  | {
      readonly state: "missing";
      /**
       * Whether the requirement names any proof record at all (a ticket item that no validation
       * requirement covers names none).
       */
      readonly named: boolean;
    }
  | {
      readonly state: "out-of-date";
      /** What is not current: a record (with its currency), or a pinned source. */
      readonly records: ReadonlyArray<RecordCurrency>;
      readonly sources: ReadonlyArray<SourceStatus>;
    }
  | { readonly state: "conflicting"; readonly kinds: ReadonlyArray<ProofKind> }
  | {
      readonly state: "proven";
      readonly kinds: ReadonlyArray<ProofKind>;
      /** Why no test applies, when the agent said none can check the behaviour. */
      readonly untested?: string | undefined;
    }
  | {
      readonly state: "thin";
      readonly why:
        "one-kind" | "kind-not-recorded" | "no-test-run" | "unverified";
      /** The condition whose own proof falls short even though the combined kinds suffice. */
      readonly conditionId?: string;
      readonly kinds: ReadonlyArray<ProofKind>;
      /** Applicable kinds no record holds. */
      readonly absent: ReadonlyArray<ProofKind>;
    };

/** A record's currency for a unit, or `unchecked` when it could not be decided at this read. */
export type RecordCurrency = Currency | { readonly status: "unchecked" };

/** A pinned source's status as the run that published the packet found it. */
export type SourceStatus = "current" | "changed" | "unchecked" | "unknown";

export interface StateInput {
  /** The records the requirement names that Records holds, each with its currency for the unit. */
  readonly records: ReadonlyArray<{
    readonly eventId?: string;
    readonly kind: ProofKind;
    readonly currency: RecordCurrency;
    readonly conditionId?: string | undefined;
    /** Still linked and subject to currency checks, but unable to supply an observation. */
    readonly unavailable?: boolean | undefined;
  }>;
  /** The applicable kinds the agent named and whether the records agree. */
  readonly applicable: {
    readonly kinds: ReadonlyArray<ProofKind>;
    readonly agree: boolean | null;
    readonly disagreement?: ReadonlyArray<string> | undefined;
    /**
     * Whether a test can check the behaviour; when it can't, `untested` is the agent's
     * reason, when it is known.
     */
    readonly testable: boolean;
    readonly untested?: string | undefined;
  };
  /** The pinned external sources it rests on. */
  readonly sources: ReadonlyArray<SourceStatus>;
  /** Whether the requirement names any record, held or not; true when not given. */
  readonly named?: boolean | undefined;
}

/**
 * The proof-state rule, in its order: Missing when no record it names is in Records;
 * Out of date when any record it rests on is not current for the unit, or a pinned source it rests
 * on changed or could not be checked (a refresh comes before any judgement of what the records say);
 * Conflicting when the records disagree; Proven when two or more kinds rest on it, every applicable
 * kind is recorded and, wherever a test can check the behaviour, a current test run is among them.
 * Each condition served by the cited records must meet that same standard on its own;
 * Thin otherwise. Missing, Out of date and Conflicting are unmet.
 */
export const proofState = (input: StateInput): StateReason => {
  if (input.records.length === 0)
    return { state: "missing", named: input.named ?? true };
  const staleRecords = input.records
    .map((record) => record.currency)
    .filter((currency) => currency.status !== "current");
  const staleSources = input.sources.filter((status) => status !== "current");
  if (staleRecords.length > 0 || staleSources.length > 0)
    return {
      state: "out-of-date",
      records: staleRecords,
      sources: staleSources,
    };
  if (input.applicable.agree === false) {
    const { disagreement } = input.applicable;
    const records = disagreement
      ? input.records.filter(
          (r) => r.eventId && disagreement.includes(r.eventId),
        )
      : input.records;
    return { state: "conflicting", kinds: kindsOf(records) };
  }
  // Keep the original groups even if every observation for a condition is unavailable.
  const groups = new Map<string | undefined, StateInput["records"][number][]>();
  for (const record of input.records) {
    const group = groups.get(record.conditionId);
    if (group === undefined) groups.set(record.conditionId, [record]);
    else group.push(record);
  }
  const support = (availableOnly: boolean): StateReason => {
    const check = (records: StateInput["records"]) =>
      supportOf(
        kindsOf(
          availableOnly ? records.filter((r) => !r.unavailable) : records,
        ),
        input.applicable,
      );
    const result = check(input.records);
    if (result.state !== "proven" || groups.size === 1) return result;
    for (const [conditionId, records] of groups) {
      if (conditionId === undefined) continue;
      const own = check(records);
      if (own.state === "thin") return { ...own, conditionId };
    }
    return result;
  };
  const listed = support(false);
  if (listed.state !== "proven") return listed;
  const available = input.records.some((r) => r.unavailable)
    ? support(true)
    : listed;
  return input.applicable.agree === null || available.state !== "proven"
    ? { state: "thin", why: "unverified", kinds: listed.kinds, absent: [] }
    : available;
};

/** Complete enough for Verify to inspect, even when the outcome is still unknown. */
export const canVerify = (reason: StateReason) =>
  reason.state === "proven" ||
  (reason.state === "thin" && reason.why === "unverified");

const kindsOf = (records: StateInput["records"]) => [
  ...new Set(records.map((record) => record.kind)),
];

const supportOf = (
  kinds: ProofKind[],
  applicable: StateInput["applicable"],
): StateReason => {
  const absent = applicable.kinds.filter((kind) => !kinds.includes(kind));
  const tested = !applicable.testable || kinds.includes("test-run");
  if (kinds.length >= 2 && absent.length === 0 && tested)
    return applicable.testable
      ? { state: "proven", kinds }
      : { state: "proven", kinds, untested: applicable.untested };
  return {
    state: "thin",
    why:
      kinds.length === 1
        ? "one-kind"
        : absent.length > 0
          ? "kind-not-recorded"
          : "no-test-run",
    kinds,
    absent,
  };
};

/** Whether a state leaves its checkpoint unmet: Missing, Out of date or Conflicting. */
export const isUnmet = (state: CheckpointState) =>
  state === "missing" || state === "out-of-date" || state === "conflicting";

/** The coverage word an assessment records beside the state: Proven is solid coverage, Thin, Out of date and Conflicting are shallow. */
export const coverageOfState = (state: CheckpointState) =>
  state === "proven" ? "solid" : state === "missing" ? "missing" : "shallow";

const KIND_WORDS: Readonly<Record<ProofKind, string>> = {
  "static-analysis": "a static check",
  "test-run": "a test run",
  telemetry: "telemetry",
  log: "logs",
  screenshot: "a screenshot",
  video: "a video",
};

const listed = (words: ReadonlyArray<string>) =>
  words.length <= 1
    ? (words[0] ?? "")
    : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;

/** Why a record is not current, in a reader's words. */
const recordWords = (currency: RecordCurrency) => {
  if (currency.status === "current") return undefined;
  if (currency.status === "unchecked")
    return "whether a proof record it rests on is still current couldn't be checked";
  switch (currency.reason) {
    case "not-in-history":
      return "a proof record it rests on was taken on a commit that is no longer in the branch's history (rebased, amended or force-pushed away)";
    case "changed-after":
      return "the files it covers changed after a proof record it rests on was taken";
    case "unknown-revision":
      return "a proof record it rests on was taken on a commit this repository doesn't have";
  }
};

const SOURCE_WORDS: Readonly<Record<SourceStatus, string | undefined>> = {
  current: undefined,
  changed: "the ticket it rests on changed after it was read",
  unchecked: "the ticket it rests on couldn't be checked again",
  unknown: "the ticket it rests on couldn't be found in the review's record",
};

/** A required test cannot also be explained away by an exemption. */
export const exemptionOf = (r: StateInput["applicable"]) =>
  r.testable || r.kinds.includes("test-run")
    ? undefined
    : r.untested?.trim() || undefined;

/** A test can contribute to the proof even if the assessment didn't require one. */
export const hasOptionalTest = (
  reason: Extract<StateReason, { state: "proven" }>,
) => reason.untested !== undefined && reason.kinds.includes("test-run");

/** Scope a shortfall to the cited proof when the condition also has other observations. */
export const citesSubset = <T>(
  reason: StateReason,
  ids: ReadonlyArray<string>,
  listed: ReadonlyMap<string, T>,
  conditionOf: (record: T) => string | undefined,
) => {
  if (
    reason.state !== "thin" ||
    reason.why === "unverified" ||
    reason.conditionId !== undefined
  )
    return false;
  const cited = new Set<string>();
  const conditions = new Set<string>();
  for (const id of ids) {
    const record = listed.get(id);
    if (record === undefined) continue;
    cited.add(id);
    const condition = conditionOf(record);
    if (condition !== undefined) conditions.add(condition);
  }
  if (!conditions.size || listed.size === cited.size) return false;
  for (const [id, record] of listed) {
    if (cited.has(id)) continue;
    const condition = conditionOf(record);
    if (condition !== undefined && conditions.has(condition)) return true;
  }
  return false;
};

/**
 * What a state rests on, in plain words for the reader (the plain-text rule: no codes, IDs or
 * handles). A complete listing unless truncated (true) or restricted to cited observations.
 * Earlier checkpoints keep their original explanation of a test exemption.
 */
export const stateNote = (
  reason: StateReason,
  scope: boolean | "cited" = false,
  describeOptionalTest = true,
) => {
  switch (reason.state) {
    case "missing":
      if (scope === true && !reason.named)
        return "No proof was linked from the truncated listing.";
      return reason.named
        ? "No proof record it names is in Records."
        : "Nothing names what proves it.";
    case "out-of-date": {
      const why = [
        ...new Set([
          ...reason.records.flatMap((c) => recordWords(c) ?? []),
          ...reason.sources.flatMap((s) => SOURCE_WORDS[s] ?? []),
        ]),
      ];
      return `Out of date: ${listed(why)}.`;
    }
    case "conflicting":
      return `Its records disagree: ${listed(reason.kinds.map((k) => KIND_WORDS[k]))}.`;
    case "proven": {
      const proof = `Its kinds of proof agree and are current: ${listed(reason.kinds.map((k) => KIND_WORDS[k]))}.`;
      if (reason.untested === undefined) return proof;
      return describeOptionalTest && hasOptionalTest(reason)
        ? `${proof} The assessment did not require a test. It said “${reason.untested}”`
        : `${proof} No test can check it: ${reason.untested.trim().replace(/\.$/, "")}.`;
    }
    case "thin": {
      const absent = listed(reason.absent.map((k) => KIND_WORDS[k]));
      if (reason.conditionId !== undefined) {
        const needed =
          reason.why === "no-test-run"
            ? "a current test run"
            : absent || "another kind of proof";
        return `For one condition the cited proof includes ${listed(reason.kinds.map((k) => KIND_WORDS[k]))}. It still needs ${needed}.`;
      }
      const subject =
        scope === "cited"
          ? "The cited proof"
          : scope
            ? "The listed proof"
            : undefined;
      switch (reason.why) {
        case "unverified":
          return "The records are current. Whether their observations agree is unverified.";
        case "no-test-run":
          return subject
            ? `${subject} contains no current test run, and a test can check it.`
            : "No current test run is recorded, and a test can check it.";
        case "one-kind":
          return subject
            ? `${subject} contains only ${KIND_WORDS[reason.kinds[0]!]}.${absent ? ` It lacks ${absent}.` : ""}`
            : `One kind of proof alone: ${KIND_WORDS[reason.kinds[0]!]}${absent ? `; not recorded: ${absent}` : ""}.`;
        case "kind-not-recorded":
          return subject
            ? `${subject} lacks ${absent}.`
            : `Not recorded: ${absent}.`;
      }
    }
  }
};

/** An owned line range a checkpoint is anchored on, as the desk places its marker. */
export interface AnchorLines {
  readonly path: string;
  readonly side: "old" | "new";
  readonly startLine: number;
  readonly endLine: number;
}

/** A pinned source a checkpoint rests on, as the assembled batch holds it. */
export interface PinView {
  readonly source: string;
  readonly provider: string;
  readonly item: string;
  readonly title: string;
  readonly version: string | null;
  readonly readAt: string;
  readonly status: SourceStatus;
  readonly checkedAt: string | null;
}

/**
 * One checkpoint as a reader sees it. The fields the desk's `Checkpoint` names (`number`,
 * `requirement`, `proof`, `note`) keep its names, so the projection maps them directly.
 */
export interface Checkpoint {
  /** Its place among the unit's checkpoints, from 1. */
  readonly number: number;
  /** The requirement as the harness wrote it. */
  readonly requirement: string;
  /** Its proof state at this read. */
  readonly proof: CheckpointState;
  /** What the state rests on, in plain words. */
  readonly note: string;
  /** The applicable kinds the agent named. */
  readonly kinds: ReadonlyArray<ProofKind>;
  /** Every record it names, whether Records holds it, and its currency for the unit at this read. */
  readonly records: ReadonlyArray<{
    readonly eventId: string;
    readonly kind: ProofKind | undefined;
    readonly held: boolean;
    readonly currency: RecordCurrency | undefined;
  }>;
  /**
   * The owned lines that meet it. Empty when it reaches no owned line: it is anchored to
   * its unit as a whole and shows in the briefing only.
   */
  readonly anchors: ReadonlyArray<AnchorLines>;
  /** The pinned external sources it rests on, with their status. */
  readonly sources: ReadonlyArray<PinView>;
  readonly cites: ReadonlyArray<Citation>;
}

/** Whole-unit and line anchors from a version 3 requirement's indices into the unit's owned ranges. */
const anchorsOf = (
  indices: ReadonlyArray<number>,
  recorded: Of<"unit.recorded@2"> | undefined,
): ReadonlyArray<AnchorLines> =>
  indices.flatMap((index) => {
    const range = recorded?.payload.ownedRanges[index];
    return range === undefined || range.kind !== "lines"
      ? []
      : [
          {
            path: range.path,
            side: range.side,
            startLine: range.startLine,
            endLine: range.endLine,
          },
        ];
  });

/** A unit's owned paths on either side, for the currency check. */
const ownedPathsOf = (recorded: Of<"unit.recorded@2"> | undefined) => [
  ...new Set((recorded?.payload.ownedRanges ?? []).map((range) => range.path)),
];

/** One requirement as the shared rule below reads it, from whichever assessment version holds it. */
interface RequirementInput {
  readonly requirement: string;
  readonly proof: ReadonlyArray<string>;
  readonly unavailableProof?: ReadonlyArray<string> | undefined;
  readonly sources: ReadonlyArray<string>;
  readonly applicable: StateInput["applicable"];
  readonly kinds: ReadonlyArray<ProofKind>;
  readonly anchors: ReadonlyArray<AnchorLines>;
}

type Checker =
  | ((
      revision: string,
      ownedPaths: ReadonlyArray<string>,
    ) => Effect.Effect<Currency, ProofGitFailed | ProofRefused>)
  | undefined;

/**
 * The checkpoints of a unit's requirements, their states set now, and each named record's
 * currency: the one rule both assessment shapes go through.
 */
const checkpointsOf = (
  requirements: ReadonlyArray<RequirementInput>,
  ownedPaths: ReadonlyArray<string>,
  pinList: ReadonlyArray<PinView>,
  check: Checker,
  attached?: ReadonlyMap<string, ReadonlyArray<string>>,
  listingTruncated = false,
  conditionByProof?: ReadonlyMap<string, string>,
) =>
  Effect.gen(function* () {
    const currencyOf = new Map<
      string,
      {
        kind: ProofKind | undefined;
        held: boolean;
        currency: RecordCurrency | undefined;
      }
    >();
    for (const id of new Set(requirements.flatMap((r) => r.proof))) {
      const held = yield* get(id);
      if (Option.isNone(held) || held.value.event.kind !== "proof.recorded@1") {
        currencyOf.set(id, {
          kind: undefined,
          held: false,
          currency: undefined,
        });
        continue;
      }
      const proof = held.value.event;
      const conditionId = proof.payload.requirement.scopeItem;
      const earlier =
        conditionId == null ? undefined : attached?.get(conditionId);
      const paths =
        earlier === undefined
          ? ownedPaths
          : [...new Set([...ownedPaths, ...earlier])].sort();
      const currency: RecordCurrency =
        check === undefined || ownedPaths.length === 0
          ? { status: "unchecked" }
          : yield* check(proof.payload.revision, paths).pipe(
              Effect.orElseSucceed((): RecordCurrency => ({
                status: "unchecked",
              })),
            );
      currencyOf.set(id, { kind: proof.payload.kind, held: true, currency });
    }
    const pins = new Map(pinList.map((pin) => [pin.source, pin]));
    const checkpoints = requirements.map(
      (r, index): Omit<Checkpoint, "cites"> => {
        const records = r.proof.map((eventId) => ({
          eventId,
          ...currencyOf.get(eventId)!,
        }));
        const sources = r.sources.map(
          (source): PinView =>
            pins.get(source) ?? {
              source,
              provider: "",
              item: "",
              title: "",
              version: null,
              readAt: "",
              status: "unknown",
              checkedAt: null,
            },
        );
        const reason = proofState({
          records: records.flatMap((record) =>
            record.held
              ? [
                  {
                    eventId: record.eventId,
                    kind: record.kind!,
                    currency: record.currency!,
                    unavailable: r.unavailableProof?.includes(record.eventId),
                    conditionId: conditionByProof?.get(record.eventId),
                  },
                ]
              : [],
          ),
          applicable: r.applicable,
          sources: sources.map((pin) => pin.status),
          named: r.proof.length > 0,
        });
        return {
          number: index + 1,
          requirement: r.requirement,
          proof: reason.state,
          note: stateNote(
            reason,
            conditionByProof !== undefined &&
              citesSubset(reason, r.proof, conditionByProof, (id) => id)
              ? "cited"
              : listingTruncated,
            conditionByProof !== undefined,
          ),
          kinds: r.kinds,
          records,
          anchors: r.anchors,
          sources,
        };
      },
    );
    return {
      checkpoints,
      proofCurrency: Object.fromEntries(
        [...currencyOf].flatMap(([id, held]) =>
          held.currency === undefined ? [] : [[id, held.currency]],
        ),
      ) as Readonly<Record<string, RecordCurrency>>,
    };
  });

/**
 * A published unit's checkpoints, their states set now: each named record's currency is checked
 * against the packet's head with git when `repository` is given, else it is unchecked, which
 * reads Out of date (a currency that could not be decided is never taken as current). Pins come
 * from the assembled batch the packet names. Also returns each named record's currency, so the
 * desk can show which record is out of date.
 */
export const unitCheckpoints = (options: {
  readonly assessment: Of<"assessment.recorded@3"> | undefined;
  readonly recorded: Of<"unit.recorded@2"> | undefined;
  readonly pins: ReadonlyArray<PinView>;
  /**
   * Each requirement's reason why no test can check it, by its place, from the assembled batch;
   * the event carries only whether a test can.
   */
  readonly untested?: ReadonlyArray<string | undefined> | undefined;
  readonly check: Checker;
}) =>
  Effect.gen(function* () {
    const requirements =
      options.assessment?.payload.easeOfValidation.requirements ?? [];
    const { checkpoints, proofCurrency } = yield* checkpointsOf(
      requirements.map((r, index): RequirementInput => ({
        requirement: r.requirement,
        proof: r.proof,
        sources: r.sources,
        applicable: {
          kinds: r.kinds,
          agree: r.agree,
          testable: r.testable,
          untested: options.untested?.[index],
        },
        kinds: r.kinds,
        anchors: anchorsOf(r.anchors, options.recorded),
      })),
      ownedPathsOf(options.recorded),
      options.pins,
      options.check,
    );
    return {
      checkpoints: checkpoints.map((checkpoint, index): Checkpoint => ({
        ...checkpoint,
        cites: requirements[index]!.cites,
      })),
      proofCurrency,
    };
  });

/**
 * A checkpoint of an `assessment.recorded@4` unit: one distinct requirement of its sections'
 * judgements, anchored by the union of the lines its sections in the unit tie it to. Its
 * citations are the local IDs the judgement holds.
 */
export interface SectionCheckpoint extends Omit<Checkpoint, "cites"> {
  /** The key of the section that {@link placeRequirements} selects for this checkpoint. */
  readonly section: string;
  readonly clippedConditionId?: string | null;
  readonly cites: ReadonlyArray<string>;
}

type JudgedRequirement = NonNullable<
  AssessedSection["assess"]
>["easeOfValidation"]["requirements"][number];

/** Placement needs the same fields before and after the proof state is written. */
type Requirement = Pick<
  JudgedRequirement,
  | "requirement"
  | "clippedConditionId"
  | "agreementUnverified"
  | "unverifiedHere"
  | "testable"
  | "untested"
> & {
  readonly agree: boolean | null;
  readonly disagreement?: ReadonlyArray<string> | undefined;
  readonly cites: ReadonlyArray<string>;
  readonly kinds: ReadonlyArray<ProofKind>;
  readonly proof: ReadonlyArray<string>;
  readonly unavailableProof?: ReadonlyArray<string> | undefined;
  readonly anchors: ReadonlyArray<AnchorLines>;
};

/** Older readers require a Boolean. A section with no observation must never
 * assert agreement or erase another section's observation. */
export const storedAgreement = (agree: boolean | null) =>
  agree === null
    ? ({
        agree: false,
        agreementUnverified: true,
        unverifiedHere: true,
      } as const)
    : { agree };

/** A section as the placement reads it: its requirements and owned ranges, for line order. */
export interface PlacedSection<R extends Requirement = JudgedRequirement> {
  /** The batch that assessed this section independently. Absent for a shared assessment. */
  readonly checkpointBatch?: string | undefined;
  /** All conditions in force for this assessment. Omitted where placement ignored condition IDs. */
  readonly conditions?:
    ReadonlyArray<Pick<CycleCondition, "conditionId" | "text">> | undefined;
  readonly entry: {
    readonly key: string;
    readonly assess: {
      readonly easeOfValidation: { readonly requirements: ReadonlyArray<R> };
    } | null;
  };
  readonly ownedRanges: ReadonlyArray<{
    readonly path: string;
    readonly side: string;
    readonly startLine?: number;
  }>;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const asSet = (values: ReadonlyArray<string>) => [...new Set(values)].sort();

/** A clipped display string cannot name a condition, even one that ends in a literal ellipsis. */
export const namesCondition = (
  r: Pick<Requirement, "requirement" | "clippedConditionId">,
  condition: {
    readonly text: string;
    readonly conditionId?: string | undefined;
  },
) =>
  r.clippedConditionId === undefined
    ? r.requirement === condition.text
    : r.clippedConditionId !== null &&
      r.clippedConditionId === condition.conditionId;

/**
 * What identifies copies of a requirement: its text trimmed, with each run of
 * whitespace made one space, and lower-cased, and its cites, kinds and proof, each as a set.
 * Placement also distinguishes the condition whose exact words the requirement repeats.
 * Anchors are not part of it: every section of a class holds the class's requirements, each tied
 * to its own lines.
 */
export const requirementIdentity = (r: {
  readonly requirement: string;
  readonly cites: ReadonlyArray<string>;
  readonly kinds: ReadonlyArray<string>;
  readonly proof: ReadonlyArray<string>;
}) =>
  JSON.stringify([
    r.requirement.trim().replace(/\s+/g, " ").toLowerCase(),
    asSet(r.cites),
    asSet(r.kinds),
    asSet(r.proof),
  ]);

/** A section's place in the order units are listed in: its path, then its first new-side line. */
const lineOrder = (section: Pick<PlacedSection, "ownedRanges">) => {
  const first = section.ownedRanges
    .filter((range) => range.side === "new" && range.startLine !== undefined)
    .sort((a, b) => compare(a.path, b.path) || a.startLine! - b.startLine!)[0];
  return {
    path: first?.path ?? section.ownedRanges[0]?.path ?? "",
    line: first?.startLine ?? Number.POSITIVE_INFINITY,
  };
};

const byLines = (a: AnchorLines, b: AnchorLines) =>
  a.startLine - b.startLine ||
  a.endLine - b.endLine ||
  compare(a.path, b.path) ||
  compare(a.side, b.side);

/**
 * Where each distinct requirement of a packet's version 4 units lands, one list per unit: once on
 * each unit where some section ties it to lines, anchored by the union of those sections' lines in
 * that unit, in line order, under the unit's first section in section order that ties it. A unit
 * whose sections hold it on no line gets none of it. Within each independently assessed batch,
 * a requirement no section ties to a line is kept once, with no anchors (its unit as a whole),
 * on the first section that holds it in the order units are listed in (path, then the new side's
 * start line; a tie keeps the earlier). Sections without a checkpoint batch are placed together:
 * earlier Assess classes could span batches. A unit's requirements keep the order
 * of their first appearance in its sections. Only the placing file can confirm agreement.
 * A disagreement or a need for a test on any copy still applies. Each section keeps the
 * records behind its own dispute. The first reason given for not testing supplies the
 * explanation. Inspection limits apply only on their own file.
 */
export const placeRequirements = <R extends Requirement>(
  units: ReadonlyArray<ReadonlyArray<PlacedSection<R>>>,
) => requirementPlacement(units).checkpoints;

/** Untied requirements share testability even on a unit without the checkpoint.
 * Sections on the same file share inspection limits. Line anchors apply only on their own sections. */
export const requirementPlacement = <R extends Requirement>(
  units: ReadonlyArray<ReadonlyArray<PlacedSection<R>>>,
) => {
  const occurrences = units.map((sections) =>
    sections.flatMap((section, at) =>
      (section.entry.assess?.easeOfValidation.requirements ?? []).map(
        (requirement) => ({
          id: JSON.stringify([
            section.checkpointBatch,
            section.conditions?.find((c) => namesCondition(requirement, c))
              ?.conditionId,
            requirementIdentity(requirement),
          ]),
          section,
          at,
          requirement,
        }),
      ),
    ),
  );
  const tied = new Set<string>();
  type Occurrence = (typeof occurrences)[number][number];
  type Agreement = { dispute: R | undefined; unverified: boolean };
  const observations = new Map<
    string,
    Agreement & { unavailable: Set<string> }
  >();
  const onFile = (o: Occurrence) =>
    JSON.stringify([o.id, lineOrder(o.section).path]);
  const agreement = ({ requirement: r }: Occurrence) =>
    r.agreementUnverified || r.unverifiedHere ? null : r.agree;
  const disputeOf = (o: Occurrence) =>
    agreement(o) === false ? o.requirement : undefined;
  const folded = new Map<
    string,
    Agreement & { testable: boolean; untested: string | undefined }
  >();
  for (const o of occurrences.flat()) {
    if (o.requirement.anchors.length > 0) tied.add(o.id);
    const dispute = disputeOf(o);
    const key = onFile(o);
    const file = observations.get(key) ?? {
      dispute: undefined,
      unverified: false,
      unavailable: new Set<string>(),
    };
    file.dispute ??= dispute;
    file.unverified ||= agreement(o) === null;
    for (const id of o.requirement.unavailableProof ?? [])
      file.unavailable.add(id);
    observations.set(key, file);
    const was = folded.get(o.id);
    folded.set(o.id, {
      dispute: was?.dispute ?? dispute,
      unverified: !!(
        was?.unverified ||
        (o.requirement.agreementUnverified && !o.requirement.unverifiedHere)
      ),
      testable: (was?.testable ?? false) || o.requirement.testable,
      untested: was?.untested || o.requirement.untested || undefined,
    });
  }
  const home = new Map<
    string,
    { unit: number; at: number; path: string; line: number }
  >();
  occurrences.forEach((held, unit) => {
    for (const o of held) {
      if (tied.has(o.id)) continue;
      const here = { unit, at: o.at, ...lineOrder(o.section) };
      const best = home.get(o.id);
      const order =
        best === undefined
          ? -1
          : compare(here.path, best.path) || here.line - best.line;
      if (order < 0) home.set(o.id, here);
    }
  });
  const otherFile = (o: Occurrence) => {
    const owner = home.get(o.id);
    return owner !== undefined && owner.path !== lineOrder(o.section).path;
  };
  const withObservations = (
    o: Occurrence,
    shared?: Agreement,
  ): {
    [K in keyof R]: R[K] | (K extends "agree" ? boolean | null : never);
  } => {
    const file = observations.get(onFile(o))!;
    const dispute = disputeOf(o) ?? file.dispute ?? shared?.dispute;
    return {
      ...o.requirement,
      ...(file.unavailable.size
        ? { unavailableProof: [...file.unavailable].sort() }
        : {}),
      ...(dispute?.disagreement && { disagreement: dispute.disagreement }),
      agree: dispute
        ? false
        : file.unverified || shared?.unverified
          ? null
          : agreement(o),
    };
  };
  const withFold = (o: Occurrence) => {
    const fold = folded.get(o.id)!;
    return {
      ...withObservations(o, fold),
      testable: fold.testable,
      ...(fold.untested === undefined ? {} : { untested: fold.untested }),
    };
  };
  const checkpoints = occurrences.map((held, unit) =>
    [...new Set(held.map((o) => o.id))].flatMap((id) => {
      const mine = held.filter((o) => o.id === id);
      if (!tied.has(id)) {
        const at = home.get(id)!;
        if (at.unit !== unit) return [];
        const first = mine.find((o) => o.at === at.at)!;
        return [
          {
            section: first.section.entry.key,
            requirement: withFold(first),
            anchors: [] as ReadonlyArray<AnchorLines>,
          },
        ];
      }
      const placing = mine.filter((o) => o.requirement.anchors.length > 0);
      if (placing.length === 0) return [];
      const anchors = new Map<string, AnchorLines>();
      for (const o of placing)
        for (const anchor of o.requirement.anchors) {
          const lines: AnchorLines = {
            path: anchor.path,
            side: anchor.side,
            startLine: anchor.startLine,
            endLine: anchor.endLine,
          };
          anchors.set(JSON.stringify(lines), lines);
        }
      return [
        {
          section: placing[0]!.section.entry.key,
          requirement: withFold(placing[0]!),
          anchors: [...anchors.values()].sort(byLines),
        },
      ];
    }),
  );
  // Every section that owes this requirement uses its file's observations.
  // Keep the original reading separate for the section's own report.
  const local = (unit: number) =>
    occurrences[unit]!.flatMap((o) => {
      if (tied.has(o.id) && !o.requirement.anchors.length) return [];
      const applicable = otherFile(o)
        ? { ...withObservations(o), testable: folded.get(o.id)!.testable }
        : { ...withFold(o), untested: o.requirement.untested };
      return [{ requirement: o.requirement, applicable }];
    });
  // The checkpoint is displayed once. Other files keep their own declarations for
  // Guided, with the shared test obligation, never another file's agreement.
  const guided = (unit: number) => [
    ...checkpoints[unit]!.map(({ requirement }) => requirement),
    ...occurrences[unit]!.flatMap((o) => {
      if (!otherFile(o)) return [];
      return [
        {
          ...withObservations(o),
          sharedTestable: folded.get(o.id)!.testable,
        },
      ];
    }),
  ];
  return { checkpoints, local, guided };
};

/**
 * The checkpoints of a packet's `assessment.recorded@4` units, one result per unit in the order
 * given: each distinct requirement where `placeRequirements` puts it, its state set now by the
 * same rule as `unitCheckpoints`, from the records named, their currency for the unit and its
 * batch's pins. A section no agent assessed contributes none. A requirement's `untested` is the
 * reason no test can check it, as the assembled batch gives it for earlier versions. A unit's
 * `ownedPaths` are its own, from its sections blob; none leaves every record's currency unchecked.
 */
export const sectionCheckpoints = (options: {
  readonly attached?: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly units: ReadonlyArray<{
    readonly sections: ReadonlyArray<PlacedSection>;
    readonly ownedPaths: ReadonlyArray<string>;
    readonly listingTruncated?: boolean;
    readonly conditionByProof?: ReadonlyMap<string, string>;
    /** The pins of the unit's batch. */
    readonly pins: ReadonlyArray<PinView>;
  }>;
  readonly check: Checker;
}) => {
  const placed = placeRequirements(options.units.map((unit) => unit.sections));
  return Effect.forEach(options.units, (unit, index) =>
    Effect.gen(function* () {
      const requirements = placed[index]!;
      const { checkpoints, proofCurrency } = yield* checkpointsOf(
        requirements.map(({ requirement: r, anchors }): RequirementInput => ({
          requirement: r.requirement,
          proof: r.proof,
          unavailableProof: r.unavailableProof,
          sources: r.sources,
          applicable: {
            kinds: r.kinds,
            agree: r.agree,
            disagreement: r.disagreement,
            testable: r.testable,
            untested: unit.conditionByProof
              ? exemptionOf(r)
              : r.untested || undefined,
          },
          kinds: r.kinds,
          anchors,
        })),
        [...new Set(unit.ownedPaths)],
        unit.pins,
        options.check,
        options.attached,
        unit.listingTruncated,
        unit.conditionByProof,
      );
      return {
        checkpoints: checkpoints.map((checkpoint, at): SectionCheckpoint => {
          const { section, requirement } = requirements[at]!;
          const { clippedConditionId, cites } = requirement;
          return {
            ...checkpoint,
            section,
            ...(clippedConditionId === undefined ? {} : { clippedConditionId }),
            cites,
          };
        }),
        proofCurrency,
      };
    }),
  );
};

/** A currency checker for a packet's head, or none when no repository is given. */
export const checkerFor = (repository: string | undefined, headOid: string) =>
  repository === undefined
    ? undefined
    : currencyChecker({ repository, headOid });
