import { repositoryOwner } from "./budget/owner.ts";
import type { BudgetAdmissionFailed } from "./budget/acquire.ts";
import { cpuWork } from "./budget/cpu.ts";
import { createHash } from "node:crypto";
import { Effect, Exit } from "effect";
import { Computations, Worker } from "@neuve/records-core";
import {
  SemanticClient,
  type BatchResult,
  type SemanticSpawn,
} from "@neuve/semantic-client";
import type { E0Config } from "./retriever.ts";
import { SharedWork } from "@neuve/records-core/shared-work";
import { sharedWorkEffect } from "@neuve/records-core/shared-work-effect";

/**
 * E0: untuned EmbeddingGemma 2, a member of hybrid search. Chunk vectors are stored under the
 * benchmark's encoding contract (`hybrid-vectors.ts`). Query vectors are encoded on this machine by
 * `@neuve/semantic-client`, stored once per query text in the run's store.
 */

/**
 * The benchmark's E0 model identity, the `config.model` of its encoding computations. It must
 * equal that object exactly, or
 * no stored vector is found, which the answer then reports.
 */
export const BENCH_E0_IDENTITY = {
  hfId: "google/embeddinggemma-2",
  revision: "914f7f89142e33e77833254d9c9b90c3cef7303b",
  weights: {
    "model.safetensors":
      "197a32965d4b1105faf060417baa899e193fb73cd401f42ec9295234d5553d79",
  },
  adapter: null,
  recipe: "embeddinggemma2-code-retrieval-title-path-v1",
  pooling: "mean (sentence-transformers modules), normalised",
  dimensions: 768,
  maxTokens: 8192,
  device: "cuda",
  dtype: "float32",
} as const;

export const E0_DIMENSIONS = 768;

/** The benchmark's chunk-vector computation for one chunk text and path. */
export const benchChunkSpec = (textSha256: string, path: string) => ({
  op: "bench.encode-chunk",
  opVersion: 1,
  inputs: { chunk: `blob:${textSha256}`, path },
  config: { model: BENCH_E0_IDENTITY },
});

/** The benchmark's query-vector computation for a Q1 query (its text's SHA-256). */
export const benchQuerySpec = (querySha256: string) => ({
  op: "bench.encode-query",
  opVersion: 1,
  inputs: { query: `blob:${querySha256}` },
  config: { model: BENCH_E0_IDENTITY },
});

/** What E0 needs on this machine (`search-config.ts` resolves it from the user's settings). */
export interface E0Runtime {
  readonly python: string;
  readonly snapshot: string;
  readonly worker: string;
}

/** A tree's chunk vectors: rows of `matrix` are the index docs listed in `docs`. */
export interface TreeVectors {
  readonly tree: string;
  readonly matrix: Float32Array;
  readonly docs: Int32Array;
  readonly missing: number;
  /** Which of the tree's chunks have a vector. */
  readonly coverage: string;
  readonly loadMs: number;
}

const clients = new Map<string, SemanticClient>();

const encoderKey = (runtime: E0Runtime) =>
  `${runtime.python}\0${runtime.snapshot}\0${runtime.worker}`;

/** One long-lived local encoder per runtime (the model loads once: about 12 s on an idle machine). */
const queryEncoder = (runtime: E0Runtime) => {
  const key = encoderKey(runtime);
  let client = clients.get(key);
  if (client === undefined) {
    client = new SemanticClient({
      pythonExecutable: runtime.python,
      snapshotPath: runtime.snapshot,
      workerPath: runtime.worker,
      variant: { kind: "base" },
      requestTimeoutMs: 60_000,
      startupTimeoutMs: 300_000,
      // The encoder runs below the worker's other work (its threads are capped at 4).
      niceness: 10,
    });
    clients.set(key, client);
  }
  return client;
};

/** Refusals about the input itself; any other refusal means the encoder process is gone. */
const INPUT_REFUSALS = new Set([
  "invalid-text",
  "invalid-title",
  "unexpected-title",
  "invalid-batch-size",
  "batch-too-large",
  "request-too-large",
  "token-limit-exceeded",
]);

/**
 * Encodes one query. The semantic client stays closed after a timeout or a failed start, so a
 * refusal that is not about the input drops it, and the next query starts a fresh encoder rather
 * than failing for the rest of the worker's life.
 */
export const encodeQuery = async (runtime: E0Runtime, text: string) => {
  const client = queryEncoder(runtime);
  const encoded = await client.encodeBatch([{ role: "code-query", text }]);
  if (encoded.kind === "refusal" && !INPUT_REFUSALS.has(encoded.reason)) {
    if (clients.get(encoderKey(runtime)) === client)
      clients.delete(encoderKey(runtime));
    void client.close();
  }
  return encoded;
};

/** Encodes one query text (role `code-query`); the semantic client's process by default. */
export type QueryEncoder = (
  text: string,
  signal?: AbortSignal,
  spawnProcess?: SemanticSpawn,
) => Promise<BatchResult>;

/** The semantic client's text cap; a longer query is cut at a character boundary, and says so. */
const QUERY_BYTES = 32 * 1024;

export const clipQuery = (text: string) => {
  if (Buffer.byteLength(text) <= QUERY_BYTES) return { text, clipped: false };
  let end = Math.min(text.length, QUERY_BYTES);
  while (end > 0 && Buffer.byteLength(text.slice(0, end)) > QUERY_BYTES) end--;
  return { text: text.slice(0, end), clipped: true };
};

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/**
 * Encodes a query, cut to the model's 8,192 tokens when it is longer, as the benchmark's encoder
 * truncates (sentence-transformers' max_seq_length; dense.ts counts those as truncated). The
 * semantic client refuses an over-long input instead of cutting it, and reports no token count, so
 * the cut is the longest prefix of the text it accepts: refusals are found by tokenizing alone, and
 * only accepted prefixes are encoded. That can differ from a token cut by the last partial word.
 */
export const encodeWithinLimit = async (
  runtime: E0Runtime,
  text: string,
  encode: QueryEncoder = (part) => encodeQuery(runtime, part),
) => {
  const whole = await encode(text);
  if (whole.kind === "encoded" || whole.reason !== "token-limit-exceeded")
    return { encoded: whole, kept: text.length };
  let accepted: { encoded: BatchResult; kept: number } | undefined;
  let low = 0;
  let high = text.length;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const tried = await encode(text.slice(0, middle));
    if (tried.kind === "encoded") {
      low = middle;
      accepted = { encoded: tried, kept: middle };
    } else if (tried.reason === "token-limit-exceeded") high = middle;
    else return { encoded: tried, kept: 0 };
  }
  return accepted ?? { encoded: whole, kept: 0 };
};

const StoredQuery = {
  parse: (bytes: Uint8Array) =>
    JSON.parse(new TextDecoder().decode(bytes)) as {
      readonly values: ReadonlyArray<number>;
      /** `bytes`: cut to the client's 32 KiB; `tokens`: cut to the model's 8,192 tokens. */
      readonly cut: ReadonlyArray<"bytes" | "tokens">;
      readonly keptCharacters: number;
    },
};

/**
 * A query's vector: stored once per text and encoder identity in the run's store (so a replay and
 * every partition asking the same text read the same vector, and say the same about any cut),
 * else encoded now.
 */
export const queryVector = (
  config: E0Config,
  runtime: E0Runtime,
  text: string,
  /** Another process to encode with (hybrid leads' shared encoder); `config.queries` names it. */
  encode?: QueryEncoder,
) =>
  Effect.gen(function* () {
    const store = yield* Computations.ComputationStore;
    const clipped = clipQuery(text);
    const result = yield* store.run(
      {
        op: "harness.e0-query",
        opVersion: 2,
        inputs: { query: sha256(text) },
        config: { model: config.model, queries: config.queries },
      },
      Effect.tryPromise({
        try: async (signal) => {
          const { encoded, kept } = await encodeWithinLimit(
            runtime,
            clipped.text,
            encode === undefined ? undefined : (text) => encode(text, signal),
          );
          if (encoded.kind === "refusal")
            throw new Error(`the E0 encoder refused: ${encoded.reason}`);
          const cut = [
            ...(clipped.clipped ? (["bytes"] as const) : []),
            ...(kept < clipped.text.length ? (["tokens"] as const) : []),
          ];
          return {
            bytes: new TextEncoder().encode(
              JSON.stringify({
                values: encoded.items[0]!.values,
                cut,
                keptCharacters: kept,
              }),
            ),
            mediaType: "application/json",
          };
        },
        catch: (cause) =>
          cause instanceof Error ? cause : new Error(String(cause)),
      }),
    );
    const stored = StoredQuery.parse(result.output);
    return {
      vector: Float32Array.from(stored.values),
      cut: stored.cut,
      keptCharacters: stored.keptCharacters,
      characters: text.length,
      encoded: result.status === "computed",
    };
  });

/** Exact cosine (unit vectors) over the rows; best first, ties by index position. */
export const cosineRanking = (
  vectors: TreeVectors,
  query: Float32Array,
): Array<{ doc: number; score: number }> => {
  const scores = new Float64Array(vectors.docs.length);
  for (let row = 0; row < vectors.docs.length; row++) {
    let sum = 0;
    const offset = row * E0_DIMENSIONS;
    for (let column = 0; column < E0_DIMENSIONS; column++)
      sum += (vectors.matrix[offset + column] ?? 0) * (query[column] ?? 0);
    scores[row] = sum;
  }
  return [...vectors.docs.keys()]
    .sort(
      (a, b) =>
        (scores[b] ?? 0) - (scores[a] ?? 0) ||
        (vectors.docs[a] ?? 0) - (vectors.docs[b] ?? 0),
    )
    .map((row) => ({ doc: vectors.docs[row] ?? 0, score: scores[row] ?? 0 }));
};
