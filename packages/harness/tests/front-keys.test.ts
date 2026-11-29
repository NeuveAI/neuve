// The manifest keeps the search tool's BM25 settings, never the frozen retriever.
import { expect, test } from "bun:test";
import { Computations } from "@neuve/records-core";
import { captureOutlineSource } from "../src/graph-outline.ts";
import {
  defaultManifestSettings,
  frontSettings,
  manifestSpec,
  type ManifestSettings,
} from "../src/manifest.ts";
import { DEFAULT_RETRIEVER, type RetrieverConfig } from "../src/retriever.ts";

const range = { baseOid: "a".repeat(40), headOid: "b".repeat(40) };
const source = captureOutlineSource();
const frozen = (sha: string): RetrieverConfig => ({
  id: "frozen",
  candidate: "R(H3-E0)",
  sha256: sha.repeat(64),
  fallback: DEFAULT_RETRIEVER,
});
const settingsWith = (retriever: RetrieverConfig): ManifestSettings => ({
  ...defaultManifestSettings(400_000),
  retriever,
});
const keyOf = (spec: Computations.ComputationSpec) =>
  Computations.computationKey(spec).key;

// Why: an older request may name another retriever; the manifest it shares with every other
// request of the range must not fork on it.
test("a stored request's retriever leaves the manifest key stable", () => {
  const a = settingsWith(frozen("a"));
  expect(keyOf(manifestSpec(range, "m", a, source))).toBe(
    keyOf(manifestSpec(range, "m", settingsWith(DEFAULT_RETRIEVER), source)),
  );
  expect(frontSettings(a)).not.toHaveProperty("retriever");
});

// Why: the CLI and coverage key a manifest from the request's settings or from a stored manifest's;
// both must name the same computation, with the search tool's BM25 in it.
test("a manifest's own settings key it as the request's settings do", () => {
  const request = settingsWith(frozen("a"));
  expect(frontSettings(request).search).toEqual(DEFAULT_RETRIEVER);
  expect(keyOf(manifestSpec(range, "m", frontSettings(request), source))).toBe(
    keyOf(manifestSpec(range, "m", request, source)),
  );
});
