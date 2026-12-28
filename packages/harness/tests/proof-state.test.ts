// Proof state is set by code alone, in the order the shared rule gives (Missing, Out of date,
// Conflicting, Proven, Thin), and static automation rests on it: only a Proven requirement is solid
// coverage, which is what lets a low, easy section close on its checks.
import { expect, test } from "bun:test";
import {
  coverageOf,
  metProblem,
  rowProofState,
  servesRow,
  sufficient,
  type NamedProof,
  type RowProof,
} from "../src/proof-state.ts";

const records: ReadonlyMap<string, NamedProof> = new Map([
  ["run", { kind: "test-run", currency: "current" }],
  ["lint", { kind: "static-analysis", currency: "current" }],
  [
    "old-run",
    {
      kind: "test-run",
      currency: "stale: its commit is not in the head's history",
    },
  ],
]);

const requirement = (
  proof: ReadonlyArray<string>,
  rest: Partial<{
    agree: boolean | null;
    testable: boolean;
    untested: string;
  }> = {},
) => ({
  kinds: ["test-run", "static-analysis"] as const,
  proof,
  agree: rest.agree === undefined ? true : rest.agree,
  testable: rest.testable ?? true,
  untested: rest.untested ?? "",
});

test("proof state follows the shared rule's order, and only Proven is solid", () => {
  const missing = coverageOf(requirement([]), records);
  expect([missing.proofState, missing.coverage]).toEqual([
    "missing",
    "missing",
  ]);
  // A record the reading named that Records does not hold is still Missing.
  expect(coverageOf(requirement(["nowhere"]), records).proofState).toBe(
    "missing",
  );
  const proven = coverageOf(requirement(["run", "lint"]), records);
  expect([proven.proofState, proven.coverage]).toEqual(["proven", "solid"]);
  const stale = coverageOf(requirement(["old-run", "lint"]), records);
  expect([stale.proofState, stale.coverage]).toEqual([
    "out-of-date",
    "shallow",
  ]);
  // A changed pinned source leaves it out of date too.
  expect(
    coverageOf(requirement(["run", "lint"]), records, ["changed"]).proofState,
  ).toBe("out-of-date");
  const conflicting = coverageOf(
    requirement(["run", "lint"], { agree: false }),
    records,
  );
  expect([conflicting.proofState, conflicting.coverage]).toEqual([
    "conflicting",
    "shallow",
  ]);
  const thin = coverageOf(requirement(["run"]), records);
  expect([thin.proofState, thin.coverage]).toEqual(["thin", "shallow"]);
  // An exemption waives the test, not the need for two accessible kinds.
  expect(
    coverageOf(
      {
        kinds: ["static-analysis"],
        proof: ["lint", "run"],
        agree: true,
        testable: false,
        untested: "",
      },
      new Map([
        ["lint", { kind: "static-analysis", currency: "current" }],
        ["run", { kind: "log", currency: "current" }],
      ]),
    ).proofState,
  ).toBe("thin");
  expect(
    coverageOf(
      {
        kinds: ["static-analysis"],
        proof: ["lint", "run"],
        agree: true,
        testable: false,
        untested: "It draws on a canvas no test can read.",
      },
      new Map([
        ["lint", { kind: "static-analysis", currency: "current" }],
        ["run", { kind: "log", currency: "current" }],
      ]),
    ).proofState,
  ).toBe("proven");
});

// A listing permits inspection. Only the two usable observations can establish agreement.
// A valid video stays linked but cannot supply a required kind or appear in an agreement.
test("Assess and unassessed rows count only usable kinds after inspection", () => {
  const text = "The greeting names the caller.";
  const listed = new Map<string, RowProof>(
    (["test-run", "video", "log"] as const).map((kind) => [
      kind,
      { id: kind, kind, requirement: text, currency: "current" },
    ]),
  );
  const check = {
    ...requirement([...listed.keys()]),
    kinds: ["video"] as const,
    requirement: text,
  };
  const row = { row: "D1", text, requirements: [check] };
  const assessment = coverageOf(check, listed);
  expect(assessment.proofState).toBe("thin");
  expect(rowProofState(row, listed)).toMatchObject({
    state: "thin",
    proofNote: assessment.proofNote,
  });
  expect(
    metProblem({ row: row.row, cites: check.proof }, row, listed),
  ).toBeUndefined();
  const unassessed = { ...row, requirements: [] };
  expect(rowProofState(unassessed, listed).state).toBe("thin");
  expect(
    metProblem({ row: row.row, cites: check.proof }, unassessed, listed),
  ).toBeUndefined();
  const optional = rowProofState(unassessed, listed, check.proof, false, {
    proofIds: check.proof,
    credited: ["test-run", "log"],
    unavailable: ["video"],
    agree: true,
  });
  expect(optional.state).toBe("proven");
  expect(optional.proofNote).toBe(
    "Its kinds of proof agree and are current: a test run and logs.",
  );
  listed.delete("log");
  expect(rowProofState(unassessed, listed).state).toBe("thin");
  const pair = [...listed.keys()];
  expect(
    rowProofState(unassessed, listed, pair, false, {
      proofIds: pair,
      credited: ["test-run"],
      unavailable: ["video"],
      agree: true,
    }).state,
  ).toBe("thin");
});

// Why: a row is met only on proof that serves it, and a proof record now names the condition it
// serves by id. If the id were one signal among others, two records for another condition whose
// wording happens to repeat would make a row met; if the row's shown state and the met rule were
// computed apart, a row could read Thin and met at once.
test("a record that names a condition serves that condition's row alone, and the row's state agrees with the met rule", () => {
  const row = {
    row: "D1",
    text: "The greeting names the caller.",
    conditionId: "c1",
    requirements: [],
  };
  const proof = (
    id: string,
    kind: RowProof["kind"],
    scopeItem: string | null,
    currency = "current",
    requirement = "anything",
  ) => [id, { id, kind, requirement, scopeItem, currency }] as const;
  expect(servesRow(proof("a", "test-run", "c1")[1], row)).toBe(true);
  // The same words as the row, recorded for another condition: not this row's.
  expect(
    servesRow(proof("a", "test-run", "c2", "current", row.text)[1], row),
  ).toBe(false);
  // A record that names none is matched by its words, as before.
  expect(
    servesRow(proof("a", "test-run", null, "current", row.text)[1], row),
  ).toBe(true);
  // Neither a row missing its ID nor an Assess citation may appropriate a named record.
  expect(
    servesRow(proof("a", "test-run", "c9", "current", row.text)[1], {
      ...row,
      conditionId: undefined,
    }),
  ).toBe(false);
  expect(
    servesRow(proof("a", "test-run", "c9", "current", row.text)[1], {
      ...row,
      requirements: [{ requirement: row.text, kinds: [], proof: ["a"] }],
    }),
  ).toBe(false);
  // Changing case, whitespace or punctuation changes a stated condition.
  for (const words of [
    row.text.toUpperCase(),
    " " + row.text,
    row.text.slice(0, -1),
  ])
    expect(
      servesRow(proof("a", "test-run", null, "current", words)[1], row),
    ).toBe(false);

  const states = (proofs: ReadonlyArray<readonly [string, RowProof]>) => {
    const held = new Map(proofs);
    const { state, proofIds } = rowProofState(row, held);
    const met = metProblem({ row: "D1", cites: proofIds }, row, held);
    return [state, met === undefined] as const;
  };
  expect(states([])).toEqual(["missing", false]);
  expect(states([proof("a", "test-run", "c1")])).toEqual(["thin", false]);
  expect(
    states([proof("a", "test-run", "c1"), proof("b", "test-run", "c1")]),
  ).toEqual(["thin", false]);
  expect(
    states([proof("a", "test-run", "c1"), proof("b", "static-analysis", "c1")]),
  ).toEqual(["thin", true]);
  // One kind current and one gone stale: the current one is what stands, and it is one kind.
  expect(
    states([
      proof("a", "test-run", "c1"),
      proof("b", "static-analysis", "c1", "stale: its commit moved"),
    ]),
  ).toEqual(["thin", false]);
  // Every serving record went stale when the file changed: Out of date.
  expect(
    states([
      proof("a", "test-run", "c1", "stale: src/greet.ts changed after it"),
      proof(
        "b",
        "static-analysis",
        "c1",
        "stale: src/greet.ts changed after it",
      ),
    ]),
  ).toEqual(["out-of-date", false]);
  // Proof recorded after the fix, naming the same condition, counts beside the stale proof from
  // before it. It can be offered for inspection but is not yet verified.
  expect(
    states([
      proof("a", "test-run", "c1", "stale: src/greet.ts changed after it"),
      proof(
        "b",
        "static-analysis",
        "c1",
        "stale: src/greet.ts changed after it",
      ),
      proof("c", "test-run", "c1"),
      proof("d", "static-analysis", "c1"),
    ]),
  ).toEqual(["thin", true]);
  // Two kinds recorded for another condition leave this one with nothing.
  expect(
    states([proof("a", "test-run", "c2"), proof("b", "static-analysis", "c2")]),
  ).toEqual(["missing", false]);
});

// A newer log can be visible while the test it needs is older than the listing limit.
test("Assess and Guided describe the listed log without claiming the test was never recorded", () => {
  const text = "The command retries.";
  const record = {
    id: "p1",
    kind: "log" as const,
    requirement: text,
    currency: "current",
  };
  const listed = new Map([[record.id, record]]);
  const check = {
    ...requirement([record.id]),
    requirement: text,
    kinds: ["log", "test-run"] as const,
  };
  const row = { row: "D1", text, requirements: [check] };
  const assessed = coverageOf(check, listed, [], true);
  const guided = rowProofState(row, listed, undefined, true);
  expect(assessed.proofState).toBe("thin");
  expect(assessed.note).not.toContain("not recorded");
  expect(assessed.proofNote).toBe(
    "The listed proof contains only logs. It lacks a test run.",
  );
  expect(guided).toMatchObject({
    state: "thin",
    proofIds: [record.id],
    proofNote: assessed.proofNote,
  });
  expect(rowProofState(row, listed).proofNote).toBe(
    "One kind of proof alone: logs; not recorded: a test run.",
  );
});

// Two available kinds cannot cure a conflicting, incomplete or stale checkpoint. Both
// the row and the check of a proposed met answer must apply the checkpoint's own inputs.
test("the row and its cited subset must support every matching requirement independently", () => {
  const held = new Map(
    [
      ...records,
      ["log", { kind: "log" as const, currency: "current" }] as const,
    ].map(([id, proof]) => [
      id,
      { ...proof, id, scopeItem: "condition", requirement: "Other words" },
    ]),
  );
  const check = (
    requirements: ReturnType<typeof requirement>[],
    cites = ["run", "lint"],
  ) => {
    const row = {
      row: "D1",
      conditionId: "condition",
      text: "It works",
      requirements: requirements.map((r) => ({
        ...r,
        requirement: "It works",
      })),
    };
    const state = rowProofState(row, held);
    return [state.state, !metProblem({ row: row.row, cites }, row, held)];
  };
  // A pair can be inspected without claiming success. Another Thin requirement cannot
  // hide behind this one when the two states tie.
  const offered = requirement(["run", "lint"], { agree: null });
  expect(check([offered])).toEqual(["thin", true]);
  expect(check([offered, requirement(["run"])])).toEqual(["thin", false]);
  expect(check([offered], ["run", "log"])).toEqual(["thin", false]);
  expect(coverageOf(offered, held)).toMatchObject({
    coverage: "shallow",
    proofState: "thin",
    proofNote: expect.stringMatching(/unverified/),
  });
  expect(check([requirement([])])).toEqual(["missing", false]);
  expect(check([requirement(["run"]), requirement(["lint"])])).toEqual([
    "thin",
    false,
  ]);
  expect(check([requirement(["run", "lint"], { agree: false })])).toEqual([
    "conflicting",
    false,
  ]);
  expect(check([requirement(["run", "lint", "old-run"])])).toEqual([
    "out-of-date",
    false,
  ]);
  expect(check([requirement(["run", "lint"])])).toEqual(["proven", true]);
  expect(check([requirement(["run", "lint"])], ["run", "log"])).toEqual([
    "proven",
    false,
  ]);
  expect(check([], ["lint", "log"])).toEqual(["thin", false]);

  // The same observed pair can establish the row alone but cannot replace a
  // third result when an assessment bound it to this requirement.
  const proofIds = ["run", "lint", "log"];
  const needed = {
    ...requirement(proofIds, { agree: null }),
    requirement: "It works",
  };
  const reviewed = (
    requirements: (typeof needed)[],
    credited = ["run", "lint"],
    agree = true,
  ) =>
    rowProofState(
      {
        row: "D1",
        conditionId: "condition",
        text: needed.requirement,
        requirements,
      },
      held,
      proofIds,
      false,
      {
        proofIds,
        credited,
        unavailable: proofIds.filter((id) => !credited.includes(id)),
        agree,
      },
    );
  expect(reviewed([]).state).toBe("proven");
  expect(reviewed([needed]).state).toBe("thin");
  // A larger set can refute the claim without confirming the narrower assessment.
  const pair = { ...needed, proof: ["run", "lint"] };
  expect(reviewed([pair], proofIds).state).toBe("thin");
  expect(reviewed([pair], proofIds, false).state).toBe("conflicting");
  expect(reviewed([pair], [...proofIds, "unlisted"], false).state).toBe("thin");
  // A separate disagreement cannot hide a missing or stale requirement.
  expect(reviewed([{ ...needed, proof: [] }], proofIds, false).state).toBe(
    "missing",
  );
  expect(
    reviewed([{ ...needed, proof: ["old-run"] }], proofIds, false).state,
  ).toBe("out-of-date");

  // The same pair can support a narrower claim within a compound requirement, but a keep
  // cannot settle another requirement on this file solely because it names the same IDs.
  const pairIds = ["run", "lint"];
  const confirmed = (proof: string[], agree: boolean | null) => {
    const row = {
      row: "D1",
      conditionId: "condition",
      text: "It works",
      requirements: [
        { ...requirement(pairIds), requirement: "It works" },
        { ...requirement(proof), requirement: "A distinct assertion", agree },
      ],
    };
    return rowProofState(row, held, pairIds, false, {
      proofIds: pairIds,
      credited: pairIds,
      unavailable: [],
      agree: true,
    }).state;
  };
  held.set("other", { ...held.get("log")!, id: "other", scopeItem: "second" });
  expect(confirmed(pairIds, null)).toBe("thin");
  expect(confirmed([...pairIds, "", " "], null)).toBe("thin");
  expect(confirmed([...pairIds, "run", ""], false)).toBe("conflicting");
  expect(confirmed([...pairIds, "other"], false)).toBe("proven");

  // Two independently proven requirements can still leave a claim short of
  // a required kind or a test. Combining the named IDs would hide that gap.
  held.set("second-run", { ...held.get("run")!, id: "second-run" });
  const shared = (proof: string[], cites: string[], exempt = false) => {
    const row = {
      row: "D1",
      conditionId: "condition",
      text: "It works",
      requirements: [
        {
          ...requirement(exempt ? ["lint", "log"] : pairIds),
          requirement: "It works",
          kinds: exempt ? (["log"] as const) : [],
          testable: !exempt,
          untested: exempt ? "Needs direct observation." : "",
        },
        {
          ...requirement(proof),
          requirement: "Another assertion",
          kinds: ["log"] as const,
          sharedTestable: true,
        },
      ],
    };
    expect(rowProofState(row, held).state).toBe("proven");
    return metProblem({ row: row.row, cites }, row, held);
  };
  expect(shared(["run", "log"], pairIds)).toBeDefined();
  expect(shared(["second-run", "log"], [...pairIds, "log"])).toBeDefined();
  expect(shared(["second-run", "log"], ["lint", "log"], true)).toBeDefined();
  expect(
    shared(["second-run", "log"], [...pairIds, "second-run", "log"]),
  ).toBeUndefined();

  // An earlier reading can already hold two separate judgments. The local
  // check keeps its own records, without erasing a dispute on the shared one.
  const cites = ["run", "log"];
  const local = {
    ...requirement(cites),
    requirement: "Log the farewell.",
    kinds: ["log"] as const,
  };
  const existing = (proof: string[], agree: boolean | null) => {
    const row = {
      row: "D1",
      conditionId: "condition",
      text: "Both messages name the caller.",
      requirements: [
        local,
        {
          ...requirement(proof, { agree }),
          requirement: "Verify the output once.",
          kinds: [],
          sharedTestable: true,
        },
      ],
    };
    return rowProofState(row, held, cites);
  };
  expect(existing(pairIds, true)).toMatchObject({
    state: "proven",
    proofIds: [...cites].sort(),
  });
  expect(existing(pairIds, null).state).toBe("thin");
  expect(existing(cites, false).state).toBe("conflicting");
  expect(coverageOf(local, held).proofState).toBe("proven");
});

// Naming a test run and requiring one through testability impose the same
// obligation. Two other observed kinds cannot replace the shared test.
test.each(["local", "shared"])(
  "a test run named by the %s check is still required by both",
  (named) => {
    const text = "It works";
    const held = new Map(
      (["test-run", "log", "telemetry", "static-analysis"] as const).map(
        (kind) => [
          kind,
          {
            id: kind,
            kind,
            currency: "current",
            requirement: text,
            conditionId: "one",
          },
        ],
      ),
    );
    const cites = ["test-run", "log", "telemetry"];
    const requirementFor = (where: string) =>
      named === where
        ? {
            kinds: ["test-run"] as const,
            testable: false,
            untested: "Needs direct observation.",
          }
        : { kinds: [], testable: true };
    const row = {
      row: "D1",
      text,
      requirements: [
        {
          requirement: text,
          proof: cites,
          agree: true,
          ...requirementFor("local"),
        },
        {
          requirement: "Another assertion",
          proof: ["test-run", "static-analysis"],
          agree: true,
          sharedTestable: named === "local",
          ...requirementFor("shared"),
        },
      ],
    };
    expect(metProblem({ row: row.row, cites }, row, held)).toBeUndefined();
    const checked = rowProofState(row, held, cites);
    expect(checked.proofIds).toEqual([...cites].sort());
    // The test can be available for the row without being named in the
    // assessment. Its absence is specific to those cited observations.
    expect(checked.proofNote).not.toContain("No test can check it");
    const subset = {
      ...requirement(["log", "telemetry"]),
      ...requirementFor("local"),
    };
    const limited = coverageOf(subset, held);
    expect(limited.proofNote).toContain("The cited proof");
    expect(limited.proofNote).toContain("test run");
    expect(coverageOf(subset, held, [], true).proofNote).toBe(
      limited.proofNote,
    );
    const unrelated = new Map(
      [...held].map(([id, p]) => [
        id,
        { ...p, conditionId: subset.proof.includes(id) ? "here" : "another" },
      ]),
    );
    expect(coverageOf(subset, unrelated).proofNote).not.toContain(
      "cited proof",
    );
    const unnamed = new Map(
      [...held].map(([id, p]) => [id, { ...p, conditionId: undefined }]),
    );
    expect(coverageOf(subset, unnamed).proofNote).not.toContain("cited proof");
    expect(
      sufficient(checked.support!, {
        proofIds: cites,
        credited: ["log", "telemetry"],
        unavailable: ["test-run"],
      }),
    ).toBe(false);
    expect(
      sufficient(checked.support!, {
        proofIds: cites,
        credited: cites,
        unavailable: [],
      }),
    ).toBe(true);
    expect(
      rowProofState(row, held, cites, false, undefined, new Set(["test-run"]))
        .state,
    ).toBe("thin");
  },
);
