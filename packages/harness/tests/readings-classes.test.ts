import { expect, test } from "bun:test";
import { recordedLane } from "../src/lane-rule.ts";
import {
  ANSWER_BOUNDS,
  AssessAnswer,
  LaneReviewAnswer,
  assessExpand,
  assessIssues,
  laneReviewExpand,
  laneReviewIssues,
  problemCounts,
  readingIndex,
  type Anchor,
  type AssessJudgement,
  type LaneReviewJudgement,
} from "../src/readings/answers.ts";
import { REMOVED_TEXT } from "../src/readings/code-facts.ts";
import { decideSection } from "../src/readings/decide.ts";
import { planReadings } from "../src/readings/plan.ts";
import { renderReading } from "../src/readings/reading.ts";
import {
  AssessStored,
  LaneReviewStored,
  assessOutcomes,
  assessStep,
  laneReviewOutcomes,
  laneReviewStep,
} from "../src/readings/steps.ts";
import type { AgentResult } from "../src/pi/stages/agent.ts";
import { zeroUsage } from "../src/route.ts";
import {
  PARSER_ASSESS,
  PARSER_READING,
  PARSER_REVIEW,
  inputFor,
  judgementFor,
  mixedRange,
} from "./fixtures/readings.ts";

const decisionOf = (
  judgement: AssessJudgement,
  verdict: LaneReviewJudgement["verdict"],
) =>
  decideSection({
    ...inputFor({}),
    assess: { judged: true, judgement },
    review: { judged: true, judgement: { verdict } },
  });

const parser = readingIndex(PARSER_READING);
const anchor = (startLine: number, endLine: number): Anchor => ({
  path: "src/a.ts",
  side: "new",
  startLine,
  endLine,
});

test("sections in one class share evidence and keep their own requirement anchors", () => {
  expect(assessIssues(PARSER_ASSESS, parser)).toEqual([]);
  const callers = {
    factor: "connections",
    finding: "Two callers.",
    cites: ["src/a.ts:new:12-14", "src/a.ts:new:52-52"],
    uncited: false,
  };
  const parses = (
    ...anchors: Anchor[]
  ): AssessJudgement["easeOfValidation"] => ({
    level: "easy",
    requirements: [
      {
        requirement: "Empty lists parse.",
        cites: ["src/a.ts:new:12-12", "src/a.ts:new:55-58"],
        proof: ["p1"],
        kinds: ["test-run"],
        agree: true,
        testable: true,
        untested: "",
        anchors,
      },
    ],
  });
  const shared: AssessJudgement = {
    complexity: { level: "low", factors: [callers] },
    easeOfValidation: parses(),
    codeFactors: [],
    movement: [],
    lean: null,
    gaps: [],
    impact: [],
  };
  expect(assessExpand(PARSER_ASSESS, parser)).toStrictEqual([
    {
      section: 0,
      key: "k0",
      judgement: { ...shared, easeOfValidation: parses(anchor(12, 12)) },
    },
    {
      section: 1,
      key: "k1",
      judgement: {
        ...shared,
        complexity: {
          level: "high",
          factors: [
            callers,
            {
              factor: "security",
              finding: "Parses untrusted input.",
              cites: ["src/a.ts:new:33-33"],
              uncited: false,
            },
          ],
        },
        lean: { lane: "agentic", reason: "Tests cover it." },
        impact: [
          {
            effect: "narrowed",
            text: "Accepts fewer inputs.",
            cites: ["src/a.ts:old:31-31"],
          },
        ],
      },
    },
    {
      section: 2,
      key: "k2",
      judgement: { ...shared, easeOfValidation: parses(anchor(55, 58)) },
    },
    {
      section: 3,
      key: "k3",
      judgement: {
        ...shared,
        complexity: { level: "low", factors: [] },
        easeOfValidation: {
          level: "hard",
          requirements: [
            {
              requirement: "Errors keep their message.",
              cites: ["src/a.ts:new:72-72"],
              proof: [],
              kinds: ["log"],
              agree: false,
              testable: false,
              untested: "No error path is reachable.",
              anchors: [anchor(72, 72)],
            },
          ],
        },
        gaps: [
          {
            axis: "ease-of-validation",
            kind: "callers",
            detail: "The caller is not shown.",
          },
        ],
      },
    },
  ] satisfies ReturnType<typeof assessExpand>);
});

test("verdict lists share file proof and keep comments and uncertainty on the right sections", () => {
  expect(laneReviewIssues(PARSER_REVIEW, parser)).toEqual([]);
  const approved: LaneReviewJudgement = {
    checked: "Read the parser and its callers.",
    rows: [
      {
        row: "r1",
        status: "no-evidence",
        cites: [],
        reading: "Only a test run covers empty lists.",
      },
    ],
    fileProofs: 1,
    rowProofs: [
      {
        row: "r1",
        state: "thin",
        proofIds: ["p1"],
        proofNote: "One kind of proof alone: a test run.",
      },
    ],
    verdict: "approve",
    comments: [],
    unsure: [],
  };
  expect(laneReviewExpand(PARSER_REVIEW, parser)).toStrictEqual([
    {
      section: 0,
      key: "k0",
      judgement: {
        ...approved,
        verdict: "request-changes",
        comments: [
          {
            ...anchor(12, 13),
            kind: "defect",
            text: "Returns null on an empty list.",
            cites: ["src/a.ts:new:12-12"],
            fails: "An empty list throws later.",
            row: null,
          },
        ],
      },
    },
    { section: 1, key: "k1", judgement: approved },
    {
      section: 2,
      key: "k2",
      judgement: {
        ...approved,
        comments: [
          {
            ...anchor(51, 51),
            kind: "impact",
            effect: "changed",
            text: "Counts differently.",
            cites: [],
            fails: "",
            row: null,
          },
        ],
      },
    },
    {
      section: 3,
      key: "k3",
      judgement: {
        ...approved,
        verdict: "unsure",
        unsure: ["Could not see the caller."],
      },
    },
  ] satisfies ReturnType<typeof laneReviewExpand>);
});

test("an unconfirmed objection and an unsure verdict leave the section for a person", () => {
  const assessed = assessExpand(PARSER_ASSESS, parser);
  const reviewed = laneReviewExpand(PARSER_REVIEW, parser);
  const entries = assessed.map(({ judgement }, at) => {
    const review = reviewed[at];
    if (!review) throw new Error("Missing section verdict");
    const decision = decisionOf(judgement, review.judgement.verdict);
    if (!decision.settled) throw new Error("Unsettled section");
    expect(decision.verdict).toBe(decision.entry.verdict);
    return decision.entry;
  });
  expect(entries.map(({ lane }) => lane.judged)).toEqual([
    "agentic",
    "agentic",
    "agentic",
    "human-suggested",
  ]);
  expect(entries.map(({ lane }) => lane.applied)).toEqual([
    "human-required",
    "agentic",
    "agentic",
    "human-required",
  ]);
  expect(entries.map(({ verdict }) => verdict)).toEqual([
    null,
    "approve",
    "approve",
    null,
  ]);
  expect(entries.map(({ undecided }) => undecided ?? null)).toEqual([
    { cause: "disagreed", reading: "verify" },
    null,
    null,
    { cause: "unsure", reading: "lane-review" },
  ]);
  expect(
    entries.map(
      ({ assess }) => assess?.easeOfValidation.requirements[0]?.proofState,
    ),
  ).toEqual(["thin", "thin", "thin", "missing"]);
});

const build = () => {
  const range = mixedRange();
  const plan = planReadings({
    hunks: range.hunks,
    structures: range.structures,
    excluded: range.excluded,
  });
  const hunks = new Map(range.hunks.map((hunk) => [hunk.hunkId, hunk]));
  const group = plan.groups[0]!.id;
  const sources = { hunks, structures: range.structures };
  const assessReading = renderReading(plan, group, {
    for: "assess",
    ...sources,
  });
  const reviewReading = renderReading(plan, group, {
    for: "lane-review",
    ...sources,
  });
  const assess = assessStep({ stage: "verify", reading: assessReading });
  const review = laneReviewStep({
    stage: "verify",
    reading: reviewReading,
    goal: { goal: "Let callers count parsed items.", doneWhen: [] },
    tools: [],
    keys: { frame: "frame-a", manifest: "manifest-a" },
  });
  const numbers = assessReading.index.sections.map((s) => s.index);
  const files = reviewReading.index.files.map((f) => f.index);
  return {
    plan,
    assess,
    review,
    numbers,
    files,
    keys: [...assessReading.sectionKeys],
    assessIndex: assessReading.index,
    reviewIndex: reviewReading.index,
  };
};

const result = <O>(output: O): AgentResult<O> => ({
  agent: "reading.test",
  stage: "verify",
  status: "submitted",
  output,
  endedBy: "submit",
  turnsUsed: 1,
  turnLimit: 2,
  finalGeneration: false,
  usage: zeroUsage,
  costUsd: null,
  resumedTurns: 0,
  restarted: false,
  modelCalls: 1,
});

const cls = (S: ReadonlyArray<number>, c: "l" | "h" = "l") => ({
  S: [...S],
  c,
  v: "e" as const,
  F: [],
  R: [],
  person: null,
  gaps: null,
});

const reviewOf = (
  files: ReadonlyArray<number>,
  sections: { a: Array<number>; r: Array<number>; u: Array<number> },
) => ({
  files: files.map((f) => ({
    f,
    checked: "Read the rows and callers.",
    rows: null,
  })),
  sections,
  comments: [],
  unsure: [],
});

// An omitted section is never approved by omission.
test("a section in no class, and one in two, are reported, sent back, and then not judged: never judged by default", () => {
  const { plan, assess, review, numbers, files, keys } = build();
  expect(numbers.length).toBeGreaterThan(3);
  // The first class is the default most sections share; section 2 is in none, section 3 in two.
  const answer = {
    factors: [],
    requirements: [],
    impact: [],
    classes: [cls(numbers.filter((s) => s !== 2)), cls([3], "h")],
  };
  expect(assess.spec.check!(answer)).toEqual([
    "Section 2 is in no class; list every section in exactly one class.",
    "Section 3 is listed 2 times; list it once, in exactly one class.",
  ]);
  // After the one resend, code's repair stands: both are unanswered, never given the default.
  const stored = AssessStored.parse(
    assess.compose({
      ...result(assess.spec.repair!(answer)),
      repairedFrom: answer,
    }),
  );
  expect(stored.problems.first).toEqual({
    "missing-row": 1,
    "duplicate-row": 1,
  });
  expect(stored.unanswered).toEqual([keys[1]!, keys[2]!]);
  const outcomes = assessOutcomes(stored, plan);
  expect(outcomes.map(({ outcome }) => outcome.judged)).toEqual(
    numbers.map((s) => s !== 2 && s !== 3),
  );
  expect(outcomes[1]!.outcome).toEqual({ judged: false, cause: "failed" });
  expect(outcomes[2]!.outcome).toEqual({ judged: false, cause: "failed" });

  // The Lane review: section 2 under no verdict, section 3 under two.
  const reviewAnswer = reviewOf(files, {
    a: numbers.filter((s) => s !== 2),
    r: [],
    u: [3],
  });
  expect(review.spec.check!(reviewAnswer)).toEqual([
    "Section 2 has no verdict; list it once, under a, r or u.",
    "Section 3 is listed 2 times; list it once, under one of a, r or u.",
  ]);
  const reviewed = LaneReviewStored.parse(
    review.compose({
      ...result(review.spec.repair!(reviewAnswer)),
      repairedFrom: reviewAnswer,
    }),
  );
  expect(reviewed.unanswered).toEqual([keys[1]!, keys[2]!]);
  expect(
    laneReviewOutcomes(reviewed, plan).map(({ outcome }) =>
      outcome.judged ? outcome.judgement.verdict : outcome.cause,
    ),
  ).toEqual(numbers.map((s) => (s === 2 || s === 3 ? "failed" : "approve")));
});

// A stray index lands no judgement on another section.
test("an index that is not a section of the reading is reported and judges nothing", () => {
  const { plan, assess, review, numbers, files, assessIndex, reviewIndex } =
    build();
  const clean = {
    factors: [],
    requirements: [],
    impact: [],
    classes: [cls(numbers), cls([], "h")],
  };
  // A stray 99 in a class of its own and in the shared one, and a stray 0 (sections count from 1).
  const stray = {
    ...clean,
    classes: [cls([...numbers, 99]), cls([0, 99], "h")],
  };
  expect(
    assessIssues(stray, assessIndex).map((p) => [p.class, p.text]),
  ).toEqual([
    [
      "unknown-section",
      "Class 0 lists section 99, which this reading does not list.",
    ],
    [
      "unknown-section",
      "Class 1 lists section 0, which this reading does not list.",
    ],
    [
      "unknown-section",
      "Class 1 lists section 99, which this reading does not list.",
    ],
  ]);
  // Every listed section has the judgement of the class that lists it, and only those sections.
  expect(assessExpand(stray, assessIndex)).toEqual(
    assessExpand(clean, assessIndex),
  );
  expect(
    assessExpand(stray, assessIndex).every(
      (s) => s.judgement.complexity.level === "low",
    ),
  ).toBe(true);
  const stored = AssessStored.parse(
    assess.compose({
      ...result(assess.spec.repair!(stray)),
      repairedFrom: stray,
    }),
  );
  expect(stored.unanswered).toEqual([]);
  expect(assessOutcomes(stored, plan).every((o) => o.outcome.judged)).toBe(
    true,
  );

  const reviewClean = reviewOf(files, { a: numbers, r: [], u: [] });
  const reviewStray = reviewOf(files, { a: numbers, r: [99], u: [0] });
  expect(problemCounts(laneReviewIssues(reviewStray, reviewIndex))).toEqual({
    "unknown-section": 2,
  });
  expect(laneReviewExpand(reviewStray, reviewIndex)).toEqual(
    laneReviewExpand(reviewClean, reviewIndex),
  );
  expect(review.spec.check!(reviewStray).length).toBe(2);
});

test("27 sections fit in 217 characters of classes and 92 characters of verdict lists", () => {
  const numbers = Array.from({ length: 27 }, (_, at) => at + 1);
  const odd = [5, 17];
  // Measured as the strict answer schema reads it, inside a whole answer: a required key added to a
  // class grows the measured figure, and a value the schema refuses fails here.
  const classes = AssessAnswer.parse({
    ...PARSER_ASSESS,
    classes: [
      { ...cls(numbers.filter((s) => !odd.includes(s))), F: [0], R: [0] },
      { ...cls(odd, "h"), v: "h", F: [0, 1], R: [0, 1] },
    ],
  }).classes;
  // Two 64-character classes, 16 for factor and requirement indexes, 70 for sections,
  // and three array delimiters. Estimate tokens at four characters each.
  const BOUND = 217;
  expect(JSON.stringify(cls([])).length).toBe(64);
  const written = JSON.stringify(classes).length;
  expect(written).toBeLessThanOrEqual(BOUND);
  expect(written / 4 / numbers.length).toBeLessThan(2.1);

  // The Lane review's lists: {"a":[],"r":[],"u":[]} is 22 characters, then 45 digits and at most 25
  // commas: 92 characters, 23 tokens, 0.85 tokens per section.
  const listsOf = (sections: unknown) =>
    LaneReviewAnswer.parse({
      files: [],
      sections,
      comments: [],
      unsure: [],
    }).sections;
  const lists = listsOf({
    a: numbers.filter((s) => !odd.includes(s)),
    r: [5],
    u: [17],
  });
  expect(JSON.stringify(lists).length).toBeLessThanOrEqual(92);
  expect(
    JSON.stringify(
      listsOf({ a: numbers.filter((s) => s !== 5), r: [5], u: [] }),
    ).length,
  ).toBeLessThanOrEqual(92);
});

test("a full 27-section assessment fits its budget without clipping or unresolved citations", () => {
  const numbers = Array.from({ length: 27 }, (_, at) => at + 1);
  const odd = [5, 17];
  // Cites as long as a reading of 16 files with four-digit lines gives them, two an item (the cap).
  const cites = ["12n1200-1240", "12n1300-1340"];
  const text = (bound: number) => "x".repeat(bound);
  const B = ANSWER_BOUNDS;
  // Parsed through the strict answer schema: a required key added anywhere grows the figure, and a
  // value the schema refuses fails here.
  const answer = AssessAnswer.parse({
    factors: [
      { f: "dependency-position", t: text(B.factorText), cites },
      { f: "architectural-role", t: text(B.factorText), cites },
    ],
    requirements: Array.from({ length: 3 }, () => ({
      t: text(B.requirementText),
      kinds: ["test-run", "static-analysis"],
      cites,
      testable: true,
      untested: "",
      proof: [],
      agree: true,
    })),
    impact: [{ s: 17, effect: "narrowed", t: text(B.impactText), cites }],
    classes: [
      { ...cls(numbers.filter((s) => !odd.includes(s))), F: [0], R: [0, 1] },
      {
        ...cls(odd, "h"),
        v: "h",
        F: [0, 1],
        R: [0, 1, 2],
        gaps: [
          {
            axis: "ease-of-validation",
            kind: text(B.gapKind),
            t: text(B.gapText),
          },
        ],
      },
    ],
  });
  // The bound, derived, in characters of the compact JSON:
  // - two cites: 2 x (12 + 2 quotes) + 1 comma = 29;
  // - a factor: {"f":"","t":"","cites":[]} is 26, + a kind of at most 19 + 80 + 29 = 154; two in
  //   brackets with a comma, 311;
  // - a requirement: {"t":"","kinds":[],"cites":[],"testable":true,"untested":"","proof":[],
  //   "agree":true} is 84, + 90 + two kinds (28) + 29 = 231; three, 697;
  // - the impact entry: {"s":17,"effect":"narrowed","t":"","cites":[]} is 46, + 90 + 29 = 165; in
  //   brackets, 167;
  // - the classes: the shared one 64 (its skeleton) + 25 section numbers (42 digits, 24 commas) +
  //   F's 1 + R's 3 = 134; the other 64 - 4 (null) + the gap in brackets (2 + 46 + 40 + 60) + S's 4
  //   + F's 3 + R's 5 = 220; in brackets with a comma, 357;
  // - the answer: {"factors":[],"requirements":[],"impact":[],"classes":[]} is 57, less the 8
  //   characters of its empty brackets, + 311 + 697 + 167 + 357 = 1,581.
  // 1,581 characters is about 395 tokens at four characters a token: 14.6 tokens per section,
  // reasoning not counted.
  const BOUND = 1581;
  const written = JSON.stringify(answer).length;
  expect(written).toBeLessThanOrEqual(BOUND);
  // The derivation is not slack: the answer measured is within a character of it.
  expect(BOUND - written).toBeLessThanOrEqual(1);
  expect(written / 4 / numbers.length).toBeLessThan(14.7);
  // Nothing in it is over a cap or a bound, and every cite resolves: it is a typical answer, read
  // whole, not a clipped one.
  const index = readingIndex({
    files: Array.from({ length: 16 }, (_, at) => ({
      index: at + 1,
      path: `src/f${at + 1}.ts`,
      rows: [],
    })),
    sections: numbers.map((s) => ({
      index: s,
      key: `k${s}`,
      file: 12,
      owned: [{ side: "new" as const, startLine: 1200, endLine: 1400 }],
    })),
    facts: [],
    proofs: [],
  });
  expect(problemCounts(assessIssues(answer, index))).toEqual({});
});

// A fact written for every section must not turn the "cited evidence" rule into a constant, and
// moving facts from the model to code never lets a level through with no evidence.
test("code's factors are stored beside the model's with their fact cites, and never count as evidence for a level", () => {
  const { plan, assess, numbers, assessIndex } = build();
  const sectionOf = (path: string, name: string) => {
    const section = plan.sections.find(
      (s) => s.path === path && s.name === name,
    )!;
    return assessIndex.sections.find((s) => s.key === section.key)!;
  };
  const drop = sectionOf("src/old.ts", "drop");
  const helper = sectionOf("src/parse.ts", "helper");
  const answer = {
    factors: [],
    requirements: [],
    impact: [],
    classes: [cls(numbers)],
  };
  const stored = AssessStored.parse(assess.compose(result(answer)));
  // The stored answer holds only what the model wrote: code's factors are not in it.
  expect(JSON.stringify(stored.answer)).not.toContain(".size");
  const outcome = (key: string) =>
    assessOutcomes(stored, plan).find((o) => o.key === key)!.outcome;
  const dropped = outcome(drop.key);
  if (!dropped.judged) throw new Error("drop was not judged");
  // In their own field, with their plan-fact cites; the factors the lane rule reads hold only the
  // model's (none here).
  expect(dropped.judgement.codeFactors).toEqual([
    {
      factor: "size",
      finding: "0 lines added and 3 lines removed.",
      cites: [`${drop.key}.size`],
    },
    {
      factor: "removal",
      finding: "It removes a declaration that only the base has.",
      cites: [`${drop.key}.declaration`, `${drop.key}.old-side-only`],
    },
  ]);
  expect(dropped.judgement.complexity.factors).toEqual([]);
  expect(dropped.judgement.impact).toEqual([
    {
      effect: "removed",
      text: REMOVED_TEXT,
      cites: [`${drop.key}.declaration`, `${drop.key}.old-side-only`],
    },
  ]);
  const helped = outcome(helper.key);
  if (!helped.judged) throw new Error("helper was not judged");
  expect(helped.judgement.codeFactors.map((f) => f.factor)).toEqual(["size"]);
  expect(helped.judgement.impact).toEqual([]);

  // The evidence rule: a section judged high and hard with a gap stays human-required only when
  // cited evidence places it there; otherwise the gap lowers it to human-suggested.
  const base = judgementFor("human-required");
  const highHard = (
    factors: AssessJudgement["complexity"]["factors"],
    codeFactors: AssessJudgement["codeFactors"],
  ): AssessJudgement => ({
    ...base,
    complexity: { level: "high", factors },
    codeFactors,
    gaps: [{ axis: "complexity", kind: "callers", detail: "Not shown." }],
  });
  const laneWith = (judgement: AssessJudgement) => {
    const decided = decisionOf(judgement, "approve");
    if (!decided.settled) throw new Error("not settled");
    return {
      lane: decided.entry.lane.applied,
      note: recordedLane(decided.entry, inputFor({}).section.added).note,
    };
  };
  // Model factors uncited or absent: lowered, whatever code's factors say.
  const bare = readingIndex({
    files: [{ index: 1, path: "src/a.ts", rows: [] }],
    sections: [
      {
        index: 1,
        key: "k1",
        file: 1,
        owned: [{ side: "new", startLine: 1, endLine: 2 }],
      },
    ],
    facts: [],
    proofs: [],
  });
  const [uncited] = assessExpand(
    {
      factors: [{ f: "connections", t: "Two callers.", cites: ["9n99"] }],
      requirements: [],
      impact: [],
      classes: [{ ...cls([1], "h"), v: "h", F: [0] }],
    },
    bare,
  );
  expect(uncited!.judgement.complexity.factors).toEqual([
    {
      factor: "connections",
      finding: "Two callers.",
      cites: [],
      uncited: true,
    },
  ]);
  for (const factors of [uncited!.judgement.complexity.factors, []])
    for (const codeFactors of [[], dropped.judgement.codeFactors]) {
      const lowered = laneWith(highHard(factors, codeFactors));
      expect(lowered.lane).toBe("human-suggested");
      expect(lowered.note).not.toContain("cited evidence");
    }
  // The model wrote a cited size factor, as the reason the class is high: it stays human-required.
  const [sized] = assessExpand(
    {
      factors: [
        { f: "size", t: "Rewrites the whole parser.", cites: ["1n1-2"] },
      ],
      requirements: [],
      impact: [],
      classes: [{ ...cls([1], "h"), v: "h", F: [0] }],
    },
    bare,
  );
  expect(sized!.judgement.complexity.factors).toEqual([
    {
      factor: "size",
      finding: "Rewrites the whole parser.",
      cites: ["src/a.ts:new:1-2"],
      uncited: false,
    },
  ]);
  const held = laneWith(highHard(sized!.judgement.complexity.factors, []));
  expect(held.lane).toBe("human-required");
  expect(held.note).toContain("cited evidence places it high and hard");
});
