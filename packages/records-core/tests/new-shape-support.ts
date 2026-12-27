import { Effect, Layer } from "effect";
import type { FileSystem } from "effect/FileSystem";
import type { SqlClient } from "effect/sql/SqlClient";
import type { Range } from "@neuve/records-schema";
import { agent, headOid, runOn } from "./support.ts";
import { Blobs, Computations, type StoreLocation } from "../src/index.ts";
import type { StoredComputation, StoredContent } from "./review-fixtures.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

/**
 * Stores what a new-shape review's refs name: its durable blobs and its computations. Labels in
 * `skip` are left out, so a test can make one missing.
 */
export const storeContent = (
  content: {
    readonly blobs: ReadonlyArray<StoredContent>;
    readonly computations: ReadonlyArray<StoredComputation>;
  },
  skip: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const blobs = yield* Blobs.BlobStore;
    const store = yield* Computations.ComputationStore;
    for (const blob of content.blobs)
      if (!skip.includes(blob.label))
        yield* blobs.put({
          bytes: bytes(blob.text),
          mediaType: "application/json",
          retention: "durable",
        });
    for (const computation of content.computations)
      if (!skip.includes(computation.label))
        yield* store.run(
          computation.spec,
          Effect.succeed({
            bytes: bytes(computation.text),
            mediaType: "application/json",
          }),
        );
  });

/** The blob and computation stores over the store at `location`. */
export const contentLayer = (location: StoreLocation) =>
  Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location)));

/** Runs a Records program with the same blob and computation stores as the review desk. */
export const runWithContent = <A, E>(
  location: StoreLocation,
  program: Effect.Effect<
    A,
    E,
    SqlClient | FileSystem | Blobs.BlobStore | Computations.ComputationStore
  >,
) => runOn(location, program.pipe(Effect.provide(contentLayer(location))));

/** Put the raw test output and return the proof event a packet can cite. */
export const testProof = (
  id: string,
  text = "2 pass\n0 fail\n",
  range: Range = {
    baseRef: "refs/heads/main",
    baseOid: "b".repeat(40),
    headOid,
  },
) =>
  Effect.gen(function* () {
    const blobs = yield* Blobs.BlobStore;
    const artefact = bytes(text);
    const stored = yield* blobs.put({
      bytes: artefact,
      mediaType: "text/plain; charset=utf-8",
      retention: "raw-capture",
    });
    return {
      id,
      kind: "proof.recorded@1",
      idempotencyKey: `proof:${id}`,
      actor: agent,
      occurredAt: "2026-10-19T10:00:00.000Z",
      attribution: { range, sessionId: "session-1" },
      refs: [{ ref: `blob:${stored.blob.hash}`, role: "artefact" }],
      payload: {
        kind: "test-run",
        revision: range.headOid,
        claim: "The retry test passes.",
        requirement: { text: "The retry loop keeps retrying" },
        artefact: {
          mediaType: "text/plain; charset=utf-8",
          bytes: artefact.byteLength,
        },
        worktree: { head: range.headOid, scope: "tracked-tree", dirty: false },
      },
    };
  });
