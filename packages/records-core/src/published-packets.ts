import { safeRead } from "@neuve/records-schema";
import { Array as Arr, Effect, Logger, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { z } from "zod";
import {
  AssessedSection,
  AssembledBatch,
  AssembledIndex,
  AssembledUnit,
  BatchDigestContent,
  BriefedContent,
  DisposeCitations,
  ExplainedStored,
  FactsContent,
  GuidedContent,
  PacketManifest,
  ProofInspection,
  SectionContent,
  SectionSide,
  Ulid,
  UnitSectionsRead,
  lineCiteOf,
  phraseLinks,
  type ManifestBatch,
  type CheckpointState,
  type ConditionGap,
  type PacketConditions,
  type RejectedClaim,
  type ManifestUnit,
  type OwnedRange,
  type RecordEvent,
} from "@neuve/records-schema";
import { BlobStore, readEach } from "./blobs.ts";
import {
  checkerFor,
  sectionCheckpoints,
  unitCheckpoints,
  type Checkpoint,
  type SectionCheckpoint,
  type PinView,
  type PlacedSection,
  type RecordCurrency,
  type SourceStatus,
} from "./checkpoints.ts";
import { promoteCited } from "./proofs.ts";
import { ComputationStore, layer as computations } from "./computations.ts";
import { judge, type UnitJudgement } from "./dispositions.ts";
import { get, toStored } from "./log.ts";
import { UNCHECKED_PACKETS } from "./raw-capture-parts.ts";
import {
  firstIssue,
  JudgementsEnvelope,
  ownedRangeOf,
  unwrapOutput,
} from "./packet-codec.ts";
import { isUnitEvent, unitRanges } from "./unit-ranges.ts";

/**
 * Published packets as Records holds them: the standing packet of a cycle, its
 * manifest, every event the manifest names, the delivery content those events reference, the
 * references whole and every local ID the content cites, resolved through the assembled batch each
 * batch names, the run's disclosed gaps, and each unit's closure as `Dispositions.judge` reads it.
 * `neuve review show` and the web app read this one model. Stored content that does not decode is
 * disclosed in `undecoded`, never thrown, so a store older than this code still reads.
 *
 * Two shapes: `standingPacket`, `exactPacket` and `runPacket` read `packet.published@1` only, with
 * their types unchanged; `readStanding`, `readExact` and `readRun` read both, a cumulative
 * `packet.published@2` with its units' sections, judgements, lineage and manifest-named gaps
 * included.
 *
 * Not the `PacketView` projection row in `@neuve/records-schema`, which is one table row per packet.
 */

type Of<K extends RecordEvent["kind"]> = Extract<RecordEvent, { kind: K }>;

/** Stored content the read model could not read or decode under today's schema, disclosed rather than thrown. */
export interface Undecoded {
  /** What it is, such as `guided of b1.u2` or `manifest`. */
  readonly what: string;
  /** `computation:<key>` or `blob:<hash>`. */
  readonly ref: string;
  readonly issue: string;
  /**
   * Which part of the packet it is: the manifest, a batch's assembled batch or digest, a unit's
   * Dispose output or one of its delivery stops. `what` and `issue` name handles and decoder
   * text; a reader-facing caller words the gap from this and `unit` instead.
   */
  readonly part: UndecodedPart;
  /** The batch's local ID (`PacketBatch.local`), when it is one batch's content. */
  readonly batch?: string | undefined;
  /** The unit's local ID (`PacketUnit.local`), when it is one unit's content. */
  readonly unit?: string | undefined;
}

export type UndecodedPart =
  | "manifest"
  | "assembled-batch"
  | "batch-digest"
  | "dispose"
  | "facts"
  | "briefed"
  | "explained"
  | "guided";

/** A unit's delivery stops, each decoded; a stop that does not decode is in `undecoded` instead. */
export interface UnitContent {
  readonly facts?: FactsContent | undefined;
  readonly briefed?: BriefedContent | undefined;
  readonly explained?: ExplainedStored | undefined;
  readonly guided?: GuidedContent | undefined;
}

/** A context reference whole, as the assembled batch holds it: what Records' summary folds together. */
export interface ReferenceDetail {
  /** The reference's local ID in the run, such as `r3`. */
  readonly local: string;
  readonly grade: string;
  readonly why: string;
  readonly beforeYouDecide: string;
  readonly locator: string;
  /** The qualified ledger entries it was projected from. */
  readonly entries: ReadonlyArray<string>;
  /** Every anchor; Records' event carries the first only. */
  readonly anchors: ReadonlyArray<{
    readonly hunk: string;
    readonly path: string;
    readonly side: string;
    readonly startLine: number;
    readonly endLine: number;
  }>;
}

/** What a local ID resolved to. */
export type Resolution =
  | {
      readonly kind: "reference";
      /** The published `context.referenced@2`. */
      readonly eventId: string;
      readonly detail: ReferenceDetail;
      /** The ledger entry cited, when the content cited one and it was projected into this reference. */
      readonly via: string | undefined;
    }
  | {
      readonly kind: "hunk";
      readonly path: string;
      /**
       * Its lines on each side it changes: a modification has an old and a new range. A line cite
       * inside the hunk (`h<hex>@<start>-<end>`) has one range, exactly the lines it cites.
       */
      readonly ranges: ReadonlyArray<{
        readonly side: string;
        /** Undefined for a whole non-text hunk. */
        readonly startLine: number | undefined;
        readonly endLine: number | undefined;
      }>;
    }
  | {
      readonly kind: "unit";
      readonly local: string;
      readonly unitId: string;
      /** Its `unit.recorded@2` or `unit.recorded@3`. */
      readonly eventId: string;
    }
  | { readonly kind: "proof"; readonly eventId: string }
  | {
      /** A change fact, an obligation or a scope section: an entry of a computation Records references. */
      readonly kind: "change-fact" | "obligation" | "scope-section";
      readonly ref: string;
      readonly entry: string | null;
    };

/** One local ID a unit's or digest's content cites, and what it resolved to. */
export interface CitedId {
  readonly id: string;
  /**
   * The stops that cite it: `facts`, `briefed`, `explained`, `guided`, `batch-digest`. On a
   * new-shape packet the phrase links of a section's own Briefed and Explained cite under the
   * same names.
   */
  readonly stops: ReadonlyArray<string>;
  readonly resolution: Resolution | undefined;
  /**
   * Why it stayed plain text: `unknown` (no entry in the index, or a malformed line cite) or
   * `not-published` (points to nothing Records holds, to an event that is not a proof record, or
   * to lines outside the cited hunk's).
   */
  readonly unresolved: "unknown" | "not-published" | undefined;
  /** For an unresolved ID, what it pointed to when it pointed somewhere. */
  readonly detail: string | undefined;
}

export interface Citations {
  readonly cited: ReadonlyArray<CitedId>;
  readonly resolved: number;
  readonly unresolved: number;
}

export type Sections = NonNullable<AssembledUnit["sections"]>;

/**
 * A unit's sections from the assembled batch's loose index. The strict decode of the whole batch
 * already discloses a malformed list, so one that doesn't decode is left out and the unit reads as
 * one change.
 */
const sectionsOf = (held: Readonly<Record<string, unknown>> | undefined) => {
  const read = safeRead(AssembledUnit.shape.sections, held?.["sections"]);
  return read.success && read.data !== undefined && read.data.length > 0
    ? read.data
    : undefined;
};

export interface PacketUnit {
  readonly local: string;
  readonly unitId: string;
  readonly recorded: Of<"unit.recorded@2"> | undefined;
  readonly assessment: Of<"assessment.recorded@3"> | undefined;
  /**
   * Its validation requirements as checkpoints, each with its proof state set at this read,
   * its anchors and its pinned sources' status. The desk reads the state
   * here and never derives it.
   */
  readonly checkpoints: ReadonlyArray<Checkpoint>;
  /**
   * Each proof record its checkpoints name, by event ID, with its currency for this unit at this
   * read: `current`, `stale` with why, or `unchecked` when no repository was given or git
   * could not answer. A record Records does not hold has no entry.
   */
  readonly proofCurrency: Readonly<Record<string, RecordCurrency>>;
  readonly content: UnitContent;
  /**
   * The separate changes of its one file, each with its title and the lines it owns, in
   * file order, as the assembled batch holds them. Absent when the batch holds none (a unit with one
   * change, or one assembled before sections) or its sections don't decode.
   */
  readonly sections?: Sections;
  readonly references: ReadonlyArray<Of<"context.referenced@2">>;
  /**
   * Each published reference whole, by its event ID, when the assembled batch holds it.
   * Kept beside `references` so the events keep the shape `review show --json` has always printed.
   */
  readonly referenceDetails: Readonly<Record<string, ReferenceDetail>>;
  readonly comments: ReadonlyArray<
    Of<"comment.recorded@2" | "comment.carried@1">
  >;
  readonly disposition:
    Of<"disposition.recorded@2" | "disposition.carried@1"> | undefined;
  readonly judgement: UnitJudgement;
  readonly citations: Citations;
}

export interface PacketBatch {
  readonly local: string;
  readonly batchId: string;
  readonly recorded: Of<"batch.recorded@1"> | undefined;
  readonly digest: BatchDigestContent | undefined;
  readonly digestCitations: Citations;
  /** `computation:<key>` of the assembled batch its IDs resolve through, when the packet names one. */
  readonly assembled: string | undefined;
  readonly units: ReadonlyArray<PacketUnit>;
}

export interface StandingPacket {
  readonly conditions?: PublishedConditions;
  readonly eventId: string;
  /** The packet this one supersedes, when it does. */
  readonly supersedes: string | null;
  /** The packet asked for; the standing one differs when a later generation superseded it. */
  readonly requestedPacket: string;
  readonly manifest: string;
  readonly complete: boolean;
  readonly counts: Of<"packet.published@1">["payload"]["counts"];
  readonly batches: ReadonlyArray<PacketBatch>;
  readonly gaps: ReadonlyArray<Of<"gap.disclosed@1">>;
  readonly undecoded: ReadonlyArray<Undecoded>;
}

type Read = { readonly value: unknown } | { readonly missing: string };

/**
 * A blob's JSON, or why it could not be read: pruned, missing, corrupt or not JSON. One unreadable
 * blob is disclosed by the caller, so it never fails the whole packet's read.
 */
const blobJson = (hash: string, what: string) =>
  Effect.gen(function* () {
    const blobs = yield* BlobStore;
    const read = yield* blobs.get(hash).pipe(
      Effect.map((read) => ({ read })),
      Effect.catchTags({
        BlobMissing: () =>
          Effect.succeed({
            missing: `${what} blob is missing from this store`,
          }),
        BlobCorrupt: (error) =>
          Effect.succeed({
            missing: `${what} blob is corrupt (${error.message})`,
          }),
      }),
    );
    if ("missing" in read) return read satisfies Read;
    if (read.read._tag === "Pruned")
      return { missing: `${what} was pruned` } satisfies Read;
    const bytes = read.read.bytes;
    try {
      return {
        value: JSON.parse(new TextDecoder().decode(bytes)) as unknown,
      } satisfies Read;
    } catch (error) {
      return {
        missing: `${what} is not JSON (${error instanceof Error ? error.message : String(error)})`,
      } satisfies Read;
    }
  });

/** Resolve the outputs of a set of computations once, including unreadable outputs. */
const computationValues = (keys: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const store = yield* ComputationStore;
    const held = yield* store.lookupMany(keys);
    const outputs = yield* readEach(
      [...held.values()].map((row) => row.outputHash),
      (hash) => blobJson(hash, "its output"),
    );
    return new Map(
      [...held].map(([key, row]) => [key, outputs.get(row.outputHash)!]),
    );
  });

/** A computation's stored value, or why it could not be read. */
const computationValue = (key: string, values?: ReadonlyMap<string, Read>) =>
  Effect.gen(function* () {
    if (values) return values.get(key) ?? { missing: "not held in this store" };
    const store = yield* ComputationStore;
    const held = yield* store.lookup(key);
    if (Option.isNone(held))
      return { missing: "not held in this store" } satisfies Read;
    return yield* blobJson(held.value.outputHash, "its output");
  });

/**
 * Where a page starts, from the projections, one indexed read each: the cycle of the newest
 * published packet, and the cycle a batch or unit was recorded in. Which packet stands in that cycle
 * is still `standingPacket`'s rule, never these tables'. A `packet.published@2` is read from the log
 * (it has no projection row), through the kind index, and the newer of the two by ULID wins.
 */
export const newestPacketCycle = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const [projected] = yield* sql<{
    eventId: string;
    cycleId: string;
  }>`SELECT event_id, cycle_id FROM projection_packets ORDER BY event_id DESC LIMIT 1`;
  const [logged] = yield* sql<{
    eventId: string;
    cycleId: string;
  }>`SELECT id AS event_id, json_extract(envelope, '$.attribution.cycleId') AS cycle_id
    FROM events WHERE kind = 'packet.published@2' ORDER BY id DESC LIMIT 1`;
  return projected === undefined ||
    (logged !== undefined && logged.eventId > projected.eventId)
    ? logged?.cycleId
    : projected.cycleId;
});

export const cycleOfBatch = (batchId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{
      cycleId: string;
    }>`SELECT cycle_id FROM projection_batches WHERE batch_id = ${batchId}`;
    return row?.cycleId;
  });

/** Recorded unit cycles that have a range. A missing unit or unopened cycle cannot open on the desk. */
export const openedUnitCycles = (unitIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const cycles = new Map<string, string | undefined>(
      unitIds.map((id) => [id, undefined]),
    );
    for (const page of Arr.chunksOf(cycles.keys(), 500)) {
      const rows = yield* sql<{ unitId: string; cycleId: string }>`
        SELECT u.unit_id, c.cycle_id FROM projection_units u
        JOIN projection_cycles c ON c.cycle_id = u.cycle_id
        WHERE ${sql.in("u.unit_id", page)}`;
      for (const row of rows) cycles.set(row.unitId, row.cycleId);
    }
    return cycles;
  });

export const cycleOfUnit = (unitId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{
      cycleId: string | null;
    }>`SELECT cycle_id FROM projection_units WHERE unit_id = ${unitId}`;
    return row?.cycleId ?? undefined;
  });

const standingIds = (sql: SqlClient, cycles: ReadonlyArray<string>) =>
  sql<{
    cycleId: string;
    id: string;
  }>`SELECT c.cycle_id, max(e.id) AS id FROM events e
    JOIN event_cycles c ON c.event_seq = e.seq
    WHERE ${sql.in("c.cycle_id", cycles)}
      AND e.kind IN ('packet.published@1', 'packet.published@2')
      AND NOT EXISTS (SELECT 1 FROM projection_supersessions s WHERE s.target_id = e.id)
    GROUP BY c.cycle_id`;

/**
 * A cycle's packet of record: its newest packet, `packet.published@1` or `@2`, that no later packet
 * supersedes. Readers of the version 1 shape (`standingPacket`) read nothing for a cycle whose
 * packet of record is version 2, rather than an older packet it superseded.
 */
export const standingPacketId = (cycleId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* standingIds(sql, [cycleId]);
    return row?.id;
  });

type Publication = Of<"packet.published@1" | "packet.published@2">;

const manifestHash = (packet: Publication) => {
  const ref = packet.refs[0].ref;
  return ref.slice(ref.indexOf(":") + 1);
};

const decodeManifest = (hash: string, read: Read) => {
  if ("missing" in read)
    return { hash, manifest: undefined, issue: read.missing };
  const parsed = safeRead(PacketManifest, read.value);
  return parsed.success
    ? { hash, manifest: parsed.data, issue: undefined }
    : { hash, manifest: undefined, issue: firstIssue(parsed.error) };
};

const manifestOf = (
  packet: Publication,
  selected?: ReadonlyMap<string, Read>,
) =>
  Effect.gen(function* () {
    const hash = manifestHash(packet);
    if (!packet.refs[0].ref.startsWith("blob:"))
      return decodeManifest(hash, { missing: "the manifest is not a blob" });
    const read = selected
      ? selected.get(hash)!
      : yield* blobJson(hash, "the manifest");
    return decodeManifest(hash, read);
  });

export type StandingManifest = ReturnType<typeof decodeManifest> & {
  readonly packetId: string;
  readonly packet: Publication;
};

/** The packet of record for each cycle with a readable publication, including any manifest issue. */
export const standingManifests = (cycleIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const packets = new Map<string, Publication>();
    for (const page of Arr.chunksOf(new Set(cycleIds), 500)) {
      const rows = yield* sql<
        EventRow & { cycleId: string }
      >`SELECT p.cycle_id, e.seq, e.recorded_at, e.kind, e.envelope
        FROM (${standingIds(sql, page)}) p JOIN events e ON e.id = p.id`;
      for (const row of rows) {
        const held = yield* toStored(row);
        if (Option.isNone(held)) continue;
        const packet = held.value.event;
        if (
          packet.kind === "packet.published@1" ||
          packet.kind === "packet.published@2"
        )
          packets.set(row.cycleId, packet);
      }
    }
    const hashes = [...packets.values()]
      .filter((p) => p.refs[0].ref.startsWith("blob:"))
      .map(manifestHash);
    const reads = yield* readEach(hashes, (hash) =>
      blobJson(hash, "the manifest"),
    );
    const standings = new Map<string, StandingManifest>();
    for (const [cycleId, packet] of packets) {
      standings.set(cycleId, {
        packetId: packet.id,
        packet,
        ...(yield* manifestOf(packet, reads)),
      });
    }
    return standings;
  });

/**
 * A cycle's packet of record and its manifest, with one blob read and nothing else of the packet:
 * what `standingUnits` and the review list read. Undefined when the cycle has no packet; the
 * manifest is undefined, and `issue` says why, when it cannot be read. `packet` is the packet
 * event, of either version.
 */
export const standingManifest = (cycleId: string) =>
  Effect.map(standingManifests([cycleId]), (manifests) =>
    manifests.get(cycleId),
  );

/**
 * The units of a cycle's packet of record, from its manifest: the read rule `review show`, `review
 * stats --cycle` and the day-one counts follow, so units of superseded packets (another run key,
 * or a confirmation a later generation changed) stay in the log without being counted. Undefined
 * when the cycle has no packet, or its manifest cannot be read, so readers fall back to every unit.
 */
export const standingUnits = (cycleId: string) =>
  Effect.gen(function* () {
    const manifest = (yield* standingManifest(cycleId))?.manifest;
    if (manifest === undefined) return undefined;
    return manifest.batches.flatMap((batch) =>
      batch.units.map((unit) => unit.unitId),
    );
  });

/**
 * The units of every cycle's packet of record, for store-wide metrics: each cycle with a packet
 * counts only the units its packet of record names; a cycle with no packet counts all its units,
 * as `standingUnits` falls back.
 */
export const recordUnits = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const cycles = yield* sql<{
      cycleId: string;
    }>`SELECT DISTINCT c.cycle_id FROM events e
      JOIN event_cycles c ON c.event_seq = e.seq
      WHERE e.kind IN ('packet.published@1', 'packet.published@2')`;
    const units: Array<string> = [];
    for (const { cycleId } of cycles)
      units.push(...((yield* standingUnits(cycleId)) ?? []));
    const unpublished = yield* sql<{
      unitId: string;
    }>`SELECT u.unit_id FROM projection_units u
      WHERE u.cycle_id IS NULL OR u.cycle_id NOT IN (SELECT c.cycle_id FROM events e
        JOIN event_cycles c ON c.event_seq = e.seq
        WHERE e.kind IN ('packet.published@1', 'packet.published@2'))`;
    units.push(...unpublished.map((row) => row.unitId));
    return units;
  });

/**
 * What a new-shape batch's references and citations resolve through when it holds no reference
 * and names no assembled batch: nothing.
 */
const NO_INDEX: AssembledIndex = { citations: {}, references: [], units: [] };

/**
 * The index the new publisher writes for a batch that holds references (`index: "sections@1"`):
 * its citations and references, with no assembled batch around them, so no strict decode applies.
 */
const isSectionsIndex = (value: unknown) =>
  value !== null &&
  typeof value === "object" &&
  "index" in value &&
  value.index === "sections@1";

type PacketIssues = Pick<Array<Undecoded>, "push">;

/**
 * The assembled batch's index, decoded loosely; a strict decode's failure is disclosed, except,
 * when `sectionsIndex` is set (the new-shape read), for the new publisher's own index.
 */
const assembledIndex = (
  ref: string | undefined,
  undecoded: PacketIssues,
  what: string,
  batch: string,
  options: { readonly sectionsIndex?: boolean } = {},
) =>
  Effect.gen(function* () {
    if (ref === undefined || !ref.startsWith("computation:")) {
      undecoded.push({
        what,
        part: "assembled-batch",
        batch,
        ref: ref ?? "none",
        issue:
          "the packet names no assembled batch, so its local IDs stay unresolved",
      });
      return undefined;
    }
    const read = yield* computationValue(ref.slice("computation:".length));
    if (!("value" in read)) {
      undecoded.push({
        what,
        ref,
        issue: read.missing,
        part: "assembled-batch",
        batch,
      });
      return undefined;
    }
    const value = unwrapOutput(read.value);
    const strict = safeRead(AssembledBatch, value);
    if (
      !strict.success &&
      !(options.sectionsIndex === true && isSectionsIndex(value))
    )
      undecoded.push({
        what,
        part: "assembled-batch",
        batch,
        ref,
        issue: `does not decode as today's assembled batch (${firstIssue(strict.error)}); its citations and references are read loosely`,
      });
    const loose = AssembledIndex.safeParse(value);
    if (!loose.success) {
      undecoded.push({
        what,
        part: "assembled-batch",
        batch,
        ref,
        issue: `its citations and references do not decode (${firstIssue(loose.error)}), so its local IDs stay unresolved`,
      });
      return undefined;
    }
    return loose.data;
  });

/**
 * The batch's citation index as Publish resolved it: the assembled batch's, with what each unit's
 * stored Dispose output adds (the IDs its reviewer saw, scope sections among them).
 */
const withDisposeCitations = (
  index: AssembledIndex | undefined,
  entry: ManifestBatch,
  undecoded: PacketIssues,
) =>
  Effect.gen(function* () {
    if (index === undefined) return undefined;
    const citations = { ...index.citations };
    for (const unit of entry.units) {
      if (typeof unit.dispose !== "string") continue;
      const ref = `computation:${unit.dispose}`;
      const read = yield* computationValue(unit.dispose);
      if (!("value" in read)) {
        undecoded.push({
          what: `review of ${unit.unit}`,
          part: "dispose",
          batch: entry.batch,
          unit: unit.unit,
          ref,
          issue: read.missing,
        });
        continue;
      }
      const parsed = safeRead(DisposeCitations, unwrapOutput(read.value));
      if (!parsed.success) {
        undecoded.push({
          what: `review of ${unit.unit}`,
          part: "dispose",
          batch: entry.batch,
          unit: unit.unit,
          ref,
          issue: `its citations do not decode (${firstIssue(parsed.error)})`,
        });
        continue;
      }
      Object.assign(citations, parsed.data.citations);
    }
    return { ...index, citations };
  });

/** A section's phrase links also appear under the unit's stops. Its explicit Explained list stays local. */
const sectionStops = (content?: SectionContent) => {
  const stops: Array<readonly [string, unknown]> = [];
  if (content?.briefed != null)
    stops.push(["briefed", { text: content.briefed }]);
  if (content?.explained != null) {
    const { before, after } = content.explained;
    stops.push(["explained", { before, after }]);
  }
  return stops;
};

/** The local IDs a stop's content cites, in order of first citation. */
const deliveryCitationIds = (
  stop: string,
  value: unknown,
  includeProof = false,
): ReadonlyArray<string> => {
  const links = (text: unknown) =>
    typeof text === "string" ? phraseLinks(text).map((link) => link.id) : [];
  const list = (ids: unknown) =>
    Array.isArray(ids)
      ? ids.filter((id): id is string => typeof id === "string")
      : [];
  const v = (value ?? {}) as Record<string, unknown>;
  switch (stop) {
    case "facts":
      return [...list(v["cites"]), ...links(v["text"])];
    case "briefed":
      return links(v["text"]);
    case "explained":
      return [...list(v["cites"]), ...links(v["before"]), ...links(v["after"])];
    case "guided": {
      const rows = Array.isArray(v["rows"]) ? v["rows"] : [];
      const outside = Array.isArray(v["outside"]) ? v["outside"] : [];
      // Guided can name more proof than fits on the assessment. A row's proofIds are candidates.
      const proof = (requirements: unknown) =>
        includeProof && Array.isArray(requirements)
          ? requirements.flatMap((r) => list(r?.proof))
          : [];
      // A row's reading cites from every section, its evidence from the worst-status answers, so
      // either can hold an ID the other lacks. A reading of another shape adds nothing.
      const cited = [...rows, ...outside].flatMap((item) => {
        const row = (item ?? {}) as Record<string, unknown>;
        const reading = (
          typeof row["reading"] === "object" && row["reading"] !== null
            ? row["reading"]
            : {}
        ) as Record<string, unknown>;
        return [
          ...list(row["evidence"]),
          ...(Array.isArray(row["rejections"])
            ? row["rejections"].flatMap((claim) => list(claim?.proofIds))
            : []),
          ...list(reading["cites"]),
          ...links(reading["text"]),
          // Verify receives only cited records, even when it cannot inspect their contents.
          ...(Array.isArray(row["inspections"])
            ? row["inspections"].flatMap((inspection) => {
                const read = safeRead(ProofInspection, inspection);
                return read.success ? [read.data.proofId] : [];
              })
            : []),
          ...proof(row["requirements"]),
        ];
      });
      return cited.concat(proof(v["implied"]));
    }
    case "batch-digest":
      return [
        ...links(v["digest"]),
        ...links(v["verification"]),
        ...list(v["uncertainty"]).flatMap(links),
        ...list(v["limitations"]).flatMap(links),
      ];
    default:
      return [];
  }
};

const sectionCitationIds = (content: SectionContent) => [
  ...deliveryCitationIds("facts", content.facts),
  ...sectionStops(content).flatMap(([stop, value]) =>
    deliveryCitationIds(stop, value),
  ),
  ...(content.explained?.cites ?? []),
];

const assessmentCitationIds = ({
  assess,
  impact,
}: Pick<AssessedSection, "assess" | "impact">) => [
  ...(impact ?? []).flatMap((finding) => finding.cites),
  ...(assess?.complexity.factors ?? []).flatMap((factor) => factor.cites),
  ...(assess?.easeOfValidation.requirements ?? []).flatMap((r) => [
    ...r.cites,
    ...r.proof,
  ]),
];

/**
 * A new-shape batch's hunks, by hunk ID: each section that holds one, with its file and the ranges
 * that are the hunk's. A section whose blob names each range's hunk (`rangeHunks`) holds exactly
 * the hunks it names, with only the ranges named for each (`own`). A section whose blob names none
 * holds the hunks its code Facts cite, which are the section's own hunks (at most 6), with all its
 * ranges and how many hunks its Facts cite: its lines are a hunk's own only when that is one.
 */
type HeldHunks = Map<
  string,
  Array<{
    readonly path: string;
    readonly ranges: ReadonlyArray<OwnedRange>;
    readonly own: boolean;
    readonly hunks: number;
  }>
>;

const proofTarget = (id: string, ref: string | null) =>
  ref?.startsWith("event:") ? ref.slice("event:".length) : id;

/**
 * Resolves the local IDs of one manifest batch through its assembled batch: a ledger entry
 * becomes the reference it was projected into, a hunk its path, side and lines, a unit or proof its
 * event. A new-shape batch (`held` given) also resolves what its index does not name: a unit's
 * handle in the manifest to its recording, and a hunk ID to its lines in every section that holds
 * it (a hunk split between sections is all of theirs). A section that names each range's hunk
 * gives exactly the ranges named for it; one that names none gives all its lines when its Facts
 * cite that hunk alone. A hunk that a section naming none holds among several stays unresolved,
 * even where other sections name its ranges: which of that section's lines are its own is not
 * stored, and a link missing them, or reaching another hunk's lines, would mislead. Any other ID of
 * a new-shape batch that has an event ID's form is read as the proof record of that event; one the
 * store does not hold, or an event of another kind, stays unresolved and says which. An ID that
 * resolves to nothing published stays unresolved, with why.
 */
const resolverFor = (
  index: AssembledIndex | undefined,
  entry: ManifestBatch,
  events: ReadonlyArray<RecordEvent>,
  /**
   * A new-shape batch's hunks from its units' sections (`HeldHunks`), filled before any ID is
   * resolved. Absent for a version 1 packet, whose IDs resolve through its assembled batch only.
   */
  held?: HeldHunks,
) => {
  const byLocal = new Map(
    (index?.references ?? []).map((reference) => [reference.id, reference]),
  );
  const detailOf = (
    reference: AssembledIndex["references"][number],
  ): ReferenceDetail => ({
    local: reference.id,
    grade: reference.grade,
    why: reference.why,
    beforeYouDecide: reference.beforeYouDecide,
    locator: reference.locator,
    entries: reference.entries,
    anchors: reference.anchors,
  });
  // A published reference's event, by the base Publish keyed it on (`reference:<local>`).
  const referenceEvents = new Map<string, string>();
  const referenceLocals = new Map<string, string>();
  for (const named of entry.events) {
    const base = named.base ?? named.key;
    if (
      named.kind === "context.referenced@2" &&
      base !== undefined &&
      typeof named.id === "string"
    ) {
      const local = base.slice(
        base.lastIndexOf("reference:") + "reference:".length,
      );
      referenceEvents.set(local, named.id);
      referenceLocals.set(named.id, local);
    }
  }
  // Version 1 keeps the last listed recording. A sections packet takes the newest by ULID.
  const unitEvents = new Map<string, string>();
  for (const event of events)
    if (isUnitEvent(event))
      if (
        held === undefined ||
        (unitEvents.get(event.attribution.unitIds[0]) ?? "") < event.id
      )
        unitEvents.set(event.attribution.unitIds[0], event.id);
  const unitIds = new Map(entry.units.map((unit) => [unit.unit, unit.unitId]));
  const asReference = (
    local: string,
    via: string | undefined,
  ): Pick<CitedId, "resolution" | "unresolved" | "detail"> => {
    const reference = byLocal.get(local);
    if (reference === undefined)
      return {
        resolution: undefined,
        unresolved: "unknown",
        detail: `reference ${local} is not in the assembled batch`,
      };
    const eventId = referenceEvents.get(local);
    if (eventId === undefined)
      return {
        resolution: undefined,
        unresolved: "not-published",
        detail: `reference ${local} (${reference.locator}) stays in the assembled batch; Records holds no event for it`,
      };
    return {
      resolution: {
        kind: "reference",
        eventId,
        detail: detailOf(reference),
        via,
      },
      unresolved: undefined,
      detail: undefined,
    };
  };
  const asUnit = (
    local: string,
  ): Pick<CitedId, "resolution" | "unresolved" | "detail"> => {
    const unitId = unitIds.get(local);
    const eventId = unitId === undefined ? undefined : unitEvents.get(unitId);
    if (unitId === undefined || eventId === undefined)
      return {
        resolution: undefined,
        unresolved: "not-published",
        detail: `unit ${local} is not recorded (it owns nothing, or another batch holds it)`,
      };
    return {
      resolution: { kind: "unit", local, unitId, eventId },
      unresolved: undefined,
      detail: undefined,
    };
  };
  /** What a new-shape batch resolves beyond its index: a unit's handle, then a cited hunk. */
  const ownResolution = (
    id: string,
  ): Pick<CitedId, "resolution" | "unresolved" | "detail"> | undefined => {
    if (held === undefined) return undefined;
    if (unitIds.has(id)) return asUnit(id);
    const holders = held.get(id);
    if (holders === undefined || holders.length === 0) return undefined;
    const several = holders.find((holder) => !holder.own && holder.hunks > 1);
    if (several !== undefined)
      return {
        resolution: undefined,
        unresolved: "not-published",
        detail: `hunk ${id} is in a section of ${several.path} that holds several hunks (its Facts cite ${several.hunks}); the packet keeps the section's lines without saying which are this hunk's`,
      };
    return {
      resolution: {
        kind: "hunk",
        path: holders[0]!.path,
        ranges: holders.flatMap((holder) =>
          holder.ranges.map((range) => ({
            side: range.side,
            startLine: range.kind === "lines" ? range.startLine : undefined,
            endLine: range.kind === "lines" ? range.endLine : undefined,
          })),
        ),
      },
      unresolved: undefined,
      detail: undefined,
    };
  };
  /** A proof record by its event ID; `why` says, from the kind held if any, why one is not. */
  const asProof = (
    eventId: string,
    why: (kind: string | undefined) => string,
  ) =>
    Effect.gen(function* () {
      const event = yield* get(eventId);
      const kind = Option.isSome(event) ? event.value.event.kind : undefined;
      if (kind !== "proof.recorded@1")
        return {
          resolution: undefined,
          unresolved: "not-published" as const,
          detail: why(kind),
        };
      return {
        resolution: { kind: "proof" as const, eventId },
        unresolved: undefined,
        detail: undefined,
      };
    });
  const resolve = (id: string) =>
    Effect.gen(function* () {
      const target = index?.citations[id];
      if (target === undefined) {
        const own = ownResolution(id);
        if (own !== undefined) return own;
        // A new-shape batch's readings cite proof records by their event IDs, which no index names.
        if (held !== undefined && Ulid.safeParse(id).success)
          return yield* asProof(id, (kind) =>
            kind === undefined
              ? `event ${id} is not in this store`
              : `event ${id} is a ${kind}, not a proof record`,
          );
        return {
          resolution: undefined,
          unresolved: "unknown" as const,
          detail:
            index === undefined
              ? "the assembled batch could not be read"
              : undefined,
        };
      }
      switch (target.kind) {
        case "reference":
          return asReference(id, undefined);
        case "ledger-entry": {
          const into = (index?.references ?? []).find((reference) =>
            reference.entries.includes(id),
          );
          if (into === undefined)
            return {
              resolution: undefined,
              unresolved: "not-published" as const,
              detail: `ledger entry ${id} was projected into no reference`,
            };
          return asReference(into.id, id);
        }
        case "hunk": {
          // The unit that owns it holds its lines on each side; a reference anchored on it, else.
          const owned = (index?.units ?? []).flatMap((unit) =>
            unit.ownedRanges.filter((range) => range.hunkId === id),
          );
          const anchored = (index?.references ?? [])
            .flatMap((reference) => reference.anchors)
            .filter((anchor) => anchor.hunk === id);
          const found = owned.length > 0 ? owned : anchored.slice(0, 1);
          if (found.length === 0)
            return {
              resolution: undefined,
              unresolved: "not-published" as const,
              detail: `hunk ${id} is owned by no unit of the batch`,
            };
          return {
            resolution: {
              kind: "hunk" as const,
              path: found[0]!.path,
              ranges: found.map((range) => ({
                side: range.side,
                startLine: range.startLine,
                endLine: range.endLine,
              })),
            },
            unresolved: undefined,
            detail: undefined,
          };
        }
        case "unit":
          return asUnit(target.entry ?? id);
        case "proof": {
          const eventId = proofTarget(id, target.ref);
          return yield* asProof(
            eventId,
            () => `proof record ${eventId} is not in this store`,
          );
        }
        case "change-fact":
        case "obligation":
        case "scope-section":
          if (target.ref === null)
            return {
              resolution: undefined,
              unresolved: "not-published" as const,
              detail: `${target.kind} ${id} names no computation`,
            };
          return {
            resolution: {
              kind: target.kind,
              ref: target.ref,
              entry: target.entry,
            },
            unresolved: undefined,
            detail: undefined,
          };
        default:
          return {
            resolution: undefined,
            unresolved: "unknown" as const,
            detail: `an index entry of kind ${target.kind}`,
          };
      }
    });
  /**
   * A line cite (`lineCiteOf`) resolves its hunk as a bare cite does, then narrows it: the same
   * hunk resolution with exactly the cited lines, on the hunk's new side, or its old side when it
   * has no new-side range, when one held range on that side holds them all. Lines outside every
   * held range, malformed lines, or a hunk that does not resolve leave it unresolved, with why.
   */
  const resolveCite = (id: string) =>
    Effect.gen(function* () {
      const cite = lineCiteOf(id);
      if (cite === undefined) return yield* resolve(id);
      if ("malformed" in cite.lines)
        return {
          resolution: undefined,
          unresolved: "unknown" as const,
          detail: `line cite ${id} is malformed: ${cite.lines.malformed}`,
        };
      const { startLine, endLine } = cite.lines;
      const base = yield* resolve(cite.hunk);
      if (base.resolution === undefined)
        return {
          resolution: undefined,
          unresolved: base.unresolved ?? ("unknown" as const),
          detail: `its hunk ${cite.hunk} does not resolve${base.detail === undefined ? "" : `: ${base.detail}`}`,
        };
      if (base.resolution.kind !== "hunk")
        return {
          resolution: undefined,
          unresolved: "not-published" as const,
          detail: `${cite.hunk} resolves to a ${base.resolution.kind}, not a hunk, so it has no lines to cite`,
        };
      const side = base.resolution.ranges.some((range) => range.side === "new")
        ? "new"
        : "old";
      const held = base.resolution.ranges.filter(
        (range) =>
          range.side === side &&
          range.startLine !== undefined &&
          range.endLine !== undefined,
      );
      if (
        !held.some(
          (range) => range.startLine! <= startLine && endLine <= range.endLine!,
        )
      )
        return {
          resolution: undefined,
          unresolved: "not-published" as const,
          detail: `lines ${startLine}-${endLine} are outside hunk ${cite.hunk}'s lines on its ${side} side (${held.length === 0 ? "it has none" : held.map((range) => `${range.startLine}-${range.endLine}`).join(", ")})`,
        };
      return {
        resolution: {
          ...base.resolution,
          ranges: [{ side, startLine, endLine }],
        },
        unresolved: undefined,
        detail: undefined,
      };
    });
  return {
    resolve: resolveCite,
    referenceDetails: (references: PacketUnit["references"]) =>
      Object.fromEntries(
        references.flatMap(({ id }) => {
          const local = referenceLocals.get(id);
          const reference =
            local === undefined ? undefined : byLocal.get(local);
          return reference === undefined ? [] : [[id, detailOf(reference)]];
        }),
      ),
  };
};

const citationsOf = (
  resolver: ReturnType<typeof resolverFor>,
  stops: ReadonlyArray<readonly [string, unknown]>,
) =>
  Effect.gen(function* () {
    const where = new Map<string, Array<string>>();
    for (const [stop, value] of stops)
      for (const id of deliveryCitationIds(stop, value)) {
        const seen = where.get(id) ?? [];
        if (!seen.includes(stop)) seen.push(stop);
        where.set(id, seen);
      }
    const cited: Array<CitedId> = [];
    for (const [id, inStops] of where)
      cited.push({ id, stops: inStops, ...(yield* resolver.resolve(id)) });
    const resolved = cited.filter((c) => c.resolution !== undefined).length;
    return {
      cited,
      resolved,
      unresolved: cited.length - resolved,
    } satisfies Citations;
  });

const CONTENT_SCHEMAS = {
  facts: FactsContent,
  briefed: BriefedContent,
  explained: ExplainedStored,
  guided: GuidedContent,
} as const;

/** How a packet is read. */
export interface ReadOptions {
  /**
   * The repository whose git objects decide each proof record's currency. Without it every
   * record's currency is unchecked, so checkpoints resting on records read Out of date.
   */
  readonly repository?: string | undefined;
}

const SOURCE_STATUSES: ReadonlyArray<string> = [
  "current",
  "changed",
  "unchecked",
];

/** Every event ID a manifest batch names, its units' included, once each, in manifest order. */
const batchEventIds = (entry: ManifestBatch) => [
  ...new Set(
    [
      ...entry.events,
      ...entry.units.flatMap((unit) => unit.events ?? []),
    ].flatMap((named) => (typeof named.id === "string" ? [named.id] : [])),
  ),
];

type EventRow = Parameters<typeof toStored>[0];

/** Read each named event once, in manifest order even when SQLite returns a page out of order. */
const eventsById = (ids: Iterable<string>, digestsOnly = false) =>
  Effect.gen(function* () {
    const held = new Map<string, RecordEvent>();
    const sql = yield* SqlClient;
    // Unary + keeps SQLite on the ID index. The kind index scans every review's deliveries.
    const kinds = digestsOnly
      ? sql`AND +kind IN ('delivery.recorded@1', 'comment.recorded@3')`
      : sql``;
    for (const page of Arr.chunksOf(ids, 500)) {
      const rows = yield* sql<EventRow & { id: string }>`
        SELECT id, seq, recorded_at, kind, envelope FROM events
        WHERE ${sql.in("id", page)} ${kinds}`;
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const id of page) {
        const row = byId.get(id);
        if (!row) continue;
        const stored = yield* toStored(row);
        if (Option.isSome(stored)) held.set(id, stored.value.event);
      }
    }
    return held;
  });

/** The batch's pinned sources, with a status this build does not know read as unknown. */
const pinsOf = (index: AssembledIndex | undefined): ReadonlyArray<PinView> =>
  (index?.pins ?? []).map((pin) => ({
    source: pin.source,
    provider: pin.provider,
    item: pin.item,
    title: pin.title,
    version: pin.version ?? null,
    readAt: pin.readAt,
    status: (SOURCE_STATUSES.includes(pin.status)
      ? pin.status
      : "unknown") as SourceStatus,
    checkedAt: pin.checkedAt ?? null,
  }));

/** A delivery stop's content, decoded; undefined and disclosed when it is not held or does not decode. */
const contentReader =
  (undecoded: PacketIssues, values?: ReadonlyMap<string, Read>) =>
  <S extends z.ZodType>(
    event: Of<"delivery.recorded@1">,
    schema: S,
    what: string,
    of: Pick<Undecoded, "part" | "batch" | "unit">,
  ) =>
    Effect.gen(function* () {
      const ref = event.refs[0].ref;
      const read = yield* computationValue(
        ref.slice("computation:".length),
        values,
      );
      if (!("value" in read)) {
        undecoded.push({ what, ref, issue: read.missing, ...of });
        return { raw: undefined, decoded: undefined };
      }
      const parsed = safeRead(schema, read.value);
      if (!parsed.success)
        undecoded.push({ what, ref, issue: firstIssue(parsed.error), ...of });
      return {
        raw: read.value,
        decoded: parsed.success ? (parsed.data as z.infer<S>) : undefined,
      };
    });

const digestEventOf = (events: ReadonlyArray<RecordEvent>) =>
  events.find(
    (e): e is Of<"delivery.recorded@1"> =>
      e.kind === "delivery.recorded@1" && e.payload.content === "batch-digest",
  );

const digestOf = (
  entry: ManifestBatch,
  event: Of<"delivery.recorded@1"> | undefined,
  read: ReturnType<typeof contentReader>,
) =>
  event === undefined
    ? Effect.succeed({ raw: undefined, decoded: undefined })
    : read(event, BatchDigestContent, `batch digest of ${entry.batch}`, {
        part: "batch-digest",
        batch: entry.batch,
      });

/** The batch digest and the comments that can contribute removal summaries to the list. */
export interface DigestBatch extends Pick<PacketBatch, "batchId" | "digest"> {
  readonly units: ReadonlyArray<Pick<ReadUnit, "unitId" | "comments">>;
}

/** Read just the digest deliveries and impact comments for the page's frozen manifests. */
export const digests = (
  publications: ReadonlyArray<StandingManifest | undefined>,
) =>
  Effect.gen(function* () {
    const entries = publications.flatMap((p) =>
      (p?.manifest?.batches ?? []).map((entry) => ({
        entry,
        ids: batchEventIds(entry),
        withFindings: p?.packet.kind === "packet.published@2",
      })),
    );
    const ids = new Set(entries.flatMap((batch) => batch.ids));
    const held = yield* eventsById(ids, true);
    const batches = entries.map(({ entry, ids, withFindings }) => {
      const events = ids.flatMap((id) => held.get(id) ?? []);
      return {
        entry,
        event: digestEventOf(events),
        comments: withFindings
          ? events.filter(
              (e): e is Of<"comment.recorded@3"> =>
                e.kind === "comment.recorded@3",
            )
          : [],
      };
    });
    const values = yield* computationValues(
      batches.flatMap(({ event }) =>
        event ? [event.refs[0].ref.slice("computation:".length)] : [],
      ),
    );
    const read = contentReader([], values);
    const byEntry = new Map<ManifestBatch, DigestBatch>();
    for (const { entry, event, comments } of batches) {
      byEntry.set(entry, {
        batchId: entry.batchId,
        digest: (yield* digestOf(entry, event, read)).decoded,
        units: entry.units.map(({ unitId }) => ({
          unitId,
          comments: comments.filter((comment) =>
            comment.attribution.unitIds.includes(unitId),
          ),
        })),
      });
    }
    return publications.map(
      (p) =>
        p?.manifest && {
          batches: p.manifest.batches.map((entry) => byEntry.get(entry)!),
        },
    );
  });

const appendById = <T>(index: Map<string, T[]>, id: string, value: T) => {
  const held = index.get(id);
  if (held) held.push(value);
  else index.set(id, [value]);
};

/** Both packet versions read delivery stops and references from the batch's frozen events. */
const readBatch = (
  entry: ManifestBatch,
  undecoded: PacketIssues,
  hunks?: HeldHunks,
) =>
  Effect.gen(function* () {
    const events = [...(yield* eventsById(batchEventIds(entry))).values()];
    const assembled =
      entry.assembled ??
      events.find((e) => e.kind === "context.referenced@2")?.refs?.[0]?.ref;
    // A sections packet with no references may omit the assembled batch entirely.
    const index =
      hunks && assembled === undefined
        ? NO_INDEX
        : yield* withDisposeCitations(
            yield* assembledIndex(
              assembled,
              undecoded,
              `assembled batch of ${entry.batch}`,
              entry.batch,
              {
                sectionsIndex: hunks !== undefined,
              },
            ),
            entry,
            undecoded,
          );
    const resolver = resolverFor(index, entry, events, hunks);
    const contentOf = contentReader(undecoded);
    const digest = yield* digestOf(entry, digestEventOf(events), contentOf);
    const byUnit = new Map<string, RecordEvent[]>();
    for (const event of events)
      for (const id of event.attribution?.unitIds ?? [])
        appendById(byUnit, id, event);
    const readUnit = (unit: ManifestUnit) =>
      Effect.gen(function* () {
        const mine = byUnit.get(unit.unitId) ?? [];
        const references = mine.filter(
          (e) => e.kind === "context.referenced@2",
        );
        const content: Record<string, unknown> = {};
        const stops: Array<readonly [string, unknown]> = [];
        for (const event of mine) {
          if (
            event.kind !== "delivery.recorded@1" ||
            event.payload.content === "batch-digest"
          )
            continue;
          const stop = event.payload.content;
          const read = yield* contentOf(
            event,
            CONTENT_SCHEMAS[stop],
            `${stop} of ${unit.unit}`,
            {
              part: stop,
              batch: entry.batch,
              unit: unit.unit,
            },
          );
          if (read.decoded !== undefined) content[stop] = read.decoded;
          stops.push([stop, read.raw]);
        }
        const held = index?.units.find((held) => held.id === unit.unit);
        return {
          mine,
          held,
          stops,
          references,
          content: content as UnitContent,
          referenceDetails: resolver.referenceDetails(references),
          untested: held?.assessment?.validation.requirements.map(
            (requirement) => requirement.untested || undefined,
          ),
        };
      });
    // Resolve the digest only once the caller has filled the batch's section hunks.
    const summary = Effect.gen(function* () {
      return {
        local: entry.batch,
        batchId: entry.batchId,
        recorded: events.find((e) => e.kind === "batch.recorded@1"),
        digest: digest.decoded,
        digestCitations: yield* citationsOf(
          resolver,
          digest.raw === undefined ? [] : [["batch-digest", digest.raw]],
        ),
        assembled,
      };
    });
    return {
      pins: pinsOf(index),
      resolver,
      readUnit,
      summary,
      events,
      index,
      assembled,
      digest,
    };
  });

const newest = <E extends RecordEvent>(events: ReadonlyArray<E>) =>
  events.reduce<E | undefined>(
    (latest, event) => (!latest || event.id > latest.id ? event : latest),
    undefined,
  );

const packetMetrics = (
  packet: Publication,
  batches: ReadonlyArray<PacketBatch | ReadBatch>,
  undecoded: ReadonlyArray<ReadUndecoded>,
  check: ReturnType<typeof checkerFor>,
) => {
  const cited = batches.flatMap((batch) => [
    batch.digestCitations,
    ...batch.units.map((unit) => unit.citations),
  ]);
  return {
    "neuve.packet.id": packet.id,
    "neuve.packet.batches": batches.length,
    "neuve.packet.units": batches.reduce(
      (n, batch) => n + batch.units.length,
      0,
    ),
    "neuve.packet.citations.resolved": cited.reduce(
      (n, c) => n + c.resolved,
      0,
    ),
    "neuve.packet.citations.unresolved": cited.reduce(
      (n, c) => n + c.unresolved,
      0,
    ),
    "neuve.packet.undecoded": undecoded.length,
    "neuve.packet.currency_checked": check !== undefined,
  };
};

const packetManifest = (packet: Publication, undecoded: PacketIssues) =>
  Effect.gen(function* () {
    const { hash, manifest, issue } = yield* manifestOf(packet);
    if (issue !== undefined)
      undecoded.push({
        what: "manifest",
        ref: packet.refs[0].ref,
        issue,
        part: "manifest",
      });
    return { hash, manifest };
  });

const publication = (packetId: string | undefined, requested?: string) =>
  Effect.gen(function* () {
    if (packetId === undefined) return undefined;
    const stored = yield* get(packetId);
    if (Option.isNone(stored)) return undefined;
    const packet = stored.value.event;
    if (
      packet.kind === "packet.published@1" ||
      packet.kind === "packet.published@2"
    )
      return { packet, requestedPacket: requested ?? packetId };
    return undefined;
  });

const standingPublication = (cycleId: string) =>
  Effect.flatMap(standingPacketId(cycleId), publication);

/** The original reader opens the first v1 publication. A chain names its newest publication. */
const runPublication = (runId: string, version: "v1" | "both") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const kinds =
      version === "v1"
        ? sql`kind = 'packet.published@1'`
        : sql`kind IN ('packet.published@1', 'packet.published@2')`;
    const [own] = yield* sql<EventRow & { id: string }>`
      SELECT id, seq, recorded_at, kind, envelope FROM events
      WHERE ${kinds} AND json_extract(envelope, '$.attribution.runId') = ${runId}
      ORDER BY id ${version === "v1" ? sql`ASC` : sql`DESC`} LIMIT 1`;
    if (!own) return undefined;
    const stored = yield* toStored(own);
    if (Option.isNone(stored)) return undefined;
    const packet = stored.value.event;
    if (
      packet.kind !== "packet.published@1" &&
      packet.kind !== "packet.published@2"
    )
      return undefined;
    const standing = yield* standingPacketId(packet.attribution.cycleId);
    return standing === undefined || standing === own.id
      ? { packet, requestedPacket: own.id }
      : yield* publication(standing, own.id);
  });

/** Reads one published packet, resolving what it cites. */
const readPacketV1 = (
  packet: Of<"packet.published@1">,
  requestedPacket: string,
  options: ReadOptions,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const undecoded: Array<Undecoded> = [];
    const { hash, manifest } = yield* packetManifest(packet, undecoded);
    const batches: Array<PacketBatch> = [];
    // Currency is decided at this read, against the packet's head.
    const check = checkerFor(
      options.repository,
      packet.attribution.range.headOid,
    );
    const states = {
      proven: 0,
      thin: 0,
      conflicting: 0,
      "out-of-date": 0,
      missing: 0,
    };
    for (const entry of manifest?.batches ?? []) {
      const { pins, resolver, readUnit, summary } = yield* readBatch(
        entry,
        undecoded,
      );
      const units: Array<PacketUnit> = [];
      for (const unit of entry.units) {
        const {
          mine,
          held,
          stops,
          content,
          references,
          referenceDetails,
          untested,
        } = yield* readUnit(unit);
        const recorded = mine.find(
          (e): e is Of<"unit.recorded@2"> => e.kind === "unit.recorded@2",
        );
        const assessment = mine.find(
          (e): e is Of<"assessment.recorded@3"> =>
            e.kind === "assessment.recorded@3",
        );
        const sections = sectionsOf(held);
        const { checkpoints, proofCurrency } = yield* unitCheckpoints({
          assessment,
          recorded,
          pins,
          untested,
          check,
        });
        for (const checkpoint of checkpoints) states[checkpoint.proof] += 1;
        units.push({
          local: unit.unit,
          unitId: unit.unitId,
          recorded,
          assessment,
          checkpoints,
          proofCurrency,
          content,
          ...(sections === undefined ? {} : { sections }),
          references,
          referenceDetails,
          comments: mine.filter(
            (e): e is Of<"comment.recorded@2" | "comment.carried@1"> =>
              e.kind === "comment.recorded@2" || e.kind === "comment.carried@1",
          ),
          disposition: mine.find(
            (e): e is Of<"disposition.recorded@2" | "disposition.carried@1"> =>
              e.kind === "disposition.recorded@2" ||
              e.kind === "disposition.carried@1",
          ),
          judgement: yield* judge(unit.unitId),
          citations: yield* citationsOf(resolver, stops),
        });
      }
      batches.push({
        ...(yield* summary),
        units,
      });
    }
    const gapRows =
      yield* sql<EventRow>`SELECT seq, recorded_at, kind, envelope FROM events
      WHERE kind = 'gap.disclosed@1' AND json_extract(envelope, '$.attribution.runId') = ${packet.attribution.runId}
      ORDER BY seq`;
    const gaps: Array<Of<"gap.disclosed@1">> = [];
    for (const gap of gapRows) {
      const held = yield* toStored(gap);
      if (Option.isSome(held) && held.value.event.kind === "gap.disclosed@1")
        gaps.push(held.value.event);
    }
    yield* Effect.annotateCurrentSpan({
      ...packetMetrics(packet, batches, undecoded, check),
      "neuve.packet.checkpoints.proven": states.proven,
      "neuve.packet.checkpoints.thin": states.thin,
      "neuve.packet.checkpoints.conflicting": states.conflicting,
      "neuve.packet.checkpoints.out_of_date": states["out-of-date"],
      "neuve.packet.checkpoints.missing": states.missing,
    });
    return {
      eventId: packet.id,
      supersedes: packet.causation?.supersedes ?? null,
      requestedPacket,
      manifest: hash,
      complete: packet.payload.complete,
      counts: packet.payload.counts,
      ...publishedConditions(packet, manifest, batches, undecoded),
      batches,
      gaps,
      undecoded,
    } satisfies StandingPacket;
  });

const readLegacy = (
  selection: ReturnType<typeof publication>,
  options: ReadOptions,
) =>
  Effect.gen(function* () {
    const selected = yield* selection;
    if (selected?.packet.kind !== "packet.published@1") return undefined;
    return yield* readPacketV1(
      selected.packet,
      selected.requestedPacket,
      options,
    );
  });

/**
 * One immutable `packet.published@1`, including its own decoding gaps, even after a later packet
 * supersedes it. Undefined for a `packet.published@2`, which `readExact` reads: this shape cannot
 * hold one, and a half-read packet is never returned.
 */
export const exactPacket = (packetId: string, options: ReadOptions = {}) =>
  readLegacy(publication(packetId), options).pipe(
    Effect.withSpan("records.packets.exact", {
      attributes: { "neuve.packet.id": packetId },
    }),
  );

/**
 * A cycle's standing packet: what the desk opens for the cycle. Undefined when it has none, and
 * when its packet of record is a `packet.published@2`, which `readStanding` reads: the cycle then
 * shows no review here rather than a half-read one, or an older packet it superseded.
 */
export const standingPacket = (cycleId: string, options: ReadOptions = {}) =>
  readLegacy(standingPublication(cycleId), options).pipe(
    Effect.withSpan("records.packets.standing", {
      attributes: { "neuve.cycle.id": cycleId },
    }),
  );

/**
 * A run's packet as its cycle stands: the cycle's packet of record, whichever run or run key
 * published it, so `review show` reads one set of units, never two. Undefined when the run
 * published no `packet.published@1`, and when the cycle's packet of record is a
 * `packet.published@2`, which `readRun` reads.
 */
export const runPacket = (runId: string, options: ReadOptions = {}) =>
  readLegacy(runPublication(runId, "v1"), options).pipe(
    Effect.withSpan("records.packets.run", {
      attributes: { "neuve.run.id": runId },
    }),
  );

/** What the read model of both shapes may disclose: version 1's parts and the new shape's. */
export type ReadUndecodedPart =
  | UndecodedPart
  /** A `unit.recorded@3`'s sections blob: the unit is listed with no lines. */
  | "unit-sections"
  /** An `assessment.recorded@4`'s judgements, or one entry of them: the unit keeps its lane. */
  | "judgements"
  /** A gap the manifest names that Records does not hold. */
  | "gap";

export interface ReadUndecoded extends Omit<Undecoded, "part"> {
  readonly part: ReadUndecodedPart;
  /** The section's key, when it is one section's judgement. */
  readonly section?: string | undefined;
}

/**
 * A `unit.recorded@3` with its owned ranges resolved from its sections blob into today's
 * `OwnedRange` form, beside its title, so readers of a unit's lines read either version alike.
 * Empty when the blob could not be read, which `undecoded` then says.
 */
export type ResolvedUnitV3 = Omit<Of<"unit.recorded@3">, "payload"> & {
  readonly payload: Of<"unit.recorded@3">["payload"] & {
    readonly ownedRanges: ReadonlyArray<OwnedRange>;
  };
};

type BlobSection = UnitSectionsRead["sections"][number];

/**
 * One section of a new-shape unit: its identity, title, owned ranges and own content from the
 * unit's blob, joined by key with its entry in the assessment's judgements (axes, review, lane
 * trail, why it was undecided, lineage, and, when stored, what produced it, the code rules it rests
 * on, the pattern it shares and whether it is context of its file's unit). The judgement's keys are
 * absent when no entry joined, which `undecoded` then says.
 */
export type ReadSection = {
  readonly key: string;
  readonly title: string;
  /**
   * Its identity parts (unknown parts kept); `side` names the side `where` is on, when the blob
   * gives one this build knows, and is absent otherwise.
   */
  readonly parts: Omit<BlobSection["parts"], "side"> & {
    readonly path: string;
    readonly kind: string;
    readonly name: string | null;
    readonly side?: SectionSide;
  };
  readonly where: BlobSection["where"];
  readonly renamedFrom: string | null;
  readonly ownedRanges: ReadonlyArray<OwnedRange>;
  /**
   * The hunk ID of each of `ownedRanges`, in its order; absent when the blob names none, or names
   * them in a form this build does not read, which `undecoded` then says.
   */
  readonly rangeHunks?: ReadonlyArray<string>;
  /**
   * Its own Facts, Briefed and Explained, in the assembled unit's section shape; absent when the
   * blob holds none for it, or holds one that does not decode, which `undecoded` then says.
   */
  readonly content?: SectionContent;
} & Partial<
  Pick<
    AssessedSection,
    | "facts"
    | "assess"
    | "review"
    | "lane"
    | "undecided"
    | "excluded"
    | "lineage"
    | "from"
    | "impact"
    | "verdict"
    | "restsOn"
    | "floorInputs"
    | "origin"
    | "rules"
    | "family"
    | "context"
  >
>;

export interface ReadUnit extends Omit<
  PacketUnit,
  "recorded" | "assessment" | "checkpoints" | "comments" | "sections"
> {
  readonly recorded: Of<"unit.recorded@2"> | ResolvedUnitV3 | undefined;
  readonly assessment:
    Of<"assessment.recorded@3"> | Of<"assessment.recorded@4"> | undefined;
  /** From each section's requirements for a version 4 assessment; as `PacketUnit` otherwise. */
  readonly checkpoints: ReadonlyArray<Checkpoint | SectionCheckpoint>;
  /** In the blob's order; empty for a version 2 unit or a blob that could not be read. */
  readonly sections: ReadonlyArray<ReadSection>;
  readonly comments: ReadonlyArray<
    Of<"comment.recorded@2" | "comment.recorded@3" | "comment.carried@1">
  >;
  /** How it relates to earlier units, when the manifest names a `lineage.recorded@1` for it. */
  readonly lineage: Of<"lineage.recorded@1"> | undefined;
  /**
   * The decisions registered people made on an earlier unit this one is unchanged from, carried
   * onto it (`disposition.carried@1` by the person's actor), oldest first. `disposition` is the
   * review's own and never one of these.
   */
  readonly carriedDecisions: ReadonlyArray<Of<"disposition.carried@1">>;
}

export interface ReadBatch extends Omit<PacketBatch, "units"> {
  readonly units: ReadonlyArray<ReadUnit>;
  /** The batch's key in its chain, when the manifest gives one. */
  readonly key: string | undefined;
  /** The run and publication that published it, when the manifest says. */
  readonly publishedBy:
    { readonly runId: string; readonly ordinal: number } | undefined;
  /** The gaps frozen with the batch, as its manifest entry names them. */
  readonly gaps: ReadonlyArray<Of<"gap.disclosed@1">>;
}

/** A `packet.published@1` as `standingPacket` reads it, marked with its kind. */
export interface ReadPacketV1 extends StandingPacket {
  readonly kind: "packet.published@1";
}

/** One condition in Records order. Candidates are available for inspection, never a judgment. */
export interface PublishedCondition {
  readonly conditionId: string;
  readonly text: string;
  readonly proofIds: ReadonlyArray<string>;
  readonly units: ReadonlyArray<{
    readonly batchId: string;
    readonly unitId: string;
    readonly required: boolean;
    readonly status: "met" | "not-met" | "no-evidence";
    readonly proofIds: ReadonlyArray<string>;
    readonly proofState: CheckpointState | null;
    readonly proofNote?: string;
    readonly inspections?: ReadonlyArray<ProofInspection>;
    readonly rejections: ReadonlyArray<RejectedClaim>;
  }>;
  readonly gaps: ReadonlyArray<{
    readonly reason:
      | "past-the-limit"
      | "shown-on-no-unit"
      | "no-frame-row"
      | "pending"
      | "unavailable"
      | ConditionGap["reason"];
    readonly eventIds: ReadonlyArray<string>;
    readonly unitIds: ReadonlyArray<string>;
  }>;
}

export interface PublishedConditions {
  readonly cycleId: string;
  readonly inferred: boolean;
  readonly omitted: number;
  readonly unmatched?: PacketConditions["unmatched"];
  readonly rows: ReadonlyArray<PublishedCondition>;
}

/** Read one cumulative manifest. A replay has no earlier packet's judgments to add again. */
const publishedConditions = (
  packet: Publication,
  manifest: PacketManifest | undefined,
  batches: ReadonlyArray<ReadBatch | PacketBatch>,
  undecoded: ReadonlyArray<ReadUndecoded>,
): Pick<StandingPacket, "conditions"> => {
  if (!manifest?.conditions) return {};
  const snapshot = manifest.conditions;
  const absent = undecoded.some(({ part }) => part === "guided")
    ? "unavailable"
    : packet.payload.complete
      ? "shown-on-no-unit"
      : "pending";
  const rows = snapshot.rows.map(
    ({ conditionId, text, proofIds, skipped }) => ({
      conditionId,
      text,
      proofIds,
      skipped,
      units: new Map<string, PublishedCondition["units"][number]>(),
      gaps: new Map<
        ConditionGap["reason"],
        { unitIds: Set<string>; eventIds: Set<string> }
      >(),
    }),
  );
  const byId = new Map(rows.map((row) => [row.conditionId, row]));
  const gapsByBatch = new Map(
    manifest.batches.map(({ batchId, gaps }) => [batchId, gaps]),
  );
  for (const batch of batches) {
    for (const unit of batch.units) {
      for (const row of unit.content.guided?.rows ?? []) {
        const { conditionId, status } = row;
        if (
          !conditionId ||
          (status !== "met" && status !== "not-met" && status !== "no-evidence")
        )
          continue;
        byId.get(conditionId)?.units.set(unit.unitId, {
          batchId: batch.batchId,
          unitId: unit.unitId,
          status,
          required: row.required !== false,
          proofState: row.proofState ?? null,
          ...(row.proofNote === undefined ? {} : { proofNote: row.proofNote }),
          ...(row.inspections === undefined
            ? {}
            : { inspections: row.inspections }),
          proofIds: row.proofIds ?? [],
          rejections: row.rejections ?? [],
        });
      }
    }
    if (!("gaps" in batch)) continue;
    const named = new Map(batch.gaps.map((gap) => [gap.id, gap]));
    for (const { id, condition } of gapsByBatch.get(batch.batchId) ?? []) {
      const event = named.get(id);
      if (!condition || event?.payload.kind !== "review-gap") continue;
      const row = byId.get(condition.conditionId);
      if (!row) continue;
      const group = row.gaps.get(condition.reason) ?? {
        unitIds: new Set<string>(),
        eventIds: new Set<string>(),
      };
      group.eventIds.add(id);
      for (const unit of event.attribution.unitIds ?? [])
        group.unitIds.add(unit);
      row.gaps.set(condition.reason, group);
    }
  }
  return {
    conditions: {
      cycleId: packet.attribution.cycleId,
      inferred: snapshot.inferred,
      omitted: snapshot.omitted,
      ...(snapshot.unmatched === undefined
        ? {}
        : { unmatched: snapshot.unmatched }),
      rows: rows.map(({ skipped, gaps, units, ...row }) => ({
        ...row,
        units: [...units.values()],
        gaps: [
          ...(units.size === 0
            ? [
                {
                  reason: skipped ?? absent,
                  unitIds: [],
                  eventIds: [],
                } as const,
              ]
            : []),
          ...[...gaps].map(([reason, group]) => ({
            reason,
            unitIds: [...group.unitIds],
            eventIds: [...group.eventIds],
          })),
        ],
      })),
    },
  };
};

/** A `packet.published@2`: one publication of a review's chain, read whole. */
export interface ReadPacketV2 extends Omit<
  StandingPacket,
  "counts" | "batches" | "undecoded"
> {
  readonly kind: "packet.published@2";
  readonly ordinal: number;
  readonly counts: Of<"packet.published@2">["payload"]["counts"];
  readonly added: Of<"packet.published@2">["payload"]["added"];
  /** The manifest's place in the chain, when it gives one. */
  readonly sequence: PacketManifest["sequence"];
  /** Earlier units no unit of this review holds a section of, by Records ID. */
  readonly unmatched: ReadonlyArray<string>;
  readonly batches: ReadonlyArray<ReadBatch>;
  /** Every gap the manifest names, its own and its batches', each once. */
  readonly gaps: ReadonlyArray<Of<"gap.disclosed@1">>;
  readonly undecoded: ReadonlyArray<ReadUndecoded>;
}

export type ReadPacket = ReadPacketV1 | ReadPacketV2;

/**
 * An `assessment.recorded@4`'s judgement entries by section key, each decoded on its own, and the
 * keys of entries that did not decode, which are disclosed here and nowhere else.
 */
const judgementsOf = (
  assessment: Of<"assessment.recorded@4">,
  undecoded: Array<ReadUndecoded>,
  of: { readonly batch?: string; readonly unit: string },
  values?: ReadonlyMap<string, Read>,
) =>
  Effect.gen(function* () {
    const ref = assessment.refs[0].ref;
    const what = `judgements of ${of.unit}`;
    const read = yield* computationValue(
      ref.slice("computation:".length),
      values,
    );
    if (!("value" in read)) {
      undecoded.push({
        what,
        ref,
        issue: read.missing,
        part: "judgements",
        ...of,
      });
      return undefined;
    }
    const body = safeRead(JudgementsEnvelope, unwrapOutput(read.value));
    if (!body.success) {
      undecoded.push({
        what,
        ref,
        issue: firstIssue(body.error),
        part: "judgements",
        ...of,
      });
      return undefined;
    }
    const entries = new Map<string, AssessedSection>();
    const failed = new Set<string>();
    for (const [position, raw] of body.data.sections.entries()) {
      const entry = safeRead(AssessedSection, raw);
      const key =
        raw !== null &&
        typeof raw === "object" &&
        typeof (raw as { key?: unknown }).key === "string"
          ? (raw as { key: string }).key
          : undefined;
      if (!entry.success) {
        undecoded.push({
          what: `judgement ${position + 1} of ${of.unit}`,
          ref,
          issue: firstIssue(entry.error),
          part: "judgements",
          ...of,
          section: key,
        });
        if (key !== undefined) failed.add(key);
        continue;
      }
      // A repeated key is a body that disagrees with itself: the first entry stands, and it is said.
      if (entries.has(entry.data.key)) {
        undecoded.push({
          what: `judgement ${position + 1} of ${of.unit}`,
          ref,
          issue:
            "repeats the key of an earlier judgement of the unit, so it is left out",
          part: "judgements",
          ...of,
          section: entry.data.key,
        });
        continue;
      }
      entries.set(entry.data.key, entry.data);
    }
    return { entries, failed };
  });

/**
 * The readable judgement entries of each unit's newest assessment, through the unit's projection
 * row. Unlike a packet read, entries are not joined to the unit's sections blob; a stray entry
 * (`ReviewStats` counts them) would still count here.
 */
export const latestJudgements = (unitIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const byUnit = new Map<string, ReadonlyArray<AssessedSection>>();
    const assessments = new Map<string, Of<"assessment.recorded@4">>();
    for (const page of Arr.chunksOf(unitIds, 500)) {
      const rows = yield* sql<
        EventRow & { unitId: string }
      >`SELECT u.unit_id, e.seq, e.recorded_at, e.kind, e.envelope
        FROM projection_units u JOIN events e ON e.id = u.assessment_event_id
        WHERE ${sql.in("u.unit_id", page)} AND e.kind = 'assessment.recorded@4'`;
      for (const row of rows) {
        const stored = yield* toStored(row);
        if (Option.isNone(stored)) continue;
        const assessment = stored.value.event;
        if (assessment.kind !== "assessment.recorded@4") continue;
        assessments.set(row.unitId, assessment);
      }
    }
    if (!assessments.size) return byUnit;
    const values = yield* computationValues(
      [...assessments.values()].map((a) =>
        a.refs[0].ref.slice("computation:".length),
      ),
    );
    for (const [unit, assessment] of assessments) {
      const judged = yield* judgementsOf(assessment, [], { unit }, values);
      if (judged !== undefined && judged.entries.size > 0)
        byUnit.set(unit, [...judged.entries.values()]);
    }
    return byUnit;
  });

/** These are references in saved events. A listing of available proof is never a citation. */
const proofInEvent = (event: RecordEvent): ReadonlyArray<string> => {
  const links = (items: ReadonlyArray<{ ref: string }>) =>
    items.flatMap(({ ref }) =>
      ref.startsWith("event:") ? [ref.slice(6)] : [],
    );
  switch (event.kind) {
    case "comment.recorded@2":
    case "comment.recorded@3":
    case "comment.carried@1":
      return links(event.payload.finding?.evidence ?? []);
    case "disposition.recorded@2":
    case "disposition.carried@1":
      return event.payload.proof;
    case "assessment.recorded@3": {
      const { complexity, movement, easeOfValidation } = event.payload;
      return [
        ...[...complexity.factors, ...movement].flatMap((f) => links(f.cites)),
        ...easeOfValidation.requirements.flatMap((r) => [
          ...links(r.cites),
          ...r.proof,
        ]),
      ];
    }
    default:
      return [];
  }
};

const unavailable = (ref: string) =>
  Effect.as(
    Effect.logWarning(
      `Proof cleanup paused. Could not read published review content ${ref}. Restore access or use a compatible version and retry cleanup.`,
    ).pipe(Effect.provideService(Logger.LogToStderr, true)),
    { _tag: "Unavailable" as const },
  );

type TemporaryProof = {
  eventId: string;
  artefactHash: string;
  restoredAfterSeq: number;
};

/** Match the reader's plain IDs against actual proof records, including decisions carried from an earlier review. */
const citedProofs = (
  published: ReadonlyMap<string, number>,
  legacy: ReadonlyArray<{ entry: ManifestBatch; seq: number }>,
  temporary: ReadonlyMap<string, TemporaryProof>,
) =>
  Effect.gen(function* () {
    const cited = new Map<string, string>();
    const cite = (
      seq: number,
      ids: ReadonlyArray<string>,
      index?: AssembledIndex,
    ) => {
      for (const id of ids) {
        const target = index?.citations[id];
        const eventId =
          target?.kind === "proof" ? proofTarget(id, target.ref) : id;
        const proof = temporary.get(eventId);
        if (proof && proof.restoredAfterSeq < seq)
          cited.set(eventId, proof.artefactHash);
      }
    };
    // Version 1 keeps section content and local proof IDs in the assembled batch.
    for (const { entry, seq } of legacy) {
      const issues: Undecoded[] = [];
      const { events, assembled, index, digest, readUnit } = yield* readBatch(
        entry,
        issues,
      );
      if (
        events.length !== batchEventIds(entry).length ||
        (assembled !== undefined && !index) ||
        issues.some((issue) => issue.part === "dispose") ||
        (digestEventOf(events) && digest.raw === undefined)
      )
        return yield* unavailable(entry.batchId);
      for (const event of events) cite(seq, proofInEvent(event));
      cite(seq, deliveryCitationIds("batch-digest", digest.raw), index);
      for (const unit of entry.units) {
        const { stops, held } = yield* readUnit(unit);
        for (const [stop, value] of stops) {
          if (value === undefined) return yield* unavailable(unit.unitId);
          cite(seq, deliveryCitationIds(stop, value, true), index);
        }
        for (const section of sectionsOf(held) ?? [])
          if (section.content)
            cite(seq, sectionCitationIds(section.content), index);
      }
    }
    for (const page of Arr.chunksOf(published.keys(), 500)) {
      const held = yield* eventsById(page);
      if (held.size !== page.length)
        return yield* unavailable(
          `for event ${page.find((id) => !held.has(id))}`,
        );
      const events = [...held.values()];
      const values = yield* computationValues(
        events.flatMap((e) =>
          e.kind === "delivery.recorded@1" || e.kind === "assessment.recorded@4"
            ? [e.refs[0].ref.slice("computation:".length)]
            : [],
        ),
      );
      const units = yield* readEach(
        events.flatMap((e) =>
          e.kind === "unit.recorded@3"
            ? [e.refs[0].ref.slice("blob:".length)]
            : [],
        ),
        (hash) => blobJson(hash, "unit sections"),
      );
      for (const event of events) {
        const seq = published.get(event.id)!;
        if (event.kind === "delivery.recorded@1") {
          const ref = event.refs[0].ref;
          const read = values.get(ref.slice("computation:".length));
          if (!read || "missing" in read) return yield* unavailable(ref);
          cite(
            seq,
            deliveryCitationIds(event.payload.content, read.value, true),
          );
        } else if (event.kind === "assessment.recorded@4") {
          const issues: ReadUndecoded[] = [];
          const body = yield* judgementsOf(
            event,
            issues,
            { unit: event.id },
            values,
          );
          if (!body || issues.length)
            return yield* unavailable(event.refs[0].ref);
          for (const entry of body.entries.values())
            cite(seq, assessmentCitationIds(entry));
        } else if (event.kind === "unit.recorded@3") {
          const ref = event.refs[0].ref;
          const read = units.get(ref.slice("blob:".length));
          if (!read || "missing" in read) return yield* unavailable(ref);
          const body = safeRead(UnitSectionsRead, read.value);
          if (!body.success) return yield* unavailable(ref);
          for (const section of body.data.sections) {
            if (section.content === undefined) continue;
            const content = safeRead(SectionContent, section.content);
            if (!content.success) return yield* unavailable(ref);
            cite(seq, sectionCitationIds(content.data));
          }
        } else cite(seq, proofInEvent(event));
      }
    }
    return { _tag: "Checked" as const, cited };
  });

/**
 * Both publishers and cleanup read accepted packets. A preview only needs to check proof old
 * enough to expire. Only cleanup may advance the position across all pending publications.
 */
const publishedProof = ({
  packetId,
  previewBefore,
}: {
  readonly packetId?: string;
  readonly previewBefore?: string | undefined;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const manifests = yield* sql<{
      seq: number;
      kind: Publication["kind"];
      hash: string;
      added: number | null;
    }>`SELECT seq, kind, substr(json_extract(envelope, '$.refs[0].ref'), length('blob:') + 1) AS hash,
       json_extract(envelope, '$.payload.added.batches') AS added
    FROM events WHERE ${sql.unsafe(UNCHECKED_PACKETS)} ${packetId ? sql`AND id = ${packetId}` : sql``} ORDER BY seq`;
    const checked = {
      _tag: "Checked" as const,
      through: manifests.at(-1)?.seq,
      cited: new Map<string, string>(),
    };
    if (!manifests.length) return checked;
    // CROSS JOIN starts with proof records so publication never scans every raw capture.
    const temporary =
      yield* sql<TemporaryProof>`SELECT p.event_id, p.artefact_hash, b.restored_after_seq
    FROM projection_proofs p
    CROSS JOIN blobs b ON b.hash = p.artefact_hash WHERE b.retention = 'raw-capture' AND b.pruned_at IS NULL
      ${previewBefore ? sql`AND b.captured_at < ${previewBefore}` : sql``}`;
    if (!temporary.length) return checked;
    const published = new Map<string, number>();
    const legacy: Array<{ entry: ManifestBatch; seq: number }> = [];
    for (const page of Arr.chunksOf(manifests, 64)) {
      const reads = yield* readEach(
        page.map((p) => p.hash),
        (hash) => blobJson(hash, "the manifest"),
      );
      for (const packet of page) {
        const { hash, added } = packet;
        const { manifest } = decodeManifest(hash, reads.get(hash)!);
        if (!manifest) return yield* unavailable(hash);
        // A cumulative packet appends the staged and new batches after those already published.
        const batches = manifest.batches;
        for (const entry of batches.slice(
          added == null ? 0 : batches.length - added,
        )) {
          if (packet.kind === "packet.published@1")
            legacy.push({ entry, seq: packet.seq });
          else
            for (const id of batchEventIds(entry))
              published.set(id, packet.seq);
        }
      }
    }
    const result = yield* citedProofs(
      published,
      legacy,
      new Map(temporary.map((row) => [row.eventId, row])),
    ).pipe(Effect.provide(computations));
    if (result._tag === "Unavailable") return result;
    return { ...checked, cited: result.cited };
  });

export const pendingProof = (previewBefore?: string) =>
  publishedProof({ previewBefore });

/** Staging a batch or writing its manifest alone never promotes proof. */
export const retainProof = (packetId: string) =>
  Effect.gen(function* () {
    const checked = yield* publishedProof({ packetId });
    if (checked._tag === "Unavailable") return 0;
    const saved = yield* promoteCited([...checked.cited.keys()]);
    return saved.filter((p) => p.result === "promoted").length;
  });

/** Either run gap leaves absence unknown, even when some records were listed. */
export const proofListingIssue = (kind: string | undefined) =>
  kind === "proof-listing-failed"
    ? "failed"
    : kind === "proof-listing-truncated"
      ? "truncated"
      : undefined;

export type ProofListingIssue = ReturnType<typeof proofListingIssue>;

/** Frozen batches keep the listing of the run that published them. */
export const proofListingsByRun = (
  gaps: ReadonlyArray<Of<"gap.disclosed@1">>,
) =>
  new Map(
    gaps.flatMap((gap) => {
      const issue = proofListingIssue(gap.payload.kind);
      return issue ? [[gap.attribution.runId, issue] as const] : [];
    }),
  );

/** Reads a `packet.published@2`: its manifest's batches, each unit whole, and the gaps it names. */
const readPacketV2 = (
  packet: Of<"packet.published@2">,
  requestedPacket: string,
  options: ReadOptions,
) =>
  Effect.gen(function* () {
    const sqlV2 = yield* SqlClient;
    const undecoded: Array<ReadUndecoded> = [];
    const { hash, manifest } = yield* packetManifest(packet, undecoded);
    const check = checkerFor(
      options.repository,
      packet.attribution.range.headOid,
    );
    // Gaps are those the manifest names, each read by its ID; one Records does not hold is said.
    const gapEvents = new Map<string, Of<"gap.disclosed@1">>();
    const gapsNamed = (
      named: ReadonlyArray<{ readonly id: string }>,
      where: string,
      batch?: string,
    ) =>
      Effect.gen(function* () {
        const found: Array<Of<"gap.disclosed@1">> = [];
        const ids = new Set(
          named.map(({ id }) => id).filter((id) => !gapEvents.has(id)),
        );
        const held = yield* eventsById(ids);
        for (const { id } of named) {
          const gap = gapEvents.get(id) ?? held.get(id);
          if (gap?.kind !== "gap.disclosed@1") {
            undecoded.push({
              what: `gap ${id} named by ${where}`,
              ref: `event:${id}`,
              issue: "Records holds no gap with this ID",
              part: "gap",
              ...(batch === undefined ? {} : { batch }),
            });
            continue;
          }
          gapEvents.set(id, gap);
          found.push(gap);
        }
        return found;
      });
    const listings = proofListingsByRun(
      yield* gapsNamed(manifest?.gaps ?? [], "the manifest"),
    );
    const conditionByProof = new Map(
      manifest?.conditions?.rows.flatMap(({ conditionId, proofIds }) =>
        proofIds.map((id) => [id, conditionId] as const),
      ),
    );
    const batches: Array<ReadBatch> = [];
    const placing: Array<{
      readonly units: Array<ReadUnit>;
      readonly at: number;
      readonly listingTruncated: boolean;
      readonly conditionByProof?: ReadonlyMap<string, string>;
      readonly sections: ReadonlyArray<PlacedSection>;
      readonly ownedPaths: ReadonlyArray<string>;
      readonly pins: ReadonlyArray<PinView>;
    }> = [];
    for (const entry of manifest?.batches ?? []) {
      const hunks: HeldHunks = new Map();
      const { pins, resolver, readUnit, summary } = yield* readBatch(
        entry,
        undecoded,
        hunks,
      );
      const unitStops: Array<ReadonlyArray<readonly [string, unknown]>> = [];
      const units: Array<ReadUnit> = [];
      for (const unit of entry.units) {
        const of = { batch: entry.batch, unit: unit.unit };
        const { mine, stops, content, references, referenceDetails, untested } =
          yield* readUnit(unit);
        // The unit's recording: version 3, whose lines are in its sections blob, or version 2.
        // Newest by ULID when the manifest names more than one, as the projection takes it.
        const primary = mine.filter(
          (event) => event.attribution?.unitIds?.[0] === unit.unitId,
        );
        const recording = newest(primary.filter(isUnitEvent));
        let recorded: ReadUnit["recorded"];
        let ownedRanges: ReadonlyArray<OwnedRange> = [];
        let blobSections: ReadonlyArray<BlobSection> = [];
        let blobRef = "";
        if (recording?.kind === "unit.recorded@3") {
          blobRef = recording.refs[0].ref;
          const ranges = yield* unitRanges(recording);
          if (ranges._tag === "Ranges") {
            ownedRanges = ranges.ranges;
            blobSections = ranges.sections ?? [];
            // The blob reads, but disagrees with the payload or with itself: every range is kept.
            for (const issue of ranges.issues ?? [])
              undecoded.push({
                what: `sections of ${unit.unit}`,
                ref: recording.refs[0].ref,
                issue,
                part: "unit-sections",
                ...of,
              });
          } else
            undecoded.push({
              what: `sections of ${unit.unit}`,
              ref: ranges.ref,
              issue: ranges.issue,
              part: "unit-sections",
              ...of,
            });
          recorded = {
            ...recording,
            payload: { ...recording.payload, ownedRanges },
          };
        } else if (recording !== undefined) {
          recorded = recording;
          ownedRanges = recording.payload.ownedRanges;
        }
        const assessment = newest(
          primary.filter(
            (e) =>
              e.kind === "assessment.recorded@4" ||
              e.kind === "assessment.recorded@3",
          ),
        );
        const v4 =
          assessment?.kind === "assessment.recorded@4" ? assessment : undefined;
        const judged =
          v4 === undefined ? undefined : yield* judgementsOf(v4, undecoded, of);
        const judgements = judged?.entries;
        const sections = blobSections.map((section): ReadSection => {
          const { key: _key, ...judged } = judgements?.get(section.key) ?? {
            key: section.key,
          };
          // A malformed optional part is disclosed without losing any lines or other parts.
          const readPart = <T>(
            name: string,
            schema: z.ZodType<T>,
            value: unknown,
          ) => {
            if (value === undefined) return undefined;
            const parsed = safeRead(schema, value);
            if (parsed.success) return parsed.data;
            undecoded.push({
              what: `${name} of section ${section.key} of ${unit.unit}`,
              ref: blobRef,
              issue: firstIssue(parsed.error),
              part: "unit-sections",
              ...of,
              section: section.key,
            });
            return undefined;
          };
          const { side: rawSide, ...parts } = section.parts;
          const side = readPart("side", SectionSide, rawSide);
          const rangeHunks =
            section.rangeHunks === undefined
              ? undefined
              : readPart(
                  "range hunks",
                  z.array(z.string()).length(section.ownedRanges.length),
                  section.rangeHunks,
                );
          const content = readPart("content", SectionContent, section.content);
          return {
            ...judged,
            key: section.key,
            title: section.title,
            parts: {
              ...parts,
              ...(side === undefined ? {} : { side }),
            },
            where: section.where,
            renamedFrom: section.renamedFrom,
            ...(content === undefined ? {} : { content }),
            ...(rangeHunks === undefined ? {} : { rangeHunks }),
            ownedRanges: section.ownedRanges.map(ownedRangeOf),
          };
        });
        for (const section of sections) {
          const { content, rangeHunks, ownedRanges } = section;
          stops.push(...sectionStops(content));
          // Without a hunk ID per range, only the section's Facts identify its hunks.
          let named: ReadonlyMap<string, ReadonlyArray<OwnedRange>>;
          if (rangeHunks) {
            const grouped = new Map<string, OwnedRange[]>();
            for (const [index, range] of ownedRanges.entries())
              appendById(grouped, rangeHunks[index]!, range);
            named = grouped;
          } else {
            named = new Map(
              (content?.facts.cites ?? []).map((id) => [id, ownedRanges]),
            );
          }
          for (const [id, ranges] of named)
            appendById(hunks, id, {
              path: section.parts.path,
              ranges,
              own: rangeHunks !== undefined,
              hunks: named.size,
            });
        }
        // A duplicate key is disclosed by unitRanges. Only the first section
        // with that key owns the judgement's anchors.
        if (v4 !== undefined) {
          const byKey = new Map<string, BlobSection>();
          for (const section of blobSections)
            if (!byKey.has(section.key)) byKey.set(section.key, section);
          const joined: PlacedSection[] = [];
          for (const judgement of judgements?.values() ?? []) {
            const section = byKey.get(judgement.key);
            if (section)
              joined.push({
                entry: judgement,
                ownedRanges: section.ownedRanges,
                ...(entry.checkpointScope === "batch"
                  ? {
                      checkpointBatch: entry.batchId,
                      conditions: manifest?.conditions?.rows,
                    }
                  : {}),
              });
          }
          if (judged) {
            // An entry that did not decode was already disclosed.
            const unjudged = blobSections.filter(
              ({ key }) => !judged.entries.has(key) && !judged.failed.has(key),
            ).length;
            const stray = judged.entries.size - joined.length;
            if (unjudged || stray)
              undecoded.push({
                what: `judgements of ${unit.unit}`,
                ref: v4.refs[0].ref,
                issue:
                  blobSections.length === 0
                    ? `none of its ${judged.entries.size} judgements can be joined to a section, since the unit's sections could not be read, so they give no checkpoints`
                    : `${unjudged} of its ${blobSections.length} sections have no judgement, and ${stray} judgements name no section of the unit`,
                part: "judgements",
                ...of,
              });
          }
          // A packet can contain both an earlier spanning assessment and independent batches.
          placing.push({
            units,
            at: units.length,
            ...(entry.checkpointScope === "batch" ? { conditionByProof } : {}),
            listingTruncated:
              entry.publishedBy !== undefined &&
              listings.get(entry.publishedBy.runId) === "truncated",
            pins,
            sections: joined,
            ownedPaths: ownedRanges.map((range) => range.path),
          });
        }
        const { checkpoints, proofCurrency } =
          v4 !== undefined
            ? { checkpoints: [], proofCurrency: {} }
            : yield* unitCheckpoints({
                assessment:
                  assessment?.kind === "assessment.recorded@4"
                    ? undefined
                    : assessment,
                recorded:
                  recorded?.kind === "unit.recorded@2" ? recorded : undefined,
                pins,
                untested,
                check,
              });
        // The review's own disposition, and apart from it the decisions registered people made on
        // an earlier unit this one is unchanged from, carried onto it: told apart by the actor's
        // kind in `projection_actors`, since Publish records the review's own as an agent.
        const decisions = primary.filter(
          (e) =>
            e.kind === "disposition.recorded@2" ||
            e.kind === "disposition.carried@1",
        );
        const people = new Set<string>();
        for (const page of Arr.chunksOf(
          new Set(decisions.map((e) => e.actor)),
          500,
        )) {
          const rows = yield* sqlV2<{ actorId: string }>`
            SELECT actor_id FROM projection_actors
            WHERE actor_kind = 'human' AND ${sqlV2.in("actor_id", page)}`;
          for (const { actorId } of rows) people.add(actorId);
        }
        units.push({
          local: unit.unit,
          unitId: unit.unitId,
          recorded,
          assessment,
          checkpoints,
          proofCurrency,
          content,
          sections,
          references,
          referenceDetails,
          comments: mine.filter(
            (
              e,
            ): e is Of<
              "comment.recorded@2" | "comment.recorded@3" | "comment.carried@1"
            > =>
              e.kind === "comment.recorded@2" ||
              e.kind === "comment.recorded@3" ||
              e.kind === "comment.carried@1",
          ),
          disposition: decisions.find((e) => !people.has(e.actor)),
          carriedDecisions: decisions
            .filter(
              (e): e is Of<"disposition.carried@1"> =>
                e.kind === "disposition.carried@1" && people.has(e.actor),
            )
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
          lineage: newest(
            primary.filter((e) => e.kind === "lineage.recorded@1"),
          ),
          judgement: yield* judge(unit.unitId),
          // Resolved below, once every unit's sections are read.
          citations: { cited: [], resolved: 0, unresolved: 0 },
        });
        unitStops.push(stops);
      }
      for (const [place, stops] of unitStops.entries())
        units[place] = {
          ...units[place]!,
          citations: yield* citationsOf(resolver, stops),
        };
      batches.push({
        ...(yield* summary),
        units,
        key: entry.key,
        publishedBy:
          entry.publishedBy === undefined
            ? undefined
            : {
                runId: entry.publishedBy.runId,
                ordinal: entry.publishedBy.ordinal,
              },
        gaps: yield* gapsNamed(
          entry.gaps ?? [],
          `batch ${entry.batch}`,
          entry.batch,
        ),
      });
    }
    // Once over the whole packet, written back to each unit by its batch and place.
    const placed = yield* sectionCheckpoints({
      units: placing,
      check,
      attached: new Map(
        manifest?.conditions?.rows.flatMap(({ conditionId, attachedPaths }) =>
          attachedPaths === undefined
            ? []
            : [[conditionId, attachedPaths] as const],
        ),
      ),
    });
    placing.forEach(({ units, at }, index) => {
      units[at] = { ...units[at]!, ...placed[index]! };
    });
    yield* Effect.annotateCurrentSpan({
      ...packetMetrics(packet, batches, undecoded, check),
      "neuve.packet.kind": packet.kind,
      "neuve.packet.ordinal": packet.payload.ordinal,
    });
    return {
      kind: "packet.published@2",
      eventId: packet.id,
      supersedes: packet.causation?.supersedes ?? null,
      requestedPacket,
      manifest: hash,
      complete: packet.payload.complete,
      ordinal: packet.payload.ordinal,
      counts: packet.payload.counts,
      added: packet.payload.added,
      sequence: manifest?.sequence,
      ...publishedConditions(packet, manifest, batches, undecoded),
      unmatched: manifest?.unmatched ?? [],
      batches,
      gaps: [...gapEvents.values()],
      undecoded,
    } satisfies ReadPacketV2;
  });

/** Reads a packet of either shape; undefined when the ID names no packet. */
const readAny = (
  selection: ReturnType<typeof publication>,
  options: ReadOptions,
) =>
  Effect.gen(function* () {
    const selected = yield* selection;
    if (!selected) return undefined;
    const { packet, requestedPacket } = selected;
    if (packet.kind === "packet.published@2")
      return (yield* readPacketV2(
        packet,
        requestedPacket,
        options,
      )) as ReadPacket;
    return {
      kind: "packet.published@1",
      ...(yield* readPacketV1(packet, requestedPacket, options)),
    } satisfies ReadPacketV1 as ReadPacket;
  });

/** One immutable packet of either shape, even after a later packet supersedes it. */
export const readExact = (packetId: string, options: ReadOptions = {}) =>
  readAny(publication(packetId), options).pipe(
    Effect.withSpan("records.packets.read-exact", {
      attributes: { "neuve.packet.id": packetId },
    }),
  );

/** A cycle's packet of record, of either shape. Undefined when the cycle has none. */
export const readStanding = (cycleId: string, options: ReadOptions = {}) =>
  readAny(standingPublication(cycleId), options).pipe(
    Effect.withSpan("records.packets.read-standing", {
      attributes: { "neuve.cycle.id": cycleId },
    }),
  );

/**
 * A run's packet as its cycle stands, of either shape: the cycle's packet of record, with
 * `requestedPacket` naming the run's own, which is the newest packet the run published (a run
 * publishes a chain of them). Undefined when the run published none.
 */
export const readRun = (runId: string, options: ReadOptions = {}) =>
  readAny(runPublication(runId, "both"), options).pipe(
    Effect.withSpan("records.packets.read-run", {
      attributes: { "neuve.run.id": runId },
    }),
  );
