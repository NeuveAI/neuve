import { safeRead } from "@neuve/records-schema";
import { join } from "node:path";
import { Clock, Context, Data, Effect, Layer, Option } from "effect";
import { FileSystem } from "effect/FileSystem";
import type { PlatformError } from "effect/PlatformError";
import { SqlClient } from "effect/sql/SqlClient";
import { BlobRow, type BlobRetention } from "@neuve/records-schema";
import { ByteStorage, localFileSystem } from "./byte-storage.ts";
import { sha256Hex } from "./canonical.ts";
import { CorruptRecord } from "./errors.ts";
import type { StoreLocation } from "./location.ts";
import { assertCompatible, type StoreError } from "./store.ts";
import { CAPTURE_SCAN_ACTOR, captureMarkState } from "./capture-marks.ts";
import { rawCaptureFilter } from "./raw-capture-parts.ts";

export { blobPath } from "./byte-storage.ts";

/**
 * Blobs up to this size keep their bytes in the database row; larger ones go to byte storage,
 * which is the local file system today. SQLite's guidance is that small blobs read faster
 * from the database than from separate files, so inline blobs stay inline whatever byte storage
 * holds the larger ones.
 */
export const INLINE_MAX_BYTES = 131_072;

export const CAPTURE_MANIFEST_BYTES = 16 * 1024 * 1024;
export const DUMP_MEDIA_TYPE = "application/vnd.neuve.session-dump+json";
export const RAW_CAPTURE_MEDIA_TYPE = "application/vnd.neuve.raw-capture+json";

/** One entry in a blob prefix folder; `hash` is set when its name is a blob file's name. */
export interface BlobFolderEntry {
  readonly path: string;
  readonly hash: string | undefined;
}

/**
 * Every entry inside the `blobs/sha256/<two hex>/` folders. Anything else under `blobs/sha256/`,
 * such as a `.DS_Store` file or a folder with another name, is not a blob folder and is skipped.
 * Inside a folder, dot-prefixed names are temporaries of puts in progress or interrupted, and have
 * no `hash`.
 */
export const blobFolderEntries = (location: StoreLocation) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem;
    const root = join(location.blobs, "sha256");
    const entries: Array<BlobFolderEntry> = [];
    if (!(yield* fs.exists(root))) return entries;
    for (const prefix of yield* fs.readDirectory(root)) {
      if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
      const folder = join(root, prefix);
      if ((yield* fs.stat(folder)).type !== "Directory") continue;
      for (const name of yield* fs.readDirectory(folder))
        entries.push({
          path: join(folder, name),
          hash:
            !name.startsWith(".") && /^[0-9a-f]{62}$/.test(name)
              ? `${prefix}${name}`
              : undefined,
        });
    }
    return entries as ReadonlyArray<BlobFolderEntry>;
  });

/** No blob row exists for the hash. */
export class BlobMissing extends Data.TaggedError("BlobMissing")<{
  readonly hash: string;
}> {}

/** A blob's stored bytes are absent or no longer hash to its name. */
export class BlobCorrupt extends Data.TaggedError("BlobCorrupt")<{
  readonly hash: string;
  readonly message: string;
}> {}

/**
 * Removing a pruned blob's bytes failed; its tombstone is committed and the next prune retries.
 * `cause` is byte storage's own error.
 */
export class BlobRemoveFailed extends Data.TaggedError("BlobRemoveFailed")<{
  readonly hash: string;
  readonly cause: unknown;
}> {}

/** Listing the blob folders failed while looking for files beside tombstones. */
export class BlobScanFailed extends Data.TaggedError("BlobScanFailed")<{
  readonly cause: PlatformError;
}> {}

/** Storing a blob's bytes failed; no row was recorded. `cause` is byte storage's own error. */
export class BlobWriteFailed extends Data.TaggedError("BlobWriteFailed")<{
  readonly hash: string;
  readonly cause: unknown;
}> {}

export class BlobPruned extends Data.TaggedError("BlobPruned")<{
  readonly hash: string;
  readonly prunedAt?: string;
}> {
  override get message() {
    return this.prunedAt === undefined
      ? "raw capture was pruned"
      : `raw capture pruned on ${this.prunedAt}`;
  }
}

/** Cleanup expires the filing even when another capture or proof still needs the manifest bytes. */
export const captureExpired = (sql: SqlClient) =>
  sql`(captured_at < coalesce((SELECT strftime('%Y-%m-%dT%H:%M:%fZ', value / 1000.0, 'unixepoch')
    FROM records_meta WHERE key='raw_capture_pruned_before_ms'), ''))`;

/** Restored data can act as a source only after its own new filing. */
export const captureSource = (hash: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{
      capturedAt: string;
      prunedAt: string | null;
      expired: number;
    }>`SELECT captured_at,pruned_at,${captureExpired(sql)} AS expired FROM blobs
      WHERE hash=${hash} AND (restored_after_seq = 0 OR EXISTS (
        SELECT 1 FROM events WHERE seq > blobs.restored_after_seq AND kind='capture.filed@1'
          AND json_extract(envelope,'$.payload.rawCapture')=blobs.hash
      ))`;
    if (!row) return yield* new BlobPruned({ hash });
    if (row.prunedAt !== null)
      return yield* new BlobPruned({ hash, prunedAt: row.prunedAt });
    if (row.expired) return yield* new BlobPruned({ hash });
    return row.capturedAt;
  });

export interface PutRequest {
  /** A capture part may be stored again only for a live source, using that source's age. */
  readonly restore?: "never" | { readonly rawCapture: string };
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  /** The producer sets the class; durable wins when the same bytes arrive as both. */
  readonly retention: BlobRetention;
}

export interface PutResult {
  /** `restored`: the bytes had been pruned and are kept again, as a new capture. */
  readonly status: "stored" | "existing" | "restored";
  readonly blob: BlobRow;
}

/** A raw capture whose bytes one prune removed; its row stays as the tombstone. */
export interface PrunedBlob {
  readonly hash: string;
  readonly size: number;
  readonly mediaType: string;
  readonly placement: "inline" | "file";
  readonly capturedAt: string;
}

/**
 * What promoting a blob to durable found: `promoted` from raw capture, already `durable`,
 * `pruned` (the bytes are gone, so nothing can keep them), or `missing` (no row for the hash).
 * Promoting again answers `durable`, so a replayed promotion changes nothing.
 */
export type PromoteResult = "promoted" | "durable" | "pruned" | "missing";

/** A blob read back: its verified bytes, or the tombstone of a pruned raw capture. */
export type BlobRead =
  | {
      readonly _tag: "Present";
      readonly blob: BlobRow;
      readonly bytes: Uint8Array;
    }
  | { readonly _tag: "Pruned"; readonly blob: BlobRow };

/**
 * The content-addressed blob store. It owns the rows: hash, size, media type, placement,
 * retention and tombstones. A file blob's bytes go through the byte-storage port
 * (`byte-storage.ts`); inline blobs keep theirs in the row. The store computes every hash itself and
 * re-hashes bytes on every read.
 *
 * Ordering keeps a committed live row from ever lacking its bytes. A new blob's bytes are stored
 * before its row commits. A standalone put stores new bytes before taking the write lock; a
 * computation success encloses the put in its binding transaction. Byte storage loses bytes only when the pruner
 * deletes a tombstoned hash's bytes, under the write lock, and a hash with no row has no tombstone;
 * or when an eviction's removal deletes a hash marked in `blob_removals` that still has no row, also
 * under the write lock. A put of a hash marked for removal therefore stores its bytes under the lock
 * too, and its new row cancels the mark (the `blob_removals_cancel` trigger).
 * Restoring pruned bytes stores them under the write lock, in the transaction that clears the
 * tombstone, so a prune of the same hash cannot interleave. A crash before the commit leaves only
 * bytes no row names (or a temporary of the local file system), or bytes beside a tombstone, which
 * the next prune removes.
 */
export class BlobStore extends Context.Service<
  BlobStore,
  {
    readonly put: (
      request: PutRequest,
    ) => Effect.Effect<PutResult, StoreError | BlobWriteFailed | BlobPruned>;
    readonly get: (
      hash: string,
    ) => Effect.Effect<BlobRead, StoreError | BlobMissing | BlobCorrupt>;
    /** Bounded metadata/content reads; every returned blob still has its bytes re-hashed. */
    readonly getMany: (
      hashes: ReadonlyArray<string>,
    ) => Effect.Effect<
      ReadonlyMap<string, BlobRead>,
      StoreError | BlobMissing | BlobCorrupt
    >;
    readonly inspect: (
      hash: string,
    ) => Effect.Effect<Option.Option<BlobRow>, StoreError>;
    /**
     * Keeps a raw capture permanently, as Publish does for the proof artefacts a published
     * packet cites. Idempotent; it never touches the bytes.
     */
    readonly promote: (
      hash: string,
    ) => Effect.Effect<PromoteResult, StoreError>;
    /**
     * Prunes up to `limit` raw captures captured before `cutoff`, oldest first. Their
     * tombstones commit first, clearing inline bytes; then, in a second transaction, each file is
     * removed while its row still reads pruned. A crash between the two leaves files beside
     * tombstones, which `removeLeftovers` finishes. Durable blobs are never selected, and the schema
     * refuses a tombstone on one.
     */
    readonly prune: (options: {
      readonly cutoff: string;
      readonly limit: number;
    }) => Effect.Effect<
      ReadonlyArray<PrunedBlob>,
      StoreError | BlobRemoveFailed
    >;
    /**
     * Hashes of files still on disk beside a tombstone: an interrupted prune's remainder. This scan
     * reads the local file system's layout, because the byte-storage port has no listing; with a
     * hosted byte storage it finds nothing locally.
     */
    readonly leftovers: Effect.Effect<
      ReadonlyArray<string>,
      StoreError | BlobScanFailed
    >;
    /** Removes the bytes of `hashes` whose rows still read pruned; returns how many it removed. */
    readonly removeLeftovers: (
      hashes: ReadonlyArray<string>,
    ) => Effect.Effect<number, StoreError | BlobRemoveFailed>;
    /**
     * Finishes the removals an eviction recorded in `blob_removals` (all of them, or only `hashes`):
     * under the write lock, a hash that still has no row loses its bytes, and then its mark. A hash
     * whose row came back keeps its bytes. Returns how many objects it removed. A failure leaves the
     * mark, and the next eviction tries again.
     */
    readonly removeEvicted: (
      hashes?: ReadonlyArray<string>,
    ) => Effect.Effect<number, StoreError | BlobRemoveFailed>;
  }
>()("@neuve/records-core/BlobStore") {}

const COLUMNS =
  "hash, size, media_type, retention, placement, captured_at, pruned_at";

type StoredBlob = BlobRow & { readonly content: Uint8Array | null };

/** A single input to get, selected by the batch instead of its first point read. */
const SelectedBlob = Context.Reference<
  { sql: SqlClient; hash: string; row: StoredBlob | undefined } | undefined
>("@neuve/records-core/SelectedBlob", { defaultValue: () => undefined });

/** Read independent blobs in bounded sets, so a caller can handle each missing or corrupt blob separately. */
export const readEach = <A, E, R>(
  hashes: ReadonlyArray<string>,
  read: (hash: string) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const found = new Map<string, A>();
    const unique = [...new Set(hashes)];
    for (let offset = 0; offset < unique.length; offset += 500) {
      const page = unique.slice(offset, offset + 500);
      const rows = yield* sql<StoredBlob>`SELECT
      hash, size, media_type, retention, placement, captured_at, pruned_at, content
      FROM blobs WHERE ${sql.in("hash", page)}`;
      const byHash = new Map(rows.map((row) => [row.hash, row]));
      for (const hash of page)
        found.set(
          hash,
          yield* Effect.provideService(read(hash), SelectedBlob, {
            sql,
            hash,
            row: byHash.get(hash),
          }),
        );
    }
    return found;
  });

const decodeRow = (row: unknown) => {
  const parsed = safeRead(BlobRow, row);
  return parsed.success
    ? Effect.succeed(parsed.data)
    : Effect.fail(
        new CorruptRecord({ message: `blob row: ${parsed.error.message}` }),
      );
};

/** Candidate legacy source with no filing or seal. Its manifest still needs checking. */
export const legacyDump = (
  sql: SqlClient,
) => sql`b.media_type=${DUMP_MEDIA_TYPE}
    AND b.hash NOT IN (SELECT hash FROM (
      SELECT json_extract(envelope,'$.payload.rawCapture') AS hash FROM events WHERE kind='capture.filed@1' AND json_valid(envelope)
      UNION ALL SELECT json_extract(envelope,'$.payload.record') FROM events WHERE kind='capture.sealed@1' AND json_valid(envelope)
    ) WHERE hash IS NOT NULL)`;

/** Older captures can lack some or all of their file links. Preview includes the live
 * parts without writing. Cleanup projects them once, without changing any blob's age. */
export const captureInventoryParts = (
  cutoff: string,
  read: (
    hash: string,
  ) => Effect.Effect<
    BlobRead,
    StoreError | BlobMissing | BlobCorrupt,
    SqlClient
  >,
  mode: "preview" | "prune",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    // No bytes at risk means no inventory read and no checked position to advance.
    const { due } = rawCaptureFilter(sql, cutoff, []);
    if (!(yield* sql`SELECT 1 FROM blobs WHERE ${due} LIMIT 1`).length)
      return [];
    const retained = new Set<string>();
    const project = (
      source: string,
      record: string,
      seq: number,
      markId: string | null,
    ) =>
      Effect.gen(function* () {
        const current = Effect.gen(function* () {
          if (markId === null) return true;
          const { mark, conflicted } = yield* captureMarkState(source);
          return (
            !conflicted &&
            mark?.id === markId &&
            mark.payload.outcome === "clean"
          );
        });
        const held = yield* read(record).pipe(
          Effect.catchTag(["BlobMissing", "BlobCorrupt"], () =>
            Effect.gen(function* () {
              if (!(yield* current)) return;
              return yield* new CorruptRecord({
                message: `Cannot check capture inventory ${record}. Restore access to the stored bytes before pruning.`,
              });
            }),
          ),
        );
        if (held?._tag !== "Present") return;
        const body = new TextDecoder().decode(held.bytes);
        // Before the first filing only the manifest must be original. A file may already
        // have been stored again for another capture when the manifest was written.
        const live =
          seq === 0
            ? sql`b.restored_after_seq=0 AND p.captured_at<=b.captured_at`
            : sql`b.restored_after_seq<${seq} AND p.restored_after_seq<${seq} AND d.restored_after_seq<${seq}`;
        const parts = sql<{ partHash: string }>`WITH dump AS (
          SELECT text AS manifest FROM (SELECT ${body} AS text) WHERE json_valid(text)
        ), inventory AS (
          SELECT json_extract(f.value,'$.sha256') AS hash, json_extract(f.value,'$.size') AS size
          FROM dump, json_each(manifest,'$.files') f WHERE f.type='object'
            AND json_extract(manifest,'$.version')=1
            AND (${held.blob.mediaType} = ${RAW_CAPTURE_MEDIA_TYPE} OR
              (json_extract(manifest,'$.format')='neuve.session-dump' AND json_extract(manifest,'$.redaction')='restricted'))
            AND ${markId === null ? sql`json_type(manifest,'$.scan') IS NULL` : sql`json_extract(manifest,'$.scan.rawCapture')=${source}`}
          UNION ALL SELECT ${record}, ${held.blob.size}
        )
        SELECT DISTINCT b.hash AS capture_hash, p.hash AS part_hash FROM inventory i
          JOIN blobs p ON p.hash=i.hash AND p.size=i.size
          JOIN blobs b ON b.hash=${source} AND b.pruned_at IS NULL AND b.captured_at>=${cutoff}
          JOIN blobs d ON d.hash=${record} AND d.pruned_at IS NULL
        WHERE p.pruned_at IS NULL AND p.hash<>b.hash
          AND ${live}
          AND NOT EXISTS (SELECT 1 FROM raw_capture_parts WHERE capture_hash=b.hash AND part_hash=p.hash)`;
        const missing = yield* parts;
        if (!missing.length) return;
        if (mode === "preview") {
          if (yield* current)
            for (const part of missing) retained.add(part.partHash);
        } else {
          // Recheck the seal and live rows under the writer after reading the manifest.
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* assertCompatible;
              if (yield* current)
                yield* sql`INSERT OR IGNORE INTO raw_capture_parts (capture_hash,part_hash) ${parts}`;
            }),
          );
        }
      });
    // Read unfiled dumps first. If a repair files one before we reach it, the
    // following event range must include the filing that excluded it here.
    let cursor = 0;
    for (;;) {
      const rows = yield* sql<{
        cursor: number;
        hash: string;
      }>`SELECT rowid AS cursor,hash FROM blobs b
          WHERE rowid>${cursor} AND pruned_at IS NULL AND captured_at>=${cutoff} AND restored_after_seq=0 AND size<=${CAPTURE_MANIFEST_BYTES}
            AND NOT EXISTS (SELECT 1 FROM raw_capture_parts WHERE capture_hash=b.hash)
            AND ${legacyDump(sql)} ORDER BY rowid LIMIT 128`;
      for (const row of rows) {
        cursor = row.cursor;
        yield* project(row.hash, row.hash, 0, null);
      }
      if (rows.length < 128) break;
    }
    const [range] = yield* sql<{ checked: number; through: number }>`SELECT
      coalesce((SELECT value FROM records_meta WHERE key='capture_parts_checked_through'),0) AS checked,
      coalesce(max(seq),0) AS through FROM events WHERE kind IN ('capture.filed@1','capture.marked@1')`;
    const { checked, through } = range!;
    let after = checked;
    while (after < through) {
      const rows = yield* sql<{
        seq: number;
        markId: string | null;
        source: string;
        record: string;
      }>`SELECT m.seq,
        CASE WHEN m.kind='capture.marked@1' THEN m.id END AS mark_id, b.hash AS source, d.hash AS record FROM events m
        JOIN blobs b ON b.hash=json_extract(m.envelope,'$.payload.rawCapture')
        JOIN blobs d ON d.hash=CASE WHEN m.kind='capture.filed@1' THEN b.hash ELSE json_extract(m.envelope,'$.payload.record') END
        WHERE m.kind IN ('capture.filed@1','capture.marked@1') AND json_valid(m.envelope) AND m.seq>${after} AND m.seq<=${through}
          AND m.actor_id=${CAPTURE_SCAN_ACTOR} AND (m.kind='capture.filed@1' OR json_extract(m.envelope,'$.payload.outcome')='clean')
          AND b.pruned_at IS NULL AND b.captured_at>=${cutoff} AND b.restored_after_seq<m.seq
          AND d.media_type IN (${RAW_CAPTURE_MEDIA_TYPE},${DUMP_MEDIA_TYPE})
          AND d.pruned_at IS NULL AND d.restored_after_seq<m.seq AND d.size<=${CAPTURE_MANIFEST_BYTES}
        ORDER BY m.seq LIMIT 128`;
      for (const row of rows) {
        after = row.seq;
        yield* project(row.source, row.record, row.seq, row.markId);
      }
      if (rows.length < 128) break;
    }
    if (mode === "prune" && checked < through) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* assertCompatible;
          yield* sql`INSERT INTO records_meta (key,value) VALUES ('capture_parts_checked_through',${through})
          ON CONFLICT(key) DO UPDATE SET value=max(value,excluded.value)`;
        }),
      );
    }
    return [...retained];
  });

/**
 * The blob store over whatever byte storage the context provides. The leftover scan still reads the
 * local folders under `location` (see `leftovers`).
 */
export const layerOnStorage = (location: StoreLocation) =>
  Layer.effect(
    BlobStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const fs = yield* FileSystem;
      const storage = yield* ByteStorage;

      const inspect = (hash: string) =>
        Effect.gen(function* () {
          const [row] = yield* sql.unsafe(
            `SELECT ${COLUMNS} FROM blobs WHERE hash = ?`,
            [hash],
          );
          if (row === undefined) return Option.none<BlobRow>();
          return Option.some(yield* decodeRow(row));
        });

      const storeBytes = (request: PutRequest, hash: string) =>
        storage
          .put({ hash, bytes: request.bytes, mediaType: request.mediaType })
          .pipe(
            Effect.mapError(
              (failure) => new BlobWriteFailed({ hash, cause: failure.cause }),
            ),
          );

      /** Whether an eviction marked the hash for removal and its removal has not finished. */
      const removalPending = (hash: string) =>
        Effect.map(
          sql<{
            hash: string;
          }>`SELECT hash FROM blob_removals WHERE hash = ${hash}`,
          (rows) => rows.length > 0,
        );

      const put = (request: PutRequest) =>
        Effect.gen(function* () {
          const hash = sha256Hex(request.bytes);
          const size = request.bytes.byteLength;
          const placement = size <= INLINE_MAX_BYTES ? "inline" : "file";
          const source =
            typeof request.restore === "object"
              ? request.restore.rawCapture
              : undefined;
          const now = new Date(yield* Clock.currentTimeMillis).toISOString();
          const content = placement === "inline" ? request.bytes : null;
          // Store new bytes ahead of this put's transaction. A caller may already hold a transaction.
          // Not when an eviction's removal of the hash is pending: that removal could delete them
          // before this row commits, so they are stored under the lock instead.
          // A store not yet migrated has no such table; the transaction's version gate says so.
          // A capture can expire before commit. Its part must never land without a row.
          const storedAhead =
            source === undefined &&
            placement === "file" &&
            Option.isNone(yield* inspect(hash)) &&
            !(yield* removalPending(hash).pipe(
              Effect.catchTag("SqlError", () => Effect.succeed(true)),
            ));
          if (storedAhead) yield* storeBytes(request, hash);
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* assertCompatible;
              let at = now;
              if (source !== undefined) {
                if (source === hash || request.retention !== "raw-capture")
                  return yield* new CorruptRecord({
                    message: "invalid capture part source",
                  });
                at = yield* captureSource(source);
              }
              const held = yield* inspect(hash);
              if (
                request.restore === "never" &&
                Option.isSome(held) &&
                held.value.prunedAt !== null
              )
                return yield* Effect.fail(
                  new BlobPruned({ hash, prunedAt: held.value.prunedAt }),
                );
              // A live row's bytes are already stored. A pruned row needs them stored again under
              // this lock; so does a missing row whose bytes were not stored ahead (a row that was
              // there at the first look and is gone now, which the schema's guards never allow).
              const needsBytes =
                placement === "file" &&
                (Option.isNone(held) || held.value.prunedAt !== null);
              if (
                needsBytes &&
                !(
                  storedAhead &&
                  Option.isNone(held) &&
                  !(yield* removalPending(hash))
                )
              )
                yield* storeBytes(request, hash);
              if (Option.isNone(held)) {
                const blob = yield* decodeRow({
                  hash,
                  size,
                  mediaType: request.mediaType,
                  retention: request.retention,
                  placement,
                  capturedAt: at,
                  prunedAt: null,
                });
                yield* sql`INSERT INTO blobs ${sql.insert({
                  hash,
                  size,
                  media_type: request.mediaType,
                  retention: request.retention,
                  placement,
                  captured_at: at,
                  pruned_at: null,
                  content,
                })}`;
                return {
                  status: "stored",
                  blob,
                } satisfies PutResult;
              }
              const upgrade =
                request.retention === "durable" &&
                held.value.retention !== "durable";
              if (held.value.prunedAt !== null) {
                // Fetched again after pruning: a new capture with its own clock.
                yield* sql`UPDATE blobs SET pruned_at = NULL, captured_at = ${at},
                  content = ${content}, retention = ${upgrade ? "durable" : held.value.retention}
                  WHERE hash = ${hash}`;
                // Before the first event the restore trigger writes zero, also the default for
                // original bytes. Keep this restore before every event but distinct from no restore.
                yield* sql`UPDATE blobs SET restored_after_seq = -1
                  WHERE hash = ${hash} AND restored_after_seq = 0`;
                return {
                  status: "restored",
                  blob: {
                    ...held.value,
                    capturedAt: at,
                    prunedAt: null,
                    retention: upgrade ? "durable" : held.value.retention,
                  },
                } satisfies PutResult;
              }
              if (upgrade)
                yield* sql`UPDATE blobs SET retention = 'durable' WHERE hash = ${hash}`;
              return {
                status: "existing",
                blob: upgrade
                  ? { ...held.value, retention: "durable" }
                  : held.value,
              } satisfies PutResult;
            }).pipe(
              Effect.tap(
                Effect.gen(function* () {
                  if (source !== undefined)
                    yield* sql`INSERT OR IGNORE INTO raw_capture_parts (capture_hash, part_hash) VALUES (${source}, ${hash})`;
                }),
              ),
            ),
          );
        });

      const promote = (hash: string) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* assertCompatible;
            const held = yield* inspect(hash);
            if (Option.isNone(held)) return "missing" satisfies PromoteResult;
            if (held.value.prunedAt !== null)
              return "pruned" satisfies PromoteResult;
            if (held.value.retention === "durable")
              return "durable" satisfies PromoteResult;
            // The guards on `blobs` allow raw capture to durable, never back.
            yield* sql`UPDATE blobs SET retention = 'durable' WHERE hash = ${hash}`;
            return "promoted" satisfies PromoteResult;
          }),
        );

      /** The tombstone when the blob was pruned meanwhile, so a read racing a prune is not corruption. */
      const prunedMeanwhile = (hash: string, corrupt: BlobCorrupt) =>
        Effect.gen(function* () {
          const now = yield* inspect(hash);
          if (Option.isSome(now) && now.value.prunedAt !== null)
            return { _tag: "Pruned", blob: now.value } satisfies BlobRead;
          return yield* corrupt;
        });

      const readRow = (
        row: StoredBlob,
      ): Effect.Effect<
        BlobRead,
        StoreError | BlobMissing | BlobCorrupt,
        SqlClient
      > =>
        Effect.gen(function* () {
          const { content, ...metadata } = row;
          const blob = yield* decodeRow(metadata);
          const hash = blob.hash;
          if (blob.prunedAt !== null)
            return { _tag: "Pruned", blob } satisfies BlobRead;
          let bytes: Uint8Array;
          if (blob.placement === "inline") {
            if (content === null || content === undefined)
              return yield* prunedMeanwhile(
                hash,
                new BlobCorrupt({
                  hash,
                  message: "inline blob has no content",
                }),
              );
            bytes = content;
          } else {
            const read = yield* Effect.result(storage.get(hash));
            if (read._tag === "Failure" || Option.isNone(read.success))
              return yield* prunedMeanwhile(
                hash,
                new BlobCorrupt({
                  hash,
                  message: `file unreadable: ${read._tag === "Failure" ? read.failure.message : "byte storage holds no object for it"}`,
                }),
              );
            bytes = read.success.value;
          }
          if (bytes.byteLength !== blob.size || sha256Hex(bytes) !== hash)
            return yield* new BlobCorrupt({
              hash,
              message: `stored bytes (${bytes.byteLength}) do not hash to the blob's name`,
            });
          return { _tag: "Present", blob, bytes } satisfies BlobRead;
        });

      const readOnce = (hash: string) =>
        Effect.gen(function* () {
          const [row] = yield* sql.unsafe<StoredBlob>(
            `SELECT ${COLUMNS}, content FROM blobs WHERE hash = ?`,
            [hash],
          );
          if (row === undefined) return yield* new BlobMissing({ hash });
          return yield* readRow(row);
        });

      /**
       * Reads a blob, once more when the first read finds its bytes missing or wrong: a prune and a
       * new capture of the same bytes may both land between reading the row and reading the bytes.
       * Bytes that are still wrong on the second read are corrupt.
       */
      const get = (hash: string) =>
        Effect.flatMap(SelectedBlob, (selected) => {
          if (selected?.sql !== sql || selected.hash !== hash)
            return readOnce(hash);
          if (!selected.row) return Effect.fail(new BlobMissing({ hash }));
          return readRow(selected.row);
        }).pipe(Effect.catchTag("BlobCorrupt", () => readOnce(hash)));

      /**
       * Deletes the bytes of each hash whose row reads pruned, under the write lock: a put that
       * restores the same bytes stores them under that lock too, so it never loses them to this
       * removal. Bytes already absent count as removed before.
       */
      const removePrunedFiles = (hashes: ReadonlyArray<string>) =>
        hashes.length === 0
          ? Effect.succeed(0)
          : sql.withTransaction(
              Effect.gen(function* () {
                yield* assertCompatible;
                let removed = 0;
                for (const hash of hashes) {
                  const held = yield* inspect(hash);
                  if (Option.isNone(held) || held.value.prunedAt === null)
                    continue;
                  const outcome = yield* storage
                    .delete(hash)
                    .pipe(
                      Effect.mapError(
                        (failure) =>
                          new BlobRemoveFailed({ hash, cause: failure.cause }),
                      ),
                    );
                  if (outcome === "removed") removed += 1;
                }
                return removed;
              }),
            );

      const prune = (options: {
        readonly cutoff: string;
        readonly limit: number;
      }) =>
        Effect.gen(function* () {
          const at = new Date(yield* Clock.currentTimeMillis).toISOString();
          yield* assertCompatible;
          yield* captureInventoryParts(options.cutoff, get, "prune");
          const pruned = yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* assertCompatible;
              yield* sql`PRAGMA secure_delete = ON`;
              const { due } = rawCaptureFilter(sql, options.cutoff);
              // The guards on `blobs` allow exactly this change: bytes cleared, pruned date set,
              // retention and capture date kept.
              const rows =
                yield* sql<PrunedBlob>`UPDATE blobs SET pruned_at = ${at}, content = NULL
                WHERE hash IN (SELECT hash FROM blobs
                  WHERE ${due}
                  ORDER BY captured_at, hash LIMIT ${options.limit})
                RETURNING hash, size, media_type, placement, captured_at`;
              if (rows.length > 0)
                yield* sql`DELETE FROM raw_capture_parts WHERE ${sql.in(
                  "capture_hash",
                  rows.map(({ hash }) => hash),
                )}`;
              // A retained part has no tombstone. Remember the completed sweep's cutoff once,
              // including a sweep where every expired manifest was still needed as a part.
              if (rows.length < options.limit)
                yield* sql`INSERT INTO records_meta (key,value)
                  VALUES ('raw_capture_pruned_before_ms',${Math.min(Date.parse(at), Date.parse(options.cutoff))})
                  ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<excluded.value`;
              return rows;
            }),
          );
          yield* removePrunedFiles(
            pruned
              .filter((blob) => blob.placement === "file")
              .map((blob) => blob.hash),
          );
          return pruned as ReadonlyArray<PrunedBlob>;
        });

      /**
       * One transaction per hash: the write lock is held only while one object is removed, and a
       * put of the same hash, which stores under that lock while the mark is there, cannot
       * interleave. The bytes go before the mark, so a crash between leaves the mark for next time.
       */
      const removeEvicted = (hashes?: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const marked =
            hashes === undefined
              ? (yield* sql<{
                  hash: string;
                }>`SELECT hash FROM blob_removals ORDER BY at, hash`).map(
                  (row) => row.hash,
                )
              : hashes;
          let removed = 0;
          for (const hash of marked)
            removed += yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* assertCompatible;
                if (!(yield* removalPending(hash))) return 0;
                let gone = 0;
                if (Option.isNone(yield* inspect(hash))) {
                  const outcome = yield* storage
                    .delete(hash)
                    .pipe(
                      Effect.mapError(
                        (failure) =>
                          new BlobRemoveFailed({ hash, cause: failure.cause }),
                      ),
                    );
                  if (outcome === "removed") gone = 1;
                }
                yield* sql`DELETE FROM blob_removals WHERE hash = ${hash}`;
                return gone;
              }),
            );
          return removed;
        });

      const leftovers = Effect.gen(function* () {
        const entries = yield* Effect.provideService(
          blobFolderEntries(location),
          FileSystem,
          fs,
        );
        const onDisk = entries
          .filter((entry) => entry.hash !== undefined)
          .map((entry) => entry.hash!);
        const found: Array<string> = [];
        for (let index = 0; index < onDisk.length; index += 500) {
          const page = onDisk.slice(index, index + 500);
          const rows = yield* sql<{
            hash: string;
          }>`SELECT hash FROM blobs WHERE pruned_at IS NOT NULL AND ${sql.in("hash", page)}`;
          for (const row of rows) found.push(row.hash);
        }
        return found as ReadonlyArray<string>;
      }).pipe(
        Effect.catchTag("PlatformError", (cause) =>
          Effect.fail(new BlobScanFailed({ cause })),
        ),
      );

      return BlobStore.of({
        put: (request) => Effect.provideService(put(request), SqlClient, sql),
        get: (hash) => Effect.provideService(get(hash), SqlClient, sql),
        getMany: (hashes) =>
          Effect.provideService(readEach(hashes, get), SqlClient, sql),
        inspect: (hash) => Effect.provideService(inspect(hash), SqlClient, sql),
        promote: (hash) => Effect.provideService(promote(hash), SqlClient, sql),
        prune: (options) =>
          Effect.provideService(prune(options), SqlClient, sql),
        leftovers: Effect.provideService(leftovers, SqlClient, sql),
        removeLeftovers: (hashes) =>
          Effect.provideService(removePrunedFiles(hashes), SqlClient, sql),
        removeEvicted: (hashes) =>
          Effect.provideService(removeEvicted(hashes), SqlClient, sql),
      });
    }),
  );

/** The blob store over the local file system's byte storage under `location`. */
export const layer = (location: StoreLocation) =>
  layerOnStorage(location).pipe(Layer.provide(localFileSystem(location)));
