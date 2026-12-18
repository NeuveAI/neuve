// Why: pi receipts keep their original wire and display formats, including routes without
// account metadata. Only stored USD amounts can differ from the six-decimal fixtures.
import { expect, test } from "bun:test";
import { canonicalJson, sha256Hex } from "@neuve/records-core";
import { RunReceipt } from "@neuve/records-schema";
import { defaultConfig } from "../src/config.ts";
import { buildReceipt, formatReceipt } from "../src/receipt.ts";
import { OPUS_ROUTE, SOL_ROUTE } from "../src/route.ts";

for (const [named, jsonHash, textHash] of [
  [
    OPUS_ROUTE,
    "fb2b66da38361b95c2f7d1a2bf61faf3bb269545aa72289b52fcccc1972ebc4c",
    "dfbdcb69cd7588a9ee49aea4bdad148796c5d67a360520da380a7ec42a3dfa29",
  ],
  [
    SOL_ROUTE,
    "57da06e310e29cebce26e3477da809f677e333205ab6aa41bcbf9544e3b6509e",
    "5f77dbc33503e9d8446f3645ba755c534462e632a281b0be2d16c71e3c5a6548",
  ],
] as const) {
  const { account: _account, ...legacy } = named;
  for (const route of [named, legacy]) {
    test(`${route.provider} ${Object.hasOwn(route, "account") ? "named" : "legacy"} receipt preserves exact costs and historical compatibility`, () => {
      const receipt = buildReceipt({
        runId: "run",
        runKey: "f".repeat(64),
        generation: 0,
        jobSeq: 1,
        range: {
          baseRef: "main",
          baseOid: "a".repeat(40),
          headOid: "b".repeat(40),
        },
        cycleId: "cycle",
        config: defaultConfig(undefined, route),
        enqueuedAt: new Date(1000).toISOString(),
        startedAt: 2000,
        endedAt: 3000,
        stages: [
          { stage: "frame", agent: "frame", status: "computed", wallMs: 100 },
        ],
        records: [
          {
            type: "model.call",
            agent: "frame",
            stage: "frame",
            finishReason: "toolUse",
            usage: {
              input: 10,
              output: 5,
              cacheRead: 2,
              cacheWrite5m: 3,
              cacheWrite1h: 4,
            },
          },
        ],
      });
      const cost = route.provider === "anthropic" ? 0.0001874 : null;
      expect(receipt.totals.costUsd).toBe(cost);
      expect(receipt.stages.map((stage) => stage.costUsd)).toEqual([cost]);
      expect(sha256Hex(formatReceipt(receipt))).toBe(textHash);
      const {
        type: _type,
        runId: _run,
        range: _range,
        cycleId: _cycle,
        ...payload
      } = receipt;
      expect(RunReceipt.parse(payload)).toEqual(payload);
      const originalCost = route.provider === "anthropic" ? 0.000187 : null;
      const original = {
        ...payload,
        totals: { ...payload.totals, costUsd: originalCost },
        stages: payload.stages.map((stage) => ({
          ...stage,
          costUsd: originalCost,
        })),
      };
      expect(sha256Hex(canonicalJson({ ...receipt, ...original }))).toBe(
        jsonHash,
      );
      expect(RunReceipt.parse(original)).toEqual(original);
      const { account: _named, ...oldRoute } = payload.route;
      const old = { ...payload, route: oldRoute };
      expect(RunReceipt.parse(old)).toEqual(old);
      expect(formatReceipt({ ...receipt, route: oldRoute })).toBe(
        formatReceipt(receipt),
      );
    });
  }
}
