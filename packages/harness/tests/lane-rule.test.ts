import { expect, test } from "bun:test";
import {
  addedLines,
  CONFIRMED_AXES,
  confirmedMoveOf,
  floorsOf,
  LANE_ORDER,
  laneOf,
  MATRIX,
  sectionLane,
  withPublicSurface,
  publicSurface,
  recordedLane,
  type AddedLine,
  type Move,
} from "../src/lane-rule.ts";

const hunk = (path: string, newStart: number, body: string) => ({
  kind: "text",
  path,
  newPath: path,
  newStart,
  text: `@@ -${newStart},1 +${newStart},3 @@\n${body}`,
});

test("a unit's added lines are the hunk's added lines inside its own new-side ranges", () => {
  const hunks = [
    hunk(
      "a.ts",
      10,
      " keep\n-gone\n+export const one = 1;\n+const two = 2;\n keep\n",
    ),
    hunk("b.ts", 1, "+export const other = 3;\n"),
  ];
  expect(
    addedLines(
      [
        {
          kind: "lines",
          path: "a.ts",
          side: "new",
          startLine: 11,
          endLine: 11,
        },
      ],
      hunks,
    ),
  ).toEqual([{ path: "a.ts", line: 11, text: "export const one = 1;" }]);
  // Old-side ranges and whole-file ownership add no lines.
  expect(
    addedLines(
      [
        {
          kind: "lines",
          path: "a.ts",
          side: "old",
          startLine: 11,
          endLine: 11,
        },
        { kind: "whole-nontext", path: "b.ts", side: "new" },
      ],
      hunks,
    ),
  ).toEqual([]);
});

const line = (path: string, text: string): AddedLine => ({
  path,
  line: 1,
  text,
});

test("the public surface is an exported name, a flag, an environment variable or an option, outside tests and internal packages", () => {
  const fires = (path: string, text: string) =>
    publicSurface([line(path, text)]).map((hit) => hit.kind);
  expect(fires("src/a.ts", "export function run() {")).toEqual(["export"]);
  expect(fires("src/a.ts", "export { run, stop };")).toEqual(["export"]);
  expect(fires("src/a.ts", "const url = process.env.EDITOR_URL;")).toEqual([
    "environment",
  ]);
  expect(fires("src/cli.ts", "program.option('--fast', 'go fast')")).toEqual([
    "flag",
  ]);
  expect(
    fires("src/Environment.ts", "  enableThing: z.boolean().default(false),"),
  ).toEqual(["option"]);
  // An option-shaped key outside an options file is just an object literal.
  expect(fires("src/a.ts", "  enableThing: z.boolean(),")).toEqual([]);
  expect(fires("pkg/a.go", "func Run(ctx context.Context) error {")).toEqual([
    "export",
  ]);
  expect(fires("pkg/a.go", "func (s *Server) Close() error {")).toEqual([
    "export",
  ]);
  expect(fires("pkg/a.go", "type ABISet uint8")).toEqual(["export"]);
  expect(
    fires("pkg/a.go", 'd = flag.Duration("test.fuzztime", 0, "time")'),
  ).toEqual(["flag"]);
  expect(fires("pkg/a.go", 'v := os.Getenv("GOFLAGS")')).toEqual([
    "environment",
  ]);
  // A FlagSet's or Cobra's flags, and a variable read through an exported constant.
  expect(
    fires(
      "cmd/x/attach.go",
      'cmd.Flags().BoolVarP(&force, "force", "f", false, "")',
    ),
  ).toEqual(["flag"]);
  expect(
    fires("cmd/x/main.go", 'fs.BoolVar(&v, "verbose", false, "")'),
  ).toEqual(["flag"]);
  expect(fires("pkg/a.go", "v, ok := os.LookupEnv(EnvConnectTimeout)")).toEqual(
    ["environment"],
  );
  // A string-keyed call on anything but a flag receiver is not a flag: log and trace attributes,
  // or a CLI context reading a flag someone else defined.
  expect(fires("pkg/a.go", 'slog.String("session_id", id),')).toEqual([]);
  expect(
    fires("pkg/a.go", 'logger.Info("x", zap.Duration("elapsed", d))'),
  ).toEqual([]);
  expect(
    fires("pkg/a.go", 'span.SetAttributes(attribute.Int64("http.status", s))'),
  ).toEqual([]);
  expect(fires("pkg/a.go", 'name := c.String("name")')).toEqual([]);
  expect(fires("pkg/a.go", 'v := flag.Func("mode", "", parse)')).toEqual([
    "flag",
  ]);
  // Go's internal packages export no name, but their flags and variables still reach users.
  expect(
    fires(
      "src/cmd/go/internal/work/build.go",
      'cmd.Flag.BoolVar(&x, "race", false, "")',
    ),
  ).toEqual(["flag"]);
  expect(
    fires("src/cmd/go/internal/cfg/cfg.go", 'v := os.Getenv("GOFLAGS")'),
  ).toEqual(["environment"]);
  // Not public: unexported Go names, a method on an unexported type, tests, internal packages.
  expect(fires("pkg/a.go", "func run() error {")).toEqual([]);
  expect(fires("pkg/a.go", "func (di dirInfo) IsDir() bool {")).toEqual([]);
  expect(fires("pkg/a_test.go", "func TestRun(t *testing.T) {")).toEqual([]);
  expect(fires("src/internal/a.go", "func Run() {")).toEqual([]);
  expect(fires("src/__tests__/a.ts", "export const fixture = 1;")).toEqual([]);
  expect(fires("src/a.test.ts", "export const helper = 1;")).toEqual([]);
  expect(fires("src/a.ts", "const local = 1;")).toEqual([]);
});

test("the live public-surface raise only lifts an agent's or automation's unit, and only to human-suggested", () => {
  const exported = [line("src/a.ts", "export const one = 1;")];
  const quiet = [line("src/a.ts", "const one = 1;")];
  expect(withPublicSurface("agentic", exported).lane).toBe("human-suggested");
  expect(withPublicSurface("static-automation", exported).lane).toBe(
    "human-suggested",
  );
  expect(withPublicSurface("human-required", exported).lane).toBe(
    "human-required",
  );
  expect(withPublicSurface("human-suggested", exported).lane).toBe(
    "human-suggested",
  );
  expect(withPublicSurface("agentic", quiet)).toEqual({
    lane: "agentic",
    hits: [],
  });
});

test("public surface excludes stories, helpers and unrelated variables and names actual exports", () => {
  expect(
    publicSurface([
      line("src/a.stories.tsx", "export const Default: Story = {};"),
    ]),
  ).toEqual([]);
  expect(
    publicSurface([
      line("src/test-utils.ts", "export const render = () => {};"),
    ]),
  ).toEqual([]);
  expect(
    publicSurface([line("pkg/a.go", 'theme := prefs.String("theme")')]),
  ).toEqual([]);
  expect(
    publicSurface([line("src/a.ts", "export const enum Mode { A }")])[0]?.names,
  ).toEqual(["Mode"]);
  expect(
    publicSurface([line("src/a.ts", "export { a, /* note */ b };")])[0]?.names,
  ).toEqual(["a", "b"]);
  expect(
    publicSurface([line("src/a.ts", "export { a, b as c, type D };")])[0]
      ?.names,
  ).toEqual(["a", "c", "D"]);
  expect(
    publicSurface([line("src/a.ts", "export default function main() {}")])[0]
      ?.names,
  ).toEqual(["default"]);
  expect(
    publicSurface([line("pkg/a.go", "func (s *Server) Close() error {")])[0]
      ?.names,
  ).toEqual(["Close"]);
});

const assessments = (["low", "high"] as const).flatMap((complexity) =>
  (["easy", "hard"] as const).flatMap((ease) =>
    (["missing", "solid"] as const).flatMap((coverage) =>
      [false, true].flatMap((gap) =>
        (["agentic", "human-suggested"] as const).map((lean) => ({
          complexity: {
            level: complexity,
            factors: [{ cites: ["a.ts:new:1-1"] }],
          },
          validation: {
            level: ease,
            requirements: [
              { cites: ["a.ts:new:1-1"], coverage, requirement: "It parses." },
            ],
          },
          lean: { lane: lean, reason: "said so" },
          gaps: gap ? [{ axis: "ease-of-validation" as const }] : [],
        })),
      ),
    ),
  ),
);

test("a code risk floor never lowers a lane, and with the removal floor off rule 3 is rule 2", () => {
  const surfaces = [
    [line("src/a.ts", "const one = 1;")],
    [line("src/a.ts", "export const one = 1;")],
  ];
  const seen = new Set<string>();
  for (const assessment of assessments)
    for (const added of surfaces) {
      const rule2 = withPublicSurface(laneOf(assessment).lane, added).lane;
      seen.add(rule2);
      for (const to of LANE_ORDER) {
        const trail = sectionLane({
          assessment,
          added,
          floors: [{ rule: "removal", to }],
        });
        expect(trail.surfaced).toBe(rule2);
        expect(LANE_ORDER.indexOf(trail.applied)).toBeGreaterThanOrEqual(
          Math.max(LANE_ORDER.indexOf(rule2), LANE_ORDER.indexOf(to)),
        );
        expect(trail.floors.length).toBe(
          LANE_ORDER.indexOf(to) > LANE_ORDER.indexOf(rule2) ? 1 : 0,
        );
      }
      const facts = {
        removesDeclaration: true,
        removesPublicName: true,
        effects: ["removed", "disabled", "narrowed"] as const,
      };
      // Off: no floor, and rule 3 gives rule 2's lane.
      expect(floorsOf(facts, {})).toEqual([]);
      expect(
        sectionLane({ assessment, added, floors: floorsOf(facts, {}) }).applied,
      ).toBe(rule2);
    }
  // The assessments reach every lane, so every lane was checked under every floor.
  expect([...seen].sort()).toEqual([...LANE_ORDER].sort());
  const on = { removal: true };
  const none = { removesDeclaration: false, removesPublicName: false };
  expect(floorsOf({ ...none, effects: ["changed", "added"] }, on)).toEqual([]);
  for (const facts of [
    { ...none, removesDeclaration: true, effects: [] },
    { ...none, removesPublicName: true, effects: [] },
    { ...none, effects: ["disabled" as const] },
    { ...none, effects: ["narrowed" as const] },
  ])
    expect(floorsOf(facts, on)).toEqual([
      { rule: "removal", to: "human-suggested" },
    ]);
});

/**
 * Lane rule 3's `laneOf`, kept as the oracle that rule 4 with no moves must equal byte for byte.
 */
const rule3LaneOf = (assessment: Parameters<typeof laneOf>[0]) => {
  const quadrant =
    `${assessment.complexity.level}-${assessment.validation.level}` as const;
  const citedComplexity = assessment.complexity.factors.some(
    (factor) => factor.cites.length > 0,
  );
  const citedValidation = assessment.validation.requirements.some(
    (requirement) => requirement.cites.length > 0,
  );
  const validationGap = assessment.gaps.some(
    (gap) => gap.axis === "ease-of-validation",
  );
  let lane: (typeof LANE_ORDER)[number];
  let note: string;
  switch (quadrant) {
    case "low-easy": {
      const open = assessment.validation.requirements.filter(
        (r) => r.coverage !== "solid",
      );
      if (assessment.validation.requirements.length > 0 && open.length === 0) {
        lane = "static-automation";
        note =
          "low and easy, every validation requirement solid (two or more current kinds agree): static automation";
      } else {
        lane = "agentic";
        note = `low and easy: agentic; static automation needs every validation requirement solid, and ${open.length === 0 ? "no requirement is stated" : open.map((r) => `"${r.requirement.slice(0, 80)}" is ${r.coverage}`).join("; ")}`;
      }
      break;
    }
    case "low-hard":
      lane = "human-suggested";
      note = "low complexity, hard to validate: human-suggested";
      break;
    case "high-easy":
      lane =
        assessment.lean?.lane === "human-suggested"
          ? "human-suggested"
          : "agentic";
      note =
        lane === "human-suggested"
          ? `high complexity, easy to validate: human-suggested, as the lean asks (${assessment.lean!.reason})`
          : "high complexity, easy to validate: agentic";
      break;
    case "high-hard":
      lane = "human-required";
      note = "high complexity, hard to validate: human-required";
      break;
  }
  if (assessment.gaps.length > 0) {
    if (quadrant === "high-hard" && citedComplexity && citedValidation) {
      note +=
        "; its gaps cannot lower it, since cited evidence places it high and hard";
    } else {
      lane = "human-suggested";
      note += `; a gap on ${[...new Set(assessment.gaps.map((gap) => gap.axis))].join(" and ")} sends it to human-suggested`;
    }
  }
  const highComplexityValidationGap =
    lane === "human-suggested" &&
    assessment.complexity.level === "high" &&
    citedComplexity &&
    validationGap;
  if (highComplexityValidationGap)
    note += "; evidence of high complexity with a validation gap";
  return { quadrant, lane, note, highComplexityValidationGap };
};

/** Every assessment above, also with no lean, no cites and gaps on either axis. */
const wider = assessments.flatMap((a) => [
  a,
  { ...a, lean: null },
  {
    ...a,
    complexity: { ...a.complexity, factors: [{ cites: [] }] },
    validation: {
      ...a.validation,
      requirements: a.validation.requirements.map((r) => ({ ...r, cites: [] })),
    },
  },
  { ...a, gaps: [{ axis: "complexity" as const }] },
]);

const move = (
  axis: Move["axis"],
  cites: ReadonlyArray<string> = ["risky-edges.1"],
): Move => ({
  signal: "confirmed-request-changes",
  axis,
  direction: "toward-human",
  cites,
});

// Stored rule 3 lanes recompute unchanged, so with no move (absent or empty) every quadrant, lean,
// gap and cite pattern gives exactly rule 3's lane, note, quadrant and flag.
test("with no moves, lane rule 4's laneOf is rule 3's byte for byte", () => {
  for (const assessment of wider) {
    const oracle = rule3LaneOf(assessment);
    expect(laneOf(assessment)).toEqual(oracle);
    expect(laneOf({ ...assessment, movement: [] })).toEqual(oracle);
  }
});

// Each cell of the matrix gives its lane, and a move raises its axis one step, to the top level, so
// the cell it lands in decides the lane.
test("each cell of the matrix gives its lane, and a move raises its axis to the top", () => {
  const base = (
    complexity: "low" | "high",
    ease: "easy" | "hard",
    coverage: "solid" | "missing",
  ) => ({
    complexity: { level: complexity, factors: [{ cites: ["a.ts:new:1-1"] }] },
    validation: {
      level: ease,
      requirements: [
        { cites: ["a.ts:new:1-1"], coverage, requirement: "It parses." },
      ],
    },
    lean: null,
    gaps: [],
  });
  expect(MATRIX).toEqual({
    "low-easy": "by-proof",
    "low-hard": "human-suggested",
    "high-easy": "by-lean",
    "high-hard": "human-required",
  });
  const cell = (a: Parameters<typeof laneOf>[0]) => {
    const out = laneOf(a);
    return [out.quadrant, out.lane];
  };
  expect(cell(base("low", "easy", "solid"))).toEqual([
    "low-easy",
    "static-automation",
  ]);
  expect(cell(base("low", "easy", "missing"))).toEqual(["low-easy", "agentic"]);
  expect(cell(base("low", "hard", "solid"))).toEqual([
    "low-hard",
    "human-suggested",
  ]);
  expect(cell(base("high", "easy", "solid"))).toEqual(["high-easy", "agentic"]);
  expect(cell(base("high", "hard", "solid"))).toEqual([
    "high-hard",
    "human-required",
  ]);
  // A move on complexity: low becomes high; on validation: easy becomes hard. Never lowered.
  const low = base("low", "easy", "solid");
  expect(cell({ ...low, movement: [move("ease-of-validation")] })).toEqual([
    "low-hard",
    "human-suggested",
  ]);
  expect(
    cell({
      ...low,
      movement: [move("complexity"), move("ease-of-validation")],
    }),
  ).toEqual(["high-hard", "human-required"]);
  // A move on an axis already at the top changes no cell.
  const top = base("high", "hard", "solid");
  expect(
    cell({
      ...top,
      movement: [move("complexity"), move("ease-of-validation")],
    }),
  ).toEqual(["high-hard", "human-required"]);
  // Every lane under moves is at least the lane without them: a move only raises.
  for (const assessment of wider)
    for (const movement of [
      [move("complexity")],
      [move("ease-of-validation")],
      [move("complexity"), move("ease-of-validation")],
    ])
      expect(
        LANE_ORDER.indexOf(laneOf({ ...assessment, movement }).lane),
      ).toBeGreaterThanOrEqual(LANE_ORDER.indexOf(laneOf(assessment).lane));
});

// A kept finding's cites are cited evidence on its axis, so a section high and hard by a move keeps
// human-required through a gap only when both axes are cited; without the cites the gap still sends
// it to human-suggested.
test("a move's cites count as cited evidence, so its gap cannot lower a cited high and hard section", () => {
  const uncited = {
    complexity: { level: "low" as const, factors: [{ cites: [] }] },
    validation: {
      level: "easy" as const,
      requirements: [
        { cites: [], coverage: "missing" as const, requirement: "It parses." },
      ],
    },
    lean: null,
    gaps: [{ axis: "ease-of-validation" as const }],
  };
  // Both axes raised and cited by the moves alone: human-required through the gap.
  const cited = laneOf({
    ...uncited,
    movement: [move("complexity"), move("ease-of-validation", ["tests.1"])],
  });
  expect([cited.quadrant, cited.lane]).toEqual(["high-hard", "human-required"]);
  expect(cited.note).toContain("cited evidence places it high and hard");
  // A move with no cites is no cited evidence: the gap wins.
  const bare = laneOf({
    ...uncited,
    movement: [move("complexity", []), move("ease-of-validation", [])],
  });
  expect([bare.quadrant, bare.lane]).toEqual(["high-hard", "human-suggested"]);
  // One axis cited by the reading, the other only by a move: cited on both.
  const mixed = laneOf({
    ...uncited,
    complexity: { level: "high", factors: [{ cites: ["a.ts:new:1-1"] }] },
    movement: [move("ease-of-validation", ["tests.1"])],
  });
  expect(mixed.lane).toBe("human-required");
  // High complexity by a cited move, with a validation gap, sets `highComplexityValidationGap` and
  // sends the unit to human-suggested.
  const flagged = laneOf({ ...uncited, movement: [move("complexity")] });
  expect([flagged.lane, flagged.highComplexityValidationGap]).toEqual([
    "human-suggested",
    true,
  ]);
});

/** The moves a request for changes resting on the given confirmed claims gives: one per axis. */
const confirmed = (
  cites: ReadonlyArray<string> = ["correctness.1"],
): Array<Move> =>
  (["complexity", "ease-of-validation"] as const).map((axis) => ({
    signal: "confirmed-request-changes",
    axis,
    direction: "toward-human",
    cites,
  }));

test("only a request for changes resting on a confirmed claim gives moves, one per axis, citing every claim", () => {
  expect(confirmedMoveOf("approve", [])).toEqual([]);
  expect(confirmedMoveOf("approve", ["c1"])).toEqual([]);
  expect(confirmedMoveOf(null, [])).toEqual([]);
  // A request for changes resting on no confirmed claim is undecided (disagreed), never a move.
  expect(confirmedMoveOf("request-changes", [])).toEqual([]);
  // Both axes: one move each, both citing every claim the request rests on.
  expect(CONFIRMED_AXES).toEqual(["complexity", "ease-of-validation"]);
  expect(confirmedMoveOf("request-changes", ["correctness.1", "c2"])).toEqual(
    confirmed(["correctness.1", "c2"]),
  );
});

// A section Assess called high and easy, with a confirmed request for changes, is high and hard
// and human-required, with or without a validation gap, since the confirmed claims' cites count as
// cited evidence on both axes.
test("a confirmed request for changes with easy validation and high complexity is human-required", () => {
  const plant = {
    complexity: {
      level: "high" as const,
      factors: [{ cites: [] }],
    },
    validation: {
      level: "easy" as const,
      requirements: [
        {
          cites: [],
          coverage: "missing" as const,
          requirement: "Login fails cleanly.",
        },
      ],
    },
    lean: null,
    gaps: [],
  };
  const moved = laneOf({
    ...plant,
    movement: confirmedMoveOf("request-changes", ["correctness.1"]),
  });
  expect([moved.quadrant, moved.lane]).toEqual(["high-hard", "human-required"]);
  expect(moved.note).toBe(
    "high complexity, hard to validate: human-required; a confirmed defect raises its complexity and makes it hard to validate, since its fix must be validated again",
  );
  // With gaps on both axes and nothing the reading cited: only the confirmed claims' cites are
  // cited evidence, on both axes, so it stays human-required.
  const gapped = laneOf({
    ...plant,
    gaps: [{ axis: "ease-of-validation" }, { axis: "complexity" }],
    movement: confirmed(),
  });
  expect(gapped.lane).toBe("human-required");
  expect(gapped.note).toContain("cited evidence places it high and hard");
  // The same assessment with hard validation (the other run) gives the same lane and quadrant.
  const hard = laneOf({
    ...plant,
    validation: { ...plant.validation, level: "hard" },
    movement: confirmed(),
  });
  expect([hard.quadrant, hard.lane]).toEqual([moved.quadrant, moved.lane]);
});

// Low and hard alone is human-suggested, so a confirmed request for changes also raises complexity:
// on a low, easy section it is high and hard, human-required, whether the confirmed claims came
// from a kept finder defect about code (whose own move already raised complexity) or from a Lane
// review alone.
test("a confirmed request for changes with low complexity is human-required, from a finder's or a Lane review's claims", () => {
  const low = {
    complexity: {
      level: "low" as const,
      factors: [{ cites: ["a.ts:new:1-1"] }],
    },
    validation: {
      level: "easy" as const,
      requirements: [
        {
          cites: ["a.ts:new:1-1"],
          coverage: "solid" as const,
          requirement: "It parses.",
        },
      ],
    },
    lean: null,
    gaps: [],
  };
  expect(laneOf(low).lane).toBe("static-automation");
  const finder = laneOf({
    ...low,
    movement: [
      move("complexity", ["correctness.1"]),
      ...confirmed(["correctness.1"]),
    ],
  });
  expect([finder.quadrant, finder.lane]).toEqual([
    "high-hard",
    "human-required",
  ]);
  const claims = ["a", "b", "c"].map((c) => c.repeat(64));
  const review = laneOf({ ...low, movement: confirmed(claims) });
  expect([review.quadrant, review.lane]).toEqual([
    "high-hard",
    "human-required",
  ]);
  expect(review.note).toBe(
    "high complexity, hard to validate: human-required; a confirmed defect raises its complexity and makes it hard to validate, since its fix must be validated again",
  );
});

// The moves are stored on the section's assessment, so the lane can be recomputed from the stored
// entry and the section's added lines: recordedLane reads the moves, and refuses one it cannot.
test("recordedLane reads a stored confirmed request's moves, and refuses one it cannot read", () => {
  const assess = {
    complexity: {
      level: "low" as const,
      factors: [{ cites: ["a.ts:new:1-1"] }],
    },
    easeOfValidation: {
      level: "easy" as const,
      requirements: [
        {
          cites: ["a.ts:new:1-1"],
          coverage: "missing" as const,
          requirement: "",
        },
      ],
    },
    lean: null,
    gaps: [],
  };
  const lane = { floors: [] };
  expect(
    recordedLane({ assess: { ...assess, movement: [] }, lane }, []).applied,
  ).toBe("agentic");
  expect(
    recordedLane(
      {
        assess: {
          ...assess,
          movement: JSON.parse(JSON.stringify(confirmed())) as unknown[],
        },
        lane,
      },
      [],
    ),
  ).toMatchObject({
    quadrant: "high-hard",
    judged: "human-required",
    applied: "human-required",
  });
  for (const bad of [
    { ...confirmed()[0]!, direction: "away-from-human" },
    { ...confirmed()[0]!, axis: "lean" },
    { ...confirmed()[0]!, cites: [7] },
  ])
    expect(() =>
      recordedLane({ assess: { ...assess, movement: [bad] }, lane }, []),
    ).toThrow("A stored move is not one the lane rule reads");
  // An undecided entry is human-required whatever moves it holds.
  expect(
    recordedLane(
      {
        assess: { ...assess, movement: [] },
        lane,
        undecided: { cause: "unconfirmed" },
      },
      [],
    ).applied,
  ).toBe("human-required");
});

test("the removal floor comes from code facts, a row with no movement holds no moves, and a move of another signal is refused", () => {
  const none = {
    removesDeclaration: false,
    removesPublicName: false,
    effects: [],
  };
  for (const options of [{}, { removal: false }, { removal: true }])
    expect(floorsOf(none, options)).toEqual([]);
  expect(
    floorsOf({ ...none, removesDeclaration: true }, { removal: true }),
  ).toEqual([{ rule: "removal", to: "human-suggested" }]);
  const assess = {
    complexity: {
      level: "low" as const,
      factors: [{ cites: ["a.ts:new:1-1"] }],
    },
    easeOfValidation: {
      level: "easy" as const,
      requirements: [
        {
          cites: ["a.ts:new:1-1"],
          coverage: "missing" as const,
          requirement: "",
        },
      ],
    },
    lean: null,
    gaps: [],
  };
  const lane = { floors: [] };
  expect(recordedLane({ assess, lane }, []).applied).toBe("agentic");
  for (const bad of [
    {
      signal: "blast-radius",
      axis: "complexity",
      direction: "toward-human",
      cites: [],
    },
    {
      signal: "kept-finding",
      axis: "complexity",
      direction: "toward-human",
      cites: [],
    },
    null,
  ])
    expect(() =>
      recordedLane({ assess: { ...assess, movement: [bad] }, lane }, []),
    ).toThrow("A stored move is not one the lane rule reads");
});

// With no assessment, an entry's lane comes from what it records, never a default: an undecided
// entry goes to a person, required; an excluded file (a lockfile or declared-generated file) is
// human-suggested; an entry that is neither cannot be placed, and placing it anywhere would invent
// a lane.
test("an entry with no assessment is human-required when undecided, human-suggested when excluded, and an error otherwise", () => {
  const lane = { floors: [] };
  expect(
    recordedLane({ assess: null, lane, undecided: { cause: "failed" } }, []),
  ).toMatchObject({ judged: null, surfaced: null, applied: "human-required" });
  expect(
    recordedLane({ assess: null, lane, excluded: { reason: "lockfile" } }, []),
  ).toMatchObject({ judged: null, surfaced: null, applied: "human-suggested" });
  // Undecided wins over excluded: a person must decide.
  expect(
    recordedLane(
      {
        assess: null,
        lane,
        undecided: { cause: "failed" },
        excluded: { reason: "lockfile" },
      },
      [],
    ).applied,
  ).toBe("human-required");
  expect(() => recordedLane({ assess: null, lane }, [])).toThrow(
    "must be undecided or an excluded file",
  );
});
