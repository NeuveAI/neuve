// Why: a review must judge the conditions its cycle recorded, by the ids a proof record names, and
// say so where a reader finds it after the run. Each piece (the recorded list, Frame's rows, the
// proof link, the row's proof state, the run log) is built in a different module, and only a whole
// review shows they agree: a row whose proof names another condition, or a list re-inferred by a
// later model answer, passes every module's own test. These run the production task graph and
// publisher on a committed range with a scripted model, real Records events and real proof records.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Duration, Effect, type Context } from "effect";
import * as TestClock from "effect/testing/TestClock";
import type { FileSystem } from "effect/FileSystem";
import type { SqlClient } from "effect/sql/SqlClient";
import {
  Conditions,
  Computations,
  Identity,
  Log,
  Proofs,
  PublishedPackets,
  Retention,
  mintUlid,
  storeLocationIn as fixtureStore,
  Blobs,
} from "@neuve/records-core";
import * as ReviewScope from "../src/scope.ts";
import { z } from "zod";
import {
  runReview,
  textOf,
  toolTurn,
  type Answer,
} from "./fixtures/pi-review.ts";

/** Set to keep what each case read back from the store and the run log. */
const evidence = process.env.CONDITIONS_EVIDENCE_DIRECTORY;
const directory = mkdtempSync(join(tmpdir(), "pi-review-conditions-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const keep = (name: string, value: unknown) => {
  if (evidence === undefined) return;
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, name), `${JSON.stringify(value, null, 2)}\n`);
};

const base = {
  "src/greet.ts": "export const greet = (name: string) => `Hi`;\n",
};
const head = {
  "src/greet.ts":
    "export const greet = (name: string) => {\n  if (name === '') process.exit(2);\n  return `Hi ${name}`;\n};\n",
};

const LONG = `The greeting stays under the length the terminal shows on one line, ${"whatever the caller's name holds, ".repeat(12)}and says so when it cannot.`;
const STATED = [
  "The greeting command prints the caller's name.",
  "An empty name is refused with exit code 2.",
  "The greeting has no trailing space.",
  LONG,
  "The module exports one function.",
  "The README names the command.",
  "The changelog has an entry.",
];

type Records = Context.Context<
  SqlClient | Blobs.BlobStore | FileSystem | Computations.ComputationStore
>;
/** Runs Records work in the review's own store. */
const runIn =
  (records: Records) =>
  <A, E>(
    effect: Effect.Effect<
      A,
      E,
      SqlClient | Blobs.BlobStore | FileSystem | Computations.ComputationStore
    >,
  ) =>
    Effect.runPromise(effect.pipe(Effect.provide(records)));
const actor = Identity.UNRESOLVED_ACTOR;

/** The scripted model: Frame as given, a Map linking the given rows, and the given row answers. */
type Args = Parameters<typeof toolTurn>[0][number]["args"];
const answerer = (script: {
  readonly frame: Args;
  readonly linked: ReadonlyArray<string>;
  readonly rows: () => Array<Args>;
  readonly assessment?: () => Args;
  readonly defect?: string;
}): Answer => {
  const turns = new Map<string, number>();
  return (agent, _messages, hunks) => {
    const turn = (turns.get(agent) ?? 0) + 1;
    turns.set(agent, turn);
    const submit = (name: string, args: Args) =>
      toolTurn([{ name, id: `${agent}-${turn}`, args }]);
    if (agent === "frame") return submit("submit_frame", script.frame);
    if (agent === "map")
      return submit("submit_map", {
        groups: [
          {
            label: "Greeting",
            why: "The changed function is the greeting.",
            tier: "core",
            doneWhen: [...script.linked],
            entries: hunks.map((_, i) => `f${i + 1}`),
          },
        ],
      });
    if (agent.startsWith("assess."))
      return submit(
        "submit_assess",
        script.assessment?.() ?? {
          classes: [],
          factors: [],
          requirements: [],
          impact: [],
        },
      );
    if (agent.startsWith("lane-review."))
      return submit("submit_review", {
        files: [
          { f: 1, checked: "Read the changed function.", rows: script.rows() },
        ],
        sections: script.defect
          ? { a: [], r: [1], u: [] }
          : { a: [1], r: [], u: [] },
        comments: script.defect
          ? [
              {
                s: 1,
                side: "new",
                start: 2,
                end: 2,
                kind: "defect",
                effect: null,
                t: script.defect,
                cites: ["1n2"],
                fails: "Valid callers get no greeting.",
                row: null,
                evidenceAnchors: [],
              },
            ]
          : [],
        unsure: [],
        notAsked: [],
        crossBatchClaims: [],
      });
    if (agent.startsWith("verify.claim."))
      return submit("submit_verify", {
        decision: "keep",
        reason: script.defect ?? "The records show the greeting check.",
      });
    if (agent.startsWith("brief.") || agent.startsWith("digest."))
      return fauxAssistantMessage("No briefing.");
    throw new Error(`No fixture answer for ${agent}`);
  };
};

const recordedEvents = (records: Records, cycleId: string) =>
  Effect.runPromise(
    Log.history({
      kind: "cycle.conditions-recorded@1",
      cycleId,
      limit: 10,
    }).pipe(Effect.provide(records)),
  );

/** The model calls a review made, by agent. */
const callsOf = (result: Awaited<ReturnType<typeof runReview>>) => {
  const calls: Record<string, number> = {};
  for (const { agent } of result.sent) calls[agent] = (calls[agent] ?? 0) + 1;
  return calls;
};

const judgedRow = (result: Awaited<ReturnType<typeof runReview>>) =>
  result.log.read().filter((row) => row.type === "conditions.judged");

/** A `conditions.judged` row's overall status, or `not-judged`. */
const statusOf = (entry: Record<string, unknown>) =>
  entry["judged"] === true
    ? (entry["overall"] as { status: string }).status
    : "not-judged";

/** Every Guided row the review published, from the delivery content its events name. */
const publishedRows = async (result: Awaited<ReturnType<typeof runReview>>) => {
  const rows: Array<Record<string, unknown>> = [];
  for (const { event } of result.publicationHistory)
    if (
      event.kind === "delivery.recorded@1" &&
      event.payload.content === "guided"
    ) {
      const guided = await result.read(
        event.refs[0]!.ref.slice("computation:".length),
        z.looseObject({ rows: z.array(z.record(z.string(), z.unknown())) }),
      );
      rows.push(...guided.rows);
    }
  return rows;
};

test("a review judges its cycle's recorded conditions by id, and proof counts only for the condition it names", async () => {
  const cycleId = mintUlid();
  let records: Records | undefined;
  const proofs: Record<string, string> = {};
  const hashes: Record<string, string> = {};
  const expire = Effect.gen(function* () {
    yield* TestClock.setTime(Date.now() + Duration.toMillis(Duration.days(31)));
    yield* Retention.prune;
  }).pipe(Effect.provide(TestClock.layer()));
  let ids: ReadonlyArray<string> = [];
  const result = await runReview({
    directory: join(directory, "stated"),
    base,
    head,
    message: "Greet the caller by name",
    cycleId,
    configure: async (input) => {
      records = input.records as unknown as Records;
      const run = runIn(records);
      // The cycle's opening, as a first read that named a plan writes it.
      const opening = await run(
        Conditions.opening({
          cycleId,
          branch: undefined,
          actor,
          occurredAt: new Date().toISOString(),
          stated: {
            conditions: STATED.map((text) => ({
              text,
              source: "checklist" as const,
              sourceRef: {
                path: "plan.md",
                section: "Done when",
                sectionId: null,
              },
            })),
            outOfScope: [],
          },
        }),
      );
      await run(Log.append([opening]));
      ids = opening.payload.conditions.map((entry) => entry.conditionId);
      const prove = async (
        name: string,
        kind: "test-run" | "static-analysis" | "log",
        scopeItem: string | undefined,
      ) => {
        const recorded = await run(
          Proofs.record({
            repository: input.repository,
            mask: (text) => text,
            actorId: actor,
            sessionId: "conditions-fixture",
            input: {
              kind,
              range: `${input.baseOid}..${input.headOid}`,
              claim: `${name}: the check passed.`,
              requirement: `Check ${name}`,
              ...(scopeItem === undefined ? {} : { scopeItem }),
              text: `${name} ok`,
              ownedPaths: ["src/greet.ts"],
            },
          }),
        );
        proofs[name] = recorded.id;
        hashes[name] = recorded.artefact.hash;
      };
      // A pruned record keeps its claim. The two other kinds still have readable observations.
      await prove("name-log", "log", ids[0]);
      await run(expire);
      await prove("name-test", "test-run", ids[0]);
      await prove("name-types", "static-analysis", ids[0]);
      await prove("exit-test", "test-run", ids[1]);
      await prove("listed", "test-run", ids[1]);
      await prove("readme-test", "test-run", ids[5]);
      await prove("readme-log", "log", ids[5]);
      for (const name of ["factor", "requirement", "impact", "unnamed"])
        await prove(name, "static-analysis", undefined);
      return input.config;
    },
    answer: answerer({
      frame: {
        goal: "Greet the caller by name",
        stratum: "nothing",
        sourceIds: [],
        selected: [1, 2, 3, 4, 5],
        outside: [],
      },
      linked: ["D1", "D2", "D3"],
      // Assess can cite an observation without putting it in the requirement's proof list.
      assessment: () => ({
        classes: [
          { S: [1], c: "l", v: "e", F: [0], R: [0], person: null, gaps: null },
        ],
        factors: [
          {
            f: "impact",
            t: "Greeting output changed.",
            cites: [proofs["factor"]!],
          },
        ],
        requirements: [
          {
            t: "Greeting must include the name.",
            kinds: ["test-run"],
            cites: [proofs["requirement"]!],
            testedBy: [],
            testable: true,
            untested: "",
            proof: [],
            agree: true,
          },
        ],
        impact: [
          {
            s: 1,
            effect: "changed",
            t: "Empty names now exit.",
            cites: [proofs["impact"]!],
          },
        ],
      }),
      rows: () => [
        {
          row: "D1",
          reading: "The function returns the name in the greeting.",
          status: "met",
          cites: [
            proofs["name-test"]!,
            proofs["name-types"]!,
            proofs["name-log"]!,
          ],
        },
        {
          row: "D2",
          reading: "An empty name exits with 2.",
          status: "no-evidence",
          cites: [proofs["exit-test"]!],
        },
        {
          row: "D3",
          reading: "The template has no trailing space.",
          status: "no-evidence",
          cites: [],
        },
      ],
    }),
  });
  expect(result.outcome.status).toBe("completed");

  // One event, at the opening, holding every line word for word, the long one whole.
  const events = await recordedEvents(records!, cycleId);
  expect(events).toHaveLength(1);
  const [{ event }] = events as [(typeof events)[number]];
  if (event.kind !== "cycle.conditions-recorded@1") throw new Error("kind");
  expect(event.payload.writtenAt).toBe("cycle-open");
  expect(event.payload.conditions.map((entry) => entry.text)).toEqual(STATED);
  expect(new Set(ids).size).toBe(STATED.length);

  // Frame's rows are the first five recorded lines, unchanged.
  const frame = result.log.read().find((row) => row.type === "frame.result");
  expect(frame?.["doneWhen"]).toEqual(STATED.slice(0, 5));

  // Choosing conditions must not add another model call.
  expect(callsOf(result)["frame"]).toBe(1);

  // Only a request made from the stored answer can show which observations reached Verify.
  const checks = result.sent.filter(({ agent }) =>
    agent.startsWith("verify.claim."),
  );
  expect(checks).toHaveLength(1);
  const task = checks[0]!.messages.find(({ role }) => role === "user")?.content;
  if (typeof task !== "string") throw new Error("Missing claim text");
  expect(task).toContain(STATED[0]!);
  expect(task).toContain("The function returns the name in the greeting.");
  for (const [name, kind] of [
    ["name-test", "test-run"],
    ["name-types", "static-analysis"],
    ["name-log", "log"],
  ] as const) {
    expect(task).toContain(proofs[name]!);
    expect(task).toContain(`"kind":"${kind}"`);
    expect(task).toContain(`Check ${name}`);
    expect(task).toContain(`${name}: the check passed.`);
    expect(task).toContain(name === "name-log" ? "Unavailable." : `${name} ok`);
  }
  expect(task).toContain(
    JSON.stringify([
      proofs["name-test"],
      proofs["name-types"],
      proofs["name-log"],
    ]),
  );
  expect(task).not.toContain("name-log ok");
  expect(task).not.toContain(proofs["exit-test"]!);
  keep("met-check.json", checks);
  const rows = await publishedRows(result);
  const row = (handle: string) => rows.find((entry) => entry["row"] === handle);
  // Verify confirms the records that name this condition.
  expect(row("D1")).toMatchObject({
    status: "met",
    proofState: "proven",
    conditionId: ids[0],
    proofIds: [
      proofs["name-test"],
      proofs["name-types"],
      proofs["name-log"],
    ].sort(),
  });
  // One kind names the condition, and no review has attached it to any file yet: it is judged on
  // the file showing the row, so the record that names it shows, as Thin.
  expect(row("D2")).toMatchObject({
    status: "no-evidence",
    proofState: "thin",
    conditionId: ids[1],
    proofIds: [proofs["exit-test"], proofs["listed"]].sort(),
  });
  // Proof is recorded for the file, none for this condition: the row shows the Lane review's
  // finding and says nothing about proof, since no record stands behind such a statement.
  expect(row("D3")).toMatchObject({
    status: "no-evidence",
    does: "The Lane review found no evidence either way, judged for the whole file.",
    conditionId: ids[2],
  });
  expect(row("D3")?.["proofState"]).toBeUndefined();
  expect(row("D3")?.["proofIds"]).toBeUndefined();

  // Only a published packet can show that proof beyond Frame stays inspectable without another reading.
  const packet = await runIn(records!)(PublishedPackets.readStanding(cycleId));
  if (packet?.kind !== "packet.published@2")
    throw new Error("Missing published review");
  expect(packet.conditions?.rows.map((entry) => entry.conditionId)).toEqual([
    ...ids,
  ]);
  expect(packet.conditions?.inferred).toBe(false);
  expect(packet.conditions?.rows[0]?.units).toMatchObject([
    { status: "met", proofState: "proven" },
  ]);
  expect(packet.conditions?.rows[2]?.gaps).toMatchObject([
    { reason: "missing" },
  ]);
  expect(packet.conditions?.rows[5]).toMatchObject({
    text: STATED[5],
    proofIds: [proofs["readme-log"], proofs["readme-test"]],
    units: [],
    gaps: [{ reason: "past-the-limit", unitIds: [] }],
  });
  // A reader must still be able to inspect a citation after ordinary captures expire.
  const retained = await runIn(records!)(
    Effect.gen(function* () {
      const blobs = yield* Blobs.BlobStore;
      yield* expire;
      return yield* Effect.forEach(Object.entries(hashes), ([name, hash]) =>
        Effect.map(blobs.get(hash), (read) => [name, read._tag] as const),
      );
    }),
  );
  expect(Object.fromEntries(retained)).toEqual({
    "name-test": "Present",
    "name-types": "Present",
    "name-log": "Pruned",
    "exit-test": "Present",
    factor: "Present",
    requirement: "Present",
    impact: "Present",
    listed: "Pruned",
    "readme-test": "Pruned",
    "readme-log": "Pruned",
    unnamed: "Pruned",
  });

  const judged = judgedRow(result);
  expect(judged).toHaveLength(1);
  const verdicts = judged[0]!["rows"] as Array<Record<string, unknown>>;
  expect(verdicts.map((entry) => entry["conditionId"])).toEqual([...ids]);
  // The run log keeps, for measurement, the state the published row no longer shows.
  expect(verdicts[2]!["units"]).toMatchObject([
    { path: "src/greet.ts", proofState: "missing", proofIds: [] },
  ]);
  expect(verdicts.map(statusOf)).toEqual([
    "met",
    "no-evidence",
    "no-evidence",
    // The model's Map left these two out and code linked them, so the unit shows them unanswered.
    "no-evidence",
    "no-evidence",
    // Past the five one review judges.
    "not-judged",
    "not-judged",
  ]);
  expect(verdicts.map((entry) => entry["why"])).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "past-the-limit",
    "past-the-limit",
  ]);
  keep("stated.json", {
    cycleId,
    conditionsEvents: events.map((entry) => entry.event),
    proofs,
    modelCalls: callsOf(result),
    frameResult: frame,
    publishedGuidedRows: rows,
    publishedConditions: packet.conditions,
    conditionsJudged: judged,
    conditionsRecordedLog: result.log
      .read()
      .filter((entry) => entry.type === "conditions.recorded"),
  });
}, 120_000);

test("a met row that cites proof recorded for another condition is refused", async () => {
  const cycleId = mintUlid();
  let records: Records | undefined;
  const proofs: Record<string, string> = {};
  let ids: ReadonlyArray<string> = [];
  const result = await runReview({
    directory: join(directory, "elsewhere"),
    base,
    head,
    message: "Greet the caller by name",
    cycleId,
    configure: async (input) => {
      records = input.records as unknown as Records;
      const run = runIn(records);
      const opening = await run(
        Conditions.opening({
          cycleId,
          branch: undefined,
          actor,
          occurredAt: new Date().toISOString(),
          stated: {
            conditions: STATED.slice(0, 2).map((text) => ({
              text,
              source: "checklist" as const,
              sourceRef: null,
            })),
            outOfScope: [],
          },
        }),
      );
      await run(Log.append([opening]));
      ids = opening.payload.conditions.map((entry) => entry.conditionId);
      for (const [name, kind] of [
        ["exit-test", "test-run"],
        ["exit-types", "static-analysis"],
      ] as const)
        proofs[name] = (
          await run(
            Proofs.record({
              repository: input.repository,
              mask: (text) => text,
              actorId: actor,
              sessionId: "conditions-fixture",
              input: {
                kind,
                range: `${input.baseOid}..${input.headOid}`,
                claim: `${name}: the check passed.`,
                requirement: `Check ${name}`,
                scopeItem: ids[1]!,
                text: `${name} ok`,
                ownedPaths: ["src/greet.ts"],
              },
            }),
          )
        ).id;
      return input.config;
    },
    answer: answerer({
      frame: {
        goal: "Greet the caller by name",
        stratum: "nothing",
        sourceIds: [],
        selected: [1, 2],
        outside: [],
      },
      linked: ["D1", "D2"],
      // The model claims the first condition met on the second condition's two records.
      rows: () => [
        {
          row: "D1",
          reading: "The function returns the name.",
          status: "met",
          cites: [proofs["exit-test"]!, proofs["exit-types"]!],
        },
        {
          row: "D2",
          reading: "An empty name exits with 2.",
          status: "met",
          cites: [proofs["exit-test"]!, proofs["exit-types"]!],
        },
      ],
    }),
  });
  expect(result.outcome.status).toBe("completed");
  const verdicts = judgedRow(result)[0]!["rows"] as Array<
    Record<string, unknown>
  >;
  expect(verdicts[0]).toMatchObject({
    conditionId: ids[0],
    units: [{ proofIds: [] }],
  });
  expect(statusOf(verdicts[0]!)).toBe("no-evidence");
  // A met refused by the record checks must never reach Verify.
  const checks = result.sent.filter(({ agent }) =>
    agent.startsWith("verify.claim."),
  );
  expect(checks).toHaveLength(1);
  expect(textOf(checks[0]!.messages)).toContain(STATED[1]!);
  expect(verdicts[1]).toMatchObject({
    conditionId: ids[1],
    units: [{ status: "met", proofState: "proven" }],
  });
  keep("elsewhere.json", {
    cycleId,
    proofs,
    conditionsJudged: judgedRow(result),
    publishedGuidedRows: await publishedRows(result),
  });
}, 120_000);

// A run with a frozen configuration without section readings publishes through the other publisher.
test("a fallback packet accounts for conditions without claiming any was met", async () => {
  const cycleId = mintUlid();
  let records: Records | undefined;
  const result = await runReview({
    directory: join(directory, "fallback"),
    base,
    head,
    cycleId,
    message: "Greet the caller by name",
    configure: async ({ records: context, config }) => {
      records = context as unknown as Records;
      const run = runIn(records);
      const opening = await run(
        Conditions.opening({
          cycleId,
          branch: undefined,
          actor,
          occurredAt: new Date().toISOString(),
          stated: {
            conditions: STATED.map((text) => ({
              text,
              source: "checklist",
              sourceRef: null,
            })),
            outOfScope: [],
          },
        }),
      );
      await run(Log.append([opening]));
      const { readings: _readings, ...withoutReadings } = config;
      return withoutReadings;
    },
    answer: answerer({
      frame: {
        goal: "Greet the caller by name",
        stratum: "nothing",
        sourceIds: [],
        selected: [1, 2, 3, 4, 5],
        outside: [],
      },
      linked: ["D1"],
      rows: () => [],
    }),
  });
  expect(result.outcome.status).toBe("completed");
  const packet = await runIn(records!)(PublishedPackets.readStanding(cycleId));
  expect(packet?.kind).toBe("packet.published@1");
  expect(packet?.conditions?.rows.map((entry) => entry.text)).toEqual(STATED);
  expect(packet?.conditions?.rows[0]?.units).toMatchObject([
    { status: "no-evidence" },
  ]);
  expect(packet?.conditions?.rows[5]?.gaps).toMatchObject([
    { reason: "past-the-limit" },
  ]);
}, 120_000);

test("a cycle that opened with no condition records what its first review inferred, once, and a later review keeps it", async () => {
  const cycleId = mintUlid();
  let records: Records | undefined;
  const open = async (input: { readonly records: unknown }) => {
    records = input.records as Records;
    const opening = await Effect.runPromise(
      Conditions.opening({
        cycleId,
        branch: undefined,
        actor,
        occurredAt: new Date().toISOString(),
      }).pipe(Effect.provide(records)),
    );
    await Effect.runPromise(
      Log.append([opening]).pipe(Effect.provide(records)),
    );
  };
  const inferred = (text: string) =>
    answerer({
      frame: {
        goal: "Greet the caller by name",
        stratum: "nothing",
        sourceIds: [],
        doneWhen: [{ text, candidateId: null, sectionId: null }],
      },
      linked: ["D1"],
      rows: () => [
        { row: "D1", reading: "It does.", status: "no-evidence", cites: [] },
      ],
    });
  const first = await runReview({
    directory: join(directory, "inferred"),
    base,
    head,
    message: "Greet the caller by name",
    cycleId,
    configure: async (input) => {
      await open(input);
      return input.config;
    },
    answer: inferred("The greeting names the caller."),
  });
  expect(first.outcome.status).toBe("completed");
  const packet = await runIn(records!)(PublishedPackets.readStanding(cycleId));
  if (packet?.kind !== "packet.published@2")
    throw new Error("Missing inferred review");
  expect(packet.conditions?.inferred).toBe(true);
  const after = await recordedEvents(records!, cycleId);
  const payloads = after.map(({ event }) =>
    event.kind === "cycle.conditions-recorded@1" ? event.payload : undefined,
  );
  expect(payloads.map((payload) => payload?.writtenAt).sort()).toEqual([
    "cycle-open",
    "first-review",
  ]);
  const opened = payloads.find((p) => p?.writtenAt === "cycle-open");
  const reviewed = payloads.find((p) => p?.writtenAt === "first-review");
  expect(opened?.conditions).toEqual([]);
  expect(reviewed?.conditions).toMatchObject([
    { text: "The greeting names the caller.", source: "commit-text" },
  ]);
  const id = reviewed!.conditions[0]!.conditionId;
  const verdicts = judgedRow(first)[0]!["rows"] as Array<
    Record<string, unknown>
  >;
  expect(verdicts).toMatchObject([
    {
      conditionId: id,
      judged: true,
      // Attached nowhere yet, so judged on the file showing it, where no record serves it: the run
      // log measures it as Missing, and the published row shows no state.
      overall: { status: "no-evidence", proofState: "missing" },
      units: [{ proofState: "missing" }],
    },
  ]);
  // A second review in the same cycle, after one more commit: its Frame task differs, so the
  // model is asked again, and it now infers other words. The cycle's recorded row must stand.
  const repository = join(directory, "inferred", "repo");
  writeFileSync(join(repository, "NOTES.md"), "Greets by name.\n");
  const git = (...args: string[]) => {
    const done = Bun.spawnSync(
      [
        "git",
        "-C",
        repository,
        "-c",
        "user.name=Git User",
        "-c",
        "user.email=git@example.test",
        ...args,
      ],
      { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
    );
    if (!done.success) throw new Error(done.stderr.toString());
    return done.stdout.toString().trim();
  };
  git("add", "NOTES.md");
  git("commit", "-qm", "Note the change");
  const second = await runReview({
    directory: join(directory, "inferred"),
    base,
    head,
    message: "Greet the caller by name",
    cycleId,
    range: {
      baseOid: first.manifest.range.baseOid,
      headOid: git("rev-parse", "HEAD"),
    },
    configure: async (input) => {
      records = input.records as unknown as Records;
      return input.config;
    },
    answer: inferred("Something else entirely."),
  });
  expect(second.outcome.status).toBe("completed");
  // The model was asked, and answered with the other words.
  expect(callsOf(second)["frame"]).toBe(1);
  const later = await recordedEvents(records!, cycleId);
  expect(later.map(({ event }) => event.id).sort()).toEqual(
    after.map(({ event }) => event.id).sort(),
  );
  expect(
    second.log.read().find((row) => row.type === "frame.result")?.["doneWhen"],
  ).toEqual(["The greeting names the caller."]);
  expect(
    (judgedRow(second)[0]!["rows"] as Array<Record<string, unknown>>).map(
      (entry) => entry["conditionId"],
    ),
  ).toEqual([id]);
  keep("inferred.json", {
    cycleId,
    conditionsEvents: after.map((entry) => entry.event),
    conditionsJudged: judgedRow(first),
    modelCalls: callsOf(first),
    secondReview: {
      modelCalls: callsOf(second),
      conditionsEventIds: later.map(({ event }) => event.id),
      frameResult: second.log.read().find((row) => row.type === "frame.result"),
      conditionsJudged: judgedRow(second),
    },
  });
}, 120_000);

// ---------------------------------------------------------------------------------------------
// Conditions across a branch's cycles: the plan owns them, units hold attachments
// ---------------------------------------------------------------------------------------------

const BRANCH = "feature/greeting";

/** A cycle on `BRANCH` as a read or a review request opens it: its opening and its conditions. */
const openOnBranch = async (
  records: Records,
  cycleId: string,
  at: { readonly baseOid: string; readonly headOid: string },
  stated: ReadonlyArray<string> | Conditions.StatedScope,
) => {
  const run = runIn(records);
  const occurredAt = new Date().toISOString();
  const opening = await run(
    Conditions.opening({
      cycleId,
      branch: BRANCH,
      actor,
      occurredAt,
      stated:
        "conditions" in stated
          ? stated
          : {
              conditions: stated.map((text) => ({
                text,
                source: "checklist" as const,
                sourceRef: {
                  path: "plan.md",
                  section: "Done when",
                  sectionId: null,
                },
              })),
              outOfScope: [],
            },
    }),
  );
  await run(
    Log.append([
      {
        id: mintUlid(),
        kind: "cycle.opened@2",
        idempotencyKey: `cycle.test:${cycleId}`,
        actor,
        occurredAt,
        attribution: { cycleId },
        payload: {
          baseRef: "refs/heads/main",
          baseOid: at.baseOid,
          branch: BRANCH,
          branchTipOid: at.headOid,
        },
      },
      opening,
    ]),
  );
  return opening.payload.conditions.map((entry) => entry.conditionId);
};

/**
 * A scripted model. Frame infers `inferred` as its conditions where it is asked for rows, and
 * selects the stated conditions otherwise. Each Frame task is kept in `frameTasks`. Map puts each file in its own group linking the
 * rows `links` names for its path, none for a file it does not name. Each file's Lane review
 * answers exactly the rows that file was given: met, citing the records, for a row whose words and
 * file a `met` entry names, no evidence otherwise.
 */
const carryAnswerer = (script: {
  readonly inferred?: string | ReadonlyArray<string>;
  readonly frameTasks?: Array<string>;
  /** Rows a file's Lane review finds not met, citing the file's first changed line. */
  readonly notMet?: ReadonlyArray<{
    readonly text: string;
    readonly path: string;
  }>;
  readonly links: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly met?: ReadonlyArray<{
    readonly text: string;
    readonly path: string;
    readonly cites: () => ReadonlyArray<string>;
  }>;
}): Answer => {
  const turns = new Map<string, number>();
  return (agent, messages, hunks) => {
    const turn = (turns.get(agent) ?? 0) + 1;
    turns.set(agent, turn);
    const submit = (name: string, args: Args) =>
      toolTurn([{ name, id: `${agent}-${turn}`, args }]);
    if (agent === "frame") {
      script.frameTasks?.push(JSON.stringify(messages));
      return submit("submit_frame", {
        goal: "Greet the caller by name",
        stratum: "nothing",
        sourceIds: [],
        ...(script.inferred === undefined
          ? { selected: [1, 2], outside: [] }
          : {
              doneWhen: (typeof script.inferred === "string"
                ? [script.inferred]
                : script.inferred
              ).map((text) => ({ text, candidateId: null, sectionId: null })),
            }),
      });
    }
    if (agent === "map") {
      const paths = [...new Set(hunks.map((hunk) => hunk.path))];
      return submit("submit_map", {
        groups: paths.map((path) => ({
          label: `Changes to ${path}`,
          why: "Each changed file is its own concern.",
          tier: "core",
          doneWhen: [...(script.links[path] ?? [])],
          entries: hunks.flatMap((hunk, i) =>
            hunk.path === path ? [`f${i + 1}`] : [],
          ),
        })),
      });
    }
    if (agent.startsWith("assess."))
      return submit("submit_assess", {
        classes: [],
        factors: [],
        requirements: [],
        impact: [],
      });
    if (agent.startsWith("lane-review.")) {
      const text = JSON.stringify(messages);
      // The file under review, not one the reading names among the change's other files.
      const reviewed = /kind=\\"file\\">\\npath: ([^\\]+)/.exec(text)?.[1];
      const given = [...text.matchAll(/row (D[1-5]) ([^\\"]+)/g)].map(
        (match) => ({ row: match[1]!, words: match[2]!.trim() }),
      );
      const rows = given
        .filter((row, at) => given.findIndex((g) => g.row === row.row) === at)
        .map(({ row, words }) => {
          const met = script.met?.find(
            (entry) => entry.text === words && reviewed === entry.path,
          );
          if (
            script.notMet?.some(
              (entry) => entry.text === words && reviewed === entry.path,
            )
          )
            return {
              row,
              reading: "The change does not do what the row asks.",
              status: "not-met",
              cites: ["1n1"],
            };
          return met === undefined
            ? { row, reading: "", status: "no-evidence", cites: [] }
            : {
                row,
                reading: "The function does what the row asks.",
                status: "met",
                cites: [...met.cites()],
              };
        });
      return submit("submit_review", {
        files: [{ f: 1, checked: "Read the changed file.", rows }],
        sections: { a: [1], r: [], u: [] },
        comments: [],
        unsure: [],
        notAsked: [],
        crossBatchClaims: [],
      });
    }
    if (agent.startsWith("verify.claim."))
      return submit("submit_verify", {
        decision: "keep",
        reason: "The records show the greeting check.",
      });
    if (agent.startsWith("brief.") || agent.startsWith("digest."))
      return fauxAssistantMessage("No briefing.");
    throw new Error(`No fixture answer for ${agent}`);
  };
};

const gitOf =
  (repository: string) =>
  (...args: string[]) => {
    const done = Bun.spawnSync(
      [
        "git",
        "-C",
        repository,
        "-c",
        "user.name=Git User",
        "-c",
        "user.email=git@example.test",
        ...args,
      ],
      { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
    );
    if (!done.success) throw new Error(done.stderr.toString());
    return done.stdout.toString().trim();
  };

const attachedEvents = (records: Records) =>
  Effect.runPromise(
    Log.history({ kind: "unit.conditions-attached@1", limit: 50 }).pipe(
      Effect.provide(records),
    ),
  ).then((entries) =>
    entries
      .flatMap(({ event }) =>
        event.kind === "unit.conditions-attached@1" ? [event] : [],
      )
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  );

const judgedRows = (result: Awaited<ReturnType<typeof runReview>>) =>
  judgedRow(result)[0]!["rows"] as Array<Record<string, unknown>>;

const recordProof = async (
  records: Records,
  input: { readonly repository: string; readonly baseOid: string },
  headOid: string,
  kind: "test-run" | "static-analysis",
  scopeItem: string,
  path: string,
) =>
  (
    await runIn(records)(
      Proofs.record({
        repository: input.repository,
        mask: (text) => text,
        actorId: actor,
        sessionId: "conditions-fixture",
        input: {
          kind,
          range: `${input.baseOid}..${headOid}`,
          claim: `${kind} at ${headOid.slice(0, 8)}: the check passed.`,
          requirement: "Greeting prints the name",
          scopeItem,
          text: `${kind} ok at ${headOid} for ${scopeItem}`,
          ownedPaths: [path],
        },
      }),
    )
  ).id;

const greetingAssessment = () => ({
  classes: [
    { S: [1], c: "l", v: "e", F: [0], R: [0], person: null, gaps: null },
  ],
  factors: [{ f: "impact", t: "Greeting output changed.", cites: ["1n3"] }],
  requirements: [
    {
      t: "A named caller receives a greeting.",
      kinds: ["test-run"],
      cites: ["1n3"],
      testedBy: [],
      testable: true,
      untested: "",
      proof: [],
      agree: true,
    },
  ],
  impact: [
    {
      s: 1,
      effect: "changed",
      t: "The exit now depends on the name.",
      cites: ["1n2"],
    },
  ],
});

// A later priority can displace an early row. Only a full review shows whose proof and
// judgment survive when its position in the plan differs from its handle in the review.
test("the seventh stated condition carries its own proof to Verify and publication", async () => {
  const cycleId = mintUlid();
  const lines = [...STATED.slice(1), STATED[0]!];
  let records: Records | undefined;
  let ids: ReadonlyArray<string> = [];
  const cites: string[] = [];
  const result = await runReview({
    directory: join(directory, "priority"),
    base,
    head,
    message: "Update the changelog",
    cycleId,
    configure: async (input) => {
      records = input.records as unknown as Records;
      ids = await openOnBranch(records, cycleId, input, lines);
      for (const kind of ["test-run", "static-analysis"] as const)
        cites.push(
          await recordProof(
            records,
            input,
            input.headOid,
            kind,
            ids[6]!,
            "src/greet.ts",
          ),
        );
      return input.config;
    },
    answer: answerer({
      frame: {
        goal: "Greet the caller by name",
        stratum: "nothing",
        sourceIds: [],
        selected: [7, 1, 2, 3, 4],
        outside: [6],
      },
      linked: ["D1", "D2", "D3", "D4", "D5"],
      assessment: greetingAssessment,
      rows: () => [
        ...["D1", "D2", "D3", "D4"].map((row) => ({
          row,
          reading: "",
          status: "no-evidence",
          cites: [],
        })),
        {
          row: "D5",
          reading: "The greeting prints the name.",
          status: "met",
          cites,
        },
      ],
    }),
  });
  expect(result.outcome.status).toBe("completed");
  expect(callsOf(result)["frame"]).toBe(1);
  const task = (agent: string) =>
    textOf(result.sent.find((call) => call.agent.startsWith(agent))!.messages);
  expect(task("frame")).toContain(lines[6]!);
  expect(task("map")).toContain(lines[6]!);
  expect(task("assess.")).not.toContain(lines[6]!);
  expect(task("lane-review.")).toContain(`D5 ${lines[6]}`);
  expect(task("verify.claim.")).toContain(lines[6]!);
  expect(task("verify.claim.")).not.toContain(lines[4]!);
  for (const id of cites) expect(task("verify.claim.")).toContain(id);
  const rows = (await runIn(records!)(PublishedPackets.readStanding(cycleId)))
    ?.conditions?.rows;
  expect(rows?.map(({ conditionId }) => conditionId)).toEqual([...ids]);
  expect(rows?.[4]?.gaps).toMatchObject([{ reason: "past-the-limit" }]);
  expect(rows?.[5]?.gaps).toMatchObject([{ reason: "no-frame-row" }]);
  expect(rows?.[6]?.units).toMatchObject([
    { status: "met", proofIds: [...cites].sort() },
  ]);
  const judged = judgedRows(result);
  expect(judged[4]?.["why"]).toBe("past-the-limit");
  expect(judged[5]?.["why"]).toBe("no-frame-row");
  expect(judged[6]).toMatchObject({
    conditionId: ids[6],
    row: "D5",
    overall: { status: "met" },
  });
  keep("priority.json", { ids, cites, rows, judged });
}, 120_000);

// A shortened checklist item can hide a section or cite an excluded neighbour.
// Check the section delivered to the reader against a plan opened through the scope reader.
test("a named plan keeps the published section of long lines and their exact prefixes", async () => {
  const where = join(directory, "named");
  const cycleId = mintUlid();
  const prefix = "Greet ".padEnd(400, "a");
  const plan = [
    "# Greetings",
    "## Acceptance for local work",
    ...STATED.slice(1, 6).map((text) => `- ${text}`),
    `- ${prefix} except in guest mode.`,
    "## Acceptance for hosted work",
    `- ${prefix}`,
  ].join("\n");
  let ids: readonly string[] = [];
  const result = await runReview({
    directory: where,
    base,
    head,
    cycleId,
    message: "Greet the caller by name",
    configure: async (input) => {
      const records = input.records as unknown as Records;
      const run = runIn(records);
      writeFileSync(join(input.repository, "plan.md"), plan);
      const read = await run(
        ReviewScope.readLocalScope(input.repository, input.baseOid, [
          "plan.md",
        ]),
      );
      const payload = await run(
        ReviewScope.keepLocalScope(
          { location: fixtureStore(join(where, "store")), cycleId },
          read,
          () => {},
        ),
      );
      await run(
        Log.append([
          {
            id: mintUlid(),
            kind: "cycle.local-scope-selected@1",
            idempotencyKey: `cycle.local-scope:${cycleId}`,
            actor,
            occurredAt: new Date().toISOString(),
            attribution: { cycleId },
            payload,
          },
        ]),
      );
      ids = await openOnBranch(
        records,
        cycleId,
        input,
        ReviewScope.statedScope(read),
      );
      return input.config;
    },
    answer: answerer({
      frame: {
        goal: "Greet the caller by name",
        stratum: "plan-or-ticket-at-base",
        sourceIds: ["S1"],
        selected: [1, 2, 3, 4, 7],
        outside: [6],
      },
      linked: ["D1", "D2", "D3", "D4", "D5"],
      assessment: greetingAssessment,
      rows: () =>
        ["D1", "D2", "D3", "D4", "D5"].map((row) => ({
          row,
          reading: "",
          status: "no-evidence",
          cites: [],
        })),
    }),
  });
  const rows = await publishedRows(result);
  expect(
    rows.filter((row) => row["row"] === "D3" || row["row"] === "D5"),
  ).toMatchObject([
    { conditionId: ids[2], text: LONG, sectionId: "S1.2" },
    { conditionId: ids[6], text: prefix, sectionId: "S1.3" },
  ]);
}, 120_000);

// The five rows limit what is scored. An objection to a requested change still needs
// the original request, even when it comes from another reading without a row.
test("local and incoming defects use the stated request, including unselected lines", async () => {
  const where = join(directory, "defect-request");
  const rejected = "Empty names now terminate the program.";
  const trailing = "The greeting ends with a space.";
  const guest = "Greet empty names as guests.";
  const review = async (
    required: string,
    range?: { baseOid: string; headOid: string },
    swapped = false,
  ) => {
    const cycleId = mintUlid();
    const fallback = answerer({
      frame: {
        goal: "Greet the local caller by name",
        stratum: "nothing",
        sourceIds: [],
        selected: [1, 3, 4, 5, swapped ? 6 : 7],
        outside: [swapped ? 2 : 6],
      },
      linked: ["D1"],
      rows: () => [],
    });
    return runReview({
      directory: where,
      session: `${cycleId}.sqlite`,
      cycleId,
      ...(range ? { range } : {}),
      base: { ...base, "src/caller.ts": "export const caller = 'A';\n" },
      head: {
        "src/caller.ts": "export const caller = '';\n",
        "src/greet.ts": head["src/greet.ts"].replace("${name}", "${name} "),
      },
      readingMaxFiles: 1,
      message: "Greet the caller by name",
      configure: async (input) => {
        await openOnBranch(
          input.records as unknown as Records,
          cycleId,
          input,
          {
            conditions: STATED.map((text, i) => ({
              text: i === 1 ? required : i === 5 ? guest : text,
              source: "checklist",
              sourceRef:
                i === 1 || i === 5
                  ? {
                      path: "plan.md",
                      section: `Acceptance for ${(i === 1) !== swapped ? "local" : "hosted"}`,
                      sectionId: null,
                    }
                  : null,
            })),
            outOfScope: [{ text: "Changing the help page.", sourceRef: null }],
          },
        );
        return input.config;
      },
      answer: (agent, messages, hunks) => {
        const text = textOf(messages);
        const submit = (name: string, args: Args) =>
          toolTurn([{ name, id: agent, args }]);
        if (agent.startsWith("lane-review.")) {
          const local = text.includes("process.exit(2)");
          return submit("submit_review", {
            files: [
              {
                f: 1,
                checked: "Read the greeting.",
                rows: [
                  {
                    row: "D1",
                    status: local ? "not-met" : "no-evidence",
                    reading: local ? rejected : "",
                    cites: local ? ["1n2"] : [],
                  },
                ],
              },
            ],
            sections: local
              ? { a: [], r: [1], u: [] }
              : { a: [1], r: [], u: [] },
            comments: local
              ? [
                  {
                    s: 1,
                    side: "new",
                    start: 2,
                    end: 2,
                    kind: "defect",
                    effect: null,
                    t: rejected,
                    cites: ["1n2"],
                    fails: "No greeting for the empty name.",
                    row: "D1",
                    evidenceAnchors: [],
                  },
                ]
              : [],
            crossBatchClaims: local
              ? []
              : [
                  {
                    path: "src/greet.ts",
                    side: "new",
                    startLine: 3,
                    endLine: 3,
                    kind: "defect",
                    text: trailing,
                    fails: "The output contains an extra space.",
                    evidenceAnchors: [],
                  },
                ],
            unsure: [],
            notAsked: [],
          });
        }
        if (agent.startsWith("verify.claim.")) {
          const requested =
            text.includes(rejected) &&
            text.includes(`[Acceptance for local] ${STATED[1]}`);
          return submit("submit_verify", {
            decision: requested ? "drop" : "keep",
            reason: requested
              ? "The plan requires this exit."
              : "The source shows the failure.",
          });
        }
        return fallback(agent, messages, hunks);
      },
    });
  };
  const checks = (result: Awaited<ReturnType<typeof review>>) =>
    result.sent
      .filter(({ agent }) => agent.startsWith("verify.claim."))
      .map(({ messages }) => textOf(messages));
  const comments = (result: Awaited<ReturnType<typeof review>>) =>
    result.publicationHistory.flatMap(({ event }) =>
      event.kind === "comment.recorded@3" ? [event.payload.body] : [],
    );
  const first = await review(STATED[1]!);
  expect(first.outcome.status).toBe("completed");
  expect(checks(first)).toHaveLength(2);
  for (const task of checks(first)) {
    expect(task).toContain(
      `Requested beyond the limit: [Acceptance for local] ${STATED[1]}`,
    );
    expect(task).toContain(
      `Outside this part: [Acceptance for hosted] ${guest}`,
    );
    expect(task).toContain("Excluded: Changing the help page.");
    expect(task.split(STATED[0]!)).toHaveLength(2);
    if (task.includes(rejected)) {
      expect(task).toContain(`D1 ${STATED[0]}`);
      expect(task.indexOf(STATED[0]!)).toBeLessThan(
        task.indexOf("process.exit(2)"),
      );
    }
  }
  expect(comments(first).some((body) => body.includes(rejected))).toBe(false);
  expect(comments(first).some((body) => body.includes(trailing))).toBe(true);
  const repeated = await review(STATED[1]!, first.manifest.range);
  expect(repeated.outcome.status).toBe("completed");
  expect(checks(repeated)).toEqual([]);
  const stages = (result: typeof first) =>
    result.log
      .read()
      .filter(
        (row) =>
          row.type === "stage" &&
          String(row["agent"]).startsWith("verify.claim."),
      );
  expect(stages(repeated).map((row) => row["status"])).toEqual([
    "reused",
    "reused",
  ]);
  const keys = (result: typeof first) =>
    stages(result)
      .map((row) => String(row["key"]))
      .sort();
  expect(keys(repeated)).toEqual(keys(first));
  // Swapping just the headings changes which of the same words apply to this change.
  const swapped = await review(STATED[1]!, first.manifest.range, true);
  expect(swapped.outcome.status).toBe("completed");
  expect(checks(swapped)).toHaveLength(2);
  for (const task of checks(swapped)) {
    expect(task).toContain(
      `Outside this part: [Acceptance for hosted] ${STATED[1]}`,
    );
    expect(task).toContain(`Requested D5: [Acceptance for local] ${guest}`);
  }
  for (const key of keys(swapped)) expect(keys(first)).not.toContain(key);
  expect(comments(swapped).some((body) => body.includes(rejected))).toBe(true);
  const changed = await review(
    "Anonymous callers receive a greeting.",
    first.manifest.range,
  );
  expect(changed.outcome.status).toBe("completed");
  expect(checks(changed)).toHaveLength(2);
  for (const key of keys(changed)) expect(keys(first)).not.toContain(key);
  expect(comments(changed).some((body) => body.includes(rejected))).toBe(true);
  keep(
    "defect-request.json",
    [first, repeated, swapped, changed].map((result) => ({
      checks: checks(result),
      comments: comments(result),
      stages: stages(result),
    })),
  );
}, 120_000);

// Neither an exclusion nor an invalid answer justifies a guessed assignment. The published
// gaps must tell them apart, while the independent readings still inspect the changed code.
for (const outside of [true, false])
  test(`stated conditions stay unjudged when ${outside ? "all apply elsewhere" : "selection fails"}`, async () => {
    const cycleId = mintUlid();
    const defect = "The new exit guard rejects every non-empty name.";
    let records: Records | undefined;
    const result = await runReview({
      directory: join(directory, outside ? "other-part" : "bad-selection"),
      base,
      head: { "src/greet.ts": head["src/greet.ts"].replace("===", "!==") },
      cycleId,
      message: "Greet the caller by name",
      configure: async (input) => {
        records = input.records as unknown as Records;
        await openOnBranch(records, cycleId, input, STATED.slice(5));
        return input.config;
      },
      answer: answerer({
        frame: {
          goal: "Greet the caller by name",
          stratum: "nothing",
          sourceIds: [],
          selected: outside ? [] : [2, 2],
          outside: outside ? [1, 2] : [],
        },
        linked: [],
        rows: () => [],
        assessment: greetingAssessment,
        defect,
      }),
    });
    expect(result.outcome.status).toBe("completed");
    const check = result.sent.find(({ agent }) =>
      agent.startsWith("verify.claim."),
    );
    expect(textOf(check!.messages)).toContain(
      `${outside ? "Outside this part" : "Assignment unresolved"}: [Done when] ${STATED[5]}`,
    );
    const packet = await runIn(records!)(
      PublishedPackets.readStanding(cycleId),
    );
    expect(
      packet?.conditions?.rows.map((row) => [
        row.units,
        row.gaps.map((gap) => gap.reason),
      ]),
    ).toEqual([
      [[], ["no-frame-row"]],
      [[], ["no-frame-row"]],
    ]);
    expect(packet?.gaps.map((gap) => gap.payload.detail).join("\n")).toContain(
      outside ? "outside this part" : "could not select",
    );
    const comments = result.publicationHistory.flatMap(({ event }) =>
      event.kind === "comment.recorded@3" ? [event.payload] : [],
    );
    keep(outside ? "excluded.json" : "invalid.json", {
      gaps: packet?.gaps,
      rows: packet?.conditions?.rows,
      calls: callsOf(result),
      comments,
    });
    expect(comments.some(({ body }) => body.includes(defect))).toBe(true);
  }, 120_000);

// The fix round: review, fix the reviewed file, record proof naming the plan's
// condition, ask for review again with no read. The plan's conditions must stay in force under the
// same ids, Frame must be given them, and the proof recorded after the fix must count for the
// changed unit, while proof from before the fix reads out of date there. A unit whose review found no evidence about a condition must hold no attachment to it, and a line
// the plan rewords must not be judged again in its old words.
test("after a fix with no read, the plan's conditions stay in force under the same ids and the new proof counts", async () => {
  const [L1, L2] = STATED as [string, string];
  const L2b = "An empty or blank name is refused with exit code 2.";
  const cycles = [mintUlid(), mintUlid(), mintUlid(), mintUlid()] as const;
  let records: Records | undefined;
  let ids: ReadonlyArray<string> = [];
  let before: Array<string> = [];
  let after: Array<string> = [];
  let start: { repository: string; baseOid: string } | undefined;
  const where = join(directory, "fix-round");
  const GREET = "src/greet.ts";
  const first = await runReview({
    directory: where,
    base,
    head,
    message: "Greet the caller by name",
    cycleId: cycles[0],
    configure: async (input) => {
      records = input.records as unknown as Records;
      start = input;
      ids = await openOnBranch(records, cycles[0], input, [L1, L2]);
      before = [
        await recordProof(
          records,
          input,
          input.headOid,
          "test-run",
          ids[0]!,
          GREET,
        ),
        await recordProof(
          records,
          input,
          input.headOid,
          "static-analysis",
          ids[0]!,
          GREET,
        ),
        await recordProof(
          records,
          input,
          input.headOid,
          "test-run",
          ids[1]!,
          GREET,
        ),
      ];
      return input.config;
    },
    answer: carryAnswerer({
      links: { [GREET]: ["D1", "D2"] },
      met: [{ text: L1, path: GREET, cites: () => before.slice(0, 2) }],
    }),
  });
  expect(first.outcome.status).toBe("completed");
  // Only the condition the review cited evidence about is attached: L2 read no evidence.
  const attachedFirst = await attachedEvents(records!);
  expect(
    attachedFirst.map((event) => [
      event.payload.path,
      event.payload.conditions,
    ]),
  ).toEqual([[GREET, [ids[0]!]]]);

  // A commit that adds a note, and a review request: the next cycle states nothing. The Map links
  // both rows to the note alone; greet.ts is shown L1 because the earlier review attached it there.
  const repository = join(where, "repo");
  const git = gitOf(repository);
  writeFileSync(join(repository, "NOTES.md"), "Greets by name.\n");
  git("add", "NOTES.md");
  git("commit", "-qm", "Note the change");
  const second = await runReview({
    directory: where,
    base,
    head,
    message: "Greet the caller by name",
    cycleId: cycles[1],
    session: "cycle-2.sqlite",
    range: {
      baseOid: first.manifest.range.baseOid,
      headOid: git("rev-parse", "HEAD"),
    },
    configure: async (input) => {
      records = input.records as unknown as Records;
      await openOnBranch(records, cycles[1], input, []);
      return input.config;
    },
    answer: carryAnswerer({
      links: { "NOTES.md": ["D1", "D2"] },
      met: [{ text: L1, path: GREET, cites: () => before.slice(0, 2) }],
    }),
  });
  expect(second.outcome.status).toBe("completed");
  const secondRows = judgedRows(second);
  expect(secondRows.map((row) => row["conditionId"])).toEqual([...ids]);
  expect(judgedRow(second)[0]!["statedIn"]).toBe(cycles[0]);
  // Status counts every file showing the condition, so the note's no evidence keeps it from
  // reading met. Proof counts only attached files, so it stays Proven on greet.ts.
  const byPath = (units: unknown) =>
    [...(units as Array<Record<string, unknown>>)].sort((a, b) =>
      String(a["path"]) < String(b["path"]) ? -1 : 1,
    );
  expect(byPath(secondRows[0]!["units"])).toMatchObject([
    { path: "NOTES.md", status: "no-evidence" },
    { path: GREET, status: "met", proofState: "proven" },
  ]);
  expect(secondRows[0]!["overall"]).toEqual({
    status: "no-evidence",
    proofState: "proven",
  });
  // The note's unit read no evidence on both rows, so it holds no attachment.
  expect(
    (await attachedEvents(records!)).map((event) => event.payload.path),
  ).toEqual([GREET]);

  // The fix: greet.ts changes. Proof is recorded after it, naming the plan's first condition, and
  // review is asked for again with no read. The Map links the second row to greet.ts and nothing to
  // the first: greet.ts is shown it through the earlier attachment on its file.
  writeFileSync(
    join(repository, GREET),
    "export const greet = (name: string) => {\n  if (name.trim() === '') process.exit(2);\n  return `Hi ${name}`;\n};\n",
  );
  git("add", GREET);
  git("commit", "-qm", "Refuse a blank name");
  const fixedHead = git("rev-parse", "HEAD");
  after = [
    await recordProof(records!, start!, fixedHead, "test-run", ids[0]!, GREET),
    await recordProof(
      records!,
      start!,
      fixedHead,
      "static-analysis",
      ids[0]!,
      GREET,
    ),
  ];
  const third = await runReview({
    directory: where,
    base,
    head,
    message: "Greet the caller by name",
    cycleId: cycles[2],
    session: "cycle-3.sqlite",
    range: { baseOid: first.manifest.range.baseOid, headOid: fixedHead },
    configure: async (input) => {
      records = input.records as unknown as Records;
      await openOnBranch(records, cycles[2], input, []);
      return input.config;
    },
    answer: carryAnswerer({
      links: { [GREET]: ["D2"], "NOTES.md": ["D1"] },
      met: [{ text: L1, path: GREET, cites: () => after }],
    }),
  });
  expect(third.outcome.status).toBe("completed");
  // Nothing inferred: the cycle's opening is its only conditions event, and Frame was given the
  // plan's two lines.
  expect(
    (await recordedEvents(records!, cycles[2])).map(({ event }) =>
      event.kind === "cycle.conditions-recorded@1"
        ? [event.payload.writtenAt, event.payload.conditions.length]
        : [],
    ),
  ).toEqual([["cycle-open", 0]]);
  expect(
    third.log.read().find((row) => row.type === "frame.result")?.["doneWhen"],
  ).toEqual([L1, L2]);
  expect(callsOf(third)["frame"]).toBe(1);
  // The Map linked D1 to NOTES.md only, and its own answer stands: D1 reaches greet.ts through the
  // earlier attachment on that file, not through a Map link or a fallback map.
  expect(
    third.log.read().find((row) => row.type === "map.groups")?.["source"],
  ).toBe("agent");
  const thirdRows = judgedRows(third);
  expect(thirdRows.map((row) => row["conditionId"])).toEqual([...ids]);
  // The new proof counts for the changed unit; the proof from before the fix reads out of date.
  const unitsOf = (row: Record<string, unknown>) =>
    row["units"] as ReadonlyArray<Record<string, unknown>>;
  expect(unitsOf(thirdRows[0]!).map((unit) => unit["path"])).toEqual([
    "NOTES.md",
    GREET,
  ]);
  expect(
    unitsOf(thirdRows[0]!).find((unit) => unit["path"] === GREET),
  ).toMatchObject({
    status: "met",
    proofState: "proven",
    proofIds: [...after].sort(),
  });
  expect(
    unitsOf(thirdRows[0]!).find((unit) => unit["path"] === "NOTES.md"),
  ).toMatchObject({ status: "no-evidence" });
  // The second line was never found met or not met, so it is attached nowhere yet: it is judged on
  // greet.ts, the file showing it, where its record from before the fix is out of date.
  expect(thirdRows[1]!["units"]).toMatchObject([
    {
      path: GREET,
      status: "no-evidence",
      proofState: "out-of-date",
      proofIds: [before[2]],
    },
  ]);
  const published = await publishedRows(third);
  expect(
    published.filter((row) => row["conditionId"] === ids[0]),
  ).toContainEqual(
    expect.objectContaining({
      status: "met",
      proofState: "proven",
      proofIds: [...after].sort(),
    }),
  );
  // The changed unit gets an attachment of its own to the same id; the old one is untouched.
  const attachedThird = await attachedEvents(records!);
  expect(
    attachedThird.map((event) => [
      event.payload.path,
      event.payload.conditions,
    ]),
  ).toEqual([
    [GREET, [ids[0]!]],
    [GREET, [ids[0]!]],
  ]);
  expect(attachedThird[0]).toEqual(attachedFirst[0]);
  expect(attachedThird[1]!.payload.unitKey).not.toBe(
    attachedFirst[0]!.payload.unitKey,
  );

  // The plan rewords its second line, and the next cycle's read records it. greet.ts is unchanged
  // since the fix. Two rows are judged: the unchanged line under its id and the new wording under
  // a new one; the old wording is retired and judged nowhere.
  writeFileSync(join(repository, "NOTES.md"), "Greets by name, never blank.\n");
  git("add", "NOTES.md");
  git("commit", "-qm", "Note more");
  let reworded: ReadonlyArray<string> = [];
  const fourth = await runReview({
    directory: where,
    base,
    head,
    message: "Greet the caller by name",
    cycleId: cycles[3],
    session: "cycle-4.sqlite",
    range: {
      baseOid: first.manifest.range.baseOid,
      headOid: git("rev-parse", "HEAD"),
    },
    configure: async (input) => {
      records = input.records as unknown as Records;
      reworded = await openOnBranch(records, cycles[3], input, [L1, L2b]);
      return input.config;
    },
    answer: carryAnswerer({
      links: { "NOTES.md": ["D1", "D2"] },
      met: [{ text: L1, path: GREET, cites: () => after }],
    }),
  });
  expect(fourth.outcome.status).toBe("completed");
  expect(reworded[0]).toBe(ids[0]);
  expect(reworded[1]).not.toBe(ids[1]);
  const fourthRows = judgedRows(fourth);
  expect(fourthRows.map((row) => row["conditionId"])).toEqual([...reworded]);
  expect(fourthRows[0]!["units"]).toContainEqual(
    expect.objectContaining({
      path: GREET,
      status: "met",
      proofState: "proven",
    }),
  );
  expect(
    fourth.log.read().find((row) => row.type === "frame.result")?.["doneWhen"],
  ).toEqual([L1, L2b]);
  // The proof that named the retired line is read by its words, and the run log says so.
  expect(
    fourth.log
      .read()
      .filter((row) => row.type === "conditions.set-aside")
      .flatMap((row) => row["proofIds"] as ReadonlyArray<string>),
  ).toEqual([before[2]!]);
  keep("fix-round.json", {
    ids,
    proofs: { before, after },
    first: { judged: judgedRow(first), attached: attachedFirst },
    second: {
      judged: judgedRow(second),
      recorded: second.log
        .read()
        .filter((row) => row.type === "conditions.recorded"),
    },
    third: {
      modelCalls: callsOf(third),
      frame: third.log.read().find((row) => row.type === "frame.result"),
      recorded: third.log
        .read()
        .filter((row) => row.type === "conditions.recorded"),
      judged: judgedRow(third),
      publishedRows: published,
      attached: attachedThird,
    },
    fourth: { reworded, judged: judgedRow(fourth) },
  });
}, 480_000);

// With several files, a fix to one of them must not drop the condition judged on it: the line
// judged on a.ts stays in force after a.ts changes, and is judged on the new a.ts unit. Proof that
// names it, recorded before the fix, is out of date for it on every file, b.ts included, which did
// not change: b.ts must neither read Proven on it nor be found met on it.
test("on a branch of several files, a fix to one keeps its condition in force and judged on it", async () => {
  const L1 = "The greeting names the caller.";
  const L2 = "The farewell names the caller.";
  const two = {
    base: {
      "src/a.ts": "export const a = (name: string) => `Hi`;\n",
      "src/b.ts": "export const b = (name: string) => `Bye`;\n",
    },
    head: {
      "src/a.ts": "export const a = (name: string) => `Hi ${name}`;\n",
      "src/b.ts": "export const b = (name: string) => `Bye ${name}`;\n",
    },
  };
  const cycles = [mintUlid(), mintUlid()] as const;
  let records: Records | undefined;
  let ids: ReadonlyArray<string> = [];
  let proofs: Array<string> = [];
  const where = join(directory, "two-files");
  const first = await runReview({
    directory: where,
    ...two,
    message: "Greet and part by name",
    cycleId: cycles[0],
    configure: async (input) => {
      records = input.records as unknown as Records;
      ids = await openOnBranch(records, cycles[0], input, [L1, L2]);
      proofs = [
        await recordProof(
          records,
          input,
          input.headOid,
          "test-run",
          ids[0]!,
          "src/a.ts",
        ),
        await recordProof(
          records,
          input,
          input.headOid,
          "static-analysis",
          ids[0]!,
          "src/a.ts",
        ),
        await recordProof(
          records,
          input,
          input.headOid,
          "test-run",
          ids[1]!,
          "src/b.ts",
        ),
        await recordProof(
          records,
          input,
          input.headOid,
          "static-analysis",
          ids[1]!,
          "src/b.ts",
        ),
      ];
      return input.config;
    },
    answer: carryAnswerer({
      links: { "src/a.ts": ["D1"], "src/b.ts": ["D2"] },
      met: [
        { text: L1, path: "src/a.ts", cites: () => proofs.slice(0, 2) },
        { text: L2, path: "src/b.ts", cites: () => proofs.slice(2) },
      ],
    }),
  });
  expect(first.outcome.status).toBe("completed");
  expect(
    (await attachedEvents(records!))
      .map((event) => [event.payload.path, event.payload.conditions])
      .sort(),
  ).toEqual([
    ["src/a.ts", [ids[0]!]],
    ["src/b.ts", [ids[1]!]],
  ]);

  // The fix touches a.ts alone, and review is asked for with no read. The Map links both rows to
  // b.ts and none to a.ts.
  const repository = join(where, "repo");
  const git = gitOf(repository);
  writeFileSync(
    join(repository, "src/a.ts"),
    "export const a = (name: string) => `Hi, ${name}`;\n",
  );
  git("add", "src/a.ts");
  git("commit", "-qm", "Fix the greeting");
  const second = await runReview({
    directory: where,
    ...two,
    message: "Greet and part by name",
    cycleId: cycles[1],
    session: "cycle-2.sqlite",
    range: {
      baseOid: first.manifest.range.baseOid,
      headOid: git("rev-parse", "HEAD"),
    },
    configure: async (input) => {
      records = input.records as unknown as Records;
      await openOnBranch(records, cycles[1], input, []);
      return input.config;
    },
    // b.ts's Lane review tries to call the greeting met on the proof made before the fix.
    answer: carryAnswerer({
      links: { "src/b.ts": ["D1", "D2"] },
      met: [
        { text: L1, path: "src/b.ts", cites: () => proofs.slice(0, 2) },
        { text: L2, path: "src/b.ts", cites: () => proofs.slice(2) },
      ],
    }),
  });
  expect(second.outcome.status).toBe("completed");
  expect(callsOf(second)["frame"]).toBe(1);
  expect(
    second.log.read().find((row) => row.type === "map.groups")?.["source"],
  ).toBe("agent");
  const rows = judgedRows(second);
  expect(rows.map((row) => row["conditionId"])).toEqual([...ids]);
  // The fixed file is judged again on its condition, though the Map linked it to the other file
  // alone; its proof from before the fix is out of date there.
  expect(rows[0]!["units"]).toContainEqual(
    expect.objectContaining({
      path: "src/a.ts",
      status: "no-evidence",
      proofState: "out-of-date",
    }),
  );
  // On b.ts the same records are out of date for the greeting (it is attached to a.ts, which
  // changed), so the met finding is refused. The greeting is not attached to b.ts, so its row there
  // shows no proof state and counts only for status; the farewell's own proof is still
  // current there.
  expect(rows[0]!["units"]).toContainEqual(
    expect.objectContaining({
      path: "src/b.ts",
      status: "no-evidence",
      proofState: null,
    }),
  );
  expect(rows[0]!["overall"]).toEqual({
    status: "no-evidence",
    proofState: "out-of-date",
  });
  expect(rows[1]!["units"]).toContainEqual(
    expect.objectContaining({
      path: "src/b.ts",
      status: "met",
      proofState: "proven",
    }),
  );
  // So the greeting is not attached to b.ts.
  expect(
    (await attachedEvents(records!))
      .filter((event) => event.payload.path === "src/b.ts")
      .map((event) => event.payload.conditions),
  ).toEqual([[ids[1]!]]);
  // The unchanged file was not attached the fixed file's condition, so a.ts is not shown L2.
  expect(
    (rows[1]!["units"] as Array<Record<string, unknown>>).map(
      (unit) => unit["path"],
    ),
  ).toEqual(["src/b.ts"]);
  expect((await recordedEvents(records!, cycles[1])).length).toBe(1);
  keep("two-files.json", {
    ids,
    proofs,
    first: judgedRow(first),
    second: judgedRow(second),
    attached: await attachedEvents(records!),
  });
}, 240_000);

// A list a review guessed from commit text is provisional. The branch's next cycle asks Frame for
// rows again, offering the guessed lines: a line kept in the same words keeps its id, a line the
// new work sets out gets a new one, and a line not stated again is retired. Freezing the first
// guess left later work with no row at all.
test("an inferred list is asked for again in the branch's next review-opened cycle, keeping the ids of lines stated in the same words", async () => {
  const cycles = [mintUlid(), mintUlid()] as const;
  let records: Records | undefined;
  const where = join(directory, "inferred-again");
  const GUESS = "The greeting names the caller.";
  const NEW = "A blank name is refused with exit code 2.";
  const first = await runReview({
    directory: where,
    base,
    head,
    message: "Greet the caller by name",
    cycleId: cycles[0],
    configure: async (input) => {
      records = input.records as unknown as Records;
      await openOnBranch(records, cycles[0], input, []);
      return input.config;
    },
    answer: carryAnswerer({
      inferred: GUESS,
      links: { "src/greet.ts": ["D1"] },
    }),
  });
  expect(first.outcome.status).toBe("completed");
  const [inferred] = judgedRows(first);
  expect(inferred).toMatchObject({
    judged: true,
    overall: { status: "no-evidence" },
  });
  const repository = join(where, "repo");
  const git = gitOf(repository);
  writeFileSync(
    join(repository, "src/greet.ts"),
    "export const greet = (name: string) => { if (name.trim() === '') process.exit(2); return `Hi ${name}!`; };\n",
  );
  git("add", "src/greet.ts");
  git("commit", "-qm", "Refuse a blank name");
  const frameTasks: Array<string> = [];
  const second = await runReview({
    directory: where,
    base,
    head,
    message: "Greet the caller by name",
    cycleId: cycles[1],
    session: "cycle-2.sqlite",
    range: {
      baseOid: first.manifest.range.baseOid,
      headOid: git("rev-parse", "HEAD"),
    },
    configure: async (input) => {
      records = input.records as unknown as Records;
      await openOnBranch(records, cycles[1], input, []);
      return input.config;
    },
    // Frame is asked for rows again and keeps the guessed line, adding the blank-name refusal.
    answer: carryAnswerer({
      inferred: [GUESS, NEW],
      frameTasks,
      links: { "src/greet.ts": ["D1", "D2"] },
      notMet: [{ text: NEW, path: "src/greet.ts" }],
    }),
  });
  expect(second.outcome.status).toBe("completed");
  expect(callsOf(second)["frame"]).toBe(1);
  // The guessed line was offered to Frame, not fixed as its row.
  expect(frameTasks).toHaveLength(1);
  expect(frameTasks[0]).toContain("earlier-conditions");
  expect(frameTasks[0]).toContain(GUESS);
  expect(
    second.log.read().find((row) => row.type === "frame.result")?.["doneWhen"],
  ).toEqual([GUESS, NEW]);
  // This cycle records its own list: the kept line under its first id, the new one under a new id.
  const events = await recordedEvents(records!, cycles[1]);
  expect(
    events.map(({ event }) =>
      event.kind === "cycle.conditions-recorded@1"
        ? event.payload.writtenAt
        : null,
    ),
  ).toEqual(["cycle-open", "first-review"]);
  const rows = judgedRows(second);
  expect(judgedRow(second)[0]!["statedIn"]).toBe(cycles[1]);
  expect(rows.map((row) => row["conditionId"])).toHaveLength(2);
  expect(rows[0]!["conditionId"]).toBe(inferred!["conditionId"]);
  expect(rows[1]!["conditionId"]).not.toBe(inferred!["conditionId"]);
  expect(rows.every((row) => row["judged"] === true)).toBe(true);
  // No record serves the new row, which the Lane review found not met (or whose finding was
  // refused): the run log still says Missing for it.
  expect(rows[1]!["units"]).toMatchObject([{ proofState: "missing" }]);
  expect(["not-met", "no-evidence"]).toContain(
    String((rows[1]!["units"] as Array<Record<string, unknown>>)[0]!["status"]),
  );
  keep("inferred-again.json", {
    first: judgedRow(first),
    second: judgedRow(second),
    frameTask: frameTasks[0],
    modelCalls: { first: callsOf(first), second: callsOf(second) },
  });
}, 240_000);
