import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  Blobs,
  Lineage,
  Log,
  canonicalJson,
  mintUlid,
  sha256Hex,
} from "../src/index.ts";
import { contentLayer, storeContent } from "./new-shape-support.ts";
import { newShapeReview, reviewEvents } from "./review-fixtures.ts";
import {
  agent,
  freshLocation,
  headOid,
  human,
  removeTemporaryDirectories,
  runOn,
} from "./support.ts";

afterAll(removeTemporaryDirectories);

const range = { baseRef: "refs/heads/main", baseOid: "b".repeat(40), headOid };
const at = "2026-11-12T10:00:00.000Z";

const opened = (cycleId: string, head: string, baseRef = range.baseRef) => ({
  id: mintUlid(),
  kind: "cycle.opened@1",
  idempotencyKey: `cycle:${cycleId}`,
  actor: agent,
  occurredAt: at,
  attribution: { cycleId, range: { ...range, baseRef, headOid: head } },
  payload: {},
});
const origin = (cycleId: string, head: string, chat: number) => ({
  id: mintUlid(),
  kind: "review.origin-recorded@1",
  idempotencyKey: `origin:${cycleId}`,
  actor: agent,
  occurredAt: at,
  attribution: { cycleId, range: { ...range, headOid: head } },
  payload: {
    identity: sha256Hex(`origin:${cycleId}`),
    origin: { kind: "channel", host: "h", channel: "review", chat, items: [] },
  },
});
const decision = (
  actor: string,
  cycleId: string,
  unitId: string,
  supersedes?: string,
) => ({
  id: mintUlid(),
  kind: "disposition.recorded@2",
  idempotencyKey: `decide:${mintUlid()}`,
  actor,
  occurredAt: at,
  attribution: { cycleId, unitIds: [unitId] },
  ...(supersedes === undefined ? {} : { causation: { supersedes } }),
  payload: {
    verdict: "approve",
    reviewedHeadOid: headOid,
    restsOn: [],
    proof: [],
  },
});

/**
 * One store: an old-shape review (its own cycle, a manifest Records holds), then a new-shape one
 * (newer cycle) whose small unit's sections blob is not held, both opened on one base ref.
 */
const setup = async () => {
  const location = freshLocation();
  const old = reviewEvents();
  const events = [...old.structure, ...Object.values(old.comments)];
  const onUnit = (unitId: string) =>
    events
      .filter((e) =>
        (
          e.attribution as { unitIds?: ReadonlyArray<string> } | undefined
        )?.unitIds?.includes(unitId),
      )
      .map((e) => ({ kind: e.kind, id: e.id }));
  const fixture = newShapeReview();
  const packets = await runOn(
    location,
    Effect.gen(function* () {
      const blobs = yield* Blobs.BlobStore;
      const manifest = yield* blobs.put({
        bytes: new TextEncoder().encode(
          canonicalJson({
            batches: [
              {
                batch: "b1",
                batchId: old.batchId,
                units: old.units.map((unitId, n) => ({
                  unit: `b1.u${n + 1}`,
                  unitId,
                  events: onUnit(unitId),
                })),
                events: [],
              },
            ],
          }),
        ),
        mediaType: "application/json",
        retention: "durable",
      });
      const oldPacket = {
        ...old.packet,
        refs: [{ ref: `blob:${manifest.blob.hash}`, role: "manifest" }],
      };
      yield* storeContent(fixture, ["sections:Small file"]);
      yield* Log.append([
        ...old.registrations,
        ...old.structure,
        ...Object.values(old.comments),
        oldPacket,
        ...fixture.all.filter((e) => e.kind !== "actor.registered@1"),
      ]);
      return { old: oldPacket.id, fresh: fixture.events.second.id };
    }).pipe(Effect.provide(contentLayer(location))),
  );
  return { location, old, fixture, packets };
};

const yes = () => Effect.succeed(true);
/** Who `lastActs` carries a decision for, asked of each old-shape unit alone (no section keys). */
const carriedFor = (units: ReadonlyArray<string>) =>
  Effect.map(
    Lineage.lastActs(
      units.map((unit) => ({ units: [unit], sectionKeys: null })),
    ),
    (answers) =>
      answers.map((answer) =>
        answer.kind === "known"
          ? answer.people.flatMap((p) =>
              p.kind === "carry" ? [p.actorId] : [],
            )
          : "not-known",
      ),
  );
const no = () => Effect.succeed(false);

// After a rebase, the branch identifies its last published review even when the base changed.
test("a rebased cycle selects the newest branch packet unless a review origin matches", async () => {
  const { location, fixture, old, packets } = await setup();
  const baseRef = "refs/heads/lower";
  const branch = "upper";
  const opening = (cycleId: string, branchTipOid: string, name = branch) => ({
    id: mintUlid(),
    kind: "cycle.opened@2",
    idempotencyKey: `read:${cycleId}`,
    actor: agent,
    occurredAt: at,
    attribution: { cycleId },
    payload: { branch: name, branchTipOid, baseRef, baseOid: range.baseOid },
  });
  const result = await runOn(
    location,
    Effect.gen(function* () {
      const empty = mintUlid();
      const rebased = mintUlid();
      const different = mintUlid();
      const sharedOrigin = mintUlid();
      const newHead = "c".repeat(40);
      yield* Log.append([
        opening(old.cycleId, headOid),
        opening(fixture.cycleId, headOid),
        opening(empty, newHead),
        opened(empty, newHead, baseRef),
        opening(rebased, newHead),
        opened(rebased, newHead, baseRef),
        opening(different, newHead, "other"),
        opened(different, newHead, baseRef),
        opening(sharedOrigin, newHead),
        opened(sharedOrigin, newHead, baseRef),
        origin(old.cycleId, headOid, 7),
        origin(sharedOrigin, newHead, 7),
      ]);
      return {
        rebased: yield* Lineage.earlierReview({
          cycleId: rebased,
          isAncestor: no,
        }),
        different: yield* Lineage.earlierReview({
          cycleId: different,
          isAncestor: no,
        }),
        origin: yield* Lineage.earlierReview({
          cycleId: sharedOrigin,
          isAncestor: no,
        }),
        oldest: yield* Lineage.earlierReview({
          cycleId: old.cycleId,
          isAncestor: no,
        }),
      };
    }).pipe(Effect.provide(contentLayer(location))),
  );
  const expected = [
    { packetId: packets.fresh, cycleId: fixture.cycleId, sameCycle: false },
  ];
  expect(result.rebased).toEqual(expected);
  expect(result.oldest).toEqual([
    { packetId: packets.old, cycleId: old.cycleId, sameCycle: true },
  ]);
  expect(result.different).toEqual([]);
  expect(result.origin).toEqual([
    { packetId: packets.old, cycleId: old.cycleId, sameCycle: false },
  ]);
});

test("the earlier review is the newest cycle sharing the review origin, else an ancestor on the same base", async () => {
  const { location, fixture, old, packets } = await setup();
  const result = await runOn(
    location,
    Effect.gen(function* () {
      // The new-shape cycle shares a chat with a later cycle; the old-shape one does not.
      yield* Log.append([origin(fixture.cycleId, headOid, 7)]);
      const byOrigin = mintUlid();
      yield* Log.append([
        opened(byOrigin, "c".repeat(40)),
        origin(byOrigin, "c".repeat(40), 7),
      ]);
      const byAncestry = mintUlid();
      yield* Log.append([opened(byAncestry, "d".repeat(40))]);
      const elsewhere = mintUlid();
      yield* Log.append([
        opened(elsewhere, "e".repeat(40), "refs/heads/other"),
      ]);
      const asked: Array<[string, string]> = [];
      const recording = (ancestor: string, descendant: string) =>
        Effect.sync(() => {
          asked.push([ancestor, descendant]);
          return true;
        });
      return {
        byOrigin: yield* Lineage.earlierReview({
          cycleId: byOrigin,
          isAncestor: no,
        }),
        byAncestry: yield* Lineage.earlierReview({
          cycleId: byAncestry,
          isAncestor: recording,
        }),
        asked,
        notAncestor: yield* Lineage.earlierReview({
          cycleId: byAncestry,
          isAncestor: no,
        }),
        elsewhere: yield* Lineage.earlierReview({
          cycleId: elsewhere,
          isAncestor: yes,
        }),
        sameCycle: yield* Lineage.earlierReview({
          cycleId: fixture.cycleId,
          isAncestor: yes,
        }),
      };
    }).pipe(Effect.provide(contentLayer(location))),
  );
  expect(result.byOrigin).toEqual([
    { packetId: packets.fresh, cycleId: fixture.cycleId, sameCycle: false },
  ]);
  expect(result.byAncestry).toEqual([
    { packetId: packets.fresh, cycleId: fixture.cycleId, sameCycle: false },
  ]);
  expect(result.asked).toEqual([[headOid, "d".repeat(40)]]);
  expect(result.notAncestor).toEqual([]);
  expect(result.elsewhere).toEqual([]);
  // In its own cycle: the packet of record it would supersede, then the old-shape cycle before it.
  expect(result.sameCycle).toEqual([
    { packetId: packets.fresh, cycleId: fixture.cycleId, sameCycle: true },
    { packetId: packets.old, cycleId: old.cycleId, sameCycle: false },
  ]);
});

const retraction = (
  actor: string,
  cycleId: string,
  unitId: string,
  target: string,
) => ({
  id: mintUlid(),
  kind: "disposition.retracted@1",
  idempotencyKey: `retract:${target}`,
  actor,
  occurredAt: at,
  attribution: { cycleId, unitIds: [unitId] },
  causation: { supersedes: target },
  payload: {},
});

// Why: a retraction counts as the person's last act only when it withdrew the decision that stood
// for them, the one `Dispositions.current` names; a retraction of an older decision that did not
// stand must leave the newer one deciding the unit, or the next review asks the person again.
test("a retraction of a person's decision that did not stand is no act; one of the decision that stood is", async () => {
  const { location, old } = await setup();
  const result = await runOn(
    location,
    Effect.gen(function* () {
      const [u1, u2, u3] = old.units;
      // On u1: two decisions, neither replacing the other, then a retraction of the older.
      const a1 = decision(human, old.cycleId, u1);
      const a2 = decision(human, old.cycleId, u1);
      const aRetract = retraction(human, old.cycleId, u1, a1.id);
      // On u2: two decisions that both replace the first, then a retraction of the older of them.
      const b0 = decision(human, old.cycleId, u2);
      const b1 = decision(human, old.cycleId, u2, b0.id);
      const b2 = decision(human, old.cycleId, u2, b0.id);
      const bRetract = retraction(human, old.cycleId, u2, b1.id);
      // On u3: two decisions, then a retraction of the newer, the one that stood.
      const c1 = decision(human, old.cycleId, u3);
      const c2 = decision(human, old.cycleId, u3);
      const cRetract = retraction(human, old.cycleId, u3, c2.id);
      yield* Log.append([
        a1,
        a2,
        aRetract,
        b0,
        b1,
        b2,
        bRetract,
        c1,
        c2,
        cRetract,
      ]);
      return yield* carriedFor([u1, u2, u3]);
    }).pipe(Effect.provide(contentLayer(location))),
  );
  // On u1 and u2 the decision that stood is untouched; on u3 the retraction withdrew it and is
  // the person's last act, though their older decision is still current.
  expect(result).toEqual([[human], [human], []]);
});

/** Three IDs minted in one millisecond, in ID order, each after every ID minted before them. */
const sameMillisecond = () => {
  for (;;) {
    const ids = [mintUlid(), mintUlid(), mintUlid()] as const;
    if (ids.every((id) => id.slice(0, 10) === ids[0].slice(0, 10))) return ids;
  }
};

// Why: a retraction is appended only after its target, but its ID can sort before it (minted in
// the same millisecond on another process, or on a clock behind the publisher's). Which decision
// stood when the person retracted, and whether their last act is a decision, must follow the
// order the store appended them, or a withdrawn decision decides the unit again.
test("a retraction whose ID sorts before the decision it withdrew still withdraws it", async () => {
  const { location, old } = await setup();
  const result = await runOn(
    location,
    Effect.gen(function* () {
      const [u1, u2] = old.units;
      // On u1: two live approvals, then a retraction of the newer whose ID sorts between them.
      const [a1, aRetract, a2] = sameMillisecond();
      // On u2: the same, the retraction's ID sorting before both approvals.
      const [bRetract, b1, b2] = sameMillisecond();
      yield* Log.append([
        { ...decision(human, old.cycleId, u1), id: a1 },
        { ...decision(human, old.cycleId, u1), id: a2 },
        { ...decision(human, old.cycleId, u2), id: b1 },
        { ...decision(human, old.cycleId, u2), id: b2 },
      ]);
      const decided = yield* carriedFor([u1, u2]);
      yield* Log.append([
        { ...retraction(human, old.cycleId, u1, a2), id: aRetract },
        { ...retraction(human, old.cycleId, u2, b2), id: bRetract },
      ]);
      return { decided, retracted: yield* carriedFor([u1, u2]) };
    }).pipe(Effect.provide(contentLayer(location))),
  );
  // The retraction withdrew the decision that stood: the person's last act on each unit.
  expect(result).toEqual({ decided: [[human], [human]], retracted: [[], []] });
});

// Why: a person's last act on the same unchanged change decides. Withdrawn through its copy on a
// later review's unit that lineage names unchanged from it, the decision no longer decides the
// unit it was recorded on, so a reader of that unit asks the person again rather than treating it
// as decided.
test("a decision withdrawn through its carried copy no longer decides the unit it was recorded on", async () => {
  const { location, old, fixture } = await setup();
  const result = await runOn(
    location,
    Effect.gen(function* () {
      const [u1] = old.units;
      const approved = decision(human, old.cycleId, u1);
      const copy = {
        id: mintUlid(),
        kind: "disposition.carried@1",
        idempotencyKey: `carried:${approved.id}`,
        actor: human,
        occurredAt: at,
        attribution: {
          cycleId: fixture.cycleId,
          unitIds: [fixture.units.large],
        },
        payload: {
          verdict: "approve",
          reviewedHeadOid: headOid,
          restsOn: [],
          proof: [],
          lineage: "carried",
          from: {
            review: "earlier",
            cycle: old.cycleId,
            head: headOid,
            judgement: approved.id,
            output: mintUlid(),
            savedMs: 0,
          },
        },
      };
      // The lineage the publisher writes with every copy: the later unit is unchanged from u1.
      const linked = {
        id: mintUlid(),
        kind: "lineage.recorded@1",
        idempotencyKey: `lineage:${fixture.units.large}:${u1}`,
        actor: agent,
        occurredAt: at,
        attribution: {
          cycleId: fixture.cycleId,
          unitIds: [fixture.units.large, u1],
        },
        payload: {
          from: [
            {
              unitId: u1,
              cycleId: old.cycleId,
              relation: "unchanged",
              unchanged: 1,
              changed: 0,
              lane: null,
            },
          ],
        },
      };
      const withdrawal = retraction(
        human,
        fixture.cycleId,
        fixture.units.large,
        copy.id,
      );
      yield* Log.append([approved, linked, copy]);
      const decided = yield* carriedFor([u1]);
      yield* Log.append([withdrawal]);
      return { decided, withdrawn: yield* carriedFor([u1]) };
    }).pipe(Effect.provide(contentLayer(location))),
  );
  expect(result).toEqual({ decided: [[human]], withdrawn: [[]] });
});
