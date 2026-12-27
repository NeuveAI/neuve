// The capped assessment must keep its Frame condition and leave every Guided proof available.
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { Log, mintUlid, PublishedPackets } from "@neuve/records-core";
import { testProof } from "../../records-core/tests/new-shape-support.ts";
import { codeFilledBatch } from "../src/link.ts";
import { publishPacket } from "../src/publish.ts";
import { inputsOf, hunk, put, storeFixture } from "./fixtures/link.ts";

const store = storeFixture("requirement-basis-");
test("the assessment keeps its basis and Guided keeps proof beyond the assessment limits", async () => {
  await store.run(
    Effect.gen(function* () {
      const ctx = yield* store.ctx();
      const ids = Array.from({ length: 10 }, () => mintUlid());
      yield* Log.append(
        yield* Effect.forEach(ids, (id) => testProof(id, id, ctx.range)),
      );
      const inputs = inputsOf(
        Array.from({ length: 6 }, (_, n) =>
          hunk(`h${n + 1}`, "a.ts", 10 + n * 2),
        ),
      );
      const assembled = codeFilledBatch(inputs);
      const unit = assembled.units[0]!;
      unit.assessment = {
        ...unit.assessment,
        status: "assessed",
        source: "agent",
        quadrant: "low-easy",
        complexity: { level: "low", factors: [] },
        validation: {
          level: "easy",
          requirements: ids.map((id, i) => ({
            requirement: `Requested behavior ${i} is checked.`,
            basis: i === 9 ? "" : "D1",
            cites: ["h1", "h2", "h3", "h4", "h5", "h6"],
            kinds: ["test-run"],
            proof: [id],
            agree: true,
            untested: "",
            coverage: "shallow",
            coverageNote: "One test.",
            proofState: "thin",
            proofNote: "One test.",
            anchors: [],
            sources: [],
          })),
        },
      };
      assembled.citations["D1"] = {
        kind: "obligation",
        ref: `computation:${inputs.keys.changeMap}`,
        entry: "D1",
      };
      const assembledKey = yield* put("test.assembled", assembled);
      const result = yield* publishPacket(ctx, {
        candidates: [{ candidate: "g1", assembledKey, disposed: [] }],
        stages: [],
        sources: {
          manifest: null,
          changeMap: yield* put("test.change-map", inputs.changeMap),
          scope: null,
        },
        strongestStratum: "plan",
      });
      const packet = yield* PublishedPackets.standingPacket(ctx.cycleId);
      const saved = packet!.batches[0]!.units[0]!;
      const requirements =
        saved.assessment!.payload.easeOfValidation.requirements;
      expect(requirements).toHaveLength(8);
      const { cites } = requirements[0]!;
      expect(cites).toHaveLength(6);
      expect(cites.map((cite) => cite.entry)).toContain("D1");
      const guided = saved.content.guided!;
      expect(guided.rows![0]!.requirements!.flatMap((r) => r.proof)).toEqual(
        ids.slice(0, 9),
      );
      expect(guided.implied).toMatchObject([{ proof: [ids[9]] }]);
      expect(result.promoted).toBe(ids.length);
    }),
  );
});
