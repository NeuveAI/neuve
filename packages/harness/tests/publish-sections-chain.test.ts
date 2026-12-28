import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  Blobs,
  Log,
  Proofs,
  PublishedPackets,
  mintUlid,
} from "@neuve/records-core";
import { testProof } from "../../records-core/tests/new-shape-support.ts";
import type { RecordEvent } from "@neuve/records-schema";
import type { PublishContext } from "../src/publish.ts";
import {
  publishSettled,
  publishSettledForTest,
  unpublishedBatches,
  type PublicationStop,
  type SettledBatch,
} from "../src/publish-sections.ts";
import {
  atTime,
  batchOf,
  lines,
  section,
  unit,
  eventsOf,
  inputOf,
  keyedOf,
  scratch,
  threeBatches,
} from "./publish-sections-fixtures.ts";

import { describePacket } from "../src/packet-view.ts";

type Packet = Extract<RecordEvent, { kind: "packet.published@2" }>;

const packetsOf = (cycleId: string) =>
  Effect.map(eventsOf(cycleId, "packet.published@2"), (events) =>
    (events as Array<Packet>).sort((x, y) => (x.id < y.id ? -1 : 1)),
  );

const manifestOf = (packet: Packet) =>
  Effect.gen(function* () {
    const blobs = yield* Blobs.BlobStore;
    const read = yield* blobs.get(packet.refs[0].ref.slice("blob:".length));
    if (read._tag === "Pruned") throw new Error("pruned");
    return JSON.parse(new TextDecoder().decode(read.bytes)) as {
      conditions?: { rows: Array<{ attachedPaths?: string[] }> };
      batches: Array<Record<string, unknown>>;
      gaps: Array<{ id: string; kind: string }>;
      sequence: { ordinal: number; base: string | null };
    };
  });

// Cumulative publication. Each call's packet is the one before plus a suffix, supersedes it,
// counts what is still pending, is complete only at the end, and names only its own gaps and its
// batches'.
test("three calls give three packets, each the previous one plus its batch", async () => {
  const store = scratch();
  const { a, b, c } = threeBatches();
  const result = await store.run(
    Effect.gen(function* () {
      const ctx = store.ctx();
      const summaries = [
        yield* publishSettled(ctx, inputOf([a])),
        yield* publishSettled(
          ctx,
          inputOf([b], {
            gaps: [
              {
                key: "graph",
                kind: "graph-unavailable",
                detail: "Graph was not reachable.",
              },
            ],
          }),
        ),
        yield* publishSettled(ctx, inputOf([c], { ending: true })),
      ];
      const packets = yield* packetsOf(ctx.cycleId);
      const manifests = [];
      for (const packet of packets) manifests.push(yield* manifestOf(packet));
      const reads = [];
      for (const packet of packets)
        reads.push(yield* PublishedPackets.readExact(packet.id));
      return { summaries, packets, manifests, reads };
    }),
  );
  const { summaries, packets, manifests, reads } = result;
  expect(packets).toHaveLength(3);
  expect(packets.map((p) => p.payload.ordinal)).toEqual([1, 2, 3]);
  expect(packets.map((p) => p.causation?.supersedes ?? null)).toEqual([
    null,
    packets[0]!.id,
    packets[1]!.id,
  ]);
  expect(manifests.map((m) => m.sequence.base)).toEqual([
    null,
    packets[0]!.id,
    packets[1]!.id,
  ]);
  expect(manifests[1]!.batches.slice(0, 1)).toEqual(manifests[0]!.batches);
  expect(manifests[2]!.batches.slice(0, 2)).toEqual(manifests[1]!.batches);
  expect(packets.map((p) => p.payload.counts.pending)).toEqual([
    { batches: 2, sections: 3 },
    { batches: 1, sections: 1 },
    { batches: 0, sections: 0 },
  ]);
  expect(packets.map((p) => p.payload.complete)).toEqual([false, false, true]);
  expect(
    summaries.map((s) => [s.ordinal, s.complete, s.packetEventId]),
  ).toEqual([
    [1, false, packets[0]!.id],
    [2, false, packets[1]!.id],
    [3, true, packets[2]!.id],
  ]);
  // Packet 2 names its run gap; packet 3 names its batches' gaps and not packet 2's run gap.
  const kinds = reads.map((read) =>
    read?.kind === "packet.published@2"
      ? read.gaps.map((g) => g.payload.kind).sort()
      : [],
  );
  expect(kinds[1]).toContain("graph-unavailable");
  expect(kinds[2]).not.toContain("graph-unavailable");
  expect(kinds[2]).toContain("undecided-failed");
  expect(manifests[2]!.gaps).toEqual([]);
});

// Only cumulative reads reveal whether a replay doubles work or loses an earlier unit's outcome.
test("conditions follow the published batches through an interruption and a cumulative ending", async () => {
  const store = scratch();
  const conditions = {
    inferred: false,
    omitted: 0,
    rows: [
      { conditionId: "one", text: "Change names.", proofIds: [] },
      {
        conditionId: "two",
        text: "Keep the original order.",
        proofIds: ["order"],
      },
    ],
  };
  const batches = ["a", "b", "c", "d", "e", "f"].map((path, index) => {
    const s = section({
      label: path,
      path,
      name: path,
      where: { startLine: 1, endLine: 1 },
      ranges: lines(path, 1, 1),
      lane: "human-required",
    });
    const status =
      index === 4 ? "not-met" : index === 5 ? "met" : "no-evidence";
    const reason = index === 3 ? ("refuted" as const) : ("missing" as const);
    const row = {
      ...conditions.rows[0],
      row: "D1",
      basis: "done-when",
      status,
      does: "Read this file.",
      evidence: [],
      ...(index === 3
        ? {
            rejections: [
              { claimId: "checked", reason, proofIds: ["rejected"] },
            ],
          }
        : {}),
    };
    return {
      ...batchOf(
        path,
        [path],
        [s],
        [
          unit(path, "human-required", [s], {
            title: "Shared title",
            guided: { rows: [row] },
          }),
        ],
      ),
      gaps:
        status === "no-evidence"
          ? [
              {
                key: "review-gap:" + path,
                kind: "review-gap",
                detail: "Notice on " + path,
                unit: 0,
                condition: { conditionId: "one", reason },
              },
            ]
          : [],
    };
  });
  const input = (handed: SettledBatch[], ending = false) => ({
    ...inputOf(handed, { totals: { batches: 6, sections: 6 }, ending }),
    conditions,
  });
  const reads = await store.run(
    Effect.gen(function* () {
      const ctx = store.ctx();
      yield* publishSettled(ctx, input([batches[0]!]));
      const stopped = yield* Effect.exit(
        publishSettledForTest(ctx, input([batches[1]!]), "manifest"),
      );
      expect(stopped._tag).toBe("Failure");
      yield* publishSettled(ctx, input([batches[1]!]));
      yield* publishSettled(ctx, input(batches, true));
      yield* publishSettled(ctx, input(batches, true));
      return yield* Effect.forEach(yield* packetsOf(ctx.cycleId), (event) =>
        PublishedPackets.readExact(event.id),
      );
    }),
  );
  const packets = reads.flatMap((p) =>
    p?.kind === "packet.published@2" ? [p] : [],
  );
  expect(packets.map((p) => p.batches.length)).toEqual([1, 2, 6]);
  expect(packets.map((p) => p.conditions?.rows[1]?.gaps[0]?.reason)).toEqual([
    "pending",
    "pending",
    "shown-on-no-unit",
  ]);
  const last = packets[2]!;
  const [changed, unassigned] = last.conditions!.rows;
  expect(unassigned).toMatchObject({ proofIds: ["order"], units: [] });
  expect(changed!.units.map((u) => u.status)).toEqual([
    "no-evidence",
    "no-evidence",
    "no-evidence",
    "no-evidence",
    "not-met",
    "met",
  ]);
  expect(changed!.units[3]!.rejections).toEqual([
    { claimId: "checked", reason: "refuted", proofIds: ["rejected"] },
  ]);
  expect(changed!.gaps.map((gap) => [gap.reason, gap.unitIds])).toEqual([
    [
      "missing",
      last.batches.slice(0, 3).map((batch) => batch.units[0]!.unitId),
    ],
    ["refuted", [last.batches[3]!.units[0]!.unitId]],
  ]);
  const text = describePacket(last).join("\n");
  // Titles can repeat across batches. Each link must still identify its own unit heading.
  const ids = changed!.units.map(({ unitId }) => `…${unitId.slice(-10)}`);
  for (const id of ids) expect(text).toContain(`  unit ${id} [`);
  expect(text).toContain(`"Shared title" (${ids[4]}): failed`);
  expect(text).toContain(`"Shared title" (${ids[5]}): met`);
  const missing = text
    .split("\n")
    .filter((line) => line.includes("No recorded proof covered"));
  expect(missing).toHaveLength(1);
  expect(missing[0]).toContain("on the affected units.");
  for (const id of ids.slice(0, 3)) expect(missing[0]).toContain(id);
  for (const id of ids.slice(3)) expect(missing[0]).not.toContain(id);
  expect(text).toContain("No unit was assigned");
  expect(text).toContain("unverified");
  expect(text).toContain("failed");
  expect(text).toContain("Claim checked refuted");
});

// A new observation can be the only change after a cut-off, even while recovering an open plan.
test.each(["interrupted", "open plan", "refused", "complete"])(
  "an ending call with unchanged batches and additional proof after %s",
  async (state) => {
    const store = scratch();
    const { a, b, c } = threeBatches();
    const complete = state === "complete";
    const batches = complete
      ? [a, b, c]
      : state === "refused"
        ? [a, { ...b, units: [{ ...b.units[0]!, briefed: "" }] }]
        : [a];
    const submitted = (proofIds: string[]) => ({
      ...inputOf(batches, {
        ending: true,
        ...(complete
          ? {}
          : {
              stages: [{ stage: "link", status: "interrupted" }],
              gaps: [
                {
                  kind: "batches-not-reached",
                  key: "unreached",
                  detail: "The review stopped early.",
                },
              ],
            }),
      }),
      conditions: {
        inferred: false,
        omitted: 0,
        rows: [
          ...Array.from({ length: 5 }, (_, i) => ({
            conditionId: `c${i}`,
            text: `Condition ${i + 1}`,
            proofIds: [],
          })),
          {
            conditionId: "six",
            text: "Change names.",
            proofIds,
            skipped: "past-the-limit" as const,
          },
        ],
      },
    });
    const result = await store.run(
      Effect.gen(function* () {
        const first = store.ctx();
        const early = yield* testProof(mintUlid(), "early", first.range);
        yield* Log.append([early]);
        const input = submitted([early.id]);
        if (state === "open plan") {
          const stopped = yield* Effect.exit(
            publishSettledForTest(first, input, "plan"),
          );
          expect(stopped._tag).toBe("Failure");
        } else yield* publishSettled(first, input);
        const later = yield* testProof(mintUlid(), "later", first.range);
        yield* Log.append([later]);
        const next = submitted(
          state === "refused" ? [later.id] : [early.id, later.id],
        );
        const follow = yield* publishSettled(store.ctx(), next);
        const repeat = yield* publishSettled(store.ctx(), next);
        const packets = yield* packetsOf(first.cycleId);
        const proofs = yield* Effect.forEach(packets, (p) =>
          Effect.map(
            PublishedPackets.readExact(p.id),
            (read) => read?.conditions?.rows[5]?.proofIds,
          ),
        );
        const manifests = yield* Effect.forEach(packets, manifestOf);
        return {
          proofs,
          early: early.id,
          later: later.id,
          follow,
          repeat,
          manifests,
        };
      }),
    );
    expect(result.proofs).toEqual(
      complete
        ? [[result.early]]
        : [[result.early], [result.early, result.later]],
    );
    expect(result.manifests.at(-1)?.batches).toEqual(
      result.manifests[0]?.batches,
    );
    expect(result.repeat.packetEventId).toBe(result.follow.packetEventId);
    expect(result.repeat.refused).toEqual(result.follow.refused);
    if (state === "refused") expect(result.repeat.refused).toHaveLength(1);
  },
);

// The first successful Frame can attach proof that a fallback packet had to set aside.
test("a follow-on removes only the unmatched notices for proof now attached", async () => {
  const store = scratch();
  const { a, b, c } = threeBatches();
  const retired = {
    proofId: "retired",
    reason: "names-no-condition-in-force" as const,
  };
  const linked = { proofId: "linked", reason: "wording-differs" as const };
  const other = { ...linked, proofId: "other" };
  const row = {
    conditionId: "one",
    text: "Change names.",
    proofIds: ["linked"],
  };
  const [first, next, last] = await store.run(
    Effect.gen(function* () {
      yield* publishSettled(store.ctx(), {
        ...inputOf([a]),
        conditions: {
          inferred: false,
          omitted: 0,
          rows: [],
          unmatched: [retired, linked],
        },
      });
      yield* publishSettled(store.ctx(), {
        ...inputOf([b]),
        conditions: {
          inferred: true,
          omitted: 0,
          rows: [row],
          unmatched: [other],
        },
      });
      yield* publishSettled(store.ctx(), {
        ...inputOf([c], { ending: true }),
        conditions: {
          inferred: true,
          omitted: 0,
          rows: [{ ...row, proofIds: [] }],
        },
      });
      return yield* Effect.forEach(yield* packetsOf(store.cycleId), (packet) =>
        PublishedPackets.readExact(packet.id),
      );
    }),
  );
  expect(first?.conditions?.unmatched).toEqual([retired, linked]);
  for (const packet of [next, last]) {
    expect(packet?.conditions?.rows[0]?.proofIds).toEqual(["linked"]);
    expect(packet?.conditions?.unmatched).toEqual([retired, other]);
    expect(packet?.batches[0]).toEqual(first?.batches[0]);
  }
});

// A refusal and a delivery that cannot decode must not be reported as a final lack of assignment.
test("pending and unreadable conditions keep earlier proof through a follow-on", async () => {
  const store = scratch();
  const { a, b, c } = threeBatches();
  const conditions = (proofIds: string[]) => ({
    inferred: false,
    omitted: 0,
    unmatched: [
      { proofId: "retired", reason: "names-no-condition-in-force" as const },
      ...(proofIds.length
        ? [{ proofId: "other", reason: "wording-differs" as const }]
        : []),
    ],
    rows: [
      {
        conditionId: "one",
        text: "Change names.",
        proofIds,
        ...(proofIds.length ? { attachedPaths: ["src/original.ts"] } : {}),
      },
    ],
  });
  const result = await store.run(
    Effect.gen(function* () {
      const first = store.ctx();
      const broken = { ...b, units: [{ ...b.units[0]!, briefed: "" }] };
      const refusal = yield* publishSettled(first, {
        ...inputOf([a, broken, c], { ending: true }),
        conditions: conditions(["held"]),
      });
      const earlier = yield* PublishedPackets.readStanding(first.cycleId);
      b.units[0]!.guided = { rows: [{}] };
      yield* publishSettled(store.ctx(), {
        ...inputOf([b], { ending: true }),
        conditions: conditions([]),
      });
      return {
        refusal,
        earlier,
        manifest: yield* manifestOf((yield* packetsOf(first.cycleId)).at(-1)!),
        later: yield* PublishedPackets.readStanding(first.cycleId),
      };
    }),
  );
  expect(result.refusal.refused).toHaveLength(1);
  expect(result.earlier?.conditions?.rows[0]?.gaps).toMatchObject([
    { reason: "pending" },
  ]);
  expect(result.later?.undecoded).toMatchObject([{ part: "guided" }]);
  expect(result.manifest.conditions?.rows[0]?.attachedPaths).toEqual([
    "src/original.ts",
  ]);
  expect(result.later?.conditions?.rows[0]).toMatchObject({
    proofIds: ["held"],
    gaps: [{ reason: "unavailable" }],
  });
  expect(result.later?.conditions?.unmatched).toEqual(
    conditions(["held"]).unmatched,
  );
  const text = describePacket(result.later!).join("\n");
  expect(text).toContain(
    "Unmatched proof retired. Its condition ID is not in force on this branch.",
  );
  expect(text).toContain(
    "Unmatched proof other. No condition has its exact wording.",
  );
});

/** The whole chain's observable output: packets, their manifests' bytes and every keyed ID. */
const observed = (ctx: PublishContext) =>
  Effect.gen(function* () {
    const packets = yield* packetsOf(ctx.cycleId);
    return {
      packets: packets.map((p) => ({
        id: p.id,
        manifest: p.refs[0].ref,
        supersedes: p.causation?.supersedes ?? null,
        ordinal: p.payload.ordinal,
      })),
      keyed: yield* keyedOf(ctx.cycleId, ctx.runKey),
    };
  });

const T = Date.UTC(2026, 10, 12, 11, 0, 0);

// A replayed run must publish byte-identical packets in the same order. A call repeated after
// it succeeded appends nothing and answers the same; a call stopped at any point inside its
// publication and run again, later, writes the same packets, IDs and manifest bytes.
test("a call repeated after it succeeded appends nothing and gives the same summary", async () => {
  const store = scratch();
  const { a, b, c } = threeBatches();
  const result = await store.run(
    Effect.gen(function* () {
      const ctx = store.ctx();
      const repeats: Array<[unknown, unknown, number, number]> = [];
      for (const input of [
        inputOf([a]),
        inputOf([b]),
        inputOf([c], { ending: true }),
      ]) {
        const first = yield* publishSettled(ctx, input);
        const before = (yield* eventsOf(ctx.cycleId)).length;
        const again = yield* publishSettled(ctx, input);
        const after = (yield* eventsOf(ctx.cycleId)).length;
        repeats.push([first, again, before, after]);
      }
      return repeats;
    }),
  );
  for (const [first, again, before, after] of result) {
    expect(again).toEqual(first);
    expect(after).toBe(before);
  }
});

test.each(["plan", "batches", "manifest"] as const)(
  "a publication stopped after its %s and run again later writes the same packets and bytes",
  async (stop: PublicationStop) => {
    const cycleId = mintUlid();
    const runId = mintUlid();
    const { a, b, c } = threeBatches();
    const first = scratch({ cycleId });
    const expected = await first.run(
      Effect.gen(function* () {
        const ctx = first.ctx({ runId, startedAt: T - 1_000 });
        yield* atTime(T)(publishSettled(ctx, inputOf([a])));
        yield* atTime(T + 10)(publishSettled(ctx, inputOf([b])));
        yield* atTime(T + 20)(
          publishSettled(ctx, inputOf([c], { ending: true })),
        );
        return yield* observed(ctx);
      }),
    );
    const store = scratch({ cycleId });
    const replayed = await store.run(
      Effect.gen(function* () {
        const ctx = store.ctx({ runId, startedAt: T - 1_000 });
        yield* atTime(T)(publishSettled(ctx, inputOf([a])));
        const stopped = yield* Effect.exit(
          atTime(T + 10)(publishSettledForTest(ctx, inputOf([b]), stop)),
        );
        // Run again at another time: what the stored plan fixed does not move with the clock.
        yield* atTime(T + 15)(publishSettled(ctx, inputOf([b])));
        yield* atTime(T + 20)(
          publishSettled(ctx, inputOf([c], { ending: true })),
        );
        return { stopped: stopped._tag, ...(yield* observed(ctx)) };
      }),
    );
    expect(replayed.stopped).toBe("Failure");
    expect(replayed.packets).toEqual(expected.packets);
    expect(replayed.keyed).toEqual(expected.keyed);
  },
);

// The interrupted-publish check is the only thing that tells a dropped review what it left
// unpublished. Stopped at each point inside a publication, it names exactly the batches no packet
// of the sequence holds: none before the batch is appended or once the packet stands, the new
// batch between; and a later sequence's staged batches before its ending.
test.each([
  ["plan", []],
  ["batches", ["Guards"]],
  ["manifest", ["Guards"]],
  ["packet", []],
  ["staged", ["Retry policy", "Guards"]],
] as const)(
  "after a stop at %s the interrupted-publish check names %p",
  async (point, titles) => {
    const store = scratch();
    const { a, b, c } = threeBatches();
    const result = await store.run(
      Effect.gen(function* () {
        let ctx = store.ctx();
        let stopped: string | undefined;
        yield* publishSettled(
          ctx,
          point === "staged"
            ? inputOf([a, b, c], { ending: true })
            : inputOf([a]),
        );
        if (point === "staged") {
          ctx = store.ctx({ runKey: "d".repeat(64) });
          yield* publishSettled(ctx, inputOf([a]));
          yield* publishSettled(ctx, inputOf([b]));
        } else
          stopped = (yield* Effect.exit(
            publishSettledForTest(ctx, inputOf([b]), point),
          ))._tag;
        const named = yield* unpublishedBatches({
          cycleId: ctx.cycleId,
          runKey: ctx.runKey,
          runId: ctx.runId,
        });
        const recorded = (yield* eventsOf(
          ctx.cycleId,
          "batch.recorded@1",
        )) as Array<Extract<RecordEvent, { kind: "batch.recorded@1" }>>;
        const titleOf = new Map(recorded.map((e) => [e.id, e.payload.title]));
        return { stopped, titles: named.map((n) => titleOf.get(n.eventId)) };
      }),
    );
    expect(result.stopped).toBe(point === "staged" ? undefined : "Failure");
    expect(result.titles).toEqual([...titles]);
  },
);

// What a stored plan fixed is published first; batches a replay adds go to the next one.
test("a replay holding more batches than its stored plan publishes the plan's first", async () => {
  const store = scratch();
  const { a, b, c } = threeBatches();
  const result = await store.run(
    Effect.gen(function* () {
      const ctx = store.ctx();
      yield* publishSettled(ctx, inputOf([a]));
      yield* Effect.exit(publishSettledForTest(ctx, inputOf([b]), "plan"));
      const summary = yield* publishSettled(
        ctx,
        inputOf([b, c], { ending: true }),
      );
      const packets = yield* packetsOf(ctx.cycleId);
      const manifests = [];
      for (const packet of packets) manifests.push(yield* manifestOf(packet));
      return { summary, packets, manifests };
    }),
  );
  const titles = result.manifests.map((m) =>
    m.batches.map((batch) => batch["batch"]),
  );
  expect(result.packets.map((p) => p.payload.ordinal)).toEqual([1, 2, 3]);
  expect(titles[1]).toHaveLength(2);
  expect(titles[2]).toHaveLength(3);
  expect(titles[2]!.slice(0, 2)).toEqual(titles[1]!);
  expect(result.packets.map((p) => p.payload.complete)).toEqual([
    false,
    false,
    true,
  ]);
  expect(result.summary.publications.map((p) => p.ordinal)).toEqual([2, 3]);
  expect(result.summary.packetEventId).toBe(result.packets[2]!.id);
});

// Nothing changes under a person who is reading. A published batch handed in again is frozen.
test("a frozen batch handed in again is not written again", async () => {
  const store = scratch();
  const { a, b } = threeBatches();
  const changed: SettledBatch = { ...a, title: "Retry policy, renamed" };
  const result = await store.run(
    Effect.gen(function* () {
      const ctx = store.ctx();
      yield* publishSettled(ctx, inputOf([a]));
      const summary = yield* publishSettled(ctx, inputOf([changed, b]));
      return {
        summary,
        batches: yield* eventsOf(ctx.cycleId, "batch.recorded@1"),
        read: yield* PublishedPackets.readStanding(ctx.cycleId),
      };
    }),
  );
  expect(result.batches).toHaveLength(2);
  expect(result.summary.frozen).toHaveLength(1);
  if (result.read?.kind === "packet.published@2")
    expect(
      result.read.batches.map((batch) => batch.recorded?.payload.title),
    ).toEqual(["Retry policy", "Guards"]);
});

// Two callers on one base share one publication; neither writes its own.
test("two concurrent callers on the same base write one packet", async () => {
  const store = scratch();
  const { a, b, c } = threeBatches();
  const result = await store.run(
    Effect.gen(function* () {
      const ctx = store.ctx();
      yield* publishSettled(ctx, inputOf([a]));
      const [one, two] = yield* Effect.all(
        [publishSettled(ctx, inputOf([b])), publishSettled(ctx, inputOf([b]))],
        { concurrency: 2 },
      );
      const afterSame = yield* packetsOf(ctx.cycleId);
      // Different batches on one base: one shared plan, then the other caller's batch next; no
      // manifest misses a batch another packet holds.
      const [three, four] = yield* Effect.all(
        [
          publishSettled(ctx, inputOf([c])),
          publishSettled(ctx, inputOf([a, c])),
        ],
        { concurrency: 2 },
      );
      const packets = yield* packetsOf(ctx.cycleId);
      const manifests = [];
      for (const packet of packets) manifests.push(yield* manifestOf(packet));
      return { one, two, afterSame, three, four, packets, manifests };
    }),
  );
  expect(result.afterSame).toHaveLength(2);
  expect(result.one).toEqual(result.two);
  expect(result.packets).toHaveLength(3);
  for (const [i, manifest] of result.manifests.entries())
    if (i > 0)
      expect(
        manifest.batches.slice(0, result.manifests[i - 1]!.batches.length),
      ).toEqual(result.manifests[i - 1]!.batches);
  expect(result.manifests[2]!.batches).toHaveLength(3);
});

// Nothing changes under a person who is reading. Another configuration's review of the same
// cycle stages its batches and publishes one packet when it ends, superseding the standing one.
test("a later sequence in the cycle writes no packet until its ending call", async () => {
  const store = scratch();
  const recordedAt = Date.now();
  const { a, b, c } = threeBatches();
  const result = await store.run(
    Effect.gen(function* () {
      const first = store.ctx();
      yield* publishSettled(first, inputOf([a, b, c], { ending: true }));
      const standing = yield* PublishedPackets.standingPacketId(first.cycleId);
      const later = store.ctx({ runKey: "d".repeat(64) });
      // Only a published reading keeps proof. Its plain ID need not be an uppercase wire reference.
      const proof = yield* testProof(
        mintUlid().toLowerCase(),
        "observed",
        later.range,
      );
      // A rejected claim can cite proof beyond the bounded reading excerpt.
      const rejected = yield* testProof(
        mintUlid(),
        "second observation",
        later.range,
      );
      yield* Log.append([proof, rejected]);
      a.units[0]!.guided = {
        rows: [
          {
            row: "D1",
            text: "Outcome",
            basis: "done-when",
            status: "no-evidence",
            does: "Testing",
            evidence: [],
            reading: { text: "Observed", cites: [proof.id] },
            rejections: [
              { claimId: "other", reason: "refuted", proofIds: [rejected.id] },
            ],
          },
        ],
      };
      const retention = Effect.map(
        Proofs.byIds([proof.id]),
        (saved) => saved.get(proof.id)?.artefact.retention,
      );
      const staged = [
        yield* publishSettled(later, inputOf([a])),
        yield* publishSettled(later, inputOf([b])),
      ];
      expect(yield* retention).toBe("raw-capture");
      expect(
        (yield* Proofs.byIds([rejected.id])).get(rejected.id)?.artefact
          .retention,
      ).toBe("raw-capture");
      const between = yield* PublishedPackets.standingPacketId(first.cycleId);
      const packetsBetween = (yield* packetsOf(first.cycleId)).length;
      const unpublished = yield* unpublishedBatches({
        cycleId: later.cycleId,
        runKey: later.runKey,
        runId: later.runId,
      });
      // A wall-clock correction must not make already recorded evidence disappear.
      const ending = yield* atTime(recordedAt - 1_000)(
        publishSettled(later, inputOf([c], { ending: true })),
      );
      expect(yield* retention).toBe("durable");
      expect(
        (yield* Proofs.byIds([rejected.id])).get(rejected.id)?.artefact
          .retention,
      ).toBe("durable");
      const packets = yield* packetsOf(first.cycleId);
      const read = yield* PublishedPackets.readStanding(first.cycleId);
      return {
        standing,
        staged,
        between,
        packetsBetween,
        unpublished,
        ending,
        packets,
        read,
      };
    }).pipe(atTime(recordedAt)),
  );
  expect(result.between).toBe(result.standing!);
  expect(result.packetsBetween).toBe(1);
  expect(result.staged.map((s) => s.packetEventId)).toEqual([null, null]);
  expect(result.unpublished).toHaveLength(2);
  expect(result.packets).toHaveLength(2);
  const last = result.packets[1]!;
  expect(last.causation?.supersedes).toBe(result.standing!);
  expect(last.payload.ordinal).toBe(1);
  expect(last.payload.added.batches).toBe(3);
  expect(result.ending.packetEventId).toBe(last.id);
  expect(result.read?.eventId).toBe(last.id);
  expect(result.read?.complete).toBe(true);
});

// A later complete listing cannot tell what an earlier run's batches saw.
test.each(["failed", "truncated"])(
  "one %s listing stays with the original run’s batches after a follow-on",
  async (problem) => {
    const store = scratch();
    const { a, b, c } = threeBatches();
    const kind = `proof-listing-${problem}`;
    const result = await store.run(
      Effect.gen(function* () {
        const first = store.ctx();
        const gaps = [
          {
            key: kind,
            kind,
            detail: `The proof listing was ${problem}.`,
          },
        ];
        yield* publishSettled(first, inputOf([a], { gaps }));
        yield* publishSettled(first, inputOf([b], { gaps }));
        const next = store.ctx();
        yield* publishSettled(next, inputOf([c], { ending: true }));
        return {
          first: first.runId,
          next: next.runId,
          logs: first.log
            .read()
            .filter((row) => row.type === "gap" && row["kind"] === kind),
          packets: yield* Effect.forEach(
            yield* packetsOf(first.cycleId),
            manifestOf,
          ),
          packet: yield* PublishedPackets.readStanding(first.cycleId),
        };
      }),
    );
    expect(result.logs).toHaveLength(1);
    expect(result.packets).toHaveLength(3);
    const listed = result.packets.map((packet) =>
      packet.gaps.filter((gap) => gap.kind === kind),
    );
    expect(listed[0]).toHaveLength(1);
    expect(listed).toEqual([listed[0]!, listed[0]!, listed[0]!]);
    if (result.packet?.kind !== "packet.published@2")
      throw new Error("Missing published review");
    expect(
      result.packet.gaps
        .filter((gap) => gap.payload.kind === kind)
        .map((gap) => gap.attribution.runId),
    ).toEqual([result.first]);
    expect(
      result.packet.batches.map((batch) => batch.publishedBy?.runId),
    ).toEqual([result.first, result.first, result.next]);
  },
);

// Old Assess classes could span batches. An independent assessment on a follow-on run cannot
// move their single unanchored checkpoint or lose its own, in either path order.
test("a follow-on keeps the original placement of spanning and independent assessments", async () => {
  const store = scratch();
  const batch = (path: string) => {
    const change = section({
      label: path,
      path,
      name: path,
      where: { startLine: 1, endLine: 1 },
      ranges: lines(path, 1, 1),
      lane: "human-required",
    });
    change.entry.assess!.easeOfValidation.requirements.push({
      requirement: "Both messages name the caller.",
      anchors: [],
      cites: [],
      kinds: ["log"],
      proof: [],
      agree: true,
      testable: true,
      sources: [],
      coverage: "missing",
    });
    return batchOf(
      path,
      [path],
      [change],
      [unit(path, "human-required", [change])],
    );
  };
  const independent = (path: string) => ({
    ...batch(path),
    checkpointScope: "batch" as const,
  });
  const input = (batches: SettledBatch[], ending = false) =>
    inputOf(batches, { totals: { batches: 4, sections: 4 }, ending });
  const packets = await store.run(
    Effect.gen(function* () {
      const first = store.ctx();
      yield* publishSettled(first, input([batch("b"), batch("c")]));
      const next = store.ctx();
      yield* publishSettled(next, input([independent("d")]));
      yield* publishSettled(next, input([independent("a")], true));
      return yield* Effect.forEach(yield* packetsOf(first.cycleId), (event) =>
        PublishedPackets.readExact(event.id),
      );
    }),
  );
  const homes = packets.map((packet) =>
    packet?.kind === "packet.published@2"
      ? packet.batches.flatMap(({ units }) =>
          units.flatMap((unit) =>
            unit.checkpoints.map(() => unit.sections[0]!.parts.path),
          ),
        )
      : [],
  );
  expect(homes).toEqual([["b"], ["b", "d"], ["b", "d", "a"]]);
});

// A follow-on run continues its sequence: its first packet starts with the earlier run's
// batches, verbatim, published by that run.
test("a follow-on run with the same run key continues the chain", async () => {
  const store = scratch();
  const { a, b, c } = threeBatches();
  const result = await store.run(
    Effect.gen(function* () {
      const earlier = store.ctx();
      yield* publishSettled(earlier, inputOf([a]));
      yield* publishSettled(earlier, inputOf([b]));
      const before = yield* packetsOf(earlier.cycleId);
      const next = store.ctx();
      yield* publishSettled(next, inputOf([c], { ending: true }));
      const packets = yield* packetsOf(earlier.cycleId);
      const manifests = [];
      for (const packet of packets) manifests.push(yield* manifestOf(packet));
      return { earlier, next, before, packets, manifests };
    }),
  );
  const [, second, third] = result.manifests;
  expect(third!.batches.slice(0, 2)).toEqual(second!.batches);
  expect(
    third!.batches.map(
      (batch) => (batch["publishedBy"] as { runId: string }).runId,
    ),
  ).toEqual([result.earlier.runId, result.earlier.runId, result.next.runId]);
  expect(result.packets[2]!.causation?.supersedes).toBe(result.before[1]!.id);
  expect(result.packets[2]!.attribution.runId).toBe(result.next.runId);
  expect(result.packets[2]!.payload.complete).toBe(true);
});
