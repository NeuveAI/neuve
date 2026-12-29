// Why: a condition's id is what a proof record names, so it must be written once per cycle, hold
// the plan's words exactly, and stay the same for the same words across a branch's cycles. A list
// written twice, a line cut at the candidate length, or an id minted afresh at each cycle would
// each leave proof recorded before a review naming nothing the review judges.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Layer } from "effect";
import type { FileSystem } from "effect/FileSystem";
import type { SqlClient } from "effect/sql/SqlClient";
import {
  Blobs,
  Computations,
  Conditions,
  Cycles,
  Identity,
  JobQueue,
  Log,
  Proofs,
  Store,
  storeLocationIn,
} from "@neuve/records-core";
import { MAX_CYCLE_CONDITIONS_BYTES } from "@neuve/records-schema";
import { checklistOf, suppliedList } from "../src/checklist.ts";
import {
  conditionsJudged,
  overallFigure,
  selectedSource,
} from "../src/conditions.ts";
import { defaultConfig } from "../src/config.ts";
import { claimVerifyStep } from "../src/readings/claims.ts";
import { requestReview } from "../src/request.ts";
import { VERIFY_INPUT_CHARS } from "../src/verify.ts";
import { keepScopeText } from "../src/scope-storage.ts";
import {
  conditionIntroductions,
  keepLocalScope,
  readLocalScope,
  statedScope,
} from "../src/scope.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const LONG = `The greeting stays on one line, ${"whatever the name holds, ".repeat(20)}and says so when it cannot.`;

const fixture = () => {
  const repository = mkdtempSync(join(tmpdir(), "neuve-conditions-"));
  roots.push(repository);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", repository, ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git("init", "-q", "-b", "feature");
  git("config", "user.email", "git@example.test");
  git("config", "user.name", "Git User");
  const commit = (text: string) => {
    writeFileSync(join(repository, "file.txt"), text);
    git("add", "file.txt");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  const base = commit("base");
  const head = commit("review head");
  const location = storeLocationIn(join(repository, ".git"));
  const stated = (
    lines: ReadonlyArray<string>,
    source: "checklist" | "request-digest" = "checklist",
  ): Conditions.StatedScope => ({
    conditions: checklistOf(
      `# Plan\n\n## Done when\n\n${lines.map((line) => `- ${line}`).join("\n")}\n`,
    ).conditions.map((item) => ({
      text: item.text,
      source,
      sourceRef: {
        path: source === "checklist" ? "plan.md" : "digest.md",
        section: item.heading,
        sectionId: null,
      },
    })),
    outOfScope: [],
  });
  const read = (
    lines?: ReadonlyArray<string>,
    from = base,
    source: "checklist" | "request-digest" = "checklist",
  ) =>
    Cycles.openOrJoinCycle(
      {
        baseOid: from,
        baseRef: from,
        branch: "feature",
        branchTipOid: git("rev-parse", "refs/heads/feature"),
      },
      Identity.UNRESOLVED_ACTOR,
      undefined,
      lines === undefined ? undefined : stated(lines, source),
    );
  const request = (target = head, from = base) =>
    requestReview({
      repository,
      location,
      range: `${from}..${target}`,
      requester: { _tag: "Unresolved" },
      frozenConfig: defaultConfig(),
    });
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | SqlClient
      | FileSystem
      | Blobs.BlobStore
      | Computations.ComputationStore
      | JobQueue.JobQueue
    >,
  ) =>
    Effect.runPromise(
      Store.prepareForWrite.pipe(
        Effect.andThen(effect),
        Effect.provide(
          Layer.mergeAll(
            JobQueue.layer,
            Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
          ),
        ),
        Effect.provide(Store.layer(location, { create: true })),
        Effect.provide(BunFileSystem.layer),
      ),
    );
  const events = () =>
    run(Log.history({ kind: "cycle.conditions-recorded@1", limit: 50 })).then(
      (rows) =>
        rows.flatMap(({ event }) =>
          event.kind === "cycle.conditions-recorded@1" ? [event] : [],
        ),
    );
  return {
    repository,
    location,
    base,
    head,
    commit,
    git,
    read,
    request,
    run,
    events,
  };
};

test("the checklist finder gives each line whole, and what the plan leaves out", () => {
  const plan = `# Plan\n\n## Done when\n\n- [ ] First line.\n- ${LONG}\n\nProse is no item.\n\n## Out of scope\n\n- Localising.\n\n## Notes\n\n- Not a condition.\n`;
  expect(checklistOf(plan).conditions.map((item) => item.text)).toEqual([
    "First line.",
    LONG,
  ]);
  expect(checklistOf(plan).outOfScope.map((item) => item.text)).toEqual([
    "Localising.",
  ]);
  // Only an exact, complete list is redundant. A qualification or a change of order matters.
  const lists = {
    conditions: checklistOf(plan).conditions,
    outOfScope: checklistOf(plan).outOfScope,
  };
  expect(suppliedList(plan, lists)).toBeUndefined();
  expect(
    suppliedList(`## Done when\n- [ ] First line.\n- ${LONG}`, lists),
  ).toBe("conditions");
  expect(
    suppliedList(`## Done when\n- ${LONG}\n- First line.`, lists),
  ).toBeUndefined();
  expect(suppliedList("## Out of scope\n- Localising.", lists)).toBe(
    "out-of-scope",
  );
});

// A title can mention exclusions or acceptance without assigning the lists below it.
test.each([
  ["Warn when a file is out of scope", "Done when", "Out of scope"],
  ["Scope and non-goals", "Scope and Done when", "Non-goals"],
  ["Numbered plan", "1. Acceptance criteria", "2. Out of scope"],
  ["Guest access", "User acceptance criteria", "Hosted — Out of scope"],
  ["Caller limits", "Local · Acceptance", "Hosted: Not in scope"],
  [
    "Improve payment acceptance rates",
    "Acceptance on a named, packaged build",
    "Not in scope for this release",
  ],
])(
  "a named plan keeps %s as context for its checklist",
  (title, wanted, excluded) => {
    const plan = [
      "# " + title,
      "## Background",
      "- The last release had a known issue.",
      "## " + wanted,
      "- Show the warning.",
      "## " + excluded,
      "### Acceptance for hosted callers",
      "- Change the receipt.",
    ].join("\n");
    const scope = checklistOf(plan);
    expect(scope.conditions).toMatchObject([
      { text: "Show the warning.", heading: `${title} · ${wanted}` },
    ]);
    expect(scope.outOfScope).toMatchObject([
      {
        text: "Change the receipt.",
        heading: `${title} · ${excluded} · Acceptance for hosted callers`,
      },
    ]);
  },
);

// The heading is matched as the reader sees it. The source reference keeps the original title.
test.each(["Explicitly out of scope", "**Out of scope**"])(
  "a nested exclusion under %s cannot become required work",
  (heading) => {
    const text = [
      "## Done when",
      "- Show the caller's name.",
      "### " + heading,
      "- Replace the customer database.",
    ].join("\n");
    expect(checklistOf(text).conditions.map((item) => item.text)).toEqual([
      "Show the caller's name.",
    ]);
    expect(checklistOf(text).outOfScope).toMatchObject([
      {
        text: "Replace the customer database.",
        heading: "Done when · " + heading,
      },
    ]);
  },
);

// A nested checklist owns its indentation and label only until its next sibling.
test("a sibling resumes the outer checklist for conditions and exclusions", () => {
  const plan = [
    "## Done when",
    "- A.",
    "### Hosted — Out of scope",
    "- Guest access.",
    "### Acceptance for local",
    "  - B.",
    "### Hosted",
    "- C.",
    "  - Detail.",
    "## Out of scope",
    "  - D.",
    "### Non-goals for local",
    "- E.",
    "### Hosted",
    "  - F.",
  ].join("\n");
  expect(
    checklistOf(plan).conditions.map(({ text, checklist }) => [
      text,
      checklist,
    ]),
  ).toEqual([
    ["A.", "Done when"],
    ["B.", "Acceptance for local"],
    ["C.", "Done when"],
  ]);
  expect(
    checklistOf(plan).outOfScope.map(({ text, checklist }) => [
      text,
      checklist,
    ]),
  ).toEqual([
    ["Guest access.", "Hosted — Out of scope"],
    ["D.", "Out of scope"],
    ["E.", "Non-goals for local"],
    ["F.", "Out of scope"],
  ]);
});

// Why: each item becomes a condition with its own id and takes one of the five rows a review
// judges, so a detail written under a condition must not become a condition of its own.
test("a sub-item under a condition is part of it, not a condition", () => {
  const plan = [
    "## Done when",
    "",
    "- An empty name is refused.",
    "  - with exit code 2",
    "    * and a message on stderr",
    "- The greeting names the caller.",
    "1. A numbered line.",
    "   1. its detail",
  ].join("\n");
  expect(checklistOf(plan).conditions.map((item) => item.text)).toEqual([
    "An empty name is refused.",
    "The greeting names the caller.",
    "A numbered line.",
  ]);
  // A list indented as a whole still gives its items.
  expect(
    checklistOf("## Done when\n\n  - One.\n  - Two.\n").conditions.map(
      (item) => item.text,
    ),
  ).toEqual(["One.", "Two."]);
});

// Why: code now copies these lines into the cycle's record and judges the first five, so a line the
// plan lists as left out, an example inside a code fence, or a file saved with Windows line endings
// can no longer be left to a model to sort out.
test("the finder leaves out what a sub-heading marks out of scope and what a code fence holds, and reads either line ending", () => {
  const plan = [
    "## Out of scope",
    "### Acceptance for hosted callers",
    "- A.",
    "- Hosted only.",
    "## Callers",
    "### Done when",
    "- A.",
    "",
    "#### Out of scope",
    "##### Hosted",
    "- Not C.",
    "",
    "#### Also",
    "###### Local",
    "- B.",
    "",
    "```md",
    "- An example, not a condition.",
    "```",
    "",
    "~~~",
    "## Done when",
    "- Nor this.",
    "~~~",
    "#### After",
    "- D.",
    "",
    "## Out of scope",
    "",
    "- Not E.",
  ];
  for (const ending of ["\n", "\r\n"]) {
    const text = plan.join(ending);
    // The earlier excluded A must not claim the later condition before Records deduplicates it.
    expect(
      checklistOf(text).conditions.map(({ text, heading }) => [text, heading]),
    ).toEqual([
      ["A.", "Callers · Done when"],
      ["B.", "Callers · Done when · Also · Local"],
      ["D.", "Callers · Done when · After"],
    ]);
    expect(
      checklistOf(text).outOfScope.map(({ text, heading }) => [text, heading]),
    ).toEqual([
      ["A.", "Out of scope · Acceptance for hosted callers"],
      ["Hosted only.", "Out of scope · Acceptance for hosted callers"],
      ["Not C.", "Callers · Done when · Out of scope · Hosted"],
      ["Not E.", "Out of scope"],
    ]);
    expect(
      suppliedList(text, {
        conditions: checklistOf(text).conditions,
        outOfScope: checklistOf(text).outOfScope,
      }),
    ).toBeUndefined();
  }
});

// Why: the conditions ride in the write that opens the cycle, and Records refuses a payload over
// 65,536 bytes. A plan with many long lines must still open its cycle, keep whole lines only, and
// say how many it left out.
test("a plan too long for one event still opens its cycle, with whole lines kept and the rest counted", async () => {
  const repo = fixture();
  const lines = Array.from(
    { length: 40 },
    (_, index) => `${index + 1}: ${"x".repeat(2_000)}`,
  );
  const opened = await repo.run(repo.read([...lines, "A short last line."]));
  expect(opened.opened).toBe(true);
  const [event] = await repo.events();
  const kept = event!.payload.conditions.map((entry) => entry.text);
  // Each kept line is whole, in plan order, and a short line after the cut still fits.
  expect(kept.slice(0, -1)).toEqual(lines.slice(0, kept.length - 1));
  expect(kept.at(-1)).toBe("A short last line.");
  expect(kept.length).toBeGreaterThan(5);
  expect(event!.payload.omitted).toEqual({
    conditions: 41 - kept.length,
    outOfScope: 0,
  });
  expect(
    (await repo.run(Conditions.recorded(opened.cycleId))).omitted.conditions,
  ).toBe(41 - kept.length);
});

// Why: the bound is on the event as stored, not on the plan's text. A quote or backslash takes two
// bytes once stored, so a plan of such lines that fits by its text would overflow the write.
test("a plan of lines that grow when stored still opens its cycle inside the store's limit", async () => {
  const repo = fixture();
  const lines = Array.from(
    { length: 40 },
    (_, index) => `${index + 1}: ${'"\\'.repeat(1_000)}`,
  );
  const opened = await repo.run(repo.read(lines));
  expect(opened.opened).toBe(true);
  const [event] = await repo.events();
  expect(event!.payload.conditions.length).toBeGreaterThan(0);
  expect(
    new TextEncoder().encode(JSON.stringify(event!.payload)).length,
  ).toBeLessThanOrEqual(MAX_CYCLE_CONDITIONS_BYTES + 4_096);
});

// Why: the run log says why a recorded condition was not judged, and a reader acts on the reason.
// When Frame had spare places, even a sixth condition cannot have been displaced by the limit.
test("a recorded condition this review's Frame has no row for is not called past the limit", () => {
  const condition = (conditionId: string, text: string) => ({
    conditionId,
    text,
    source: "commit-text" as const,
    sourceRef: null,
    carriedFrom: null,
    applicableKinds: [],
  });
  const row = conditionsJudged({
    decision: "d",
    cycleId: "c",
    recorded: {
      branchCycle: 1,
      writtenAt: "first-review",
      conditions: [
        condition("c1", "Kept words."),
        condition("c2", "Words this review's Frame does not hold."),
        ...Array.from({ length: 4 }, (_, i) => condition(`c${i + 3}`, `L${i}`)),
      ],
      outOfScope: [],
      omitted: { conditions: 0, outOfScope: 0 },
    },
    frame: {
      doneWhen: [
        {
          id: "D1",
          text: "Kept words.",
          basis: "gathered",
          candidateId: null,
          sectionId: null,
        },
        {
          id: "D2",
          text: "Its own words.",
          basis: "gathered",
          candidateId: null,
          sectionId: null,
        },
      ],
    },
    judged: [
      {
        row: "D1",
        unitKey: "u1",
        path: "src/greet.ts",
        status: "met",
        proofState: "proven",
        proofIds: ["p"],
      },
      {
        row: "D2",
        unitKey: "u1",
        path: "src/greet.ts",
        status: "no-evidence",
        proofState: null,
        proofIds: [],
      },
    ],
    judgedBy: { step: "lane-review", model: "m" },
  });
  const rows = row["rows"] as Array<Record<string, unknown>>;
  expect(
    rows.map((entry) => [entry["conditionId"], entry["judged"], entry["why"]]),
  ).toEqual([
    ["c1", true, undefined],
    ["c2", false, "no-frame-row"],
    ["c3", false, "no-frame-row"],
    ["c4", false, "no-frame-row"],
    ["c5", false, "no-frame-row"],
    ["c6", false, "no-frame-row"],
    [null, true, undefined],
  ]);
  expect(rows[0]!["judgedBy"]).toEqual({ step: "lane-review", model: "m" });
  expect(rows[1]!["judgedBy"]).toBeNull();
});

// Each unit keeps its result even when a partial success reads no evidence overall.
test("conditions.judged gives each unit's own result for a condition, and its overall figure as overall", () => {
  const row = conditionsJudged({
    decision: "d",
    cycleId: "c",
    recorded: {
      branchCycle: 1,
      writtenAt: "cycle-open",
      conditions: [
        {
          conditionId: "c1",
          text: "The greeting names the caller.",
          source: "checklist",
          sourceRef: null,
          carriedFrom: null,
          applicableKinds: [],
        },
      ],
      outOfScope: [],
      omitted: { conditions: 0, outOfScope: 0 },
      statedIn: "earlier",
    },
    frame: {
      doneWhen: [
        {
          id: "D1",
          text: "The greeting names the caller.",
          basis: "done-when",
          candidateId: null,
          sectionId: null,
        },
      ],
    },
    judged: [
      {
        row: "D1",
        unitKey: "u-greet",
        path: "src/greet.ts",
        status: "met",
        proofState: "proven",
        proofIds: ["p2", "p1"],
      },
      {
        row: "D1",
        unitKey: "u-notes",
        path: "NOTES.md",
        status: "no-evidence",
        proofState: "out-of-date",
        proofIds: ["p1"],
      },
    ],
    judgedBy: { step: "lane-review", model: "m" },
  });
  expect(row["statedIn"]).toBe("earlier");
  const [entry] = row["rows"] as Array<Record<string, unknown>>;
  expect(entry).toMatchObject({
    conditionId: "c1",
    judged: true,
    units: [
      {
        unitKey: "u-greet",
        path: "src/greet.ts",
        status: "met",
        proofState: "proven",
        proofIds: ["p1", "p2"],
      },
      {
        unitKey: "u-notes",
        path: "NOTES.md",
        status: "no-evidence",
        proofState: "out-of-date",
        proofIds: ["p1"],
      },
    ],
    // The unattached note counts for status but has no bearing on the proof state.
    overall: { status: "no-evidence", proofState: "proven" },
  });
  // No unlabelled verdict sits beside the units' own.
  expect(entry!["status"]).toBeUndefined();
  expect(entry!["proofState"]).toBeUndefined();
});

// All shown units count for status. Only attachments narrow which units count for proof state.
test("a condition needs every unit to read met and keeps the weakest proof where attached", () => {
  const unit = (
    path: string,
    status: "met" | "not-met" | "no-evidence",
    proofState: "proven" | "thin" | "out-of-date" | "missing" | null,
  ) => ({ path, status, proofState });
  expect(overallFigure([], new Set())).toEqual({
    status: "no-evidence",
    proofState: null,
  });
  expect(
    overallFigure(
      [unit("a.ts", "met", "proven"), unit("b.ts", "met", "proven")],
      new Set(),
    ),
  ).toEqual({ status: "met", proofState: "proven" });
  // Not met anywhere is not met overall, whatever else is met.
  expect(
    overallFigure(
      [unit("a.ts", "met", "proven"), unit("b.ts", "not-met", "thin")],
      new Set(),
    ),
  ).toEqual({ status: "not-met", proofState: "thin" });
  // A file an earlier review attached the condition to counts for proof state, even where it now
  // reads no evidence: the fixed file's out-of-date proof lowers the figure.
  expect(
    overallFigure(
      [
        unit("a.ts", "no-evidence", "out-of-date"),
        unit("b.ts", "met", "proven"),
      ],
      new Set(["a.ts"]),
    ),
  ).toEqual({ status: "no-evidence", proofState: "out-of-date" });
  // Without an attachment the same file still counts for status alone.
  expect(
    overallFigure(
      [
        unit("a.ts", "no-evidence", "out-of-date"),
        unit("b.ts", "met", "proven"),
      ],
      new Set(),
    ),
  ).toEqual({ status: "no-evidence", proofState: "proven" });
  // Attached nowhere yet, and found on none: each file showing it is judged on its own proof, so
  // the weakest of them is the figure.
  expect(
    overallFigure(
      [
        unit("a.ts", "no-evidence", "out-of-date"),
        unit("b.ts", "no-evidence", "thin"),
      ],
      new Set(),
    ),
  ).toEqual({ status: "no-evidence", proofState: "out-of-date" });
  // Attached elsewhere: a bystander that read no evidence counts for nothing.
  expect(
    overallFigure(
      [
        unit("a.ts", "no-evidence", "out-of-date"),
        unit("b.ts", "no-evidence", null),
      ],
      new Set(["b.ts"]),
    ),
  ).toEqual({ status: "no-evidence", proofState: null });
});

test("a cycle's opening writes its conditions once, word for word, and a later read of the open cycle writes none", async () => {
  const repo = fixture();
  const lines = ["The greeting names the caller.", LONG];
  const first = await repo.run(repo.read(lines));
  // The same cycle read again, now naming a changed plan: the opening's list stands.
  const again = await repo.run(repo.read(["Something else."]));
  expect(again.cycleId).toBe(first.cycleId);
  const events = await repo.events();
  expect(events).toHaveLength(1);
  expect(events[0]!.attribution.cycleId).toBe(first.cycleId);
  expect(events[0]!.payload).toMatchObject({
    branchCycle: 1,
    writtenAt: "cycle-open",
    intent: null,
  });
  expect(events[0]!.payload.conditions.map((entry) => entry.text)).toEqual(
    lines,
  );
  for (const entry of events[0]!.payload.conditions)
    expect(entry).toMatchObject({
      source: "checklist",
      carriedFrom: null,
      applicableKinds: [],
    });
});

test("the same words keep their id in the branch's next cycle, changed words get a new one, and a cycle that states nothing keeps the plan's list in force", async () => {
  const repo = fixture();
  const first = await repo.run(
    repo.read(["The greeting names the caller.", "An empty name is refused."]),
  );
  await repo.run(repo.request());
  const second = await repo.run(
    repo.read([
      "The greeting names the caller.",
      "An empty name is refused with exit code 2.",
    ]),
  );
  expect(second.cycleId).not.toBe(first.cycleId);
  const [one, two] = await repo.run(
    Effect.all([
      Conditions.recorded(first.cycleId),
      Conditions.recorded(second.cycleId),
    ]),
  );
  expect(two.branchCycle).toBe(2);
  expect(two.conditions[0]!.conditionId).toBe(one.conditions[0]!.conditionId);
  expect(two.conditions[1]!.conditionId).not.toBe(
    one.conditions[1]!.conditionId,
  );
  expect(two.conditions.map((entry) => entry.carriedFrom)).toEqual([
    null,
    null,
  ]);
  // A third cycle that names no plan records none of its own, and the plan's list stays in force
  // under the same ids, the reworded line's old wording retired.
  await repo.run(repo.request(repo.commit("more")));
  const third = await repo.run(repo.read());
  expect(
    (await repo.run(Conditions.recorded(third.cycleId))).conditions,
  ).toEqual([]);
  const held = await repo.run(Conditions.inForce(third.cycleId));
  expect(held.statedIn).toBe(second.cycleId);
  expect(held.branchCycle).toBe(3);
  expect(held.conditions.map((entry) => entry.conditionId)).toEqual(
    two.conditions.map((entry) => entry.conditionId),
  );
});

// Why: a list a review guessed from commit text has no plan behind it. Freezing the first guess
// leaves later work with no row; asking again on each cycle, with the same words keeping their
// ids, covers new work while identity holds for what is still meant.
test("a cycle a review request opens records an empty opening, its first review's list is written once, and the next cycle's review infers again", async () => {
  const repo = fixture();
  const review = await repo.run(repo.request());
  const opened = await repo.events();
  expect(opened).toHaveLength(1);
  expect(opened[0]!.payload).toMatchObject({
    writtenAt: "cycle-open",
    conditions: [],
  });
  const cycleId = opened[0]!.attribution.cycleId;
  expect(review.cycleId).toBe(cycleId);
  const infer = (cycle: string, texts: ReadonlyArray<string>) =>
    Conditions.recordFirstReview({
      cycleId: cycle,
      actor: Identity.UNRESOLVED_ACTOR,
      conditions: texts.map((text) => ({
        text,
        source: "commit-text" as const,
        sourceRef: null,
      })),
    });
  const first = await repo.run(infer(cycleId, ["The file says review head."]));
  // Written once a cycle: a second review of the same cycle reads the first's list.
  const second = await repo.run(infer(cycleId, ["Other words."]));
  expect(second.conditions).toEqual(first.conditions);
  expect(first.writtenAt).toBe("first-review");
  expect(await repo.events()).toHaveLength(2);

  // The branch's next cycle infers again over the provisional list: a line inferred in the same
  // words keeps its id, a new line gets one, and a line not inferred again is retired.
  const later = await repo.run(repo.request(repo.commit("changed")));
  expect(later.cycleId).not.toBe(cycleId);
  const again = await repo.run(
    infer(later.cycleId, [
      "The file says review head.",
      "A blank name is refused.",
    ]),
  );
  expect(again.writtenAt).toBe("first-review");
  expect(again.conditions.map((entry) => entry.text)).toEqual([
    "The file says review head.",
    "A blank name is refused.",
  ]);
  expect(again.conditions[0]!.conditionId).toBe(
    first.conditions[0]!.conditionId,
  );
  const third = await repo.run(repo.request(repo.commit("changed again")));
  await repo.run(infer(third.cycleId, ["A blank name is refused."]));
  const now = await repo.run(Conditions.inForce(third.cycleId));
  expect(now.conditions.map((entry) => entry.conditionId)).toEqual([
    again.conditions[1]!.conditionId,
  ]);
  // A read that names a plan replaces the guess, and no review infers over a stated list.
  const planned = await repo.run(repo.read(["The greeting names the caller."]));
  expect(
    (await repo.run(Conditions.inForce(planned.cycleId))).conditions.map(
      (entry) => entry.text,
    ),
  ).toEqual(["The greeting names the caller."]);
  // The first request joins the read's cycle; the next opens the branch's next one.
  await repo.run(repo.request(repo.commit("after the plan")));
  const afterPlan = await repo.run(repo.request(repo.commit("later still")));
  expect(afterPlan.cycleId).not.toBe(planned.cycleId);
  expect(
    (await repo.run(infer(afterPlan.cycleId, ["A guess."]))).conditions,
  ).toEqual([]);
  expect(
    (await repo.run(Conditions.inForce(afterPlan.cycleId))).conditions.map(
      (entry) => entry.text,
    ),
  ).toEqual(["The greeting names the caller."]);
});

test("a proof that names an id the branch never recorded is refused with the ids it may name", async () => {
  const repo = fixture();
  const cycle = await repo.run(repo.read(["The greeting names the caller."]));
  const [condition] = (await repo.run(Conditions.recorded(cycle.cycleId)))
    .conditions;
  const record = (scopeItem: string) =>
    repo.run(
      Effect.result(
        Proofs.recordAsCaller(storeLocationIn(join(repo.repository, ".git")), {
          repository: repo.repository,
          mask: (text) => text,
          override: "claude-code:conditions-test",
          input: {
            kind: "test-run",
            range: `${repo.base}..${repo.head}`,
            claim: "The test passed.",
            requirement: "The greeting names the caller.",
            scopeItem,
            text: "1 pass",
          },
        }),
      ),
    );
  const refused = await record("cnotrecorded1");
  expect(refused._tag).toBe("Failure");
  if (refused._tag === "Failure") {
    expect(String((refused.failure as { message: string }).message)).toContain(
      condition!.conditionId,
    );
    expect(String((refused.failure as { message: string }).message)).toContain(
      "The greeting names the caller.",
    );
  }
  const taken = await record(condition!.conditionId);
  expect(taken._tag).toBe("Success");
});

// A scope item is a condition's id, never a free label: where no condition can be looked up, a
// proof that names one must be refused, or any string would be stored as if it named a condition.
test("a scope item is refused on a branch with no conditions and on a detached head, each with its reason", async () => {
  const repo = fixture();
  const record = () =>
    repo.run(
      Effect.result(
        Proofs.recordAsCaller(storeLocationIn(join(repo.repository, ".git")), {
          repository: repo.repository,
          mask: (text) => text,
          override: "claude-code:conditions-test",
          input: {
            kind: "test-run",
            range: `${repo.base}..${repo.head}`,
            claim: "The test passed.",
            requirement: "The greeting names the caller.",
            scopeItem: "anything",
            text: "1 pass",
          },
        }),
      ),
    );
  const messageOf = (result: Awaited<ReturnType<typeof record>>) =>
    result._tag === "Failure"
      ? String((result.failure as { message: string }).message)
      : "recorded";
  // A cycle that opened with no stated line records no condition.
  await repo.run(repo.read([]));
  expect(messageOf(await record())).toContain(
    "none is in force for branch feature",
  );
  Bun.spawnSync(["git", "-C", repo.repository, "checkout", "-q", "--detach"]);
  expect(messageOf(await record())).toContain("HEAD is detached");
});

// The plan owns its conditions: a line stays in force, under its id, while the plan keeps its
// words, whatever happens to the files it was judged on. The earlier rule kept a condition only
// while a unit that held it was unchanged, so the usual fix (change the file, record proof, ask for
// review) dropped the plan's line and the tool accepted proof that then counted for nothing. An
// attachment is written once per unit and condition.
test("a plan's condition stays in force and nameable after the file it was judged on changes, until the plan rewords it", async () => {
  const repo = fixture();
  const first = await repo.run(
    repo.read(["The greeting names the caller.", "An empty name is refused."]),
  );
  const [kept, reworded] = (await repo.run(Conditions.recorded(first.cycleId)))
    .conditions;
  const record = (scopeItem: string, range?: string) =>
    repo
      .run(
        Effect.result(
          Proofs.recordAsCaller(
            storeLocationIn(join(repo.repository, ".git")),
            {
              repository: repo.repository,
              mask: (text) => text,
              override: "claude-code:conditions-test",
              input: {
                kind: "test-run",
                range:
                  range ?? `${repo.base}..${repo.git("rev-parse", "HEAD")}`,
                claim: "The test passed.",
                requirement: "The greeting names the caller.",
                scopeItem,
                text: `1 pass at ${repo.git("rev-parse", "HEAD")} ${scopeItem}`,
              },
            },
          ),
        ),
      )
      .then((result) =>
        result._tag === "Failure"
          ? String((result.failure as { message: string }).message)
          : "recorded",
      );
  const attach = (unitKey: string) =>
    repo.run(
      Conditions.attach({
        cycleId: first.cycleId,
        actor: Identity.UNRESOLVED_ACTOR,
        range: { baseRef: repo.base, baseOid: repo.base, headOid: repo.head },
        units: [
          {
            unitKey,
            path: "file.txt",
            conditions: [kept!.conditionId, reworded!.conditionId],
          },
        ],
      }),
    );
  expect(await attach("a".repeat(64))).toBe(2);
  // What a unit holds is never written again; a changed unit gets attachments of its own.
  expect(await attach("a".repeat(64))).toBe(0);
  expect(await attach("b".repeat(64))).toBe(2);
  // Two publishers attaching to one unit at once still leave one record a pair.
  // and between them count each record once.
  const raced = await Promise.all([
    attach("c".repeat(64)),
    attach("c".repeat(64)),
  ]);
  expect(raced[0]! + raced[1]!).toBe(2);
  expect(
    await repo.run(
      Log.history({ kind: "unit.conditions-attached@1", limit: 10 }),
    ),
  ).toHaveLength(6);

  // The first review joins the read's cycle. Then the fix: the judged file changes, and the next
  // review request opens the branch's next cycle, which states nothing.
  expect((await repo.run(repo.request())).cycleId).toBe(first.cycleId);
  repo.commit("fixed");
  const fixed = await repo.run(repo.request(repo.git("rev-parse", "HEAD")));
  expect(fixed.cycleId).not.toBe(first.cycleId);
  const held = await repo.run(Conditions.inForce(fixed.cycleId));
  expect(held.statedIn).toBe(first.cycleId);
  expect(held.conditions.map((entry) => entry.conditionId)).toEqual([
    kept!.conditionId,
    reworded!.conditionId,
  ]);
  // Proof recorded after the fix may still name the plan's lines.
  expect(await record(kept!.conditionId)).toBe("recorded");
  expect(await record(reworded!.conditionId)).toBe("recorded");

  // The plan rewords its second line: the old wording is retired, the new one has a new id, and
  // the unchanged line keeps its id. Nothing from the old wording stays in force.
  const next = await repo.run(
    repo.read([
      "The greeting names the caller.",
      "An empty or blank name is refused.",
    ]),
  );
  const now = await repo.run(Conditions.inForce(next.cycleId));
  expect(now.statedIn).toBe(next.cycleId);
  expect(now.conditions.map((entry) => entry.text)).toEqual([
    "The greeting names the caller.",
    "An empty or blank name is refused.",
  ]);
  expect(now.conditions[0]!.conditionId).toBe(kept!.conditionId);
  expect(now.conditions[1]!.conditionId).not.toBe(reworded!.conditionId);
  const retired = await record(reworded!.conditionId);
  expect(retired).toContain("names no done-when condition in force");
  expect(retired).toContain(now.conditions[1]!.conditionId);
  expect(retired).not.toContain("An empty name is refused.");
  expect(await record(now.conditions[1]!.conditionId)).toBe("recorded");
});

// The id check must read the conditions of the branch the proof's range is on. Reading the
// checked-out branch checked another branch's list, or refused, when a proof for `main..feature`
// was recorded from elsewhere.
test("the id check reads the branch the proof's range names, not the one checked out", async () => {
  const repo = fixture();
  const cycle = await repo.run(repo.read(["The greeting names the caller."]));
  const [condition] = (await repo.run(Conditions.recorded(cycle.cycleId)))
    .conditions;
  let attempt = 0;
  const record = (range: string) =>
    repo
      .run(
        Effect.result(
          Proofs.recordAsCaller(
            storeLocationIn(join(repo.repository, ".git")),
            {
              repository: repo.repository,
              mask: (text) => text,
              override: "claude-code:conditions-test",
              input: {
                kind: "test-run",
                range,
                claim: "The test passed.",
                requirement: "The greeting names the caller.",
                scopeItem: condition!.conditionId,
                text: `1 pass ${range} ${++attempt}`,
              },
            },
          ),
        ),
      )
      .then((result) =>
        result._tag === "Failure"
          ? String((result.failure as { message: string }).message)
          : "recorded",
      );
  // Another branch, with no conditions, is checked out.
  repo.git("checkout", "-q", "-b", "other", repo.base);
  expect(await record(`${repo.base}..feature`)).toBe("recorded");
  // A range whose head is a commit is read on the checked-out branch, and only when it is on it.
  expect(await record(`${repo.base}..${repo.head}`)).toContain(
    "not on the checked-out branch other",
  );
  // On a detached HEAD, a range that names the branch still finds its conditions.
  repo.git("checkout", "-q", "--detach", repo.head);
  expect(await record(`${repo.base}..feature`)).toBe("recorded");
  expect(await record(`${repo.base}..${repo.head}`)).toContain(
    "HEAD is detached",
  );
  // A head with a suffix names a commit, not a branch of that name. Here it is the base, which is
  // on the checked-out branch, so it is read there and refused for that branch's reason, never for
  // a branch "feature~1".
  repo.git("checkout", "-q", "other");
  const suffixed = await record(`${repo.base}..feature~1`);
  expect(suffixed).toContain("none is in force for branch other");
  expect(suffixed).not.toContain("feature~1");
  // On the branch, with one more commit, feature~1 is the reviewed head and is read there.
  repo.git("checkout", "-q", "feature");
  repo.commit("one more");
  expect(await record(`${repo.base}..feature~1`)).toBe("recorded");
});

// Why: an implementer whose first read named nothing names the plan on the next read of the same
// cycle. The plan was lost for the whole cycle, and on a branch with no list a review then guessed.
test("a later read of an open cycle whose opening stated nothing records the plan it names, once", async () => {
  const repo = fixture();
  const first = await repo.run(repo.read());
  const planned = await repo.run(repo.read(["The greeting names the caller."]));
  expect(planned.cycleId).toBe(first.cycleId);
  const held = await repo.run(Conditions.inForce(first.cycleId));
  expect(held.writtenAt).toBe("later-read");
  expect(held.conditions.map((entry) => entry.text)).toEqual([
    "The greeting names the caller.",
  ]);
  // Written once: a third read naming another plan changes nothing.
  await repo.run(repo.read(["Something else."]));
  expect(
    (await repo.run(Conditions.inForce(first.cycleId))).conditions,
  ).toEqual(held.conditions);
  expect(
    (await repo.events()).map((event) => event.payload.writtenAt).sort(),
  ).toEqual(["cycle-open", "later-read"]);
  // An assignment pinned on a later cycle still qualifies these lines on the next review.
  await repo.run(repo.request());
  const assignment = "Local callers only.";
  writeFileSync(join(repo.repository, "part.md"), assignment);
  const selected = await repo.run(
    readLocalScope(repo.repository, repo.head, ["part.md"]),
  );
  const part = await repo.run(
    Cycles.openOrJoinCycle(
      {
        baseOid: repo.head,
        baseRef: repo.head,
        branch: "feature",
        branchTipOid: repo.head,
      },
      Identity.UNRESOLVED_ACTOR,
      (cycleId) =>
        keepLocalScope(
          { location: repo.location, cycleId },
          selected,
          () => {},
        ),
      statedScope(selected),
    ),
  );
  const carried = await repo.run(Conditions.inForce(part.cycleId));
  expect(carried.statedIn).toBe(first.cycleId);
  expect(carried.assignedIn).toBe(part.cycleId);
  const context = await repo.run(
    conditionIntroductions(repo.repository, repo.location, carried),
  );
  expect(context.introductions.get("part.md")).toBe(assignment);
  // A cycle whose opening stated lines keeps them: a later read records nothing.
  const other = fixture();
  await other.run(other.read(["Stated at the opening."]));
  await other.run(other.read(["Named later."]));
  expect(
    (await other.events()).map((event) => event.payload.writtenAt),
  ).toEqual(["cycle-open"]);
});

// A branch with `main` at the base, made with `checkout -b`, whose plan was
// read and whose work was reviewed: the start of each branch-name scenario below. `proof` records a
// test-run proof naming a line for a range and says "recorded" or why it was refused; `held` gives
// the ids in force for a cycle.
const LINE = "The greeting names the caller.";
const branched = () => {
  const repo = fixture();
  repo.git("branch", "main", repo.base);
  repo.git("checkout", "-q", "main");
  repo.git("branch", "-q", "-D", "feature");
  repo.git("checkout", "-q", "-b", "feature");
  let attempt = 0;
  const proof = (range: string, scopeItem: string) =>
    repo
      .run(
        Effect.result(
          Proofs.recordAsCaller(
            storeLocationIn(join(repo.repository, ".git")),
            {
              repository: repo.repository,
              mask: (text) => text,
              override: "claude-code:conditions-test",
              input: {
                kind: "test-run",
                range,
                claim: "The test passed.",
                requirement: LINE,
                scopeItem,
                text: `1 pass ${++attempt}`,
              },
            },
          ),
        ),
      )
      .then((result) =>
        result._tag === "Failure"
          ? String((result.failure as { message: string }).message)
          : "recorded",
      );
  const held = async (cycleId: string) =>
    (await repo.run(Conditions.inForce(cycleId))).conditions.map(
      (entry) => entry.conditionId,
    );
  const idOf = async (cycleId: string) =>
    (await repo.run(Conditions.recorded(cycleId))).conditions[0]!.conditionId;
  const write = (file: string, text: string) => {
    writeFileSync(join(repo.repository, file), text);
    repo.git("add", file);
  };
  return { repo, proof, held, idOf, write };
};
const reviewed = async () => {
  const start = branched();
  const { repo, idOf } = start;
  repo.git("reset", "-q", "--hard", repo.head);
  const read = await repo.run(repo.read([LINE]));
  expect((await repo.run(repo.request())).cycleId).toBe(read.cycleId);
  const id = await idOf(read.cycleId);
  return {
    ...start,
    read,
    id,
    proof: (range: string) => start.proof(range, id),
  };
};

// Why: rewording a commit after review feedback, squashing before handover, rebasing and redoing
// work are routine. A branch name is one line of work, so the plan's lines stay in force under
// their ids through all of them.
test("an amend that changes the commit's subject keeps the plan in force and nameable", async () => {
  const { repo, read, id, proof, held, write } = await reviewed();
  write("file.txt", "amended");
  repo.git("commit", "-q", "--amend", "-m", "Greet the caller by name");
  const next = await repo.run(repo.request(repo.git("rev-parse", "HEAD")));
  expect(next.cycleId).not.toBe(read.cycleId);
  expect(await held(next.cycleId)).toEqual([id]);
  expect(await proof(`${repo.base}..feature`)).toBe("recorded");
});

test("a squash by soft reset keeps the plan in force and nameable", async () => {
  const { repo, id, proof, held } = await reviewed();
  repo.commit("more work");
  repo.git("reset", "-q", "--soft", repo.base);
  repo.git("commit", "-qm", "The greeting, squashed");
  const next = await repo.run(repo.request(repo.git("rev-parse", "HEAD")));
  expect(await held(next.cycleId)).toEqual([id]);
  expect(await proof(`${repo.base}..feature`)).toBe("recorded");
});

test("a rebase onto a moved main keeps the plan in force and nameable", async () => {
  const { repo, id, proof, held, write } = await reviewed();
  repo.git("checkout", "-q", "main");
  write("other.txt", "main moved");
  repo.git("commit", "-qm", "Main moves on");
  const main = repo.git("rev-parse", "main");
  repo.git("checkout", "-q", "feature");
  repo.git("rebase", "-q", "main");
  const next = await repo.run(
    repo.request(repo.git("rev-parse", "HEAD"), main),
  );
  expect(await held(next.cycleId)).toEqual([id]);
  expect(await proof("main..feature")).toBe("recorded");
});

test("a reset and redo on the same branch keeps the plan in force and nameable", async () => {
  const { repo, id, proof, held } = await reviewed();
  repo.git("reset", "-q", "--hard", repo.base);
  const redo = repo.commit("the greeting, again");
  const next = await repo.run(repo.request(redo));
  expect(await held(next.cycleId)).toEqual([id]);
  expect(await proof(`${repo.base}..feature`)).toBe("recorded");
});

// Why: a branch goes on after part of it merged, by fast-forward or by a merge commit, and is
// synced to a teammate's continuation or checked out again from the remote. It is the same work.
test("a branch that goes on after part of it merged, or is synced or checked out again, keeps the plan", async () => {
  const { repo, id, proof, held } = await reviewed();
  repo.git("update-ref", "refs/remotes/origin/feature", repo.head);
  repo.git("checkout", "-q", "main");
  repo.git("branch", "-q", "-D", "feature");
  repo.git("checkout", "-q", "-b", "feature", "refs/remotes/origin/feature");
  repo.git("branch", "-f", "main", repo.head);
  const more = repo.commit("more after a fast-forward");
  expect(
    await held((await repo.run(repo.request(more, repo.head))).cycleId),
  ).toEqual([id]);
  repo.git("checkout", "-q", "-b", "teammate");
  const theirs = repo.commit("a teammate's continuation");
  repo.git("checkout", "-q", "-B", "feature", theirs);
  repo.git("checkout", "-q", "main");
  repo.git("merge", "-q", "--no-ff", "-m", "Merge part (#1)", "feature");
  const main = repo.git("rev-parse", "main");
  repo.git("checkout", "-q", "feature");
  const after = repo.commit("more after a merge commit");
  expect(
    await held((await repo.run(repo.request(after, main))).cycleId),
  ).toEqual([id]);
  expect(await proof("main..feature")).toBe("recorded");
});

// Why: the skill's read takes the base revision the agent chooses, usually `main` or `origin/main`,
// which is often not the commit the branch was cut from. The plan the read printed must stay
// nameable, and the review must join the read's cycle, judge the plan and get its copy.
test("a branch cut from a stale local main, with the plan read at origin/main, keeps the plan", async () => {
  const { repo, proof, held, idOf, write } = branched();
  repo.git("update-ref", "refs/remotes/origin/main", repo.head);
  const read = await repo.run(repo.read([LINE], repo.head));
  const id = await idOf(read.cycleId);
  expect(await held(read.cycleId)).toEqual([id]);
  write("b.txt", "work");
  repo.git("commit", "-qm", "work");
  expect(await proof("origin/main..feature", id)).toBe("recorded");
  repo.git("rebase", "-q", "origin/main");
  expect(await proof("origin/main..feature", id)).toBe("recorded");
  const review = await repo.run(
    repo.request(repo.git("rev-parse", "HEAD"), repo.head),
  );
  expect(review.cycleId).toBe(read.cycleId);
  expect(await held(review.cycleId)).toEqual([id]);
});

test("a plan read at a main that moved after the branch was cut keeps the plan", async () => {
  const { repo, proof, held, idOf, write } = branched();
  repo.git("branch", "-f", "main", repo.head);
  const read = await repo.run(repo.read([LINE], repo.head));
  const id = await idOf(read.cycleId);
  write("b.txt", "work");
  repo.git("commit", "-qm", "work");
  repo.git("rebase", "-q", "main");
  const review = await repo.run(
    repo.request(repo.git("rev-parse", "HEAD"), repo.head),
  );
  expect(review.cycleId).toBe(read.cycleId);
  expect(await held(review.cycleId)).toEqual([id]);
  expect(await proof("main..feature", id)).toBe("recorded");
});

test("a stacked branch keeps its plan when its parent merges", async () => {
  const { repo, proof, held, idOf, write } = branched();
  repo.git("checkout", "-q", "-b", "parent");
  repo.git("reset", "-q", "--hard", repo.head);
  repo.git("branch", "-q", "-D", "feature");
  repo.git("checkout", "-q", "-b", "feature");
  const read = await repo.run(repo.read([LINE], repo.base));
  const id = await idOf(read.cycleId);
  write("b.txt", "child work");
  repo.git("commit", "-qm", "child work");
  expect(await proof("main..feature", id)).toBe("recorded");
  repo.git("checkout", "-q", "main");
  repo.git("merge", "-q", "--no-ff", "-m", "Merge parent (#1)", "parent");
  repo.git("checkout", "-q", "feature");
  expect(await proof("main..feature", id)).toBe("recorded");
  const review = await repo.run(
    repo.request(repo.git("rev-parse", "HEAD"), repo.git("rev-parse", "main")),
  );
  expect(review.cycleId).toBe(read.cycleId);
  expect(await held(review.cycleId)).toEqual([id]);
});

// Why: an implementer reads scope more than once in a cycle, and the reviewer reads it too. Every
// read joins the open cycle, at any revision, and the plan is written once.
test("repeated reads on the same branch join one cycle and write its plan once", async () => {
  const { repo, held, idOf } = branched();
  repo.git("update-ref", "refs/remotes/origin/main", repo.head);
  const first = await repo.run(repo.read([LINE], repo.head));
  const again = await repo.run(repo.read([LINE], repo.head));
  const bare = await repo.run(repo.read(undefined, repo.base));
  expect(again.cycleId).toBe(first.cycleId);
  expect(bare.cycleId).toBe(first.cycleId);
  expect(await held(bare.cycleId)).toEqual([await idOf(first.cycleId)]);
  expect(
    (await repo.events()).filter(
      (event) => event.payload.conditions.length > 0,
    ),
  ).toHaveLength(1);
});

// Why: a branch name reused after its work was squash merged is the same name with no new scope.
// Its old conditions stay in force until a read names another plan or request digest, whose lines
// then replace them, and a proof naming a retired line is refused.
test("a name reused after a squash merge keeps the old conditions until a read names another plan or digest", async () => {
  const { repo, read, id, proof, held, idOf, write } = await reviewed();
  repo.git("checkout", "-q", "main");
  repo.git("merge", "-q", "--squash", "feature");
  repo.git("commit", "-qm", "Squashed (#1)");
  const main = repo.git("rev-parse", "main");
  repo.git("branch", "-q", "-D", "feature");
  repo.git("checkout", "-q", "-b", "feature");
  // No scope named: the old work's conditions are kept, and nameable.
  const bare = await repo.run(repo.read(undefined, main));
  expect(bare.cycleId).not.toBe(read.cycleId);
  expect(await held(bare.cycleId)).toEqual([id]);
  expect(await proof("main..feature")).toBe("recorded");
  // A read that names another plan: its line replaces the old one, which is retired.
  write("other.txt", "other work");
  repo.git("commit", "-qm", "Other work");
  expect(
    (await repo.run(repo.request(repo.git("rev-parse", "HEAD"), main))).cycleId,
  ).toBe(bare.cycleId);
  const planned = await repo.run(
    repo.read(["The farewell names the caller."], main),
  );
  const fresh = await idOf(planned.cycleId);
  expect(fresh).not.toBe(id);
  expect(await held(planned.cycleId)).toEqual([fresh]);
  expect(await proof("main..feature")).toContain(
    "names no done-when condition",
  );
  // A request digest named on the next cycle replaces the plan in turn.
  expect(
    (await repo.run(repo.request(repo.commit("more"), main))).cycleId,
  ).toBe(planned.cycleId);
  const digest = await repo.run(
    repo.read(["The farewell waves."], main, "request-digest"),
  );
  const recorded = await repo.run(Conditions.recorded(digest.cycleId));
  expect(
    recorded.conditions.map((entry) => [entry.text, entry.source]),
  ).toEqual([["The farewell waves.", "request-digest"]]);
  expect(await held(digest.cycleId)).toEqual([
    recorded.conditions[0]!.conditionId,
  ]);
});

// Why: a read cycle stays open until a review is requested. Another plan named while it is open is
// a change for the next cycle, so the cycle's list is written once; the next cycle's read takes it.
test("another plan named while the read cycle is open takes effect at the next cycle's read", async () => {
  const { repo, held, idOf } = branched();
  const first = await repo.run(repo.read([LINE]));
  const id = await idOf(first.cycleId);
  const other = await repo.run(repo.read(["The farewell names the caller."]));
  expect(other.cycleId).toBe(first.cycleId);
  expect(await held(other.cycleId)).toEqual([id]);
  expect((await repo.run(repo.request(repo.commit("work")))).cycleId).toBe(
    first.cycleId,
  );
  const next = await repo.run(repo.read(["The farewell names the caller."]));
  expect(next.cycleId).not.toBe(first.cycleId);
  const fresh = await idOf(next.cycleId);
  expect(fresh).not.toBe(id);
  expect(await held(next.cycleId)).toEqual([fresh]);
});

// Why: a name reused after a squash merge, read first with the new plan and no bare read before it,
// gets that plan at once: the earlier work's read cycle was closed by its review.
test("a reused name whose first read names a new plan has only that plan in force", async () => {
  const { repo, id, proof, held, idOf } = await reviewed();
  repo.git("checkout", "-q", "main");
  repo.git("merge", "-q", "--squash", "feature");
  repo.git("commit", "-qm", "Squashed (#1)");
  const main = repo.git("rev-parse", "main");
  repo.git("branch", "-q", "-D", "feature");
  repo.git("checkout", "-q", "-b", "feature");
  const planned = await repo.run(
    repo.read(["The farewell names the caller."], main),
  );
  const fresh = await idOf(planned.cycleId);
  expect(await held(planned.cycleId)).toEqual([fresh]);
  expect(await proof("main..feature")).toContain(
    "names no done-when condition",
  );
  expect(fresh).not.toBe(id);
});

// Why: work merged with no Neuve review leaves its read cycle open for up to seven days. A read on
// the reused name joins it, as every read joins its branch's open cycle, so a new plan it names takes
// effect only at the next cycle's read; until then the earlier plan stays in force. This pins that
// limit, which is disclosed.
test("a reused name whose earlier read cycle is still open keeps the earlier plan until the next cycle", async () => {
  const { repo, held, idOf } = branched();
  const old = await repo.run(repo.read([LINE]));
  const oldId = await idOf(old.cycleId);
  repo.commit("work");
  repo.git("checkout", "-q", "main");
  repo.git("merge", "-q", "--squash", "feature");
  repo.git("commit", "-qm", "Squashed (#1)");
  const main = repo.git("rev-parse", "main");
  repo.git("branch", "-q", "-D", "feature");
  repo.git("checkout", "-q", "-b", "feature");
  const joined = await repo.run(
    repo.read(["The farewell names the caller."], main),
  );
  expect(joined.cycleId).toBe(old.cycleId);
  expect(await held(joined.cycleId)).toEqual([oldId]);
  // A review request closes the cycle; the next read takes the new plan.
  await repo.run(repo.request(repo.commit("other work"), main));
  const next = await repo.run(
    repo.read(["The farewell names the caller."], main),
  );
  expect(next.cycleId).not.toBe(old.cycleId);
  expect(await held(next.cycleId)).toEqual([await idOf(next.cycleId)]);
  expect(await idOf(next.cycleId)).not.toBe(oldId);
});

// Why: a plan read before the branch's first commit is what the implementer's first proof names.
test("a plan read before the first commit of a branch made with checkout -b stays nameable", async () => {
  const { repo, proof, held, idOf } = branched();
  const read = await repo.run(repo.read([LINE]));
  const id = await idOf(read.cycleId);
  const work = repo.commit("the greeting");
  expect(await proof("main..feature", id)).toBe("recorded");
  expect((await repo.run(repo.request(work))).cycleId).toBe(read.cycleId);
  const next = await repo.run(repo.request(repo.commit("more work")));
  expect(next.cycleId).not.toBe(read.cycleId);
  expect(await held(next.cycleId)).toEqual([id]);
});

// Why: an attachment is written once for a unit and condition on a branch, also when a later cycle
// meets the same pair again, so a review never counts it twice.
test("a condition attached on a branch is not attached again by a later cycle", async () => {
  const { repo, read, id } = await reviewed();
  const unit = { unitKey: "d".repeat(64), path: "file.txt", conditions: [id] };
  const attach = (cycleId: string) =>
    repo.run(
      Conditions.attach({
        cycleId,
        actor: Identity.UNRESOLVED_ACTOR,
        range: { baseRef: repo.base, baseOid: repo.base, headOid: repo.head },
        units: [unit],
      }),
    );
  expect(await attach(read.cycleId)).toBe(1);
  const again = await repo.run(repo.read([LINE]));
  expect(again.cycleId).not.toBe(read.cycleId);
  expect(await attach(again.cycleId)).toBe(0);
  expect(
    (await repo.run(Conditions.attachedFor(again.cycleId))).map((entry) => [
      entry.unitKey,
      entry.conditionId,
    ]),
  ).toEqual([[unit.unitKey, id]]);
});

// Why: work with no ticket or plan is scoped by a digest the implementer writes of the person's
// request. Its lines are recorded as the digest's, so a reader can tell them from a plan's.
test("a named file whose first heading is Request digest is recorded as the request digest's, any other as a checklist", async () => {
  const digest = [
    "# Request digest",
    "## Deployment",
    "Let a caller greet someone by name.",
    "## Done when",
    "Only for local callers.",
    "- The greeting prints the name.",
    "Leave hosted callers alone. Contact owner@example.com.",
    "## Out of scope",
    "- Localised greetings.",
  ].join("\r\n");
  const plan = "# Plan\n\n## Done when\n\n- The farewell prints the name.\n";
  expect(checklistOf(digest).digest).toBe(true);
  expect(checklistOf("# request DIGEST\n").digest).toBe(true);
  expect(checklistOf(plan).digest).toBe(false);
  // A fenced example cannot decide whether the actual request came from a plan or a digest.
  expect(checklistOf("~~~md\n# Request digest\n~~~\n" + plan).digest).toBe(
    false,
  );
  expect(checklistOf("~~~md\n# Plan\n~~~\n" + digest).digest).toBe(true);
  expect(checklistOf("# Plan\n\n## Request digest\n").digest).toBe(false);
  const repo = fixture();
  const { repository, location, run } = repo;
  writeFileSync(join(repository, "request.md"), digest);
  writeFileSync(join(repository, "plan.md"), plan);
  const assignment = "# Local callers only";
  writeFileSync(join(repository, "assignment.md"), assignment);
  repo.git("add", "plan.md");
  const baseOid = repo.commit("commit the plan");
  const read = await run(
    readLocalScope(repository, baseOid, [
      "request.md",
      "plan.md",
      "assignment.md",
    ]),
  );
  expect(read.sources.map((s) => s.kind)).toEqual([
    "working-file",
    "repository-document",
    "working-file",
  ]);
  const stated = statedScope(read);
  expect(
    stated.conditions.map((entry) => [entry.source, entry.sourceRef?.path]),
  ).toEqual([
    ["request-digest", "request.md"],
    ["checklist", "plan.md"],
  ]);
  expect(stated.conditions.map((entry) => entry.sourceRef?.section)).toEqual([
    "Done when",
    "Plan · Done when",
  ]);
  expect(stated.outOfScope[0]?.sourceRef?.section).toBe("Out of scope");
  expect(stated.outOfScope.map((entry) => entry.text)).toEqual([
    "Localised greetings.",
  ]);
  // A subject before, inside or after a list can be the only clue to which caller it covers.
  // A new working copy with the same condition must not silently change that subject.
  const opened = await run(
    Cycles.openOrJoinCycle(
      { baseOid, baseRef: baseOid, branch: "feature", branchTipOid: baseOid },
      Identity.UNRESOLVED_ACTOR,
      (cycleId) => keepLocalScope({ location, cycleId }, read, () => {}),
      stated,
    ),
  );
  writeFileSync(
    join(repository, "request.md"),
    digest.replace("a caller", "the hosted caller"),
  );
  writeFileSync(
    join(repository, "plan.md"),
    plan.replace("# Plan", "# Plan\nHosted callers only."),
  );
  await run(repo.request(repo.commit("change"), baseOid));
  const next = await run(repo.read(undefined, baseOid));
  const held = await run(Conditions.inForce(next.cycleId));
  expect(next.cycleId).not.toBe(opened.cycleId);
  expect(held.statedIn).toBe(opened.cycleId);
  const context = (recorded = held) =>
    run(conditionIntroductions(repository, location, recorded));
  expect((await context()).introductions).toEqual(
    new Map([
      [
        "request.md",
        digest
          .split("\r\n")
          .slice(1, -1)
          .concat("[out-of-scope]")
          .join("\r\n")
          .replace("owner@example.com", "<email>"),
      ],
      ["plan.md", ""],
      ["assignment.md", assignment],
    ]),
  );
  expect(
    (await context({ ...held, writtenAt: "later-read" })).introductions,
  ).toEqual(new Map());
  // A file with no rows can still limit the subject. It cannot silently disappear.
  const part = read.sources[2];
  if (part?.kind !== "working-file") throw new Error("Missing assignment");
  await run(
    keepScopeText(
      location,
      opened.cycleId,
      part.sourceId,
      "A different assignment.",
    ),
  );
  expect((await context()).introductions).toEqual(new Map());
});

// The same two sentences can describe opposite callers when just the neighbouring
// checklist items switch places, with or without a heading between them.
test("a pinned plan keeps each condition beside the words that qualify it", async () => {
  const { repository, location, run, base } = fixture();
  const command = { heading: "Command", text: "Reject an empty name." };
  const library = { heading: "Library", text: "Greet empty names as guests." };
  for (const headings of [true, false]) {
    for (const swap of [true, false]) {
      const pair = swap ? [library, command] : [command, library];
      const details = pair
        .flatMap(({ heading, text }, i) => [
          ...(headings ? ["### " + heading] : []),
          i === 0 ? "For local callers only." : "For hosted callers only.",
          "- " + text,
        ])
        .join("\n");
      const body = "## Done when\n" + details;
      writeFileSync(join(repository, "plan.md"), body);
      const read = await run(readLocalScope(repository, base, ["plan.md"]));
      const opened = await run(
        Cycles.openOrJoinCycle(
          {
            baseOid: base,
            baseRef: base,
            branch: `feature-${headings}-${swap}`,
            branchTipOid: base,
          },
          Identity.UNRESOLVED_ACTOR,
          (cycleId) => keepLocalScope({ location, cycleId }, read, () => {}),
          statedScope(read),
        ),
      );
      const held = await run(Conditions.inForce(opened.cycleId));
      expect(held.conditions.map((row) => row.sourceRef?.section)).toEqual(
        pair.map(({ heading }) =>
          headings ? "Done when · " + heading : "Done when",
        ),
      );
      const context = await run(
        conditionIntroductions(repository, location, held),
      );
      expect(context.introductions.get("plan.md")).toBe(
        headings ? details : body,
      );
    }
  }
});

// Records keeps one ID per wording. The same words can apply to two different subjects.
test("a pinned list keeps all headings for repeated conditions and exclusions", async () => {
  const { repository, location, run, base } = fixture();
  const repeated = (heading: string, text: string) =>
    ["Local", "Hosted"]
      .map((caller) => `## ${caller} callers\n### ${heading}\n- ${text}`)
      .join("\n");
  const files = new Map([
    [
      "plan.md",
      repeated("Done when", "Reject empty names.") +
        "\n## Background\n" +
        "x".repeat(VERIFY_INPUT_CHARS),
    ],
    ["except.md", repeated("Out of scope", "Guest greetings.")],
    [
      "same.md",
      "## Acceptance\nFor local callers\n- Keep the order.\n## Acceptance\nFor hosted callers\n- Keep the order.",
    ],
  ]);
  for (const [file, text] of files) writeFileSync(join(repository, file), text);
  const read = await run(readLocalScope(repository, base, [...files.keys()]));
  const opened = await run(
    Cycles.openOrJoinCycle(
      { baseOid: base, baseRef: base, branch: "feature", branchTipOid: base },
      Identity.UNRESOLVED_ACTOR,
      (cycleId) => keepLocalScope({ location, cycleId }, read, () => {}),
      statedScope(read),
    ),
  );
  const held = await run(Conditions.inForce(opened.cycleId));
  expect(held.conditions).toHaveLength(2);
  expect(held.outOfScope).toHaveLength(1);
  const { introductions, origins } = await run(
    conditionIntroductions(repository, location, held),
  );
  expect(introductions).toEqual(files);
  const both =
    "Plan 1 · Local callers · Done when AND Plan 1 · Hosted callers · Done when";
  // A linked objection still needs both subjects when the full plan cannot fit.
  const objection = claimVerifyStep({
    key: "claim",
    section: "greet",
    turnLimit: 1,
    comment: {
      path: "src/greet.ts",
      side: "new",
      startLine: 2,
      endLine: 2,
      text: "An empty name is rejected.",
      fails: "No guest greeting.",
    },
    reading: { text: "2: if (!name) exit(2)" },
    request: held,
    doneWhen: { id: "D1", text: "Reject empty names." },
    origins,
    introductions,
  });
  expect(objection.spec.task).toContain(`D1 [${both}] Reject empty names.`);
  expect(objection.spec.task).toContain("[Some request clauses omitted.]");
  expect(objection.spec.task).toContain("2: if (!name) exit(2)");
  const source = selectedSource({ request: held, origins, introductions });
  expect(source("Reject empty names.")).toEqual({ from: both });
  expect(source("Keep the order.")).toEqual({
    from: "Plan 3 · Acceptance",
  });
});
