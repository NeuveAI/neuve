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
  Admin,
  Conditions,
  Computations,
  Identity,
  Log,
  Proofs,
  PublishedPackets,
  Retention,
  mintUlid,
  storeLocationIn as fixtureStore,
  sha256Hex,
  Blobs,
} from "@neuve/records-core";
import { AssessedSection } from "@neuve/records-schema";
import * as ReviewScope from "../src/scope.ts";
import { z } from "zod";
import { testProof } from "../../records-core/tests/new-shape-support.ts";
import type { AssessTestedAnswer } from "../src/readings/answers.ts";
import { recordedLane, type RecordedEntry } from "../src/lane-rule.ts";
import { describePacket } from "../src/packet-view.ts";
import { ClaimStored } from "../src/readings/claims.ts";
import { VERIFY_INPUT_CHARS } from "../src/verify.ts";
import {
  runReview,
  linesOf,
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

// The stored Boolean is readable by earlier builds. The markers make its
// meaning local and keep it distinct from a recorded disagreement.
const unverifiedHere = {
  agree: false,
  agreementUnverified: true,
  unverifiedHere: true,
} as const;

/** The scripted model: Frame as given, a Map linking the given rows, and the given row answers. */
type Args = Parameters<typeof toolTurn>[0][number]["args"];
// The scripted observations are one line each, in the order Verify receives them.
const resultsOf = (
  messages: Parameters<Answer>[1],
  decision: "keep" | "drop" | "conflict" | "third-refutes" = "keep",
  withoutResult?: string,
) =>
  linesOf(messages)
    .flatMap((line, i, lines) => {
      if (line !== "Artefact:") return [];
      const result = lines[i + 1]!;
      return [
        result.startsWith("Unavailable.") ||
        lines[i + 2] === "[context truncated]"
          ? ""
          : result,
      ];
    })
    .map((excerpt, i) => ({
      excerpt,
      outcome:
        !excerpt || excerpt === withoutResult
          ? "unobserved"
          : decision === "drop" ||
              (decision === "conflict" && i === 1) ||
              (decision === "third-refutes" && i === 2)
            ? "refutes"
            : "supports",
    }));
const answerer = (script: {
  readonly frame: Args;
  readonly linked: ReadonlyArray<string>;
  readonly rows: (file: number) => Array<Args>;
  readonly files?: number;
  readonly assessment?: () => Args;
  readonly defect?: Args;
  readonly verify?: (
    messages: Parameters<Answer>[1],
  ) => ReturnType<typeof resultsOf>;
  readonly decision?:
    | "keep"
    | "drop"
    | "conflict"
    | "third-refutes"
    | ((task: readonly string[]) => "keep" | "drop" | "conflict");
  readonly withoutResult?: string | undefined;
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
        files: Array.from({ length: script.files ?? 1 }, (_, i) => ({
          f: i + 1,
          checked: "Read the changed function.",
          rows: script.rows(i),
        })),
        sections: script.defect
          ? { a: [], r: [1], u: [] }
          : {
              a: Array.from({ length: script.files ?? 1 }, (_, i) => i + 1),
              r: [],
              u: [],
            },
        comments: script.defect ? [script.defect] : [],
        unsure: [],
        notAsked: [],
        crossBatchClaims: [],
      });
    if (
      agent.startsWith("verify.claim.") &&
      script.defect &&
      !textOf(_messages).includes("Artefact:")
    )
      return submit("submit_verify", {
        decision: "keep",
        reason: "The guard exits on line two for the reported input.",
      });
    if (agent.startsWith("verify.claim."))
      return submit("submit_verify", {
        results:
          script.verify?.(_messages) ??
          resultsOf(
            _messages,
            typeof script.decision === "function"
              ? script.decision(linesOf(_messages))
              : script.decision,
            script.withoutResult,
          ),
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

const expire = Effect.gen(function* () {
  yield* TestClock.setTime(Date.now() + Duration.toMillis(Duration.days(31)));
  yield* Retention.prune;
}).pipe(Effect.provide(TestClock.layer()));

test("a review judges its cycle's recorded conditions by id, and proof counts only for the condition it names", async () => {
  const cycleId = mintUlid();
  let records: Records | undefined;
  const proofs: Record<string, string> = {};
  const hashes: Record<string, string> = {};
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
          stated: await pinPlans(records, cycleId, input, checklist(STATED)),
        }),
      );
      await run(Log.append([opening]));
      ids = opening.payload.conditions.map((entry) => entry.conditionId);
      const prove = async (
        name: string,
        kind:
          "test-run" | "static-analysis" | "log" | "screenshot" | "telemetry",
        scopeItem: string | undefined,
        text = `${name} ok`,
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
              text,
              ...(kind === "screenshot" ? { mediaType: "image/png" } : {}),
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
      await prove("name-screen", "screenshot", ids[0]);
      // The telemetry exists and is text, but cannot fit alongside the other observations.
      await prove(
        "name-trace",
        "telemetry",
        ids[0],
        "name-trace ok".padEnd(VERIFY_INPUT_CHARS, "."),
      );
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
            proofs["name-screen"]!,
            proofs["name-trace"]!,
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
  // Verify sees each observation once. The proposal and recorder's conclusions stay
  // with the reading and the recorded proof, outside the question it must decide.
  const reading = "The function returns the name in the greeting.";
  expect(task).toContain("src/greet.ts\nD1 [plan.md] " + STATED[0]);
  expect(task).not.toContain(reading);
  const checksByName = [
    ["name-test", "test-run"],
    ["name-types", "static-analysis"],
    ["name-log", "log"],
    ["name-screen", "screenshot"],
    ["name-trace", "telemetry"],
  ] as const;
  const ordered = checksByName.toSorted(([a], [b]) =>
    proofs[a]!.localeCompare(proofs[b]!),
  );
  for (const [name, kind] of ordered) {
    expect(task).not.toContain(proofs[name]!);
    expect(
      task.split(kind + "\nRequirement: Check " + name + "\nArtefact:\n"),
    ).toHaveLength(2);
    expect(task).not.toContain(`${name}: the check passed.`);
    expect(task).toContain(
      name === "name-log" || name === "name-screen"
        ? "Unavailable."
        : `${name} ok`,
    );
  }
  const offered = ordered.map(([name]) => proofs[name]!);
  const positions = ordered.map(([name]) => task.indexOf("Check " + name));
  expect(positions).toEqual(positions.toSorted((a, b) => a - b));
  expect(task).not.toContain("name-log ok");
  expect(task).not.toContain("name-screen ok");
  expect(task).not.toContain("Check exit-test");
  expect(task).not.toContain("exit-test ok");
  keep("met-check.json", checks);
  const rows = await publishedRows(result);
  const row = (handle: string) => rows.find((entry) => entry["row"] === handle);
  expect(row("D1")).toMatchObject({
    status: "met",
    proofState: "proven",
    conditionId: ids[0],
    reading: { text: reading },
    proofIds: offered,
  });
  // Only the two complete observations supplied support. Keep the rest linked.
  expect(row("D1")?.["proofNote"]).toMatch(/a test run and a static check\.$/);
  expect(row("D1")?.["proofNote"]).not.toMatch(/logs|screenshot|telemetry/);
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
    {
      status: "met",
      proofState: "proven",
      proofNote: row("D1")?.["proofNote"],
      proofIds: offered,
      inspections: expect.arrayContaining([
        { proofId: proofs["name-test"], status: "inspected" },
        { proofId: proofs["name-types"], status: "inspected" },
        { proofId: proofs["name-log"], status: "pruned" },
        { proofId: proofs["name-screen"], status: "unsupported" },
        { proofId: proofs["name-trace"], status: "truncated" },
      ]),
    },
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
    "name-screen": "Present",
    "name-trace": "Present",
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
          stated: await pinPlans(
            records,
            cycleId,
            input,
            checklist(STATED.slice(0, 2)),
          ),
        }),
      );
      await run(Log.append([opening]));
      ids = opening.payload.conditions.map((entry) => entry.conditionId);
      // Earlier or other-branch IDs cannot fall back to identical wording.
      for (const [name, kind, scopeItem] of [
        ["exit-test", "test-run", ids[1]!],
        ["exit-types", "static-analysis", ids[1]!],
        ["retired", "log", "retired"],
        ["renamed", "log", undefined],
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
                requirement:
                  scopeItem === undefined
                    ? STATED[0]!.toLowerCase()
                    : STATED[0]!,
                ...(scopeItem === undefined ? {} : { scopeItem }),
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
  const packet = await runIn(records!)(PublishedPackets.readStanding(cycleId));
  expect(packet?.conditions?.rows[0]?.proofIds).toEqual([]);
  expect(packet?.conditions?.unmatched).toEqual([
    { proofId: proofs["renamed"]!, reason: "wording-differs" },
    { proofId: proofs["retired"]!, reason: "names-no-condition-in-force" },
  ]);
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

// A failed Frame cannot turn excluded proof into an empty receipt. Both
// publishers need the exclusions even when there were no sections to read.
test.each(["sections", "without-readings", "empty"] as const)(
  "when Frame fails with no recorded condition, the packet retains unmatched proof (%s)",
  async (mode) => {
    const cycleId = mintUlid();
    let records: Records | undefined;
    const ids: string[] = [];
    const answer = answerer({ frame: {}, linked: [], rows: () => [] });
    const result = await runReview({
      directory: join(directory, `no-condition-${mode}`),
      base,
      head,
      cycleId,
      message: "Greet the caller by name",
      configure: async (input) => {
        records = input.records as unknown as Records;
        await openOnBranch(records, cycleId, input, []);
        if (mode !== "empty")
          for (const unnamed of [undefined, "Earlier wording"])
            ids.push(
              await recordProof(
                records,
                input,
                input.headOid,
                "log",
                "retired",
                "src/greet.ts",
                unnamed,
              ),
            );
        if (mode !== "without-readings") return input.config;
        const { readings: _readings, ...withoutReadings } = input.config;
        return withoutReadings;
      },
      answer: (agent, messages, hunks) =>
        agent === "frame"
          ? fauxAssistantMessage("No goal submitted.")
          : answer(agent, messages, hunks),
    });
    expect(result.outcome.status).toBe("completed");
    const packet = await runIn(records!)(
      PublishedPackets.readStanding(cycleId),
    );
    keep(`no-condition-${mode}.json`, { ids, packet, calls: callsOf(result) });
    expect(packet?.kind).toBe(
      mode === "without-readings" ? "packet.published@1" : "packet.published@2",
    );
    const printed = describePacket(packet!).join("\n");
    if (mode === "empty") {
      expect(packet?.conditions).toBeUndefined();
      expect(printed).not.toContain("Unmatched proof");
    } else {
      expect(packet?.conditions).toMatchObject({
        rows: [],
        unmatched: [
          { proofId: ids[1], reason: "wording-differs" },
          { proofId: ids[0], reason: "names-no-condition-in-force" },
        ],
      });
      expect(printed).toContain(`Unmatched proof for cycle ${cycleId}`);
      expect(printed).toContain(
        `Unmatched proof ${ids[0]}. Its condition ID is not in force on this branch.`,
      );
      expect(printed).toContain(
        `Unmatched proof ${ids[1]}. No condition has its exact wording.`,
      );
    }
  },
  120_000,
);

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

const planSource = { stratum: "plan-or-ticket-at-base", sourceIds: ["S1"] };

const checklist = (lines: readonly string[]) => ({
  "plan.md": ["## Done when", ...lines.map((line) => "- " + line)].join("\n"),
});

/** Keep the same source that stated the lines, as a named read does at cycle opening. */
const pinPlans = async (
  records: Records,
  cycleId: string,
  at: { readonly repository: string; readonly baseOid: string },
  plans: Record<string, string>,
) => {
  const run = runIn(records);
  const files = Object.values(plans).map((text, i) => {
    const file = join(at.repository, "..", "source-" + i + ".md");
    writeFileSync(file, text);
    return file;
  });
  const read = await run(
    ReviewScope.readLocalScope(
      at.repository,
      at.baseOid,
      files,
      false,
      Object.keys(plans),
    ),
  );
  const payload = await run(
    ReviewScope.keepLocalScope(
      { location: fixtureStore(join(at.repository, "..", "store")), cycleId },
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
  return ReviewScope.statedScope(read);
};

/** A cycle on `BRANCH` as a read or a review request opens it: its opening and its conditions. */
const openOnBranch = async (
  records: Records,
  cycleId: string,
  at: {
    readonly baseOid: string;
    readonly headOid: string;
    readonly repository: string;
  },
  stated: ReadonlyArray<string> | Conditions.StatedScope,
  branch = BRANCH,
) => {
  const run = runIn(records);
  const occurredAt = new Date().toISOString();
  const opening = await run(
    Conditions.opening({
      cycleId,
      branch,
      actor,
      occurredAt,
      stated:
        "conditions" in stated
          ? stated
          : stated.length
            ? await pinPlans(records, cycleId, at, checklist(stated))
            : undefined,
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
          branch,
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
  readonly namedPlan?: boolean;
  readonly inferred?: string | ReadonlyArray<string>;
  readonly assessment?: () => Args;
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
        ...(script.namedPlan
          ? planSource
          : { stratum: "nothing", sourceIds: [] }),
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
      return submit(
        "submit_assess",
        script.assessment?.() ?? {
          classes: [],
          factors: [],
          requirements: [],
          impact: [],
        },
      );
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
        results: resultsOf(messages),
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
  kind: "test-run" | "static-analysis" | "log" | "screenshot" | "telemetry",
  scopeItem: string,
  path: string | string[],
  unnamed?: string,
  observation?: string,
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
          requirement: unnamed ?? "Greeting prints the name",
          ...(unnamed === undefined ? { scopeItem } : {}),
          text: observation ?? `${kind} ok at ${headOid} for ${scopeItem}`,
          ...(kind === "screenshot" ? { mediaType: "image/png" } : {}),
          ownedPaths: typeof path === "string" ? [path] : path,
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
// judgment survive when a later cycle must recover that priority from the original plan.
test("the seventh stated condition carries its own proof to Verify and publication", async () => {
  const origin = mintUlid();
  const cycleId = mintUlid();
  const priority = "Keep the seventh check even if the fifth has to wait.";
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
      const stated = await pinPlans(records, origin, input, {
        "plan.md": priority + "\n" + checklist(lines)["plan.md"],
      });
      ids = await openOnBranch(records, origin, input, stated);
      await openOnBranch(records, cycleId, input, []);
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
    linesOf(
      result.sent.find((call) => call.agent.startsWith(agent))!.messages,
    ).join("\n");
  expect(task("frame")).toContain(priority);
  expect(task("frame")).toContain(
    'kind=\\"carried-scope\\" plan=\\"plan.md\\"',
  );
  expect(task("frame")).not.toContain("S1 working-file");
  expect(task("frame")).toContain(lines[6]!);
  expect(task("map")).toContain(lines[6]!);
  expect(task("assess.")).not.toContain(lines[6]!);
  expect(task("lane-review.")).toContain(`D5 [plan.md] ${lines[6]}`);
  expect(task("lane-review.")).not.toContain("No conditions were selected");
  const check = task("verify.claim.");
  expect(check).toContain("src/greet.ts\nD5 [plan.md] " + lines[6]);
  expect(check).toContain(priority);
  // A deferred line can qualify the seventh. It is context only, never the claim or its proof.
  const deferred = "Requested beyond the limit: [plan.md] " + lines[4];
  expect(check).toContain(deferred);
  expect(check.replace(deferred, "")).not.toContain(lines[4]!);
  expect(check).not.toContain(ids[4]!);
  expect(check).toContain("Outside this part: [plan.md] " + lines[5]);
  expect(check.split(lines[6]!)).toHaveLength(2);
  for (const kind of ["test-run", "static-analysis"])
    expect(check).toContain(
      kind + " ok at " + result.manifest.range.headOid + " for " + ids[6],
    );
  const packet = await runIn(records!)(PublishedPackets.readStanding(cycleId));
  expect(describePacket(packet!).join("\n")).toContain(
    "A named caller receives a greeting.",
  );
  const rows = packet?.conditions?.rows;
  expect(rows?.map(({ conditionId }) => conditionId)).toEqual([...ids]);
  expect(rows?.[4]?.gaps).toMatchObject([{ reason: "past-the-limit" }]);
  expect(rows?.[5]?.gaps).toMatchObject([{ reason: "no-frame-row" }]);
  expect(rows?.[6]?.units).toMatchObject([
    {
      status: "met",
      proofIds: [...cites].sort(),
      inspections: cites
        .toSorted()
        .map((proofId) => ({ proofId, status: "inspected" })),
    },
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

// A branch can keep a condition and both observations while the written assignment changes.
test.each([
  ["inferred", "exclusion"],
  ["inferred", "assignment"],
  ["inferred", "assignment by file name"],
  ["stated", "exclusion"],
  ["stated", "assignment"],
  ["stated", "assignment across headings"],
] as const)(
  "the %s condition follows the latest written %s",
  async (basis, change) => {
    const stated = basis === "stated";
    const exclusion = change === "exclusion";
    const byName = change === "assignment by file name";
    const instruction = "Use the caller type named by this file.";
    const repeated = change === "assignment across headings";
    const headings = repeated
      ? ["Acceptance for local callers", "Acceptance for hosted callers"]
      : ["Done when"];
    const list = headings
      .map((heading) => "\n## " + heading + "\n- " + STATED[0])
      .join("");
    const [first, next] = byName
      ? ["local.md", "hosted.md"]
      : exclusion
        ? ["Hosted callers.", "Local callers."]
        : ["Local callers only.", "Hosted callers only."];
    const cycles = [first, next, next, ...(stated ? [undefined] : [])];
    const cites: string[] = [];
    const checks: string[][] = [];
    let id: unknown;
    let range: { baseOid: string; headOid: string } | undefined;
    for (const [i, subject] of cycles.entries()) {
      const cycleId = mintUlid();
      const file = byName ? subject : "plan.md";
      const folder = repeated && i ? "/other/" : "/private/";
      const result = await runReview({
        directory: join(directory, basis + "-" + change),
        session: cycleId + ".sqlite",
        cycleId,
        base,
        head,
        ...(range ? { range } : {}),
        message: "Greet the caller by name.",
        configure: async (input) => {
          const records = input.records as unknown as Records;
          const plan =
            subject === undefined
              ? []
              : await pinPlans(records, cycleId, input, {
                  [folder + file]:
                    "# Request digest\n" +
                    (exclusion ? "## Out of scope\n- " : "") +
                    (byName ? instruction : subject) +
                    (stated && !i ? list : ""),
                });
          await openOnBranch(records, cycleId, input, plan);
          if (!cites.length)
            for (const kind of ["test-run", "log"] as const)
              cites.push(
                await recordProof(
                  records,
                  input,
                  input.headOid,
                  kind,
                  "",
                  "src/greet.ts",
                  STATED[0],
                  kind === "test-run"
                    ? "PASS local command greets Ada"
                    : "local command printed Hi Ada",
                ),
              );
          return input.config;
        },
        answer: answerer({
          frame: {
            goal: "Greet the caller by name",
            ...(stated && subject !== undefined
              ? planSource
              : { stratum: "nothing", sourceIds: [] }),
            ...(stated
              ? { selected: [1], outside: [] }
              : {
                  doneWhen: [
                    { text: STATED[0]!, candidateId: null, sectionId: null },
                  ],
                }),
          },
          linked: ["D1"],
          assessment: greetingAssessment,
          rows: () => [greetingRow("D1", cites)],
          verify: (messages) => {
            checks.push(linesOf(messages));
            const results = resultsOf(messages);
            return textOf(messages).includes(next)
              ? results.map(() => ({ outcome: "unobserved", excerpt: "" }))
              : results;
          },
        }),
      });
      expect(result.outcome.status).toBe("completed");
      range = result.manifest.range;
      const frame = result.sent.find(({ agent }) => agent === "frame")!;
      expect(textOf(frame.messages)).toContain(subject ?? next);
      expect(textOf(frame.messages)).not.toContain("/private/");
      if (i) expect(textOf(frame.messages)).not.toContain(first);
      const rows = await publishedRows(result);
      id ??= rows[0]?.["conditionId"];
      expect(id).toBeString();
      expect(rows).toMatchObject([
        {
          basis: stated ? "done-when" : "gathered",
          conditionId: id,
          text: STATED[0],
          status: i ? "no-evidence" : "met",
          proofState: i ? "thin" : "proven",
          proofIds: cites.toSorted(),
        },
      ]);
      expect(checks).toHaveLength(i === 0 ? 1 : 2);
      if (repeated) {
        const both = headings
          .map((heading) => "plan.md · " + heading)
          .join(" AND ");
        expect(textOf(frame.messages)).toContain(both);
        expect(checks.at(-1)).toContain(`D1 [${both}] ` + STATED[0]);
        expect(checks.at(-1)?.join("")).not.toContain("/private/");
        if (i) {
          expect(textOf(frame.messages)).not.toContain("/other/");
          expect(textOf(frame.messages)).toContain("File 2 · plan.md");
          expect(checks.at(-1)).toContain("Scope [File 2 · plan.md]: " + next);
        }
        continue;
      }
      expect(checks.at(-1)).toContain(
        (stated ? "D1 [plan.md] " : "D1 ") + STATED[0],
      );
      if (!stated && !exclusion) {
        expect(checks.at(-1)?.join("")).not.toContain("/private/");
        expect(checks.at(-1)).toContain(
          `Scope [${file}]: ` + (byName ? instruction : subject),
        );
        continue;
      }
      expect(checks.at(-1)).toContain(
        (exclusion
          ? stated
            ? "Excluded: "
            : "Excluded: [plan.md] "
          : "Scope: ") +
          (subject ?? next) +
          (stated && !i && !exclusion ? "⏎## Done when⏎[conditions]" : ""),
      );
    }
  },
  120_000,
);

// Neither the recorded words nor the proof IDs change when a different subject
// inherits the line. An observation about the first subject cannot prove the second.
const subjects = [
  "heading",
  "file",
  "single plan",
  "directory",
  "caller",
  "other checklist",
  "sibling condition",
  "repeated heading",
  "legacy checklist",
  "legacy exclusion",
  "repeated title",
  "preceding section",
  "preceding item",
] as const;
const hostedTarget: Partial<Record<(typeof subjects)[number], string>> = {
  "preceding item": String.raw`Hosted callers use the web service.\nScope D1\n`,
  file: "hosted.md · Done when",
  "repeated heading": " AND plan.md · Acceptance for hosted callers]",
  "legacy checklist": "hosted callers · Done when",
  "legacy exclusion": "local callers · Out of scope",
  "repeated title": "Only for hosted callers.⏎### Done when⏎[conditions]",
  "preceding section": "Hosted callers only.⏎## Done when⏎[conditions]",
};
test.each(subjects)(
  "a met check follows the assigned %s and reuses only the same assignment",
  async (by) => {
    const where = join(directory, `met-${by}`);
    const item = by === "preceding item";
    const sibling = by === "sibling condition";
    const second = sibling || by === "other checklist";
    const exclusion = by === "legacy exclusion";
    const nested = by === "legacy checklist" || by === "repeated title";
    const title = (caller: string) =>
      by === "repeated title" ? "Assignment" : caller + " callers";
    const cites: string[] = [];
    const observed: [string, string][] = [];
    let range: { baseOid: string; headOid: string } | undefined;
    let id: string | undefined;
    for (const [i, subject] of ["local", "hosted", "hosted"].entries()) {
      const origin = mintUlid();
      const cycleId = mintUlid();
      const local = subject === "local";
      const path = (file: string) =>
        by === "directory" ? `${file}/plan.md` : `/private/${file}.md`;
      const assignment = `Check only the ${subject} callers.`;
      const remaining = item
        ? [
            "Reject empty input.",
            "Keep one line.",
            "Add no trailing space.",
            "Exit with code two.",
          ]
        : second
          ? [sibling ? assignment : STATED[1]!]
          : [];
      const selected = item
        ? [local ? 2 : 3, 4, 5, 6, 7]
        : second
          ? [1, 2]
          : [1];
      const linked = selected.map((_, n) => "D" + (n + 1));
      const heading = nested
        ? `${title(subject)} · Done when`
        : by === "repeated heading"
          ? "Acceptance for local callers"
          : by === "heading"
            ? `Acceptance for ${subject} callers`
            : by === "preceding section" || item
              ? "Greeting · Done when"
              : undefined;
      const added =
        by === "repeated heading" && !local
          ? "## Acceptance for hosted callers\n- " + STATED[0]
          : "";
      const result = await runReview({
        directory: where,
        session: `${cycleId}.sqlite`,
        cycleId,
        base,
        head,
        ...(range ? { range } : {}),
        message: "Greet the caller named in the plan's file or heading.",
        configure: async (input) => {
          const records = input.records as unknown as Records;
          const named =
            heading || by === "caller" || second || exclusion
              ? "plan"
              : subject;
          const plans = {
            [path(named)]: `## ${heading ?? "Done when"}\n- ${STATED[0]}`,
          };
          if (added) plans[path(named)] += "\n" + added;
          // Only the list moves. The two descriptions and the recorded words stay fixed.
          if (nested || exclusion) {
            const list = exclusion
              ? "### Out of scope\n- Changing the greeting."
              : "### Done when\n- " + STATED[0];
            const owner = exclusion ? (local ? "hosted" : "local") : subject;
            const part = (caller: string) =>
              `## ${title(caller)}\nOnly for ${caller} callers.` +
              (caller === owner
                ? "\n" + list
                : by === "repeated title"
                  ? "\n### Done when"
                  : "");
            plans[path(named)] = [
              ...(exclusion ? [plans[path(named)]] : []),
              part("local"),
              part("hosted"),
            ].join("\n");
          }
          // A sibling checklist can be assigned by position without any repeated heading.
          if (by === "preceding section") {
            const list = "## Done when\n- " + STATED[0];
            const service = "## Web service\nHosted callers only.";
            plans[path(named)] = [
              "# Greeting",
              "Only the client immediately above the checklist is in this release.",
              "## Command line\nLocal callers only.",
              ...(local ? [list, service] : [service, list]),
            ].join("\n");
          }
          // The two callers are beyond the limit. Moving D1 leaves their relative order intact.
          if (item) {
            const service = "Hosted callers use the web service.";
            const lines = [
              "Local callers use the command line.",
              ...(local ? [STATED[0]!, service] : [service, STATED[0]!]),
              ...remaining,
            ];
            plans[path(named)] =
              "# Greeting\nPrint the name only for the caller listed immediately before that condition.\n" +
              checklist(lines)["plan.md"];
          }
          if (by === "file")
            plans[path(local ? "hosted" : "local")] =
              "## Out of scope\n- Change the help page.";
          // A separate assignment can have the same basename as the checklist.
          if (by === "caller") plans["/other/plan.md"] = assignment;
          // Either another item or another checklist's heading can be the only assignment.
          if (sibling) plans[path(named)] += "\n- " + assignment;
          else if (second) {
            plans[path(named)] =
              "Use the caller specified by [the assignment](assignment.md).\n" +
              plans[path(named)];
            plans[path("assignment")] =
              `# ${assignment}\n## Done when\n- ${STATED[1]}`;
          }
          const stated = await pinPlans(records, origin, input, plans);
          // Earlier scope reads recorded just the checklist heading on each line.
          if (by === "legacy checklist")
            stated.conditions[0]!.sourceRef!.section = "Done when";
          if (exclusion)
            stated.outOfScope[0]!.sourceRef!.section = "Out of scope";
          const ids = await openOnBranch(records, origin, input, stated);
          const current = ids[selected[0]! - 1];
          await openOnBranch(records, cycleId, input, []);
          id ??= current;
          expect(current).toBe(id);
          if (!cites.length)
            for (const kind of ["test-run", "log"] as const)
              cites.push(
                await recordProof(
                  records,
                  input,
                  input.headOid,
                  kind,
                  current!,
                  "src/greet.ts",
                  undefined,
                  kind === "test-run"
                    ? "PASS local command greets Ada"
                    : "local command printed Hi Ada",
                ),
              );
          return input.config;
        },
        answer: answerer({
          frame: {
            goal: "Name the caller",
            stratum: "nothing",
            sourceIds: [],
            selected,
            outside: [],
          },
          linked,
          assessment: greetingAssessment,
          rows: () =>
            linked.map((row) =>
              greetingRow(row, row === "D1" ? cites : undefined),
            ),
          verify: (messages) => {
            const results = resultsOf(messages);
            // The other file's exclusion must not change the subject of D1.
            const target = hostedTarget[by] ?? "hosted";
            return textOf(messages).includes(target)
              ? results.map(() => ({ excerpt: "", outcome: "unobserved" }))
              : results;
          },
        }),
      });
      expect(result.outcome.status).toBe("completed");
      range = result.manifest.range;
      expect(await publishedRows(result)).toMatchObject([
        {
          conditionId: id,
          text: STATED[0],
          status: local ? "met" : "no-evidence",
          proofState: local ? "proven" : "thin",
          proofIds: cites.toSorted(),
          inspections: cites
            .toSorted()
            .map((proofId) => ({ proofId, status: "inspected" })),
        },
        ...remaining.map((text) => ({ text, status: "no-evidence" })),
      ]);
      const sent = (name: string) =>
        result.sent
          .filter(({ agent }) => agent.startsWith(name))
          .map(({ messages }) => linesOf(messages).join("\n"));
      const label =
        heading !== undefined
          ? `plan.md · ${heading}`
          : by === "file"
            ? `File ${local ? 2 : 1} · ${subject}.md · Done when`
            : by === "other checklist"
              ? "File 2 · plan.md · Done when"
              : by === "caller" || sibling || exclusion
                ? "plan.md"
                : by === "directory"
                  ? `${subject}/plan.md`
                  : `${subject}.md`;
      const subjectLabel = added
        ? label + " AND plan.md · Acceptance for hosted callers"
        : label;
      expect(sent("assess.").join("")).not.toContain(label);
      if (i !== 2) {
        expect(sent("frame").join("")).toContain(label);
        expect(sent("map").join("")).toContain(
          String.raw`\"from\":\"${subjectLabel}\"`,
        );
        expect(sent("lane-review.").join("")).toContain(
          `D1 [${subjectLabel}] ${STATED[0]}`,
        );
      }
      const checks = sent("verify.claim.");
      expect(checks).toHaveLength(i === 2 ? 0 : 1);
      if (exclusion && i !== 2) {
        const excluded = `${local ? "hosted" : "local"} callers · Out of scope`;
        expect(sent("frame").join("")).toContain(excluded);
        expect(checks[0]).toContain(excluded);
      }
      if (by === "repeated title" && i !== 2) {
        const placed = `Only for ${subject} callers.\n### Done when\n[conditions]`;
        expect(sent("frame").join("")).toContain(placed);
        expect(checks[0]).toContain(placed.replaceAll("\n", "⏎"));
      }
      if (by === "preceding section" && i === 1) {
        expect(sent("frame").join("")).toContain(
          "Hosted callers only.\n## Done when\n[conditions]",
        );
        expect(checks[0]!.split(STATED[0]!)).toHaveLength(2);
      }
      if (item && i !== 2) {
        const previous = local
          ? "Local callers use the command line."
          : "Hosted callers use the web service.";
        expect(checks[0]).toContain(
          `Requested beyond the limit: [${label}] ${previous}\nScope D1\n`,
        );
        expect(checks[0]!.split(STATED[0]!)).toHaveLength(2);
      }
      if (added && i !== 2) {
        expect(sent("frame").join("")).toContain(added);
        expect(sent("assess.").join("")).not.toContain(
          "Acceptance for hosted callers",
        );
        expect(checks[0]).toContain(added.replace("\n", "⏎"));
      }
      if (by === "caller" && i !== 2) {
        expect(sent("frame").join("")).toContain(assignment);
        expect(sent("frame").join("")).toContain("File 2 · plan.md");
        expect(sent("frame").join("")).not.toContain("/other/");
        expect(sent("assess.").join("")).not.toContain(assignment);
        expect(checks[0]).toContain("Scope [File 2 · plan.md]: " + assignment);
        expect(checks[0]).not.toContain("/other/");
      }
      if (second && i !== 2) {
        expect(checks[0]).toContain(
          sibling
            ? "Scope D2: [plan.md] " + assignment
            : `Scope D2: [File 1 · assignment.md · ${assignment} · Done when] ${STATED[1]}`,
        );
        expect(checks[0]!.split(assignment)).toHaveLength(2);
        expect(sent("assess.").join("")).not.toContain(assignment);
      }
      if (by === "file" && i !== 2)
        expect(checks[0]).toContain(
          `Excluded: [File ${local ? "1 · hosted" : "2 · local"}.md · Out of scope] Change the help page.`,
        );
      for (const task of checks) observed.push([task, subjectLabel]);
    }
    for (const [task, label] of observed) {
      expect(task).toContain("src/greet.ts\nD1 [" + label + "] " + STATED[0]);
      expect(task).not.toContain("/private/");
      if (by === "file") {
        expect(task).not.toContain("Excluded: Change the help page.");
        expect(task.split("Change the help page.")).toHaveLength(2);
      } else expect(task).not.toContain("Change the help page.");
      expect(task).toContain("PASS local command greets Ada");
      expect(task).toContain("local command printed Hi Ada");
    }
  },
  120_000,
);

// A shortened checklist item can hide a section or cite an excluded neighbour.
// Check the section delivered to the reader against a plan opened through the scope reader.
test("a named plan keeps the published section of long lines and their exact prefixes", async () => {
  const where = join(directory, "named");
  const cycleId = mintUlid();
  const prefix = "Greet ".padEnd(400, "a");
  const plan = (local: string, hosted: string) =>
    [
      "## Done when",
      "### Local callers",
      ...[local, ...STATED.slice(2, 6)].map((text) => `- ${text}`),
      `- ${prefix} except in guest mode.`,
      "### Hosted callers",
      "#### Acceptance for hosted work",
      `- ${hosted}`,
    ].join("\n");
  const answer = answerer({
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
  });
  let ids: readonly string[] = [];
  const result = await runReview({
    directory: where,
    base: { ...base, "plan.md": plan(prefix, STATED[1]!) },
    head,
    cycleId,
    message: "Greet the caller by name per plan.md",
    configure: async (input) => {
      const records = input.records as unknown as Records;
      const stated = await pinPlans(records, cycleId, input, {
        "plan.md": plan(STATED[1]!, prefix),
      });
      ids = await openOnBranch(records, cycleId, input, stated);
      return input.config;
    },
    answer,
  });
  const rows = await publishedRows(result);
  // A correct link alone does not tell the reader which callers have to satisfy the line.
  const lane = result.sent.find(({ agent }) =>
    agent.startsWith("lane-review."),
  )!;
  expect(textOf(lane.messages)).toContain(
    `D1 [plan.md · Done when · Local callers] ${STATED[1]}`,
  );
  expect(
    rows.filter((row) => ["D1", "D3", "D5"].includes(String(row["row"]))),
  ).toMatchObject([
    { conditionId: ids[0], text: STATED[1], sectionId: "S1.2" },
    { conditionId: ids[2], text: LONG, sectionId: "S1.2" },
    { conditionId: ids[6], text: prefix, sectionId: "S1.3" },
  ]);

  // A later review sees the Git copy mentioned in the commit. It assigns two lines
  // to opposite sections, while the other cited requirement still matches.
  const next = mintUlid();
  const carried = await runReview({
    directory: where,
    session: "carried.sqlite",
    cycleId: next,
    base,
    head,
    range: result.manifest.range,
    message: "Greet the caller by name per plan.md",
    configure: async (input) => {
      await openOnBranch(input.records as unknown as Records, next, input, []);
      return input.config;
    },
    answer,
  });
  const held = await publishedRows(carried);
  expect(
    held.filter((row) => ["D1", "D3", "D5"].includes(String(row["row"]))),
  ).toMatchObject([
    { conditionId: ids[0], text: STATED[1], sectionId: null },
    { conditionId: ids[2], text: LONG, sectionId: "S1.2" },
    { conditionId: ids[6], text: prefix, sectionId: null },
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
    files?: readonly [string] | readonly [string, string],
  ) => {
    const cycleId = mintUlid();
    const fallback = answerer({
      frame: {
        goal: "Greet the local caller by name",
        stratum: "nothing",
        sourceIds: [],
        selected: files
          ? files.map((_, i) => i + 1)
          : [1, 3, 4, 5, swapped ? 6 : 7],
        outside: files ? [] : [swapped ? 2 : 6],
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
        const from = (file: string, section = "Done when") => ({
          path: `/private/${file}.md`,
          section,
          sectionId: null,
        });
        await openOnBranch(
          input.records as unknown as Records,
          cycleId,
          input,
          files
            ? {
                conditions: files.map((file, i) => ({
                  text: i === 0 ? required : guest,
                  source: "checklist",
                  sourceRef: from(file),
                })),
                outOfScope: [
                  {
                    text: "Changing the help page.",
                    sourceRef: from(files[1] ?? files[0], "Out of scope"),
                  },
                ],
              }
            : {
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
                outOfScope: [
                  { text: "Changing the help page.", sourceRef: null },
                ],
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
            (text.includes(`[plan.md · Acceptance for local] ${STATED[1]}`) ||
              text.includes("D1 from [local.md]"));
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
      `Requested beyond the limit: [plan.md · Acceptance for local] ${STATED[1]}`,
    );
    expect(task).toContain(
      `Outside this part: [plan.md · Acceptance for hosted] ${guest}`,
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
      `Outside this part: [plan.md · Acceptance for hosted] ${STATED[1]}`,
    );
    expect(task).toContain(
      `Requested D5: [plan.md · Acceptance for local] ${guest}`,
    );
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
  // With identical headings, selection and words, only the file assigns each outcome.
  const byFile = async (files: readonly [string, string]) => {
    const result = await review(STATED[1]!, first.manifest.range, false, files);
    expect(result.outcome.status).toBe("completed");
    const file = (name: string) =>
      `File ${name === "local" ? 2 : 1} · ${name}.md`;
    const a = file(files[0]);
    const b = file(files[1]);
    const sent = (name: string) =>
      result.sent
        .filter(({ agent }) => agent.startsWith(name))
        .map(({ messages }) => textOf(messages));
    const map = sent("map")[0]!;
    expect(map).toContain(
      "-export const caller = 'A';\\n+export const caller = '';",
    );
    expect(map).toContain("+  if (name === '') process.exit(2);");
    expect(map).toContain(`${a} · Done when`);
    expect(map).toContain(`${b} · Done when`);
    expect(map.indexOf(a)).toBeLessThan(map.indexOf(b));
    expect(sent("assess.")).toEqual([]);
    expect(sent("lane-review.")).toHaveLength(2);
    for (const task of sent("lane-review.")) {
      expect(task).toContain(`D1 [${a} · Done when] ${STATED[1]}`);
      expect(task).toContain(`D2 [${b} · Done when] ${guest}`);
    }
    expect(checks(result)).toHaveLength(2);
    for (const task of checks(result)) {
      expect(task).toContain(
        task.includes(rejected)
          ? `D1 from [${a} · Done when]`
          : `Requested D1: [${a} · Done when] ${STATED[1]}`,
      );
      expect(task).toContain(`Requested D2: [${b} · Done when] ${guest}`);
      expect(task).toContain(
        `Excluded: [${b} · Out of scope] Changing the help page.`,
      );
    }
    expect(
      textOf(result.sent.flatMap(({ messages }) => messages)),
    ).not.toContain("/private/");
    return keys(result);
  };
  const local = await byFile(["local", "hosted"]);
  const same = await review(STATED[1]!, first.manifest.range, false, [
    "local",
    "hosted",
  ]);
  expect(checks(same)).toEqual([]);
  expect(keys(same)).toEqual(local);
  for (const key of await byFile(["hosted", "local"]))
    expect(local).not.toContain(key);
  for (const file of ["hosted", "local"]) {
    const one = await review(STATED[1]!, first.manifest.range, false, [file]);
    expect(checks(one)).toHaveLength(2);
    for (const task of checks(one)) {
      expect(task).toContain(
        task.includes(rejected)
          ? `D1 from [${file}.md]`
          : `Requested D1: [${file}.md] ${STATED[1]}`,
      );
      expect(task).not.toContain("/private/");
    }
    expect(comments(one).some((body) => body.includes(rejected))).toBe(
      file === "hosted",
    );
    expect(comments(one).some((body) => body.includes(trailing))).toBe(true);
  }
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
        defect: {
          s: 1,
          side: "new",
          start: 2,
          end: 2,
          kind: "defect",
          effect: null,
          t: defect,
          cites: ["1n2"],
          fails: "Valid callers get no greeting.",
          row: null,
          evidenceAnchors: [],
        },
      }),
    });
    expect(result.outcome.status).toBe("completed");
    const check = result.sent.find(({ agent }) =>
      agent.startsWith("verify.claim."),
    );
    expect(textOf(check!.messages)).toContain(
      `${outside ? "Outside this part" : "Assignment unresolved"}: [plan.md] ${STATED[5]}`,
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
    const reason = outside ? "outside this part" : "could not select";
    expect(packet?.gaps.map((gap) => gap.payload.detail).join("\n")).toContain(
      reason,
    );
    const report = describePacket(packet!).join("\n");
    expect(report).toContain(reason);
    const lane = result.sent.find(({ agent }) =>
      agent.startsWith("lane-review."),
    );
    expect(textOf(lane!.messages)).toContain(
      "No conditions were selected for this reading.",
    );
    expect(report).toContain("A named caller receives a greeting.");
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

// A whole review must keep each file's checkpoint requirements through the stored readings.
// Neither a checker's keep nor its drop can settle a claim resting on unseen media.
// Reading back the checkpoint catches a separate route to solid coverage in the packet.
test.each(["keep", "drop"] as const)(
  "the published rows use their own requirements and preserve an inconclusive %s on unsupported media",
  async (decision) => {
    const cycleId = mintUlid();
    const conditions = STATED.slice(0, 5);
    const linked = conditions.map((_, i) => `D${i + 1}`);
    const recordsByRow: string[][] = [];
    let records: Records | undefined;
    const result = await runReview({
      directory: join(directory, `requirements-${decision}`),
      base,
      head,
      message: "Greet the caller by name",
      cycleId,
      configure: async (input) => {
        records = input.records as unknown as Records;
        const ids = await openOnBranch(records, cycleId, input, conditions);
        for (const [i, id] of ids.entries()) {
          const prove = (kind: Parameters<typeof recordProof>[3]) =>
            recordProof(
              records!,
              input,
              input.headOid,
              kind,
              id,
              "src/greet.ts",
            );
          recordsByRow.push([
            await prove(i === 3 ? "log" : "test-run"),
            await prove(i === 4 ? "screenshot" : "static-analysis"),
            // Two inspected kinds cannot stand in for a required screenshot.
            ...(i === 4 && decision === "drop" ? [await prove("log")] : []),
          ]);
        }
        return input.config;
      },
      answer: answerer({
        frame: {
          goal: "Greet the caller by name",
          ...planSource,
          selected: [1, 2, 3, 4, 5],
          outside: [],
        },
        linked,
        decision: (task) =>
          task.includes(`D1 [plan.md] ${conditions[0]}`)
            ? "conflict"
            : decision,
        assessment: () => ({
          classes: [
            {
              S: [1],
              c: "l",
              v: "e",
              F: [],
              R: [0, 1, 2, 3],
              person: null,
              gaps: null,
            },
          ],
          factors: [],
          requirements: [0, 1, 2, 4].map((i) => ({
            t:
              i === 0
                ? "These observations disagree about the greeting."
                : conditions[i]!,
            kinds: i === 1 ? ["telemetry"] : i === 4 ? ["screenshot"] : [],
            cites: [recordsByRow[i]![0]!],
            testedBy: [],
            testable: true,
            untested: "",
            proof: i === 2 ? [] : recordsByRow[i]!,
          })),
          impact: [],
        }),
        rows: () =>
          linked.map((row, i) => ({
            row,
            reading: "The changed function meets this condition.",
            status: "met",
            cites: recordsByRow[i]!,
          })),
      }),
    });
    expect(result.outcome.status).toBe("completed");
    const packet = await runIn(records!)(
      PublishedPackets.readStanding(cycleId, {
        repository: join(directory, `requirements-${decision}`, "repo"),
      }),
    );
    if (packet?.kind !== "packet.published@2")
      throw new Error("Missing published review");
    const rows = packet.conditions!.rows;
    keep(`requirements-${decision}.json`, rows);
    expect(rows.map((row) => row.units[0]?.proofState)).toEqual([
      "conflicting",
      "thin",
      "missing",
      "thin",
      "thin",
    ]);
    const unit = packet.batches[0]!.units[0]!;
    const screen = unit.checkpoints.at(-1)!;
    expect(screen.proof).toBe("thin");
    expect(screen.records.map((r) => r.eventId)).toEqual(recordsByRow[4]!);
    expect(
      unit.sections[0]!.assess!.easeOfValidation.requirements.at(-1),
    ).toMatchObject({
      coverage: "shallow",
      proofState: "thin",
      proofNote: screen.note,
    });
    expect(rows[4]!.units[0]!.proofNote).toBe(screen.note);
    if (unit.disposition?.kind !== "disposition.recorded@2")
      throw new Error("Missing agent decision");
    expect(unit.disposition.payload.proof).toEqual(
      expect.arrayContaining(recordsByRow[4]!),
    );
    expect(unit.disposition.payload.note).toContain(
      `${recordsByRow[4]!.length} linked proof records (shallow). Verify lacked the full contents of 1 record.`,
    );
    expect(rows.map((row) => row.units[0]?.status)).toEqual(
      Array(5).fill("no-evidence"),
    );
    expect(rows[1]!.units[0]?.proofNote).toContain("telemetry");
    expect(new Set(rows[2]?.proofIds)).toEqual(new Set(recordsByRow[2]));
    expect(rows[2]?.units[0]?.proofIds).toEqual([]);
    expect(rows[3]!.units[0]?.proofNote).toBe(
      "No current test run is recorded, and a test can check it.",
    );
    expect(rows[4]!.units[0]).toMatchObject({
      inspections: expect.arrayContaining([
        { proofId: recordsByRow[4]![0], status: "inspected" },
        { proofId: recordsByRow[4]![1], status: "unsupported" },
        ...(decision === "drop"
          ? [{ proofId: recordsByRow[4]![2], status: "inspected" }]
          : []),
      ]),
      rejections: [{ reason: "unconfirmed" }],
    });
    expect(rows[4]!.gaps).toMatchObject([{ reason: "unconfirmed" }]);
    const checks = result.sent.filter(({ agent }) =>
      agent.startsWith("verify.claim."),
    );
    expect(checks).toHaveLength(2);
    expect(JSON.stringify(checks)).not.toContain("screenshot ok at");
  },
  120_000,
);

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
      namedPlan: true,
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
      namedPlan: true,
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
  // The proof that named the retired line is set aside, and the run log says so.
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

// A fallback can hide a rejected assessment behind a verified row. Both a fixed list and
// a provisional list that Frame restores must yield a stored assessment of the active pair.
for (const fixed of [true, false])
  test(`Assess respects a ${fixed ? "fixed" : "provisional"} condition list`, async () => {
    const first = mintUlid();
    const second = mintUlid();
    const cycleId = mintUlid();
    const text = "Greeting prints the name";
    const where = join(directory, fixed ? "fixed" : "provisional");
    let records: Records | undefined;
    let active = "";
    let retired = "";
    let offered: string[] = [];
    const pair: string[] = [];
    const answer = answerer({
      frame: {
        goal: "Name the caller",
        ...(fixed ? planSource : { stratum: "nothing", sourceIds: [] }),
        ...(fixed
          ? { selected: [1], outside: [] }
          : { doneWhen: [{ text, candidateId: null, sectionId: null }] }),
      },
      linked: ["D1"],
      assessment: () => ({
        classes: [
          { S: [1], c: "l", v: "e", F: [], R: [0], person: null, gaps: null },
        ],
        factors: [],
        impact: [],
        requirements: [
          {
            t: text,
            kinds: ["test-run", "log"],
            cites: ["1n1"],
            testedBy: [],
            testable: true,
            untested: "",
            proof: offered,
          } satisfies AssessTestedAnswer["requirements"][number],
        ],
      }),
      rows: () => [
        {
          row: "D1",
          reading: "The greeting names the caller.",
          status: "met",
          cites: pair,
        },
      ],
    });
    const result = await runReview({
      directory: where,
      base,
      head,
      cycleId,
      message: "Greet the caller by name",
      configure: async (input) => {
        records = input.records as unknown as Records;
        const infer = async (id: string, wording: string) => {
          await openOnBranch(records!, id, input, []);
          const held = await runIn(records!)(
            Conditions.recordFirstReview({
              cycleId: id,
              actor,
              conditions: [
                { text: wording, source: "commit-text", sourceRef: null },
              ],
            }),
          );
          return held.conditions[0]!.conditionId;
        };
        active = await infer(first, text);
        const other = await infer(second, "Blank names are refused.");
        await openOnBranch(records, cycleId, input, fixed ? [text] : []);
        const prove = (
          kind: "test-run" | "log" | "telemetry",
          id: string,
          observation: string,
        ) =>
          recordProof(
            records!,
            input,
            input.headOid,
            kind,
            id,
            "src/greet.ts",
            undefined,
            observation,
          );
        pair.push(
          await prove("test-run", active, "PASS greeting for ada@example.org"),
          await prove("log", active, "Printed Hi ada@example.org"),
        );
        retired = await prove("telemetry", other, "Blank name refused.");
        return input.config;
      },
      answer: (agent, messages, hunks) => {
        if (agent.startsWith("assess.")) {
          offered = [...pair, retired].filter((id) =>
            textOf(messages).includes(id),
          );
        }
        return answer(agent, messages, hunks);
      },
    });
    expect(result.outcome.status).toBe("completed");
    expect(offered).toEqual(pair);
    expect(
      result.sent.filter(({ agent }) => agent.startsWith("assess.")),
    ).toHaveLength(1);
    const checked = result.sent.filter(({ agent }) =>
      agent.startsWith("verify.claim."),
    );
    expect(checked).toHaveLength(1);
    const task = linesOf(checked[0]!.messages).join("\n");
    const ids = pair.toSorted();
    const bodies = ids.map((id) =>
      id === pair[0]
        ? "test-run\nArtefact:\nPASS greeting for <email>\n"
        : "log\nArtefact:\nPrinted Hi <email>\n",
    );
    expect(task).toContain(bodies.join(""));
    expect(task).not.toContain("ada@example.org");
    expect(task).not.toContain("Blank name refused.");
    const checks = await result.lookup("harness.verify-claim");
    expect(checks).toHaveLength(1);
    const inspections = ids.map((proofId) => ({
      proofId,
      status: "inspected",
    }));
    expect(await result.read(checks[0]!.key, ClaimStored)).toMatchObject({
      inspections,
      observed: ids,
    });
    const packet = await runIn(records!)(
      PublishedPackets.readStanding(cycleId, {
        repository: join(where, "repo"),
      }),
    );
    if (packet?.kind !== "packet.published@2")
      throw new Error("Missing published review");
    const section = packet.batches[0]!.units[0]!.sections[0]!;
    expect(section.assess?.easeOfValidation.requirements).toMatchObject([
      { requirement: text, proof: pair, agree: true, proofState: "proven" },
    ]);
    expect(section.lane?.applied).toBe("human-suggested");
    expect(packet.conditions?.rows).toMatchObject([
      {
        conditionId: active,
        units: [
          { status: "met", proofState: "proven", proofIds: ids, inspections },
        ],
      },
    ]);
    expect(packet.conditions?.unmatched).toEqual([
      { proofId: retired, reason: "names-no-condition-in-force" },
    ]);
    expect(
      result.log.read().find(({ type }) => type === "conditions.set-aside")?.[
        "proofIds"
      ],
    ).toEqual([retired]);
  }, 120_000);

// A real branch can have the same head and wording. Check the stored checkpoint and what
// Verify actually saw, not just the available proof IDs in the packet.
test("Assess respects condition IDs and test exemptions, and Verify receives every cited observation", async () => {
  const cycleId = mintUlid();
  const where = join(directory, "checkpoints");
  const stated = [
    "The greeting names the caller.",
    "The greeting is short.",
    "It reads the name.",
    "It prints once.",
  ];
  const cited: string[][] = [];
  let records: Records | undefined;
  const answer = answerer({
    frame: {
      goal: "Name the caller",
      ...planSource,
      selected: [1, 2, 3, 4],
      outside: [],
    },
    linked: stated.map((_, i) => `D${i + 1}`),
    assessment: () => ({
      classes: [
        {
          S: [1],
          c: "l",
          v: "e",
          F: [],
          R: [0, 1, 2, 3],
          person: null,
          gaps: null,
        },
      ],
      factors: [],
      impact: [],
      requirements: stated.map((t, i) => ({
        t,
        kinds: ["log"],
        cites: ["1n1"],
        testedBy: [],
        testable: i !== 3,
        untested: i === 3 ? " " : "",
        proof: cited[i]!.slice(0, 2),
      })),
    }),
    rows: () =>
      cited.map((cites, i) => ({
        row: `D${i + 1}`,
        reading: "The function meets this condition.",
        status: "met",
        cites,
      })),
  });
  const result = await runReview({
    directory: where,
    base,
    head,
    cycleId,
    message: "Name the caller",
    configure: async (input) => {
      records = input.records as unknown as Records;
      const [other] = await openOnBranch(
        records,
        mintUlid(),
        input,
        [stated[0]!],
        "feature/other",
      );
      const ids = await openOnBranch(records, cycleId, input, stated);
      expect(ids[0]).not.toBe(other);
      const prove = async (
        kind: "test-run" | "log" | "telemetry",
        index: number,
        scopeItem?: string,
      ) =>
        (
          await runIn(records!)(
            Proofs.record({
              repository: input.repository,
              mask: (s) => s,
              actorId: actor,
              sessionId: "conditions-fixture",
              input: {
                kind,
                range: `${input.baseOid}..${input.headOid}`,
                claim: "Greeting observed.",
                requirement: stated[index]!,
                ...(scopeItem === undefined ? {} : { scopeItem }),
                text:
                  kind === "telemetry"
                    ? "Observed greeting without a name."
                    : "Hi Ada.",
                ownedPaths: ["src/greet.ts"],
              },
            }),
          )
        ).id;
      // Another branch's ID, then a different live ID with this row's words.
      cited.push([
        await prove("test-run", 0, other),
        await prove("log", 0, other),
      ]);
      cited.push([
        await prove("test-run", 1, ids[2]),
        await prove("log", 1, ids[2]),
      ]);
      cited.push([...cited[1]!, await prove("telemetry", 2, ids[2])]);
      // Unnamed proof matches by exact wording. A blank explanation never excuses the test.
      cited.push([await prove("log", 3), await prove("telemetry", 3)]);
      return input.config;
    },
    answer: (agent, messages, hunks) => {
      if (
        agent.startsWith("verify.claim.") &&
        textOf(messages).includes("Observed greeting without a name.")
      )
        return toolTurn([
          {
            name: "submit_verify",
            id: mintUlid(),
            args: {
              results: resultsOf(messages, "drop"),
            },
          },
        ]);
      return answer(agent, messages, hunks);
    },
  });
  expect(result.outcome.status).toBe("completed");
  const packet = await runIn(records!)(
    PublishedPackets.readStanding(cycleId, { repository: join(where, "repo") }),
  );
  if (packet?.kind !== "packet.published@2")
    throw new Error("Missing published review");
  const unit = packet.batches[0]!.units[0]!;
  const rows = packet.conditions!.rows;
  const checks = result.sent.filter(({ agent }) =>
    agent.startsWith("verify.claim."),
  );
  keep("eligible-checkpoints.json", {
    cited,
    rows,
    checks,
    checkpoints: unit.checkpoints,
  });
  expect(unit.checkpoints.map((c) => c.proof)).toEqual([
    "missing",
    "missing",
    "thin",
    "thin",
  ]);
  expect(
    packet.conditions!.unmatched?.map((record) => record.proofId).sort(),
  ).toEqual([...cited[0]!].sort());
  expect(checks).toHaveLength(1);
  expect(textOf(checks[0]!.messages)).toContain(
    "Observed greeting without a name.",
  );
  expect(rows[2]?.units[0]).toMatchObject({
    status: "no-evidence",
    proofIds: [...cited[2]!].sort(),
    rejections: [{ reason: "refuted", proofIds: [...cited[2]!].sort() }],
  });
  expect(
    rows[2]!.units[0]!.inspections?.map((item) => item.proofId).sort(),
  ).toEqual([...cited[2]!].sort());
  expect(rows[3]?.units[0]).toMatchObject({
    proofState: "thin",
    proofNote: unit.checkpoints[3]?.note,
  });
}, 120_000);

const greetingRow = (row: string, cites?: string[]) =>
  cites
    ? { row, reading: "The message names the caller.", status: "met", cites }
    : { row, reading: "", status: "no-evidence", cites: [] };

/** Two records per condition. A script can cite them in recording order or leave one unnamed. */
const exactConditions = async (
  name: string,
  stated: string[],
  options: {
    requirements?: string[];
    backed?: string[];
    linked?: string[];
    untested?: string[];
    unnamed?: Record<number, string>;
    citations?: number[][];
    observations?: [string, string, string?];
    decision?: Parameters<typeof answerer>[0]["decision"];
    noEvidence?: boolean;
    declaredTest?: boolean;
    withoutResult?: string | undefined;
    telemetryAt?: number;
    third?: "required" | "optional" | "unsupported";
    olderProofs?: number;
    pruneLog?: boolean;
  } = {},
) => {
  const {
    requirements = stated,
    backed = [],
    linked = ["D1", "D2", "D3"],
    untested,
  } = options;
  const kinds = untested
    ? (["log", "telemetry"] as const)
    : (["test-run", "log"] as const);
  const cycleId = mintUlid();
  const where = join(directory, name);
  // A declared test exercises low/easy routing without a missing-caller gap.
  const path = options.declaredTest ? "tests/greet.test.ts" : "src/greet.ts";
  const cited: string[][] = [];
  let records: Records | undefined;
  const result = await runReview({
    directory: where,
    base: options.declaredTest
      ? {
          [path]: base["src/greet.ts"],
          "package.json": JSON.stringify({ scripts: { test: "bun test" } }),
          "bun.lock": '{ "lockfileVersion": 1 }\n',
        }
      : base,
    head: { [path]: head["src/greet.ts"] },
    cycleId,
    message: "Greet the caller by name",
    configure: async (input) => {
      records = input.records as unknown as Records;
      if (options.olderProofs) {
        const run = runIn(records);
        const proof = await run(
          testProof(mintUlid(), "older", {
            baseRef: "refs/heads/main",
            baseOid: input.baseOid,
            headOid: input.headOid,
          }),
        );
        const requirement = { text: "Retired", scopeItem: "retired" };
        const payload = { ...proof.payload, requirement };
        const older = Array.from({ length: options.olderProofs }, () => {
          const id = mintUlid();
          return { ...proof, id, idempotencyKey: `proof:${id}`, payload };
        });
        await run(Log.append(older));
      }
      for (const id of await openOnBranch(records, cycleId, input, stated)) {
        const prove = (index: 0 | 1) =>
          recordProof(
            records!,
            input,
            input.headOid,
            options.third === "unsupported" && cited.length === 1 && index === 0
              ? "screenshot"
              : options.telemetryAt === cited.length * 2 + index
                ? "telemetry"
                : kinds[index],
            id,
            path,
            options.unnamed?.[cited.length * 2 + index],
            options.third && cited.length === 1 && index === 0
              ? (options.observations?.[2] ?? "Tracing enabled")
              : options.observations?.[index],
          );
        if (options.pruneLog) {
          const log = await prove(1);
          await runIn(records)(expire);
          cited.push([await prove(0), log]);
        } else cited.push([await prove(0), await prove(1)]);
      }
      return input.config;
    },
    answer: answerer({
      frame: {
        goal: "Name the caller",
        ...planSource,
        selected: stated.slice(0, 5).map((_, i) => i + 1),
        outside: [],
      },
      linked,
      decision: options.decision ?? "keep",
      withoutResult: options.withoutResult,
      assessment: () => ({
        classes: [
          {
            S: [1],
            c: "l",
            v: "e",
            F: [],
            R: requirements.map((_, i) => i),
            person: null,
            gaps: null,
          },
        ],
        factors: [],
        impact: [],
        requirements: requirements.map((t, i) => ({
          t,
          kinds:
            options.third === "required" ? [...kinds, "telemetry"] : [...kinds],
          cites: ["1n1"],
          testedBy: [],
          testable: untested === undefined,
          untested: untested?.[i] ?? "",
          proof:
            options.citations?.[i]?.map((n) => cited.flat()[n]!) ??
            (backed.includes(t) ? cited[stated.indexOf(t)]! : []),
        })),
      }),
      rows: () =>
        linked.map((row, i) =>
          greetingRow(
            row,
            options.noEvidence
              ? undefined
              : options.third
                ? [...cited[i]!, cited[1]![0]!]
                : cited[i]!,
          ),
        ),
    }),
  });
  expect(result.outcome.status).toBe("completed");
  const packet = await runIn(records!)(
    PublishedPackets.readStanding(cycleId, { repository: join(where, "repo") }),
  );
  if (packet?.kind !== "packet.published@2")
    throw new Error("Missing published review");
  const unit = packet.batches[0]!.units[0]!;
  const rows = packet.conditions!.rows;
  const checks = result.sent.filter(({ agent }) =>
    agent.startsWith("verify.claim."),
  ).length;
  const gapDetails = packet.batches[0]!.gaps.map((gap) => gap.payload.detail);
  keep(`${name}.json`, {
    checks,
    cited,
    rows,
    unit,
    gapDetails,
    digest: packet.batches[0]!.digest,
    judged: judgedRows(result),
  });
  return {
    checks,
    rows,
    unit,
    packet,
    gapDetails,
    cited,
    result,
    records: records!,
    digest: packet.batches[0]!.digest,
  };
};

// Without a met proposal there is no inspection to rediscover that the listed log was pruned.
test.each([Proofs.LIST_MAX, Proofs.LIST_MAX + 1])(
  "a pruned log stays unavailable among %i matching records without Verify",
  async (count) => {
    const stated = [STATED[0]!];
    const review = await exactConditions(`pruned-log-${count}`, stated, {
      linked: ["D1"],
      backed: stated,
      olderProofs: count - 2,
      pruneLog: true,
      noEvidence: true,
    });
    const { rows, unit, cited, checks, digest, result } = review;
    expect(checks).toBe(0);
    expect(
      result.publicationHistory.some(
        ({ event }) =>
          event.kind === "gap.disclosed@1" &&
          event.payload.kind === "proof-listing-truncated",
      ),
    ).toBe(count > Proofs.LIST_MAX);
    expect(unit.checkpoints).toMatchObject([{ proof: "thin" }]);
    const [assessed] = unit.sections[0]!.assess!.easeOfValidation.requirements;
    expect(assessed).toMatchObject({
      coverage: "shallow",
      proof: cited[0],
      unavailableProof: [cited[0]![1]],
    });
    expect(rows[0]!.units[0]).toMatchObject({
      status: "no-evidence",
      proofState: "thin",
      proofIds: cited[0]!.toSorted(),
    });
    expect(digest?.verification).toContain("1 thin.");
  },
  120_000,
);

// Both checks share a stage, but the first answer schema frozen for an agent
// kind must never prevent the other claim from reaching Verify in this run.
test("one Lane review verifies a source defect and a met condition together", async () => {
  const cycleId = mintUlid();
  const proof: string[] = [];
  const result = await runReview({
    directory: join(directory, "mixed-checks"),
    base,
    head,
    cycleId,
    message:
      "Greet the caller by name and return an empty greeting for an empty name.",
    configure: async (input) => {
      const records = input.records as unknown as Records;
      const [id] = await openOnBranch(records, cycleId, input, [
        STATED[0]!,
        "An empty name returns an empty greeting.",
      ]);
      for (const kind of ["test-run", "log"] as const)
        proof.push(
          await recordProof(
            records,
            input,
            input.headOid,
            kind,
            id!,
            "src/greet.ts",
          ),
        );
      return input.config;
    },
    answer: answerer({
      frame: {
        goal: "Name the caller",
        ...planSource,
        selected: [1, 2],
        outside: [],
      },
      linked: ["D1", "D2"],
      assessment: () => ({
        classes: [
          { S: [1], c: "l", v: "e", F: [], R: [0], person: null, gaps: null },
        ],
        factors: [],
        impact: [],
        requirements: [
          {
            t: STATED[0]!,
            kinds: ["test-run", "log"],
            cites: ["1n3"],
            testedBy: [],
            testable: true,
            untested: "",
            proof,
          },
        ],
      }),
      rows: () => [
        {
          row: "D1",
          status: "met",
          reading: "The greeting uses the name.",
          cites: proof,
        },
        {
          row: "D2",
          status: "not-met",
          reading: "An empty name exits.",
          cites: ["1n2"],
        },
      ],
      defect: {
        s: 1,
        side: "new",
        start: 2,
        end: 2,
        kind: "defect",
        effect: null,
        t: "An empty name exits the caller instead of returning a greeting.",
        fails: "An empty name calls process.exit(2).",
        row: "D2",
        cites: ["1n2"],
        evidenceAnchors: [],
      },
    }),
  });
  const calls = result.sent.filter(({ agent }) =>
    agent.startsWith("verify.claim."),
  );
  const stages = result.publicationHistory.flatMap(({ event }) =>
    event.kind === "stage.completed@1" &&
    event.payload.agent.startsWith("verify.claim.")
      ? [{ stage: event.payload.stage, key: event.refs?.[0]?.ref }]
      : [],
  );
  const held = await result.lookup("harness.verify-claim");
  const rows = await publishedRows(result);
  const findings = result.publicationHistory.flatMap(({ event }) =>
    event.kind === "comment.recorded@3" ? [event.payload] : [],
  );
  const dispositions = result.publicationHistory.flatMap(({ event }) =>
    event.kind === "disposition.recorded@2" ? [event.payload] : [],
  );
  keep("mixed-checks.json", {
    calls,
    stages,
    held,
    rows,
    findings,
    dispositions,
  });
  expect(result.outcome.status).toBe("completed");
  expect(calls).toHaveLength(2);
  expect(stages.map(({ stage }) => stage)).toEqual(["verify", "verify"]);
  expect(new Set(stages.map(({ key }) => key))).toEqual(
    new Set(held.map(({ key }) => "computation:" + key)),
  );
  expect(held).toHaveLength(2);
  expect(findings).toMatchObject([
    {
      finding: { kind: "defect" },
      anchor: { path: "src/greet.ts", startLine: 2 },
    },
  ]);
  expect(dispositions).toMatchObject([{ verdict: "request-changes" }]);
  expect(rows).toMatchObject([
    { row: "D1", status: "met", proofState: "proven", proofIds: proof },
    { row: "D2", status: "not-met" },
  ]);
}, 120_000);

// The same listing can mean agreement, disagreement or an unknown outcome. One supported
// observed result remains insufficient whether it supports or refutes the condition.
test.each([
  ["agree", "keep", "Printed Hi Ada", true, "proven"],
  ["disagree", "conflict", "Printed Hi Bob", false, "conflicting"],
  ["inconclusive", "drop", "Printed Hi", null, "thin"],
  ["input-only", "keep", null, null, "thin"],
  ["input-only drop", "drop", null, null, "thin"],
  ["unsupported conflict", "conflict", null, null, "thin"],
  ["no proposal", "keep", "Printed Hi Ada", null, "thin"],
] as const)(
  "the published agreement comes from the inspected observations (%s)",
  async (name, decision, result, agree, state) => {
    const stated = ["The greeting names the caller."];
    const log = result ?? "Run greet with Ada";
    const inspected = name !== "no proposal";
    const {
      checks,
      unit,
      rows,
      cited,
      gapDetails,
      result: run,
    } = await exactConditions(`agreement-${name}`, stated, {
      declaredTest: true,
      backed: stated,
      linked: ["D1"],
      observations: ["PASS greeting names the caller", log],
      decision,
      noEvidence: !inspected,
      withoutResult: result === null ? log : undefined,
    });
    expect(checks).toBe(inspected ? 1 : 0);
    for (const request of run.sent.filter((s) =>
      s.agent.startsWith("verify.claim."),
    )) {
      expect(textOf(request.messages)).toContain(
        "PASS greeting names the caller",
      );
      expect(textOf(request.messages)).toContain(log);
    }
    expect(
      unit.sections[0]!.assess!.easeOfValidation.requirements,
    ).toMatchObject([
      {
        ...(agree === null ? unverifiedHere : { agree }),
        coverage: agree ? "solid" : "shallow",
        proofState: state,
      },
    ]);
    expect(unit.sections[0]!.lane).toMatchObject({
      judged: agree ? "static-automation" : "agentic",
      applied: agree ? "static-automation" : "agentic",
    });
    expect(unit.checkpoints).toMatchObject([{ proof: state }]);
    expect(rows[0]!.units).toMatchObject([
      { proofState: state, status: agree ? "met" : "no-evidence" },
    ]);
    if (agree === null)
      expect(unit.checkpoints[0]!.note).toContain("unverified");
    if (result === null)
      expect(gapDetails).toContain(
        `The check could not confirm the condition "${stated[0]}", so it reads no evidence.`,
      );
    if (inspected && !agree)
      expect(rows[0]!.units).toMatchObject([
        {
          inspections: [{ status: "inspected" }, { status: "inspected" }],
          rejections: [
            {
              reason: result === null ? "unconfirmed" : "refuted",
              proofIds: [...cited[0]!].sort(),
            },
          ],
          proofNote: unit.checkpoints[0]!.note,
        },
      ]);
  },
  120_000,
);

// An unoffered current record could disagree. Without an assessment naming the
// set, even two good results cannot speak for a third candidate left out of Verify.
test("a condition with no matching requirement cannot credit an unoffered record", async () => {
  const text = "The greeting names Ada.";
  const { rows, cited, checks, gapDetails, packet } = await exactConditions(
    "unoffered-telemetry",
    [text, "A separate condition."],
    {
      requirements: [],
      linked: ["D1"],
      unnamed: { 2: text },
      telemetryAt: 2,
    },
  );
  expect(checks).toBe(1);
  expect(rows[0]!.gaps).toMatchObject([{ reason: "unconfirmed" }]);
  const detail = `The check could not confirm the condition "${text}", so it reads no evidence. Some linked records have no inspection result.`;
  expect(gapDetails).toContain(detail);
  // Grouping the events under the condition must keep the actual reason visible once.
  const lines = describePacket(packet);
  const at = lines.findIndex((line) =>
    line.startsWith(
      "    The claim check did not confirm the claim. Affected units:",
    ),
  );
  expect(at).toBeGreaterThan(-1);
  expect(lines[at + 1]).toBe("          " + detail);
  expect(lines.join("\n").split(detail)).toHaveLength(2);
  expect(rows[0]!.units[0]).toMatchObject({
    status: "no-evidence",
    proofState: "thin",
    proofIds: [...cited[0]!, cited[1]![0]!].sort(),
    inspections: cited[0]!.map((proofId) => ({ proofId, status: "inspected" })),
    rejections: [{ reason: "unconfirmed", proofIds: [...cited[0]!].sort() }],
  });
}, 120_000);

// A refuted condition does not refute an attachment that Verify could not read.
test("only the two observed failures are attributed to a refuted claim", async () => {
  const text = "The greeting names Ada.";
  const { rows, cited, checks } = await exactConditions(
    "refuted-unsupported",
    [text, "A separate condition."],
    {
      requirements: [],
      linked: ["D1"],
      unnamed: { 2: text },
      third: "unsupported",
      observations: [
        "FAIL greet(Ada) returned Hi Bob",
        "greet(Ada) returned Hi Bob",
      ],
      decision: "drop",
    },
  );
  expect(checks).toBe(1);
  const pair = [...cited[0]!].sort();
  const screenshot = cited[1]![0]!;
  expect(rows[0]!.units[0]).toMatchObject({
    status: "no-evidence",
    proofState: "thin",
    proofIds: [...pair, screenshot].sort(),
    inspections: [
      ...cited[0]!.map((proofId) => ({ proofId, status: "inspected" })),
      { proofId: screenshot, status: "unsupported" },
    ],
    rejections: [{ reason: "refuted", proofIds: pair }],
  });
}, 120_000);

// Cutting the same third record cannot establish a required kind or erase two
// complete results when no requirement depends on that record.
test.each(["required", "optional"] as const)(
  "a truncated %s attachment stays linked without supplying an outcome",
  async (third) => {
    const text = "The greeting names Ada.";
    const required = third === "required";
    const { rows, unit, cited, checks, gapDetails } = await exactConditions(
      `truncated-${third}`,
      [text, "A separate condition."],
      {
        requirements: required ? [text] : [],
        linked: ["D1"],
        citations: [[0, 1, 2]],
        unnamed: { 2: text },
        telemetryAt: 2,
        third,
        observations: [
          "PASS greet(Ada) returned Hi Ada",
          "greet(Ada) returned Hi Ada",
          "greet(Ada) returned Hi Ada".padEnd(VERIFY_INPUT_CHARS, "."),
        ],
      },
    );
    expect(checks).toBe(1);
    const trace = cited[1]![0]!;
    const proofIds = [...cited[0]!, trace].sort();
    const row = rows[0]!.units[0]!;
    expect(row).toMatchObject({
      status: required ? "no-evidence" : "met",
      proofState: required ? "thin" : "proven",
      proofIds,
      inspections: [
        ...cited[0]!.map((proofId) => ({ proofId, status: "inspected" })),
        { proofId: trace, status: "truncated" },
      ],
      rejections: required ? [{ reason: "unconfirmed", proofIds }] : [],
    });
    if (required) {
      expect(gapDetails).toContain(
        `The check could not confirm the condition "${text}", so it reads no evidence.`,
      );
      expect(unit.checkpoints).toMatchObject([
        { proof: "thin", note: row.proofNote },
      ]);
      expect(
        unit.sections[0]!.assess!.easeOfValidation.requirements,
      ).toMatchObject([
        { ...unverifiedHere, coverage: "shallow", unavailableProof: [trace] },
      ]);
    } else {
      expect(row.proofNote).toContain("a test run and logs");
      expect(row.proofNote).not.toContain("telemetry");
    }
  },
  120_000,
);

// The claim covers all three observations. Its contradiction must not disappear
// or be assigned to an assessment that names only the two supporting records.
test.each(["narrow", "inferred", "full"] as const)(
  "a third observation refutes the condition independently of the %s assessment",
  async (scope) => {
    const text = "The greeting names Ada.";
    const full = scope === "full";
    const { rows, unit, cited, checks } = await exactConditions(
      `extra-conflict-${scope}`,
      [text, "A separate condition."],
      {
        requirements: [
          scope === "inferred" ? "The given name appears in the output." : text,
        ],
        linked: ["D1"],
        citations: [full ? [0, 1, 2] : [0, 1]],
        unnamed: { 2: text },
        telemetryAt: 2,
        third: "optional",
        observations: [
          "PASS greet(Ada) returned Hi Ada",
          "greet(Ada) returned Hi Ada",
          "greet(Ada) returned Hi Bob",
        ],
        decision: "third-refutes",
      },
    );
    expect(checks).toBe(1);
    const all = [...cited[0]!, cited[1]![0]!].sort();
    const row = rows[0]!.units[0]!;
    expect(row).toMatchObject({
      status: "no-evidence",
      proofState: "conflicting",
      proofIds: all,
      inspections: all.map((proofId) => ({ proofId, status: "inspected" })),
      rejections: [{ reason: "refuted", proofIds: all }],
    });
    expect(row.proofNote).toContain("telemetry");
    const state = full ? "conflicting" : "thin";
    expect(unit.checkpoints).toMatchObject([{ proof: state }]);
    expect(
      unit.sections[0]!.assess!.easeOfValidation.requirements,
    ).toMatchObject([
      {
        ...(full ? { agree: false } : unverifiedHere),
        proof: full ? all : cited[0],
        proofState: state,
      },
    ]);
  },
  120_000,
);

// A pair of outcomes can contradict each other even when the remaining record has
// no outcome. Keep every link and inspection without blaming that record for the conflict.
test.each(["required", "optional"] as const)(
  "a conflicting pair keeps its attribution with a third %s record",
  async (third) => {
    const text = "The greeting names Ada.";
    const { rows, unit, cited } = await exactConditions(
      `conflict-${third}`,
      [text, "A separate condition."],
      {
        requirements: [text],
        linked: ["D1"],
        citations: [[0, 1, 2]],
        unnamed: { 2: text },
        telemetryAt: 2,
        third,
        observations: [
          "PASS greet(Ada) returned Hi Ada",
          "greet(Ada) returned Hi Bob",
        ],
        decision: "conflict",
        withoutResult: "Tracing enabled",
      },
    );
    const pair = [...cited[0]!].sort();
    const all = [...pair, cited[1]![0]!].sort();
    const row = rows[0]!.units[0]!;
    expect(row).toMatchObject({
      status: "no-evidence",
      proofState: "conflicting",
      proofIds: all,
      rejections: [{ reason: "refuted", proofIds: pair }],
    });
    expect(
      row.inspections?.map((inspection) => inspection.proofId).sort(),
    ).toEqual(all);
    expect(unit.checkpoints).toMatchObject([
      { proof: "conflicting", note: row.proofNote },
    ]);
    expect(row.proofNote).toContain("a test run and logs");
    expect(row.proofNote).not.toContain("telemetry");
    expect(
      unit.checkpoints[0]!.records.map((record) => record.eventId).sort(),
    ).toEqual(all);
    expect(
      unit.sections[0]!.assess!.easeOfValidation.requirements,
    ).toMatchObject([
      {
        agree: false,
        proofState: "conflicting",
        proof: all,
        disagreement: pair,
      },
    ]);
  },
  120_000,
);

// Removing another condition’s record leaves only the exact pair to check. A direct
// disagreement can refute that row, but a check of one part cannot settle a larger set.
test.each(["keep", "drop"] as const)(
  "a reduced proof set needs its own check (%s)",
  async (decision) => {
    const stated = STATED.filter((text) => text !== LONG).slice(0, 5);
    const { rows, unit, cited, checks } = await exactConditions(
      `filtered-${decision}`,
      stated,
      {
        linked: ["D1", "D2", "D3", "D4"],
        requirements: [
          stated[0]!,
          stated[1]!,
          "Both formatting rules hold.",
          stated[3]!,
        ],
        citations: [
          [0, 1, 2],
          [2, 3],
          [4, 5, 6, 7],
          [6, 7, 8, 2],
        ],
        // The last condition's third matching observation is absent from Lane's citations.
        unnamed: { 8: stated[3]! },
        telemetryAt: 8,
        decision: (task) =>
          task.includes(`D2 [plan.md] ${stated[1]}`) ? "conflict" : decision,
      },
    );
    const kept = decision === "keep";
    expect(checks).toBe(4);
    expect(
      unit.sections[0]!.assess!.easeOfValidation.requirements,
    ).toMatchObject([
      {
        ...(kept ? { agree: true } : unverifiedHere),
        proof: cited[0],
      },
      { agree: false, proof: cited[1] },
      { ...unverifiedHere, proof: [...cited[2]!, ...cited[3]!] },
      {
        ...unverifiedHere,
        proof: [...cited[3]!, cited[4]![0]],
      },
    ]);
    expect(unit.checkpoints.map((c) => c.proof)).toEqual([
      kept ? "proven" : "thin",
      "conflicting",
      "thin",
      "thin",
    ]);
    for (const i of [0, 2]) {
      expect(rows[i]!.units[0]).toMatchObject({
        status: kept ? "met" : "no-evidence",
        proofState: kept ? "proven" : "thin",
        rejections: kept ? [] : [{ reason: "refuted" }],
      });
    }
    expect(rows[1]!.units[0]).toMatchObject({
      status: "no-evidence",
      proofState: "conflicting",
    });
    expect(rows[3]!.units[0]).toMatchObject({
      status: "no-evidence",
      proofState: "thin",
      proofIds: [...cited[3]!, cited[4]![0]!].sort(),
      inspections: cited[3]!.map((proofId) => ({
        proofId,
        status: "inspected",
      })),
    });
  },
  120_000,
);

// The same observations pass through Assess, the digest and Records readback. A combined
// requirement must not borrow a missing kind from another condition or an unrelated record.
test("a compound checkpoint needs converging proof for every condition it cites", async () => {
  const first = "The greeting starts with Hi.";
  const second = "The greeting includes the caller’s name.";
  // Each pair is a test and a log. The first two mix named and exact-wording records.
  const citations = [
    [1, 2],
    [0, 1, 2],
    [0, 1, 2, 3],
    [0, 5],
  ];
  const { unit, rows, cited, digest } = await exactConditions(
    "compound-proof",
    [first, second, "The greeting fits on one line."],
    {
      linked: ["D1", "D2"],
      requirements: [
        "Prefix and name",
        "One full pair",
        "Both full pairs",
        "Prefix and unrelated log",
      ],
      unnamed: { 1: first, 2: second, 5: "Other behaviour." },
      citations,
    },
  );
  // Even the complete pairs were never inspected together for this inferred assertion.
  const expected: Array<"thin"> = ["thin", "thin", "thin", "thin"];
  const stored = unit.sections[0]!.assess!.easeOfValidation.requirements;
  expect(stored.map((r) => r.proofState)).toEqual(expected);
  expect(stored.map((r) => r.coverage)).toEqual([
    "shallow",
    "shallow",
    "shallow",
    "shallow",
  ]);
  expect(unit.checkpoints.map((c) => c.proof)).toEqual(expected);
  expect(unit.checkpoints.map((c) => c.note.includes("unverified"))).toEqual([
    false,
    false,
    true,
    false,
  ]);
  expect(
    unit.checkpoints.map((c) => c.records.map((r) => r.eventId).sort()),
  ).toEqual(
    citations.map((positions) => positions.map((n) => cited.flat()[n]!).sort()),
  );
  expect(digest?.verification).toBe(
    "4 checkpoints across this batch's units: 4 thin.",
  );
  expect(rows.slice(0, 2).map((row) => row.units[0]?.proofState)).toEqual([
    "thin",
    "thin",
  ]);
}, 120_000);

// The limit must neither turn whitespace into an exemption nor hide a real explanation.
test("a test exemption needs an explanation before and after the text limit", async () => {
  const reason = "Requires manual observation.";
  const blanks = [" ".repeat(80), " ".repeat(81), "\u00a0\t".repeat(41)];
  const untested = [...blanks, reason, " ".repeat(81) + reason];
  const stated = untested.map((_, i) => `Greeting ${i + 1} names the caller.`);
  const { rows, unit, checks } = await exactConditions(
    "test-exemptions",
    stated,
    {
      linked: ["D1", "D2", "D3", "D4", "D5"],
      backed: stated,
      untested,
    },
  );
  expect(unit.checkpoints).toHaveLength(stated.length);
  for (const [i, checkpoint] of unit.checkpoints.entries()) {
    const exempt = i >= blanks.length;
    expect(checkpoint.proof).toBe(exempt ? "proven" : "thin");
    expect(rows[i]!.units[0]).toMatchObject({
      status: exempt ? "met" : "no-evidence",
      proofState: checkpoint.proof,
      proofNote: checkpoint.note,
    });
    if (exempt) expect(checkpoint.note).toContain(reason);
  }
  expect(checks).toBe(2);
}, 120_000);

// A condition's exact spelling can be the behaviour under test. Folding it into a different
// row would let Lane's listed candidates stand in for proof that Assess explicitly left empty.
test("case and spaces in stated requirements keep each row's own missing proof", async () => {
  const stated = [
    'Calling greet("Ada") prints "Hi Ada".',
    'Calling greet("ADA") prints "Hi ADA".',
    'Calling greet("Ada") prints "Hi  Ada".',
  ];
  const { rows, unit, cited, result, records } = await exactConditions(
    "exact-conditions",
    stated,
  );
  expect(unit.checkpoints.map((c) => [c.requirement, c.proof])).toEqual(
    stated.map((text) => [text, "missing"]),
  );
  expect(new Set(rows.map((r) => r.conditionId)).size).toBe(stated.length);
  for (const [i, row] of rows.entries()) {
    expect(row.proofIds.toSorted()).toEqual(cited[i]!.toSorted());
    expect(row.units[0]).toMatchObject({
      status: "no-evidence",
      proofState: "missing",
    });
  }
  expect(
    result.sent.some(({ agent }) => agent.startsWith("verify.claim.")),
  ).toBe(false);
  expect(await attachedEvents(records)).toEqual([]);
}, 120_000);

// Four requirements shorten to the third condition’s literal wording. Clipping cannot erase
// their checks or give the third a new one. The last has a checkpoint but lies beyond Frame.
test("clipped requirements keep their original conditions and never match by the displayed prefix", async () => {
  const prefix =
    "The greeting must give the caller by name and leave the text of the name as originally";
  const first = `${prefix} provided by the caller.`;
  const second = `${prefix} entered twice.`;
  const short = `${prefix}…`;
  const other = `${prefix} recorded in the archive.`;
  const last = `${prefix} specified by the caller.`;
  const { rows, unit, result, records, digest, cited } = await exactConditions(
    "clipped-conditions",
    [first, second, short, "Greet once.", "End on a newline.", last],
    { requirements: [first, second, other, last], backed: [last] },
  );
  expect(unit.checkpoints.map((c) => [c.requirement, c.proof])).toEqual([
    [short, "missing"],
    [short, "missing"],
    [short, "missing"],
    [short, "thin"],
  ]);
  expect(unit.checkpoints[3]!.records.map((r) => r.eventId).sort()).toEqual(
    cited[5]!.toSorted(),
  );
  expect(rows[5]).toMatchObject({
    text: last,
    units: [],
    gaps: [{ reason: "past-the-limit", unitIds: [] }],
  });
  expect(digest?.verification).toBe(
    "4 checkpoints across this batch's units: 1 thin and 3 without proof.",
  );
  expect(
    unit.checkpoints.map((c) => "section" in c && c.clippedConditionId),
  ).toEqual([
    rows[0]!.conditionId,
    rows[1]!.conditionId,
    null,
    rows[5]!.conditionId,
  ]);
  expect(unit.content.guided?.implied).toMatchObject([
    { clippedConditionId: rows[0]!.conditionId },
    { clippedConditionId: rows[1]!.conditionId },
    { clippedConditionId: null },
    { clippedConditionId: rows[5]!.conditionId },
  ]);
  expect(JSON.stringify(unit)).not.toContain("wordingDigest");
  expect(
    rows
      .slice(0, 3)
      .map((r) => [r.text, r.units[0]?.proofState, r.units[0]?.status]),
  ).toEqual([
    [first, "missing", "no-evidence"],
    [second, "missing", "no-evidence"],
    [short, "proven", "met"],
  ]);
  expect(
    (await attachedEvents(records)).flatMap((e) => e.payload.conditions),
  ).toEqual([rows[2]!.conditionId]);
  const sent = result.sent.filter(({ agent }) =>
    agent.startsWith("verify.claim."),
  );
  expect(sent).toHaveLength(1);
  const offered = JSON.stringify(result.sent);
  expect(offered).not.toContain("recorded in the archive.");
  expect(offered).not.toContain("clippedConditionId");
  for (const text of [first, second, other, last])
    expect(offered).not.toContain(sha256Hex(text));
}, 120_000);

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
// Class membership alone cannot make one file responsible for the other file's observations.
const sharedClass = async (
  match: "exact" | "inferred",
  binding: "shared" | "line",
) => {
  const shared = binding === "shared";
  const exact = match === "exact";
  const condition = "Both messages name the caller.";
  const cycleId = mintUlid();
  const name = `shared-checkpoints-${match}-${binding}`;
  const where = join(directory, name);
  const byFile: string[][] = [];
  let records: Records | undefined;
  const requirements = [
    "Show greeting telemetry.",
    exact ? condition : "Log the farewell.",
    "Verify the output once.",
  ];
  const result = await runReview({
    directory: where,
    ...two,
    message: "Greet and part by name",
    cycleId,
    readingMaxFiles: 2,
    configure: async (input) => {
      records = input.records as unknown as Records;
      const [id] = await openOnBranch(records, cycleId, input, [condition]);
      for (const path of ["src/a.ts", "src/b.ts"])
        byFile.push([
          await recordProof(
            records,
            input,
            input.headOid,
            "test-run",
            id!,
            path,
            undefined,
            "PASS both messages name the caller",
          ),
          await recordProof(
            records,
            input,
            input.headOid,
            path === "src/a.ts" ? "static-analysis" : "log",
            id!,
            path,
            undefined,
            path === "src/a.ts"
              ? "No diagnostics"
              : "part(Ada) returned Bye Ada",
          ),
        ]);
      return input.config;
    },
    answer: answerer({
      frame: {
        goal: "Name the caller",
        ...planSource,
        selected: [1],
        outside: [],
      },
      linked: ["D1"],
      files: 2,
      assessment: () => ({
        classes: [
          {
            S: [1, 2],
            c: "l",
            v: "e",
            F: [],
            R: [0, 1, 2],
            person: null,
            gaps: null,
          },
        ],
        factors: [],
        impact: [],
        requirements: requirements.map((t, i) => ({
          t,
          kinds: i === 0 ? ["telemetry"] : i === 1 ? ["log"] : [],
          // A proof citation has no line. Records gives that requirement a single home.
          cites: i === 2 ? [shared ? byFile[0]![0]! : "1n1"] : [`${i + 1}n1`],
          testedBy: [],
          testable: true,
          untested: "",
          proof: byFile[i === 2 ? 0 : i]!,
        })),
      }),
      rows: (i) => [
        {
          row: "D1",
          reading: "The function names the caller.",
          status: "met",
          cites: byFile[i]!,
        },
      ],
    }),
  });
  expect(result.outcome.status).toBe("completed");
  const packet = await runIn(records!)(
    PublishedPackets.readStanding(cycleId, { repository: join(where, "repo") }),
  );
  if (packet?.kind !== "packet.published@2")
    throw new Error("Missing published review");
  const units = packet.batches.flatMap((batch) => batch.units);
  const checks = result.sent.filter(({ agent }) =>
    agent.startsWith("verify.claim."),
  );
  expect(checks).toHaveLength(shared ? 0 : 1);
  const task = checks.map((c) => textOf(c.messages)).join("");
  if (!shared) {
    expect(task).toContain(condition);
    expect(task).toContain("Greeting prints the name");
    expect(task).not.toContain("Log the farewell.");
  }
  keep(`${name}.json`, {
    task,
    byFile,
    units,
    rows: packet.conditions?.rows,
  });
  const confirmed = exact && !shared;
  const proofIds = [...new Set(shared ? byFile.flat() : byFile[1])].sort();
  expect(judgedRows(result)[0]!["units"]).toMatchObject([
    {
      path: "src/a.ts",
      status: "no-evidence",
      proofState: "thin",
      proofIds: [...byFile[0]!].sort(),
    },
    {
      path: "src/b.ts",
      status: confirmed ? "met" : "no-evidence",
      proofState: confirmed ? "proven" : "thin",
      proofIds,
    },
  ]);
  const row = units[1]!.content.guided?.rows?.[0];
  expect(row?.inspections ?? []).toEqual(
    shared ? [] : proofIds.map((proofId) => ({ proofId, status: "inspected" })),
  );
  expect(row?.rejections ?? []).toMatchObject(
    shared || exact ? [] : [{ reason: "unconfirmed", proofIds }],
  );
  for (const [i, unit] of units.entries()) {
    expect(unit.checkpoints).toMatchObject([
      {
        requirement: requirements[i],
        proof: confirmed && i === 1 ? "proven" : "thin",
      },
      ...(i === 0
        ? [
            {
              requirement: requirements[2],
              proof: "thin",
              anchors: shared ? [] : [{ path: "src/a.ts" }],
            },
          ]
        : []),
    ]);
    expect(unit.content.guided?.proof).toContain(requirements[i]!);
    expect(unit.content.guided?.proof).not.toContain(requirements[1 - i]!);
    // Only shared obligations add A's static check to B's approval.
    if (unit.disposition?.kind !== "disposition.recorded@2")
      throw new Error("Missing agent decision");
    expect(new Set(unit.disposition.payload.proof)).toEqual(
      new Set(i === 0 ? byFile[0] : proofIds),
    );
  }
};

// An unchecked shared assertion also applies to B. Tie it to A's line and B
// can verify its own pair. That check still cannot settle a different assertion.
test.each([
  ["exact", "shared"],
  ["inferred", "shared"],
  ["exact", "line"],
  ["inferred", "line"],
] as const)(
  "a shared Assess class places each file’s requirements with its checkpoints (%s, %s)",
  sharedClass,
  120_000,
);

// Only a section with a line anchor can earn static automation here. A dispute
// on either file reaches every owner, even if the disputing file owns no checkpoint.
// Where both disagree, the records that establish each dispute can differ.
test.each([
  ["owner", "one", "neither"],
  ["copy", "one", "neither"],
  ["both", "one", "neither"],
  ["both", "one", "copy"],
  ["both", "two", "neither"],
  ["both", "two", "owner"],
  ["both", "two", "copy"],
  ["both", "two", "distinct pairs"],
  ["both", "two", "pair and full set"],
] as const)(
  "shared requirement with evidence from %s, %s file anchors and %s disputing",
  async (offered, anchors, dispute) => {
    const cycleId = mintUlid();
    const where = join(
      directory,
      `shared-anchor-${offered}-${anchors}-${dispute}`,
    );
    const text = "The greeting names the caller.";
    const a = "tests/greet.test.ts";
    const b = "tests/part.test.ts";
    const disputed = dispute !== "neither";
    const both =
      dispute === "distinct pairs" || dispute === "pair and full set";
    const disputes = (path: string) =>
      both || dispute === (path === a ? "owner" : "copy");
    const log =
      dispute === "distinct pairs"
        ? "greet(Ada) returned Hi Bob"
        : `greet.test.ts returned Hi ${disputes(a) ? "Bob" : "Ada"}, part.test.ts returned Bye ${dispute === "copy" ? "Bob" : "Ada"} for Ada`;
    const telemetry = "part(Ada) returned Bye Bob";
    const observations: [Parameters<typeof recordProof>[3], string][] = [
      ["test-run", "PASS each greeting names the caller"],
      ["log", log],
    ];
    if (both) observations.push(["telemetry", telemetry]);
    let records: Records | undefined;
    const ids: string[] = [];
    const result = await runReview({
      directory: where,
      cycleId,
      message: "Greet and part by name",
      readingMaxFiles: 2,
      base: {
        [a]: two.base["src/a.ts"],
        [b]: two.base["src/b.ts"],
        "package.json": JSON.stringify({ scripts: { test: "bun test" } }),
        "bun.lock": '{ "lockfileVersion": 1 }\n',
      },
      head: { [a]: two.head["src/a.ts"], [b]: two.head["src/b.ts"] },
      configure: async (input) => {
        records = input.records as unknown as Records;
        const [id] = await openOnBranch(records, cycleId, input, [text]);
        for (const [kind, observation] of observations)
          ids.push(
            await recordProof(
              records,
              input,
              input.headOid,
              kind,
              id!,
              offered === "both" ? [a, b] : a,
              undefined,
              observation,
            ),
          );
        return input.config;
      },
      answer: answerer({
        frame: {
          goal: "Name the caller",
          ...planSource,
          selected: [1],
          outside: [],
        },
        linked: ["D1"],
        files: 2,
        verify: (messages) => {
          const task = textOf(messages);
          const path = [a, b].find((path) => task.includes(path));
          if (!path) throw new Error("Missing file in Verify task");
          if (!both)
            return resultsOf(messages, disputes(path) ? "conflict" : "keep");
          return path === a
            ? resultsOf(messages, "conflict", telemetry)
            : resultsOf(
                messages,
                "third-refutes",
                dispute === "distinct pairs" ? log : undefined,
              );
        },
        assessment: () => ({
          classes: [
            {
              S: [1, 2],
              c: "l",
              v: "e",
              F: [],
              R: [0],
              person: null,
              gaps: null,
            },
          ],
          factors: [],
          impact: [],
          requirements: [
            {
              t: text,
              kinds: ["test-run", "log"],
              cites: anchors === "two" ? ["1n1", "2n1"] : ["1n1"],
              testedBy: [],
              testable: true,
              untested: "",
              proof: ids,
            },
          ],
        }),
        rows: (i) => {
          const met =
            offered === "both" || offered === (i === 0 ? "owner" : "copy");
          return [
            {
              row: "D1",
              reading: "The function uses the supplied name.",
              status: met ? "met" : "no-evidence",
              cites: met ? ids : [`${i + 1}n1`],
            },
          ];
        },
      }),
    });
    expect(result.outcome.status).toBe("completed");
    const packet = await runIn(records!)(
      PublishedPackets.readStanding(cycleId, {
        repository: join(where, "repo"),
      }),
    );
    if (packet?.kind !== "packet.published@2")
      throw new Error("Missing published review");
    const [owner, copy] = packet.batches[0]!.units;
    if (anchors === "two" || disputed) {
      const state = disputed ? "conflicting" : "proven";
      const proofIds = [...ids].sort();
      const lane = disputed ? "agentic" : "static-automation";
      expect(packet.batches[0]!.units).toHaveLength(2);
      for (const [i, unit] of packet.batches[0]!.units.entries()) {
        const path = i === 0 ? a : b;
        expect(unit.checkpoints).toMatchObject(
          anchors === "one" && path === b
            ? []
            : [{ proof: state, anchors: [{ path }] }],
        );
        expect(unit.content.guided?.rows).toMatchObject([
          {
            proofState: state,
            status: disputed ? "no-evidence" : "met",
            inspections: proofIds.map((proofId) => ({
              proofId,
              status: "inspected",
            })),
          },
        ]);
        const reason = disputes(path) ? "refuted" : "unconfirmed";
        const pair =
          both && (i === 0 || dispute === "distinct pairs")
            ? [ids[0]!, ids[i + 1]!].sort()
            : undefined;
        const credited = pair ?? proofIds;
        const row = unit.content.guided?.rows?.[0];
        expect(row?.rejections ?? []).toMatchObject(
          disputed ? [{ reason, proofIds: credited }] : [],
        );
        const { requirements } = unit.sections[0]!.assess!.easeOfValidation;
        expect(requirements).toMatchObject([
          {
            proof: proofIds,
            agree: !disputes(path),
            proofState: state,
            coverage: disputed ? "shallow" : "solid",
          },
        ]);
        expect(requirements[0]!.anchoredElsewhere).toBe(
          anchors === "one" && path === b ? true : undefined,
        );
        if (both) {
          expect(requirements[0]!.disagreement).toEqual(pair);
          const note = unit.checkpoints[0]!.note;
          expect(note).toContain("a test run");
          expect(note.includes("logs")).toBe(credited.includes(ids[1]!));
          expect(note.includes("telemetry")).toBe(credited.includes(ids[2]!));
          expect(requirements[0]!.proofNote).toBe(note);
          expect(row?.proofNote).toBe(note);
          const shown = packet.conditions!.rows[0]!.units.find(
            (u) => u.unitId === unit.unitId,
          );
          expect(shown?.proofNote).toBe(note);
        }
        expect(unit.sections[0]!.lane).toMatchObject({
          judged: lane,
          applied: lane,
        });
        expect(unit.judgement).toMatchObject({
          lane,
          needs: disputed ? "a-disposition" : "no-disposition",
        });
      }
      expect(packet.batches[0]!.digest?.verification).toContain(`1 ${state}`);
      return;
    }
    const confirmed = offered !== "copy";
    const state = confirmed ? "proven" : "thin";
    expect(owner!.checkpoints).toMatchObject([
      { proof: state, anchors: [{ path: a }] },
    ]);
    expect(owner!.content.guided?.rows).toMatchObject([{ proofState: state }]);
    expect(owner!.sections[0]!.lane?.applied).toBe(
      confirmed ? "static-automation" : "agentic",
    );
    const checked = offered !== "owner";
    expect(copy!.checkpoints).toEqual([]);
    expect(
      copy!.sections[0]!.assess!.easeOfValidation.requirements,
    ).toMatchObject([
      {
        ...(checked ? { agree: true } : unverifiedHere),
        proof: ids,
        proofState: checked ? "proven" : "thin",
        coverage: checked ? "solid" : "shallow",
        anchoredElsewhere: true,
        anchors: [],
      },
    ]);
    expect(copy!.sections[0]!.lane?.applied).toBe("agentic");
    expect(copy!.judgement.needs).toBe("a-disposition");
    const row = copy!.content.guided?.rows?.[0];
    expect(row?.status).toBe(checked ? "met" : "no-evidence");
    expect(row?.inspections ?? []).toEqual(
      checked ? ids.map((proofId) => ({ proofId, status: "inspected" })) : [],
    );
    expect(packet.batches[0]!.digest?.verification).toContain(`1 ${state}`);
  },
  120_000,
);

/** Two files name the same records. Documents can close on proof alone. */
const twoFiles = async (
  state:
    "conflicting" | "thin" | "unverified" | "reduced" | "confirmed" | "agreed",
  {
    firstBatch,
    exemptB,
    documents,
    shared,
  }: {
    firstBatch?: "src/a.ts" | "src/b.ts";
    exemptB?: "without-test" | "uncited-test";
    documents?: boolean;
    shared?: {
      name: string;
      separate?: boolean;
      requirements?: { t: string; cites: string[]; kinds: string[] }[];
      assessment: (pairs: string[][], first: boolean) => Args;
    };
  } = {},
) => {
  const cycleId = mintUlid();
  const where = join(
    directory,
    `folded-${state}`,
    firstBatch ??
      exemptB ??
      shared?.name ??
      (documents ? "documents" : "together"),
  );
  const a = documents ? "src/a.md" : "src/a.ts";
  const b = documents ? "src/b.md" : "src/b.ts";
  const first = firstBatch ?? (exemptB ? b : a);
  const published = Promise.withResolvers<void>();
  const lanes = new Set<boolean>();
  const text = "Both messages name the caller.";
  let records: Records | undefined;
  const ids: string[] = [];
  let other: string | undefined;
  const reduceFirst = state === "reduced" || state === "confirmed";
  const reduceSecond = state === "unverified" || state === "confirmed";
  const pairs = [ids];
  const files = shared && !shared.separate ? 2 : 1;
  const stated =
    shared?.requirements?.map((r) => r.t) ??
    (reduceFirst || reduceSecond
      ? [text, "Both messages end in punctuation."]
      : [text]);
  const conflict = state === "conflicting" || state === "reduced";
  const disputed = (isFirst: boolean) => conflict && (files === 2 || !isFirst);
  const returned = (path: string) => (disputed(path === first) ? "Bob" : "Ada");
  const script = (first: boolean) =>
    answerer({
      decision: disputed(first) ? "conflict" : "keep",
      frame: {
        goal: "Name the caller",
        ...planSource,
        selected: stated.map((_, i) => i + 1),
        outside: [],
      },
      linked: stated.map((_, i) => `D${i + 1}`),
      files,
      assessment: () =>
        shared?.assessment(pairs, first) ?? {
          classes: [
            { S: [1], c: "l", v: "e", F: [], R: [0], person: null, gaps: null },
          ],
          factors: [],
          impact: [],
          requirements: [
            {
              t: text,
              kinds: ["log"],
              cites: [ids[0]!],
              testedBy: [],
              testable: state !== "thin" || !first,
              untested:
                state === "thin" && first ? "Requires manual observation." : "",
              proof: (first ? reduceFirst : reduceSecond)
                ? [...ids, other!]
                : ids,
            },
          ],
        },
      rows: (file) =>
        shared?.requirements
          ? shared.requirements.map((r, i) => {
              const unchecked =
                file === 1 &&
                shared.name === "untied unchecked" &&
                !r.cites.length;
              return greetingRow(
                `D${i + 1}`,
                unchecked || r.kinds.includes("telemetry")
                  ? undefined
                  : pairs[i],
              );
            })
          : [
              greetingRow(
                "D1",
                !first && state === "unverified" ? undefined : ids,
              ),
              ...(other ? [greetingRow("D2")] : []),
            ],
    });
  const agree = script(true);
  const dispute = script(false);
  const result = await runReview({
    directory: where,
    ...(documents
      ? {
          base: {
            ".gitattributes": "*.md linguist-documentation=true\n",
            [a]: "# Greeting\n\nHi.\n",
            [b]: "# Farewell\n\nBye.\n",
          },
          head: {
            [a]: "# Greeting\n\nHi Ada.\n",
            [b]: "# Farewell\n\nBye Ada.\n",
          },
        }
      : two),
    cycleId,
    message: "Greet and part by name",
    readingMaxFiles: files,
    configure: async (input) => {
      records = input.records as unknown as Records;
      const conditions = await openOnBranch(records, cycleId, input, stated);
      const [id, second] = conditions;
      if (!shared && second)
        other = await recordProof(
          records,
          input,
          input.headOid,
          "log",
          second,
          b,
        );
      for (const [i, condition] of (shared ? conditions : [id!]).entries()) {
        const pair = (pairs[i] ??= []);
        for (const kind of [
          state === "thin" ? "static-analysis" : "test-run",
          "log",
        ] as const) {
          const outcome =
            kind === "log"
              ? `greet(Ada) returned Hi ${returned(a)}, part(Ada) returned Bye ${returned(b)}`
              : kind === "test-run"
                ? "PASS both messages name Ada"
                : "No diagnostics for either message";
          pair.push(
            await recordProof(
              records,
              input,
              input.headOid,
              kind,
              condition,
              [a, b],
              undefined,
              outcome,
            ),
          );
        }
      }
      if (exemptB === "uncited-test")
        await recordProof(
          records,
          input,
          input.headOid,
          "test-run",
          id!,
          "src/b.ts",
        );
      return input.config;
    },
    afterBatchPublished: (index) => {
      if (index === 0) published.resolve();
    },
    answer: async (agent, messages, hunks) => {
      if (agent === "map" && firstBatch)
        return toolTurn([
          {
            name: "submit_map",
            id: "split",
            args: {
              groups: (first === "src/a.ts" ? [1, 2] : [2, 1]).map((n) => ({
                label: n === 1 ? "Greeting" : "Farewell",
                why: "Each changed function names the caller.",
                tier: "core",
                doneWhen: ["D1"],
                entries: [`f${n}`],
              })),
            },
          },
        ]);
      // The assignment comes before any other file shown as context.
      const assigned = linesOf(messages).find((line) =>
        line.startsWith("path: "),
      );
      const readsFirst =
        assigned === `path: ${first}` ||
        (agent.startsWith("verify.claim.") && textOf(messages).includes(first));
      if (firstBatch && agent.startsWith("lane-review.")) {
        lanes.add(readsFirst);
        if (!readsFirst) await published.promise;
      }
      return (!readsFirst ? dispute : agree)(agent, messages, hunks);
    },
  });
  expect(result.outcome.status).toBe("completed");
  if (firstBatch) expect(lanes).toEqual(new Set([true, false]));
  const packet = await runIn(records!)(
    PublishedPackets.readStanding(cycleId, {
      repository: join(where, "repo"),
    }),
  );
  if (packet?.kind !== "packet.published@2")
    throw new Error("Missing published review");
  return {
    records: records!,
    result,
    packet,
    ids,
    repository: join(where, "repo"),
  };
};

// A dispute reaches the shared checkpoint. A copy with no check of its own
// cannot veto the owner's observation or borrow the owner's confirmation.
test.each(["conflicting", "thin", "unverified"] as const)(
  "the settled row rechecks an unanchored requirement that two readings make %s",
  async (reason) => {
    const uncheckedCopy = reason === "unverified";
    const state = uncheckedCopy ? "proven" : reason;
    const { records, result, packet, ids } = await twoFiles(reason);
    const units = packet.batches.flatMap((batch) => batch.units);
    const [a, b] = units;
    const row = a!.content.guided?.rows?.[0];
    keep(`folded-${reason}.json`, {
      units,
      rows: packet.conditions?.rows,
      judged: judgedRows(result),
    });
    expect(a!.checkpoints).toMatchObject([{ proof: state, anchors: [] }]);
    expect(b!.checkpoints).toEqual([]);
    if (uncheckedCopy) {
      const [other] = b!.sections[0]!.assess!.easeOfValidation.requirements;
      expect(other).toMatchObject({
        proof: ids,
        ...unverifiedHere,
        proofState: "thin",
      });
      // Resolve the original event, then read the same judgements through
      // the rebuilt projection. Losing one entry would drop its checkpoints.
      const event = b!.assessment;
      if (event?.kind !== "assessment.recorded@4")
        throw new Error("Missing section assessment");
      const stored = await result.read(
        event.refs[0].ref.slice("computation:".length),
        z.looseObject({ sections: z.array(AssessedSection) }),
      );
      const saved = stored.sections[0]!.assess!.easeOfValidation.requirements;
      expect(saved).toEqual([other!]);
      expect(saved[0]!.agree).toBe(false);
      const replay = await runIn(records)(Admin.rebuild);
      expect(replay.afterCombined).toBe(replay.beforeCombined);
      const projected = await runIn(records)(
        PublishedPackets.latestJudgements([b!.unitId]),
      );
      expect(projected.get(b!.unitId)).toEqual(stored.sections);
      expect(packet.batches[0]!.digest?.verification).toContain("1 proven.");
    }
    expect(row).toMatchObject({
      status: uncheckedCopy ? "met" : "no-evidence",
      proofState: state,
      proofNote: a!.checkpoints[0]!.note,
      proofIds: [...ids].sort(),
    });
    expect(row?.rejections ?? []).toMatchObject(
      uncheckedCopy
        ? []
        : [{ reason: "unconfirmed", proofIds: [...ids].sort() }],
    );
    expect(row?.inspections).toEqual(
      [...ids].sort().map((proofId) => ({ proofId, status: "inspected" })),
    );
    expect(judgedRows(result)[0]!["units"]).toMatchObject([
      {
        path: "src/a.ts",
        status: uncheckedCopy ? "met" : "no-evidence",
        proofState: state,
      },
      {
        path: "src/b.ts",
        status: "no-evidence",
        proofState: uncheckedCopy ? "thin" : state,
      },
    ]);
    expect(
      (await attachedEvents(records)).map((event) => event.payload.path),
    ).toEqual(uncheckedCopy ? ["src/a.ts"] : []);
  },
  120_000,
);

// The checkpoint has one home. Each independent approval still cites the records it used.
test("both source approvals keep their proof when only one unit holds the checkpoint", async () => {
  const { packet, ids } = await twoFiles("agreed");
  const { units, digest } = packet.batches[0]!;
  keep("shared-approvals.json", { units, digest, ids });
  expect(units[0]!.checkpoints).toMatchObject([
    { proof: "proven", anchors: [] },
  ]);
  expect(units[1]!.checkpoints).toEqual([]);
  expect(units[0]!.content.guided?.implied).toHaveLength(1);
  expect(units[1]!.content.guided?.implied).toEqual([]);
  expect(digest?.verification).toContain(
    "1 checkpoint across this batch's units: 1 proven",
  );
  for (const unit of units) {
    expect(unit.judgement.lane).toBe("human-suggested");
    expect(unit.content.guided?.rows?.[0]).toMatchObject({
      status: "met",
      proofState: "proven",
    });
    expect(unit.disposition?.payload).toMatchObject({
      verdict: "approve",
      proof: [...ids].sort(),
      note: unit.content.guided?.proof,
    });
    expect(unit.content.guided?.proof).toContain("2 proof record(s) (solid)");
  }
}, 120_000);

// On declared documents a locally solid assessment can close a unit without a disposition.
// The placed requirement must already include the second reading's dispute or required test.
test.each(["reduced", "unverified", "thin", "confirmed"] as const)(
  "a shared checkpoint constrains static automation on documents (%s)",
  async (reason) => {
    const { packet, result, ids } = await twoFiles(reason, {
      documents: true,
    });
    const units = packet.batches[0]!.units;
    const [a, b] = units;
    const proven = reason === "confirmed" || reason === "unverified";
    const state = proven
      ? "proven"
      : reason === "reduced"
        ? "conflicting"
        : "thin";
    keep(`declared-${reason}.json`, {
      units,
      judged: judgedRows(result),
      calls: callsOf(result),
    });
    expect(a!.checkpoints).toMatchObject([{ proof: state, anchors: [] }]);
    expect(b!.checkpoints).toEqual([]);
    expect(a!.content.guided?.rows?.[0]).toMatchObject({
      proofState: state,
      status: proven ? "met" : "no-evidence",
    });
    for (const [i, unit] of units.entries()) {
      // The first file was checked. The second may have offered no observation.
      const checked = i === 0 || reason === "confirmed" || reason === "reduced";
      const solid = checked && proven;
      const row = unit.content.guided?.rows?.[0];
      expect(row?.inspections ?? []).toEqual(
        checked ? ids.map((proofId) => ({ proofId, status: "inspected" })) : [],
      );
      expect(unit.judgement).toMatchObject(
        solid
          ? { lane: "static-automation", needs: "no-disposition" }
          : { lane: "agentic", needs: "a-disposition" },
      );
      expect(unit.disposition?.kind).toBe(
        solid ? undefined : "disposition.recorded@2",
      );
      expect(unit.content.guided?.proof).toContain(
        `2 proof record(s) (${solid ? "solid" : "shallow"})`,
      );
      expect(
        unit.sections[0]!.assess!.easeOfValidation.requirements,
      ).toMatchObject([
        {
          proof: ids,
          ...(checked
            ? { agree: i === 0 || reason === "confirmed" }
            : unverifiedHere),
          proofState: checked ? state : "thin",
          coverage: solid ? "solid" : "shallow",
        },
      ]);
    }
  },
  120_000,
);

const replayedSections = (result: Awaited<ReturnType<typeof runReview>>) => {
  const rows = result.log.read().filter((r) => r.type === "reading.section");
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    const { judged, surfaced, floors, applied } = recordedLane(
      row["entry"] as RecordedEntry,
      [],
    );
    expect(row["lane"]).toEqual({ judged, surfaced, floors, applied });
  }
  return rows;
};

// The same class is recorded on both sections. A's line alone cannot close B, nor
// can B's missing telemetry block A. Both still owe a requirement without a line.
// The high-and-hard gap rule needs the original citations even on the other section.
test.each([
  "one line",
  "mixed",
  "untied",
  "untied unchecked",
  "high and hard",
] as const)(
  "a shared class keeps static automation local and replays its lane (%s)",
  async (name) => {
    const high = name === "high and hard";
    const requirements = [
      { t: "Check the greeting.", cites: ["1n3"], kinds: ["log"] },
    ];
    if (name === "mixed")
      requirements.push({
        t: "Check the farewell.",
        cites: ["2n3"],
        kinds: ["telemetry"],
      });
    if (name === "mixed" || name === "untied" || name === "untied unchecked")
      requirements.push({
        t: "Check both messages.",
        cites: [],
        kinds: ["log"],
      });
    const { packet, result } = await twoFiles("agreed", {
      documents: true,
      shared: {
        name,
        requirements,
        assessment: (pairs) => {
          const gap = {
            axis: "complexity",
            kind: "callers",
            t: "Callers were not shown.",
          };
          return {
            classes: [
              {
                S: [1, 2],
                c: high ? "h" : "l",
                v: high ? "h" : "e",
                F: high ? [0] : [],
                R: requirements.map((_, i) => i),
                person: null,
                gaps: high ? [gap] : null,
              },
            ],
            factors: high
              ? [{ f: "impact", t: "Both examples change.", cites: ["2n3"] }]
              : [],
            impact: [],
            requirements: requirements.map((r, i) => ({
              ...r,
              cites: r.cites.length ? r.cites : [pairs[i]![0]!],
              proof: pairs[i]!,
              testedBy: [],
              testable: true,
              untested: "",
            })),
          };
        },
      },
    });
    const { units } = packet.batches[0]!;
    const rows = replayedSections(result);
    keep(`class-${name}.json`, { units, rows });
    expect(units.map((u) => u.judgement.lane)).toEqual(
      high
        ? ["human-required", "human-required"]
        : [
            "static-automation",
            name === "untied" ? "static-automation" : "agentic",
          ],
    );
    expect(units[1]!.checkpoints.map((c) => c.proof)).toEqual(
      name === "mixed" ? ["thin"] : [],
    );
    expect(
      units[1]!.sections[0]!.assess!.easeOfValidation.requirements[0],
    ).toMatchObject({
      requirement: "Check the greeting.",
      coverage: "solid",
      agree: true,
      anchoredElsewhere: true,
      anchors: [],
    });
    if (name === "untied" || name === "untied unchecked") {
      const confirmed = name === "untied";
      const [a, b] = units;
      const own = a!.sections[0]!.assess!.easeOfValidation.requirements[1]!;
      const copy = b!.sections[0]!.assess!.easeOfValidation.requirements[1]!;
      expect(own).toMatchObject({
        agree: true,
        coverage: "solid",
        anchors: [],
      });
      expect(copy).toMatchObject({
        proof: own.proof,
        ...(confirmed ? { agree: true } : unverifiedHere),
        coverage: confirmed ? "solid" : "shallow",
        anchors: [],
      });
      expect(copy.anchoredElsewhere).toBeUndefined();
      for (const [i, unit] of units.entries()) {
        const checked = i === 0 || confirmed;
        const row = unit.content.guided?.rows?.[1];
        expect(row?.status).toBe(checked ? "met" : "no-evidence");
        expect(row?.inspections ?? []).toEqual(
          checked
            ? own.proof.map((proofId) => ({ proofId, status: "inspected" }))
            : [],
        );
      }
    }
  },
  120_000,
);

// One checkpoint cannot hide a local requirement from the other file's claim check.
// A second, anchored requirement can pass independently without clearing that constraint.
test.each([
  ["dispute", false, "conflicting", 2],
  ["required kind", false, "thin", 0],
  ["shared exemption", false, "proven", 2],
  ["explicit test", false, "proven", 2],
  ["optional test", false, "proven", 2],
  ["dispute by record ID", true, "conflicting", 2],
  ["required kind beside anchor", true, "thin", 0],
  ["one exemption beside anchor", true, "thin", 1],
  ["independent anchor", true, "thin", 2],
] as const)(
  "Guided checks the shared requirement on each file (%s)",
  async (reason, separate, state, checks) => {
    const name = `guided-${reason}`;
    const independent = reason === "independent anchor";
    const inferred = reason === "dispute by record ID";
    const explicit = reason === "explicit test";
    const noTest =
      independent ||
      reason === "shared exemption" ||
      reason === "one exemption beside anchor";
    const waiver = explicit || noTest || reason === "optional test";
    const why =
      reason === "optional test"
        ? "Needs direct observation!"
        : "Needs direct observation.";
    const shared = {
      t: inferred ? "Check both greetings." : "Both messages name the caller.",
      cites: [],
      kinds: explicit
        ? ["log", "test-run"]
        : state === "thin" && !waiver
          ? ["telemetry"]
          : ["log"],
    };
    const anchor = { t: "Check the farewell.", cites: ["1n3"], kinds: ["log"] };
    const input = noTest
      ? "thin"
      : state === "conflicting"
        ? "conflicting"
        : "agreed";
    const { packet, result, ids } = await twoFiles(input, {
      documents: true,
      shared: {
        name,
        separate,
        ...(independent && { requirements: [shared, anchor] }),
        assessment: (pairs, first) => {
          const proof = pairs[0]!;
          const anchored = separate && !first;
          const exempt = waiver && (!separate || !first);
          const requirement = {
            ...shared,
            cites: [proof[0]!],
            proof,
            testedBy: [],
            testable: !exempt,
            untested: exempt ? why : "",
          };
          return {
            classes: [
              {
                S: separate ? [1] : [1, 2],
                c: "l",
                v: "e",
                F: [],
                R: anchored ? [0, 1] : [0],
                person: null,
                gaps: null,
              },
            ],
            factors: [],
            impact: [],
            requirements: [
              requirement,
              ...(anchored
                ? [
                    {
                      ...requirement,
                      ...anchor,
                      proof: independent ? pairs[1]! : proof,
                    },
                  ]
                : []),
            ],
          };
        },
      },
    });
    const { units, digest } = packet.batches[0]!;
    const calls = result.sent.filter(({ agent }) =>
      agent.startsWith("verify.claim."),
    );
    keep(`${name}.json`, { units, ids, digest, calls: callsOf(result) });
    // A dispute about D1 cannot settle a separate inferred requirement.
    const owner = inferred ? "thin" : state;
    expect(units[0]!.checkpoints).toMatchObject([
      { proof: owner, anchors: [] },
    ]);
    const b = units[1]!;
    expect(b.checkpoints.map((c) => c.proof)).toEqual(
      separate ? [independent ? "proven" : "thin"] : [],
    );
    if (separate) {
      const local = b.sections[0]!.assess!.easeOfValidation.requirements[1]!;
      expect(local).toMatchObject({
        requirement: anchor.t,
        ...(independent ? { agree: true } : unverifiedHere),
        anchors: [{ path: "src/b.md" }],
      });
      if (independent) {
        expect(local.proof).not.toEqual(ids);
        expect(b.content.guided?.rows?.[1]).toMatchObject({
          status: "met",
          proofState: "proven",
          proofIds: local.proof,
          inspections: local.proof.map((proofId) => ({
            proofId,
            status: "inspected",
          })),
        });
      } else expect(local.proof).toEqual(ids);
    }
    for (const [i, unit] of units.entries()) {
      const proofState = i === 0 ? owner : state;
      const row = unit.content.guided?.rows?.[0];
      expect(row).toMatchObject({
        status: proofState === "proven" ? "met" : "no-evidence",
        proofState,
        proofIds: [...ids].sort(),
      });
      const checked = state !== "thin" || (waiver && i === 1);
      expect(row?.inspections ?? []).toEqual(
        checked ? ids.map((proofId) => ({ proofId, status: "inspected" })) : [],
      );
      expect(row?.rejections?.map((r) => r.reason) ?? []).toEqual(
        proofState === "conflicting"
          ? ["refuted"]
          : checked && proofState === "thin"
            ? ["unconfirmed"]
            : [],
      );
      expect(unit.judgement.lane).toBe(
        proofState === "proven" ? "static-automation" : "agentic",
      );
    }
    // Both files owe a test if either reading requires it. Passing B's own
    // anchored check cannot close B on a local exemption.
    if (waiver) {
      const b = units[1]!;
      const section = b.sections[0]!;
      expect(b.judgement.lane).toBe(separate ? "agentic" : "static-automation");
      replayedSections(result);
      expect(section.assess!.easeOfValidation.requirements[0]).toMatchObject({
        cites: [ids[0]!],
        proof: ids,
        agree: true,
        testable: false,
        untested: why,
        proofState: state,
        coverage: separate ? "shallow" : "solid",
      });
      if (separate) {
        expect(b.content.guided?.proof).toContain(
          '"Both messages name the caller." rests on 2 proof record(s) (shallow).',
        );
        expect(b.disposition?.payload).toMatchObject({
          verdict: "approve",
          proof: [
            ...ids,
            ...(independent
              ? section.assess!.easeOfValidation.requirements[1]!.proof
              : []),
          ].sort(),
          note: b.content.guided?.proof,
        });
      } else if (!noTest) {
        // A named test remains required. An optional run can still help without
        // contradicting the original reason the assessment didn't require it.
        const note = units[0]!.checkpoints[0]!.note;
        expect(note).toContain("a test run");
        expect(note).not.toContain("No test can check it");
        expect(b.content.guided?.rows?.[0]?.proofNote).toBe(note);
        const requirement = section.assess!.easeOfValidation.requirements[0]!;
        expect(requirement.proofNote).toBe(note);
        if (explicit) expect(note).not.toContain("did not require a test");
        else {
          expect(note).toContain("The assessment did not require a test.");
          expect(note).toContain(`“${why}”`);
          expect(requirement.coverageNote).toBe(
            "current test-run + log agree; test optional",
          );
        }
      } else
        expect(b.content.guided?.rows?.[0]?.proofNote).toContain(
          "No test can check it: Needs direct observation.",
        );
    }
    expect(calls).toHaveLength(checks);
  },
  120_000,
);

// An exemption cannot stay on B if another reading requires a test.
// A test available on B cannot support the claim unless Verify inspected it.
test.each(["without-test", "uncited-test"] as const)(
  "a displaced test exemption cannot confirm the second reading (%s)",
  async (exemptB) => {
    const { records, result, packet, ids } = await twoFiles("thin", {
      exemptB,
    });
    const [a, b] = packet.batches[0]!.units;
    const row = b!.content.guided?.rows?.[0];
    keep(`folded-${exemptB}.json`, {
      units: [a, b],
      rows: packet.conditions?.rows,
      judged: judgedRows(result),
    });
    expect(a!.checkpoints).toMatchObject([{ proof: "thin", anchors: [] }]);
    expect(b!.checkpoints).toEqual([]);
    // The assessment names the static check and log. The note distinguishes
    // an uncited test from a file with none recorded.
    const note =
      exemptB === "without-test"
        ? "No current test run is recorded, and a test can check it."
        : "The cited proof contains no current test run, and a test can check it.";
    expect(a!.checkpoints[0]!.note).toBe(note);
    expect(
      b!.sections[0]!.assess!.easeOfValidation.requirements[0],
    ).toMatchObject({
      proof: ids,
      agree: true,
      proofState: "thin",
      coverage: "shallow",
      proofNote: note,
    });
    // The uncited test is available, but the inspected observations alone cannot pass.
    const proofState = "thin";
    expect(row?.proofIds).toEqual(expect.arrayContaining(ids));
    expect(row?.proofIds).toHaveLength(exemptB === "uncited-test" ? 3 : 2);
    if (exemptB === "uncited-test") {
      expect(row?.proofNote).toContain("unverified");
      expect(row?.proofNote).not.toContain("No test can check it");
    } else expect(row?.proofNote).toBe(note);
    expect(row).toMatchObject({
      status: "no-evidence",
      proofState,
      rejections: [{ reason: "unconfirmed", proofIds: [...ids].sort() }],
    });
    expect(row?.inspections).toEqual(
      [...ids].sort().map((proofId) => ({ proofId, status: "inspected" })),
    );
    expect(judgedRows(result)[0]!["units"]).toMatchObject([
      { path: "src/a.ts", status: "no-evidence", proofState: "thin" },
      { path: "src/b.ts", status: "no-evidence", proofState },
    ]);
    expect(await attachedEvents(records)).toEqual([]);
  },
  120_000,
);

// Two independent batches share the condition, but the second cannot move the first's
// checkpoint or change its proof or judgment when the later publication adds another unit.
test.each(["src/a.ts", "src/b.ts"] as const)(
  "independent Map batches keep their checkpoints when %s publishes first",
  async (path) => {
    const { records, result, packet, repository } = await twoFiles(
      "conflicting",
      { firstBatch: path },
    );
    const first = result.publicationHistory.find(
      ({ event }) =>
        event.kind === "packet.published@2" && event.payload.ordinal === 1,
    );
    const original = await runIn(records)(
      PublishedPackets.readExact(first!.event.id, { repository }),
    );
    if (original?.kind !== "packet.published@2")
      throw new Error("Missing first publication");
    const before = original.batches[0]!;
    const after = packet.batches[0]!;
    const second = packet.batches[1]!;
    keep(`independent-${path.slice(4)}.json`, {
      before,
      after,
      second,
      rows: packet.conditions?.rows,
      judged: judgedRows(result),
    });
    expect(original.batches).toHaveLength(1);
    expect(before.units[0]!.sections[0]?.parts.path).toBe(path);
    expect(before.units[0]!.checkpoints).toMatchObject([{ proof: "proven" }]);
    expect(after).toEqual(before);
    expect(second.units[0]!.checkpoints).toMatchObject([
      { proof: "conflicting" },
    ]);
    expect(packet.conditions?.rows).toMatchObject([
      {
        conditionId: original.conditions!.rows[0]!.conditionId,
        units: [
          { status: "met", proofState: "proven" },
          { status: "no-evidence", proofState: "conflicting" },
        ],
      },
    ]);
    expect(judgedRows(result)[0]!["units"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path, status: "met", proofState: "proven" }),
        expect.objectContaining({
          status: "no-evidence",
          proofState: "conflicting",
        }),
      ]),
    );
    expect(
      (await attachedEvents(records)).map((event) => event.payload.path),
    ).toEqual([path]);
  },
  120_000,
);

// With several files, a fix to one of them must not drop the condition judged on it: the line
// judged on a.ts stays in force after a.ts changes, and is judged on the new a.ts unit. Proof that
// names it, recorded before the fix, is out of date for it on every file, b.ts included, which did
// not change: b.ts must neither read Proven on it nor be found met on it.
test("on a branch of several files, a fix to one keeps its condition in force and judged on it", async () => {
  const L1 = "The greeting names the caller.";
  const L2 = "The farewell names the caller.";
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
      namedPlan: true,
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
      assessment: () => ({
        classes: [
          {
            S: [1],
            c: "l",
            v: "e",
            F: [],
            R: [0, 1],
            person: null,
            gaps: null,
          },
        ],
        factors: [],
        impact: [],
        requirements: [L1, L2].map((t, i) => ({
          t,
          kinds: ["test-run"],
          cites: ["1n1"],
          testedBy: [],
          testable: true,
          untested: "",
          proof: proofs.slice(i * 2, i * 2 + 2),
        })),
      }),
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
  // The checkpoint on b.ts checks a.ts only for the greeting, which was attached there.
  const packet = await runIn(records!)(
    PublishedPackets.readStanding(cycles[1], { repository }),
  );
  if (packet?.kind !== "packet.published@2")
    throw new Error("Missing published review");
  const checkpoints = packet.batches
    .flatMap((batch) => batch.units)
    .find((unit) =>
      unit.sections.some((section) => section.parts.path === "src/b.ts"),
    )?.checkpoints;
  expect(checkpoints).toMatchObject([
    { requirement: L1, proof: "out-of-date" },
    { requirement: L2, proof: "proven" },
  ]);
  keep("two-files.json", {
    checkpoints,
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
