// Why: hybrid leads rank by this fusion, and their stored vectors and reranker scores are found
// only under these keys. A drift would rank differently or orphan every stored vector and score
// without any error, so the order, the ids and the keys are pinned as literals.
import { expect, test } from "bun:test";
import { Computations } from "@neuve/records-core";
import { BENCH_E0_IDENTITY, benchChunkSpec } from "../src/e0.ts";
import {
  fusionId,
  layeredRrf,
  pairSpec,
  rerankDocument,
  rrf,
} from "../src/hybrid.ts";
import { localChunkSpec, localE0Identity } from "../src/hybrid-vectors.ts";
import { hybridConfigFor } from "../src/search-config.ts";

const heads = [
  ["a", "b", "c"],
  ["c", "a", "d"],
  ["d", "e"],
];

test("reciprocal rank fusion orders by summed score, ties by id", () => {
  expect(rrf(heads).map((item) => item.id)).toEqual(["a", "c", "d", "b", "e"]);
  expect(rrf([["b"], ["a"]])).toEqual([
    { id: "a", score: 1 / 61 },
    { id: "b", score: 1 / 61 },
  ]);
});

test("layered fusion keeps the fused heads, then the deeper lists' new items", () => {
  const deeper = [
    ["a", "b", "c", "f"],
    ["c", "a", "d", "g"],
    ["d", "e", "f", "h"],
  ];
  expect(layeredRrf(heads, deeper).map((item) => item.id)).toEqual([
    "a",
    "c",
    "d",
    "b",
    "e",
    "f",
    "g",
    "h",
  ]);
});

test("a fusion id is the chunk's path and lines, and a reranker document its path then text", () => {
  const index = {
    chunks: [{ path: "src/a.ts", startLine: 3, endLine: 40 }],
  } as unknown as Parameters<typeof fusionId>[0];
  expect(fusionId(index, 0)).toBe("src/a.ts#L3-L40");
  expect(rerankDocument("a/b.ts", "body\n")).toBe("a/b.ts\nbody\n");
});

test("stored vectors and reranker scores keep their keys", () => {
  const hash = "0".repeat(64);
  const key = (spec: Computations.ComputationSpec) =>
    Computations.computationKey(spec).key;
  expect(key(benchChunkSpec(hash, "a.ts"))).toBe(
    "d40cd5d4b1cedf688735e6c8c91ff6c623756d51c9d262f16475642b1b644491",
  );
  expect(key(localChunkSpec(hash, "a.ts", "cpu"))).toBe(
    "f7e3e23ef0db262f12efa644bf89ab3071dd2a6bf8275186a2288d664735af3d",
  );
  expect(key(pairSpec(hash, "doc", "cpu"))).toBe(
    "d001a8dea6cc7599419033922d5f96f5fb371937d218c37f4c1717d903d9eea2",
  );
  expect(localE0Identity("cpu")).toEqual({
    ...BENCH_E0_IDENTITY,
    device: "cpu",
  });
});

test("the hybrid config keys local vectors with this machine's device", () => {
  const config = hybridConfigFor(
    {
      prepare: false,
      device: "mps",
      e0: { python: "/p", snapshot: "/s", worker: "/w", vectorStore: "/v" },
      graph: { executable: "/g", workDirectory: "/d" },
      models: 1,
      limits: { minFreeDiskBytes: 1, maxSwapUsedBytes: 2 },
      reranker: { snapshot: "/r", worker: "/w", workerSha256: "f".repeat(64) },
    },
    {
      id: "graph",
      engine: {
        sha256: "b".repeat(64),
        provider: "p",
        version: "v",
        identityRevision: "r",
      },
      profile: "full",
      topK: 50,
    },
  );
  expect(config.members.e0.documents.device).toBe("mps");
});
