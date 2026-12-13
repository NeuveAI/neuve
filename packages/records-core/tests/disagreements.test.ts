// Why: these records are the lab's ground truth for how an implementer and the inner-loop reviewer
// disagreed. Each check here is one the design sets at write time, tried through the commands'
// library against a real Git repository and store: the order (the reviewer's verdict turn ended
// before the answer was recorded), who settles, one opening per finding and commit, one current
// settlement, a person deciding only what was sent to them, and citations that resolve at the
// commit. The reader and the judge's export are read back from what was written.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { Duration, Effect } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { RecordEvent } from "@neuve/records-schema";
import {
  Ancestry,
  Cycles,
  Disagreements,
  Identity,
  Log,
  Sessions,
  mintUlid,
} from "../src/index.ts";
import { freshLocation, removeTemporaryDirectories, runOn } from "./support.ts";

const repositories: Array<string> = [];
afterAll(() => {
  removeTemporaryDirectories();
  for (const directory of repositories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const git = (repository: string, ...args: Array<string>) => {
  const result = Bun.spawnSync(["git", "-C", repository, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "T",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "T",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

/** A repository with `main` and a `work` branch one commit ahead, checked out. */
const repository = () => {
  const directory = mkdtempSync(join(tmpdir(), "disagreements-"));
  repositories.push(directory);
  git(directory, "init", "-q", "-b", "main");
  writeFileSync(join(directory, "README.md"), "x\n");
  git(directory, "add", ".");
  git(directory, "commit", "-q", "-m", "base");
  git(directory, "checkout", "-q", "-b", "work");
  writeFileSync(
    join(directory, "share.ts"),
    [
      "export function revoke(id) {",
      "  const link = find(id)",
      "  db.delete(link.row)",
      "  return ok()",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(directory, "decisions.md"),
    "# Decisions\n\nA review would rather miss something than make something up.\n",
  );
  git(directory, "add", ".");
  git(directory, "commit", "-q", "-m", "revoke");
  return directory;
};

const IMPLEMENTER = "claude-code:implementer";
const REVIEWER = "claude-code:reviewer";
const actorOf = (session: string) =>
  Identity.agentFingerprint({
    harness: "claude-code",
    sessionId: session.split(":")[1]!,
  });

/** The reviewer's verdict turn, as background capture records its end. */
const verdictTurn = (session: string, occurredAt: string) => ({
  id: mintUlid(),
  kind: "turn.ended@1",
  idempotencyKey: `turn:${mintUlid()}`,
  actor: actorOf(session),
  occurredAt,
  attribution: { sessionId: session.split(":")[1]!, turnKey: "verdict" },
  payload: { harness: "claude-code" },
});

const mask = (text: string) => text;

const finding = {
  text: "revoke() deletes the row, but nothing checks the link is refused afterwards.",
  kind: "defect" as const,
  about: "code" as const,
  anchor: { path: "share.ts", side: "new" as const, startLine: 3, endLine: 3 },
  evidence: [
    { kind: "lines" as const, path: "share.ts", startLine: 3, endLine: 3 },
  ],
};

const justifyRequest = (
  repo: string,
  overrides: Record<string, unknown> = {},
) => ({
  repository: repo,
  range: "main..work",
  finding,
  findingId: "e".repeat(64),
  subject: "bug" as const,
  text: "The delete runs before return, and find() reads the same table.",
  evidence: [
    { kind: "lines" as const, path: "share.ts", startLine: 2, endLine: 3 },
  ],
  mask,
  override: IMPLEMENTER,
  ...overrides,
});

/** A disagreement over a recorded decision: one a reviewer may send to a person. */
const decisionRequest = (repo: string) =>
  justifyRequest(repo, {
    subject: "decision",
    over: { kind: "decision", path: "decisions.md", line: 3 },
  });

const refusal = async (program: Effect.Effect<unknown, unknown, never>) => {
  const outcome = await Effect.runPromise(Effect.result(program));
  if (outcome._tag === "Success") throw new Error("expected a refusal");
  return String((outcome.failure as { message?: unknown }).message);
};

test("a disputed finding, its turns and a person's decision are recorded with sessions and turns, and read back", async () => {
  const repo = repository();
  const location = freshLocation();
  const rows = await runOn(
    location,
    Effect.gen(function* () {
      yield* Sessions.writeSession(location, {
        version: 1,
        harness: "claude-code",
        sessionId: "implementer",
        actorId: actorOf(IMPLEMENTER),
        turnKey: "implementer-turn-4",
      });
      const turn = verdictTurn(REVIEWER, "2026-01-01T00:00:00.000Z");
      yield* Log.append([turn]);
      const opened = yield* Disagreements.justifyAsCaller(
        location,
        decisionRequest(repo),
      );
      if (opened.status !== "recorded") throw new Error(opened.status);
      // The same command again writes nothing new.
      const again = yield* Disagreements.justifyAsCaller(
        location,
        decisionRequest(repo),
      );
      expect(again).toMatchObject({ status: "existing", id: opened.id });
      const replied = yield* Disagreements.replyAsCaller(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        as: "reviewer",
        text: "find() reads a cache, not the table: decisions.md line 3 says do not guess.",
        evidence: [{ kind: "decision", path: "decisions.md", line: 3 }],
        mask,
        override: REVIEWER,
      });
      expect(replied.status).toBe("recorded");
      yield* Disagreements.replyAsCaller(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        as: "implementer",
        text: "There is no cache in this repository.",
        evidence: [],
        mask,
        override: IMPLEMENTER,
      });
      const sent = yield* Disagreements.settleAsCaller(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        resolution: "sent-to-person",
        reason:
          "Neither the code nor a decision says whether find() may read a cache.",
        evidence: [],
        mask,
        override: REVIEWER,
      });
      expect(sent.status).toBe("recorded");
      const decided = yield* Disagreements.decide(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        person: { email: "owner@example.com" },
        resolution: "held",
        reason: "The finding stands; add the check.",
        mask,
      });
      expect(decided.status).toBe("recorded");
      const listed = yield* Disagreements.list(repo, "main..work");
      return { listed, turnId: turn.id, openedId: opened.id };
    }),
  );
  const [row] = rows.listed;
  expect(rows.listed).toHaveLength(1);
  expect(row).toMatchObject({
    disagreementId: rows.openedId,
    source: "inner-loop",
    subject: "decision",
    target: {
      kind: "decision",
      path: "decisions.md",
      line: 3,
      quote: "A review would rather miss something than make something up.",
    },
    resolution: "held",
    settledBy: "person",
  });
  // Each turn names the session and, where hooks recorded one, the turn that wrote it.
  expect(row!.opened.sessionId).toBe("implementer");
  expect(row!.opened.turnKey).toBe("implementer-turn-4");
  expect(row!.replies.map((reply) => reply.payload.by)).toEqual([
    "reviewer",
    "implementer",
  ]);
  expect(row!.replies[0]!.payload.statedIn).toBe(rows.turnId);
  expect(row!.replies[0]!.sessionId).toBe("reviewer");
  // A decision's words are read from the commit, not typed by the agent.
  expect(row!.replies[0]!.payload.evidence[0]).toEqual({
    kind: "decision",
    path: "decisions.md",
    line: 3,
    quote: "A review would rather miss something than make something up.",
  });
  expect(
    row!.settlements.map((settlement) => settlement.payload.resolution),
  ).toEqual(["sent-to-person", "held"]);
  // The judge's export holds the conversation and nothing of how it ended or who wrote it.
  const exported = JSON.stringify(Disagreements.exportForJudging(rows.listed));
  expect(exported).toContain("There is no cache in this repository.");
  for (const hidden of [
    "sent-to-person",
    "The finding stands",
    "settledBy",
    "implementer-turn-4",
    actorOf(IMPLEMENTER),
  ])
    expect(exported).not.toContain(hidden);
});

test("the reviewer's side is refused without a turn of its own ended before the opening, and the opener never settles", async () => {
  const repo = repository();
  const location = freshLocation();
  const messages = await runOn(
    location,
    Effect.gen(function* () {
      const opened = yield* Disagreements.justifyAsCaller(
        location,
        justifyRequest(repo),
      );
      if (opened.status !== "recorded") throw new Error(opened.status);
      // A reviewer whose only turn ended after the answer was recorded.
      yield* Log.append([verdictTurn(REVIEWER, "2999-01-01T00:00:00.000Z")]);
      const late = yield* Effect.flip(
        Disagreements.settleAsCaller(location, {
          repository: repo,
          range: "main..work",
          disagreementId: opened.id,
          resolution: "held",
          reason: "It stands.",
          evidence: [],
          mask,
          override: REVIEWER,
        }),
      );
      // The opener, even with a turn of its own before the opening, cannot settle it.
      yield* Log.append([verdictTurn(IMPLEMENTER, "2026-01-01T00:00:00.000Z")]);
      const own = yield* Effect.flip(
        Disagreements.settleAsCaller(location, {
          repository: repo,
          range: "main..work",
          disagreementId: opened.id,
          resolution: "withdrawn",
          reason: "I was right.",
          evidence: [
            { kind: "lines", path: "share.ts", startLine: 1, endLine: 1 },
          ],
          mask,
          override: IMPLEMENTER,
        }),
      );
      // Nor can it reply as the reviewer.
      const posing = yield* Effect.flip(
        Disagreements.replyAsCaller(location, {
          repository: repo,
          range: "main..work",
          disagreementId: opened.id,
          as: "reviewer",
          text: "Agreed with myself.",
          evidence: [],
          mask,
          override: IMPLEMENTER,
        }),
      );
      // A person decides only what was sent to a person.
      const undecidable = yield* Effect.flip(
        Disagreements.decide(location, {
          repository: repo,
          range: "main..work",
          disagreementId: opened.id,
          person: { email: "owner@example.com" },
          resolution: "withdrawn",
          reason: "No.",
          mask,
        }),
      );
      return [late, own, posing, undecidable].map((failure) =>
        String((failure as { message?: unknown }).message),
      );
    }),
  );
  expect(messages[0]).toContain("no turn that ended before");
  expect(messages[1]).toContain("never settles it");
  expect(messages[2]).toContain("never settles it");
  expect(messages[3]).toContain("was not sent to a person");
});

test("one opening per finding and reviewed commit, one current settlement, and a withdrawal cites what showed it wrong", async () => {
  const repo = repository();
  const location = freshLocation();
  const result = await runOn(
    location,
    Effect.gen(function* () {
      yield* Log.append([verdictTurn(REVIEWER, "2026-01-01T00:00:00.000Z")]);
      const opened = yield* Disagreements.justifyAsCaller(
        location,
        justifyRequest(repo),
      );
      if (opened.status !== "recorded") throw new Error(opened.status);
      const twice = yield* Effect.flip(
        Disagreements.justifyAsCaller(
          location,
          justifyRequest(repo, { text: "A second, different justification." }),
        ),
      );
      const bareWithdrawal = yield* Effect.flip(
        Disagreements.settleAsCaller(location, {
          repository: repo,
          range: "main..work",
          disagreementId: opened.id,
          resolution: "withdrawn",
          reason: "I was wrong.",
          evidence: [],
          mask,
          override: REVIEWER,
        }),
      );
      const held = yield* Disagreements.settleAsCaller(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        resolution: "held",
        reason: "Nothing tries the old link.",
        evidence: [],
        mask,
        override: REVIEWER,
      });
      if (held.status !== "recorded") throw new Error(held.status);
      // A writer that skips the command and settles again without superseding meets the rule.
      const reviewer = actorOf(REVIEWER);
      const [turn] = (yield* Log.history({ kind: "turn.ended@1" })).map(
        ({ event }) => event.id,
      );
      const stray = yield* Effect.flip(
        Log.append([
          {
            id: mintUlid(),
            kind: "review.disagreement-settled@1",
            idempotencyKey: `stray:${mintUlid()}`,
            actor: reviewer,
            occurredAt: new Date().toISOString(),
            attribution: {
              range: {
                baseRef: "main",
                baseOid: "b".repeat(40),
                headOid: "c".repeat(40),
              },
            },
            causation: { causedBy: opened.id },
            payload: {
              resolution: "withdrawn",
              settledBy: "reviewer",
              reason: "Changed my mind.",
              evidence: [
                { kind: "lines", path: "share.ts", startLine: 1, endLine: 1 },
              ],
              statedIn: turn,
            },
          },
        ]),
      );
      // The next pass withdraws it, superseding the hold.
      const withdrawn = yield* Disagreements.settleAsCaller(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        resolution: "withdrawn",
        reason: "find() reads the table at line 2.",
        evidence: [
          { kind: "lines", path: "share.ts", startLine: 2, endLine: 2 },
        ],
        mask,
        override: REVIEWER,
      });
      const listed = yield* Disagreements.list(repo, "main..work");
      return { twice, bareWithdrawal, stray, withdrawn, listed };
    }),
  );
  expect(String(result.twice.message)).toContain(
    "already disputed at this commit",
  );
  expect(String(result.bareWithdrawal.message)).toContain(
    "a withdrawal cites what showed the finding wrong",
  );
  expect(String(result.stray.message)).toContain(
    "a later settlement supersedes that one",
  );
  expect(result.withdrawn.status).toBe("recorded");
  expect(result.listed[0]).toMatchObject({
    resolution: "withdrawn",
    settledBy: "reviewer",
  });
  expect(result.listed[0]!.settlements).toHaveLength(2);
});

test("citations resolve at the commit: lines past a file, a missing file and a condition not in force are refused; a scope disagreement reads its condition's words", async () => {
  const repo = repository();
  const location = freshLocation();
  const result = await runOn(
    location,
    Effect.gen(function* () {
      const tip = git(repo, "rev-parse", "work");
      const base = git(repo, "rev-parse", "main");
      yield* Cycles.openOrJoinCycle(
        { baseOid: base, baseRef: "main", branch: "work", branchTipOid: tip },
        Identity.UNRESOLVED_ACTOR,
        undefined,
        {
          conditions: [
            {
              text: "A revoked share link stops working at once.",
              source: "checklist",
              sourceRef: { path: "plan.md", section: null, sectionId: null },
            },
          ],
          outOfScope: [],
        },
      );
      const past = yield* Effect.flip(
        Disagreements.justifyAsCaller(
          location,
          justifyRequest(repo, {
            evidence: [
              { kind: "lines", path: "share.ts", startLine: 9, endLine: 40 },
            ],
          }),
        ),
      );
      const missing = yield* Effect.flip(
        Disagreements.justifyAsCaller(
          location,
          justifyRequest(repo, {
            evidence: [
              { kind: "lines", path: "cdn.ts", startLine: 1, endLine: 1 },
            ],
          }),
        ),
      );
      const unknown = yield* Effect.flip(
        Disagreements.justifyAsCaller(
          location,
          justifyRequest(repo, {
            subject: "scope",
            over: { kind: "condition", conditionId: "c-not-a-condition" },
          }),
        ),
      );
      const listedBefore = yield* Disagreements.list(repo, "main..work");
      const [condition] = (yield* Log.history({
        kind: "cycle.conditions-recorded@1",
      })).flatMap(({ event }) =>
        event.kind === "cycle.conditions-recorded@1"
          ? event.payload.conditions
          : [],
      );
      const scoped = yield* Disagreements.justifyAsCaller(
        location,
        justifyRequest(repo, {
          subject: "scope",
          over: { kind: "condition", conditionId: condition!.conditionId },
          evidence: [],
          text: "The plan sets the CDN aside.",
        }),
      );
      const listed = yield* Disagreements.list(repo, "main..work");
      return {
        past,
        missing,
        unknown,
        listedBefore,
        scoped,
        listed,
        condition,
      };
    }),
  );
  expect(String(result.past.message)).toContain("has 5 lines");
  expect(String(result.missing.message)).toContain("cdn.ts is not a file");
  expect(String(result.unknown.message)).toContain("is not in force");
  expect(result.listedBefore).toHaveLength(0);
  expect(result.scoped.status).toBe("recorded");
  const [row] = result.listed;
  expect(row!.branchCycle).toBe(1);
  expect(row!.cycleId).not.toBeNull();
  expect(row!.target).toEqual({
    kind: "condition",
    conditionId: result.condition!.conditionId,
  });
  expect(Disagreements.exportForJudging(result.listed)[0]!.conditions).toEqual({
    [result.condition!.conditionId]:
      "A revoked share link stops working at once.",
  });
});

test("the event shapes refuse a bug with no citation, a reviewer turn with no verdict turn, and a person sending it on", () => {
  const range = {
    baseRef: "main",
    baseOid: "b".repeat(40),
    headOid: "c".repeat(40),
  };
  const opening = {
    id: mintUlid(),
    kind: "review.disagreement-recorded@1",
    idempotencyKey: "k",
    actor: "a".repeat(64),
    occurredAt: "2026-01-01T00:00:00.000Z",
    attribution: { range, sessionId: "s" },
    payload: {
      source: "inner-loop",
      subject: "bug",
      target: { kind: "finding" },
      branchCycle: null,
      positions: {
        raised: { by: "reviewer", findingId: "e".repeat(64), ...finding },
        answered: { by: "implementer", text: "Why.", evidence: [] },
      },
    },
  };
  expect(RecordEvent.safeParse(opening).success).toBe(false);
  expect(
    RecordEvent.safeParse({
      ...opening,
      payload: {
        ...opening.payload,
        positions: {
          ...opening.payload.positions,
          answered: {
            by: "implementer",
            text: "Why.",
            evidence: finding.evidence,
          },
        },
      },
    }).success,
  ).toBe(true);
  const settled = (payload: Record<string, unknown>) =>
    RecordEvent.safeParse({
      id: mintUlid(),
      kind: "review.disagreement-settled@1",
      idempotencyKey: "k",
      actor: "a".repeat(64),
      occurredAt: "2026-01-01T00:00:00.000Z",
      attribution: { range },
      causation: { causedBy: mintUlid() },
      payload: { evidence: [], reason: "R.", ...payload },
    }).success;
  expect(settled({ resolution: "held", settledBy: "reviewer" })).toBe(false);
  expect(
    settled({
      resolution: "held",
      settledBy: "reviewer",
      statedIn: mintUlid(),
    }),
  ).toBe(true);
  expect(settled({ resolution: "sent-to-person", settledBy: "person" })).toBe(
    false,
  );
});

// Writers that skip the commands meet the same rules at append: each case below is one the commands
// already refuse before writing, so only a direct append can show the rule itself holds.
test("at append: the reviewer's turn is its own and ended before the opening, a finding is opened once per commit, only a person decides as one and never opens, and only the person who decided changes that decision", async () => {
  const repo = repository();
  const location = freshLocation();
  const result = await runOn(
    location,
    Effect.gen(function* () {
      const verdict = verdictTurn(REVIEWER, "2026-01-01T00:00:00.000Z");
      const implementerTurn = verdictTurn(
        IMPLEMENTER,
        "2026-01-01T00:00:00.000Z",
      );
      const lateTurn = verdictTurn(REVIEWER, "2999-01-01T00:00:00.000Z");
      yield* Log.append([verdict, implementerTurn, lateTurn]);
      const opened = yield* Disagreements.justifyAsCaller(
        location,
        decisionRequest(repo),
      );
      if (opened.status !== "recorded") throw new Error(opened.status);
      const opening = (yield* Log.history({
        kind: "review.disagreement-recorded@1",
      }))[0]?.event;
      if (opening?.kind !== "review.disagreement-recorded@1")
        throw new Error("no opening");
      const range = opening.attribution.range;
      const message = (failure: unknown) =>
        String((failure as { message?: unknown }).message);
      const direct = (event: Record<string, unknown>) =>
        Effect.flip(
          Log.append([
            RecordEvent.parse({
              id: mintUlid(),
              idempotencyKey: `direct:${mintUlid()}`,
              occurredAt: new Date().toISOString(),
              ...event,
            }),
          ]),
        ).pipe(Effect.map(message));
      const reviewerReply = (statedIn: string) =>
        direct({
          kind: "review.disagreement-replied@1",
          actor: actorOf(REVIEWER),
          attribution: { range, sessionId: "reviewer" },
          causation: { causedBy: opened.id },
          payload: {
            by: "reviewer",
            text: "It stands.",
            evidence: [],
            statedIn,
          },
        });
      const othersTurn = yield* reviewerReply(implementerTurn.id);
      const laterTurn = yield* reviewerReply(lateTurn.id);
      const reopened = yield* direct({
        kind: opening.kind,
        actor: opening.actor,
        attribution: opening.attribution,
        payload: opening.payload,
      });
      const sent = yield* Disagreements.settleAsCaller(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        resolution: "sent-to-person",
        reason: "Neither the code nor a decision says which wins.",
        evidence: [],
        mask,
        override: REVIEWER,
      });
      const settled = (
        actor: string,
        payload: Record<string, unknown>,
        supersedes: string,
      ) =>
        direct({
          kind: "review.disagreement-settled@1",
          actor,
          attribution: { range },
          causation: { causedBy: opened.id, supersedes },
          payload: { evidence: [], reason: "Decided.", ...payload },
        });
      const agentAsPerson = yield* settled(
        actorOf(REVIEWER),
        { resolution: "held", settledBy: "person" },
        sent.id!,
      );
      const decided = yield* Disagreements.decide(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        person: { email: "owner@example.com" },
        resolution: "held",
        reason: "The finding stands.",
        mask,
      });
      const person = Identity.humanFingerprint("owner@example.com");
      const personOpening = yield* direct({
        kind: opening.kind,
        actor: person,
        attribution: opening.attribution,
        payload: {
          ...opening.payload,
          positions: {
            ...opening.payload.positions,
            raised: {
              ...opening.payload.positions.raised,
              findingId: "f".repeat(64),
            },
          },
        },
      });
      const reviewerOverPerson = yield* settled(
        actorOf(REVIEWER),
        {
          resolution: "withdrawn",
          settledBy: "reviewer",
          statedIn: verdict.id,
          evidence: finding.evidence,
        },
        decided.id,
      );
      // Another registered person cannot change it.
      const otherPerson = yield* Effect.flip(
        Disagreements.decide(location, {
          repository: repo,
          range: "main..work",
          disagreementId: opened.id,
          person: { email: "someone-else@example.com" },
          resolution: "withdrawn",
          reason: "I disagree with the owner.",
          mask,
        }),
      ).pipe(Effect.map(message));
      // The person corrects their own decision.
      const corrected = yield* Disagreements.decide(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        person: { email: "owner@example.com" },
        resolution: "withdrawn",
        reason: "On a second read, find() is the table.",
        mask,
      });
      const listed = yield* Disagreements.list(repo, "main..work");
      return {
        othersTurn,
        laterTurn,
        reopened,
        agentAsPerson,
        personOpening,
        reviewerOverPerson,
        otherPerson,
        corrected,
        listed,
      };
    }),
  );
  expect(result.othersTurn).toContain(
    "is not a turn of this session that ended before",
  );
  expect(result.laterTurn).toContain(
    "is not a turn of this session that ended before",
  );
  expect(result.reopened).toContain("already disputed at this commit");
  expect(result.agentAsPerson).toContain(
    "Only a registered person decides as a person",
  );
  expect(result.personOpening).toContain("not by a person");
  expect(result.reviewerOverPerson).toContain(
    "only that person changes their decision",
  );
  expect(result.otherPerson).toContain(
    "only that person changes their decision",
  );
  expect(result.corrected.status).toBe("recorded");
  expect(result.listed[0]).toMatchObject({
    resolution: "withdrawn",
    settledBy: "person",
  });
  expect(result.listed[0]!.settlements).toHaveLength(3);
});

test("the library's decide is refused when its process owns an agent session, and writes nothing", async () => {
  const repo = repository();
  const location = freshLocation();
  const row = Ancestry.snapshotProcesses()?.get(process.pid);
  if (row === undefined)
    throw new Error("the process table can't be read here");
  const result = await runOn(
    location,
    Effect.gen(function* () {
      yield* Log.append([verdictTurn(REVIEWER, "2026-01-01T00:00:00.000Z")]);
      const opened = yield* Disagreements.justifyAsCaller(
        location,
        decisionRequest(repo),
      );
      if (opened.status !== "recorded") throw new Error(opened.status);
      yield* Disagreements.settleAsCaller(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        resolution: "sent-to-person",
        reason: "Neither the code nor a decision says which wins.",
        evidence: [],
        mask,
        override: REVIEWER,
      });
      // This process now owns a live agent session, as an agent calling the library would.
      yield* Sessions.writeSession(location, {
        version: 1,
        harness: "claude-code",
        sessionId: "agent",
        actorId: actorOf("claude-code:agent"),
        owner: Ancestry.identityOf(row),
      });
      const before = (yield* Log.history({})).length;
      const refused = yield* Effect.flip(
        Disagreements.decide(location, {
          repository: repo,
          range: "main..work",
          disagreementId: opened.id,
          person: { email: "owner@example.com" },
          resolution: "held",
          reason: "It stands.",
          mask,
        }),
      );
      const after = (yield* Log.history({})).length;
      return { refused: String(refused.message), before, after };
    }),
  );
  expect(result.refused).toContain("runs inside an agent session");
  expect(result.after).toBe(result.before);
});

test("a bug is never sent to a person, through the command or a direct append", async () => {
  const repo = repository();
  const location = freshLocation();
  const result = await runOn(
    location,
    Effect.gen(function* () {
      const verdict = verdictTurn(REVIEWER, "2026-01-01T00:00:00.000Z");
      yield* Log.append([verdict]);
      const opened = yield* Disagreements.justifyAsCaller(
        location,
        justifyRequest(repo),
      );
      if (opened.status !== "recorded") throw new Error(opened.status);
      const command = yield* Effect.flip(
        Disagreements.settleAsCaller(location, {
          repository: repo,
          range: "main..work",
          disagreementId: opened.id,
          resolution: "sent-to-person",
          reason: "Let the owner say.",
          evidence: [],
          mask,
          override: REVIEWER,
        }),
      );
      const opening = (yield* Log.history({
        kind: "review.disagreement-recorded@1",
      }))[0]?.event;
      if (opening?.kind !== "review.disagreement-recorded@1")
        throw new Error("no opening");
      const direct = yield* Effect.flip(
        Log.append([
          RecordEvent.parse({
            id: mintUlid(),
            kind: "review.disagreement-settled@1",
            idempotencyKey: `direct:${mintUlid()}`,
            actor: actorOf(REVIEWER),
            occurredAt: new Date().toISOString(),
            attribution: { range: opening.attribution.range },
            causation: { causedBy: opened.id },
            payload: {
              resolution: "sent-to-person",
              settledBy: "reviewer",
              reason: "Let the owner say.",
              evidence: [],
              statedIn: verdict.id,
            },
          }),
        ]),
      );
      // Nor when it would supersede a settlement the reviewer made first.
      const held = yield* Disagreements.settleAsCaller(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        resolution: "held",
        reason: "Nothing tries the old link.",
        evidence: [],
        mask,
        override: REVIEWER,
      });
      if (held.status !== "recorded") throw new Error(held.status);
      const superseding = yield* Effect.flip(
        Disagreements.settleAsCaller(location, {
          repository: repo,
          range: "main..work",
          disagreementId: opened.id,
          resolution: "sent-to-person",
          reason: "On reflection, let the owner say.",
          evidence: [],
          mask,
          override: REVIEWER,
        }),
      );
      const listed = yield* Disagreements.list(repo, "main..work");
      return {
        superseding: String(superseding.message),
        command: String(command.message),
        direct: String((direct as { message?: unknown }).message),
        listed,
      };
    }),
  );
  expect(result.command).toContain("A bug is always the reviewer's to settle");
  expect(result.direct).toContain("A bug is always the reviewer's to settle");
  expect(result.superseding).toContain(
    "A bug is always the reviewer's to settle",
  );
  expect(result.listed[0]!.settlements).toHaveLength(1);
  expect(result.listed[0]!.resolution).toBe("held");
});

test("a turn's conditions are read from the cycle it was recorded in, so a reply citing a later cycle's condition keeps its words", async () => {
  const repo = repository();
  const location = freshLocation();
  const tip = git(repo, "rev-parse", "work");
  const base = git(repo, "rev-parse", "main");
  const cycle = (text: string) =>
    Cycles.openOrJoinCycle(
      { baseOid: base, baseRef: "main", branch: "work", branchTipOid: tip },
      Identity.UNRESOLVED_ACTOR,
      undefined,
      {
        conditions: [
          {
            text,
            source: "checklist",
            sourceRef: { path: "plan.md", section: null, sectionId: null },
          },
        ],
        outOfScope: [],
      },
    );
  const conditionsOf = (cycleId: string) =>
    Effect.map(
      Log.history({ kind: "cycle.conditions-recorded@1" }),
      (history) =>
        history.flatMap(({ event }) =>
          event.kind === "cycle.conditions-recorded@1" &&
          event.attribution.cycleId === cycleId
            ? event.payload.conditions
            : [],
        ),
    );
  const result = await runOn(
    location,
    Effect.gen(function* () {
      const first = yield* cycle("A revoked share link stops working at once.");
      const [old] = yield* conditionsOf(first.cycleId);
      const opened = yield* Disagreements.justifyAsCaller(
        location,
        justifyRequest(repo, {
          subject: "scope",
          over: { kind: "condition", conditionId: old!.conditionId },
          evidence: [],
          text: "The plan sets the CDN aside.",
        }),
      );
      if (opened.status !== "recorded") throw new Error(opened.status);
      // Past the idle days, the branch's next read opens a second cycle with a new condition.
      const second = yield* Effect.gen(function* () {
        yield* TestClock.setTime(
          Date.now() + Duration.toMillis(Duration.days(8)),
        );
        return yield* cycle("A revoked link is refused by the CDN too.");
      }).pipe(Effect.provide(TestClock.layer()));
      if (!second.opened) throw new Error("no second cycle");
      const [added] = yield* conditionsOf(second.cycleId);
      const replied = yield* Disagreements.replyAsCaller(location, {
        repository: repo,
        range: "main..work",
        disagreementId: opened.id,
        as: "implementer",
        text: "The new plan names the CDN, and the edge purge covers it.",
        evidence: [{ kind: "condition", conditionId: added!.conditionId }],
        mask,
        override: IMPLEMENTER,
      });
      if (replied.status !== "recorded") throw new Error(replied.status);
      const listed = yield* Disagreements.list(repo, "main..work");
      return { listed, old: old!, added: added!, second: second.cycleId };
    }),
  );
  const [row] = result.listed;
  expect(row!.replies[0]!.cycleId).toBe(result.second);
  expect(Disagreements.exportForJudging(result.listed)[0]!.conditions).toEqual({
    [result.old.conditionId]: "A revoked share link stops working at once.",
    [result.added.conditionId]: "A revoked link is refused by the CDN too.",
  });
});
