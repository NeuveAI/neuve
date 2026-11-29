// A renamed file owns its removed lines under the old path and its added lines under the new one:
// a comment carried to the next review cycle keeps its line anchor on either side.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Effect, Layer } from "effect";
import {
  Blobs,
  Computations,
  Log,
  PublishedPackets,
  Store,
  mintUlid,
  sha256Hex,
  storeLocationIn,
} from "@neuve/records-core";
import { UnitSections } from "@neuve/records-schema";
import { graphTestPrerequisite } from "../../../scripts/graph-test-prerequisite.ts";
import { outlineExecutable } from "../src/graph-outline.ts";
import { runReview, toolTurn, type Answer } from "./fixtures/pi-review.ts";

const directory = mkdtempSync(join(tmpdir(), "pi-review-carried-rename-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const fn = (name: string, value: number) =>
  `export function ${name}(input: number) {\n  const scaled = input * ${value};\n  return scaled + ${value};\n}\n`;
const kept = ["first", "second", "third", "fourth"].map((n, i) => fn(n, i + 2));
const base = {
  "src/old.ts": [kept[0], kept[1], fn("gone", 9), kept[2], kept[3]].join("\n"),
};
const head = {
  "src/old.ts": null,
  "src/new.ts": [...kept, fn("added", 7)].join("\n"),
};

const answerer = (): Answer => {
  let turn = 0;
  return (agent, _messages, hunks) => {
    const submit = (
      name: string,
      args: Parameters<typeof toolTurn>[0][number]["args"],
    ) => toolTurn([{ name, id: `${agent}-${++turn}`, args }]);
    if (agent === "frame")
      return submit("submit_frame", {
        goal: "Move the scaling functions",
        stratum: "nothing",
        sourceIds: [],
        doneWhen: [
          { text: "They are moved.", candidateId: null, sectionId: null },
        ],
      });
    if (agent === "map")
      return submit("submit_map", {
        groups: [
          {
            label: "Move scaling",
            why: "The file is renamed and its functions change.",
            tier: "core",
            doneWhen: ["D1"],
            entries: hunks.map((_, i) => `f${i + 1}`),
          },
        ],
      });
    if (agent.startsWith("assess."))
      return submit("submit_assess", {
        classes: [],
        factors: [],
        requirements: [],
        impact: [],
      });
    if (agent.startsWith("lane-review."))
      return submit("submit_review", {
        files: [],
        sections: { a: [], r: [], u: [] },
        comments: [],
        unsure: [],
        notAsked: [],
        crossBatchClaims: [],
      });
    if (agent.startsWith("brief.") || agent.startsWith("digest."))
      return fauxAssistantMessage("No briefing.");
    throw new Error(`No fixture answer for ${agent}`);
  };
};

const location = storeLocationIn(join(directory, "store"));
const storeLayer = Computations.layer.pipe(
  Layer.provideMerge(Blobs.layer(location)),
  Layer.provideMerge(Store.layer(location, { create: true })),
  Layer.provideMerge(BunFileSystem.layer),
);
const records = <A, E>(
  program: Effect.Effect<A, E, Layer.Success<typeof storeLayer>>,
) => Effect.runPromise(Effect.provide(program, storeLayer));

const email = "ana@example.com";
const person = sha256Hex(`neuve-actor/1\u0000human\u0000${email}`);
const event = (kind: string, rest: Record<string, unknown>) => ({
  id: mintUlid(),
  kind,
  idempotencyKey: `test:${mintUlid()}`,
  actor: person,
  occurredAt: new Date().toISOString(),
  ...rest,
});

/** One review cycle of the renamed range, and each published unit with its sections. */
const cycle = async (
  cycleId: string,
  earlier?: { baseOid: string; headOid: string },
) => {
  let range = earlier;
  const result = await runReview({
    directory,
    base,
    head,
    message: "Move the scaling functions",
    answer: answerer(),
    cycleId,
    ...(earlier === undefined ? {} : { range: earlier }),
    configure: async ({ baseOid, headOid, config }) => {
      range = { baseOid, headOid };
      await records(
        Log.append([
          event("cycle.opened@1", {
            attribution: {
              cycleId,
              range: { baseRef: "main", baseOid, headOid },
            },
            payload: {},
          }),
        ]),
      );
      return config;
    },
  });
  const packet = await records(PublishedPackets.readStanding(cycleId));
  if (packet?.kind !== "packet.published@2") throw new Error("no packet");
  const units = [];
  for (const unit of packet.batches.flatMap((batch) => batch.units)) {
    const recorded = result.publicationHistory
      .map((row) => row.event)
      .findLast(
        (e) =>
          e.kind === "unit.recorded@3" &&
          e.attribution.unitIds[0] === unit.unitId,
      );
    if (recorded?.kind !== "unit.recorded@3") throw new Error("no unit");
    const { sections } = UnitSections.parse(
      await result.readBlob(recorded.refs[0].ref.slice("blob:".length)),
    );
    units.push({ ...unit, sections });
  }
  return { units, gaps: packet.batches.flatMap((b) => b.gaps), range: range! };
};

// Without the built Graph engine every section has no span, and no anchor is carried at all.
const graph = graphTestPrerequisite({
  available: existsSync(outlineExecutable()),
  message:
    "Graph engine is missing at apps/neuve-graph/entire-graph. Run `bun run build:graph` from the workspace root.",
});

const twoCycles = async () => {
  graph.require();
  await records(
    Effect.andThen(
      Store.prepareForWrite,
      Log.append([
        event("actor.registered@1", {
          payload: { actorKind: "human", harness: "git", email },
        }),
      ]),
    ),
  );
  const firstId = mintUlid();
  const first = await cycle(firstId);
  // The first owned line of a section on the old side, and of one on the new side.
  const anchored = (side: "old" | "new") => {
    for (const unit of first.units)
      for (const { parts, ownedRanges } of unit.sections) {
        const range = ownedRanges[0]!;
        if (
          parts.side === side &&
          range.kind === "lines" &&
          range.side === side
        )
          return {
            unitId: unit.unitId,
            anchor: {
              path: range.path,
              side,
              startLine: range.startLine,
              endLine: range.startLine,
            },
          };
      }
    throw new Error(`no ${side}-side section`);
  };
  const removed = anchored("old");
  const added = anchored("new");
  expect([removed.anchor.path, added.anchor.path]).toEqual([
    "src/old.ts",
    "src/new.ts",
  ]);
  for (const unitId of new Set([removed.unitId, added.unitId])) {
    const attribution = { cycleId: firstId, unitIds: [unitId] };
    const comments = [removed, added]
      .filter((r) => r.unitId === unitId)
      .map((r) =>
        event("comment.recorded@2", {
          attribution,
          payload: { body: "Keep this.", anchor: r.anchor },
        }),
      );
    await records(
      Log.append([
        ...comments,
        event("disposition.recorded@2", {
          attribution,
          payload: {
            verdict: "request-changes",
            reviewedHeadOid: first.range.headOid,
            restsOn: comments.map((c) => c.id),
            proof: [],
          },
        }),
      ]),
    );
  }

  const second = await cycle(mintUlid(), first.range);
  const carried = second.units.flatMap((unit) =>
    unit.comments.flatMap((c) =>
      c.kind === "comment.carried@1" ? [c.payload.anchor] : [],
    ),
  );
  expect(carried).toHaveLength(2);
  expect(carried).toEqual(
    expect.arrayContaining([removed.anchor, added.anchor]),
  );
  expect(
    second.gaps.filter(
      (gap) => gap.payload.kind === "carried-comment-unanchored",
    ),
  ).toEqual([]);
};

test.skipIf(graph.skip)(
  "carried comments on a renamed file keep their line anchors",
  twoCycles,
  60_000,
);
