// How a decision attributes caller rows to a section's changed symbols, on shapes the plan meets:
// two symbols over one span, a line that ends one symbol and starts another, a class whose four
// changed methods pass the group's row cap, and a recursive edge beside a real caller. Each case
// cuts the head's relation slices with the test files known and checks the section's evidence state,
// its rows and the removed heads, as the reading shows them.
import { expect, test } from "bun:test";
import type { GraphSnapshotCoverage, SourcePath } from "@neuve/graph-client";
import {
  RelationsIndexBuilder,
  relationSlices,
  type RelationSlice,
} from "../src/relations.ts";
import {
  EVIDENCE_RECIPE,
  chooseRows,
  relationSubjects,
} from "../src/readings/evidence.ts";
import { planReadings } from "../src/readings/plan.ts";
import { futureShape } from "./fixtures/readings-future-shape.ts";
import { diff, oidOf, symbolStructure } from "./fixtures/readings.ts";

const coverage = (): GraphSnapshotCoverage => ({
  provider: {
    name: "entire-graph",
    version: "fixture",
    identityRevision: "4",
    executable: { sha256: "e".repeat(64), buildIdentity: "verified" },
  },
  repoKey: "local/r",
  schema: { version: "1.3", newerMinor: false, skippedRows: 0 },
  commit: "2".repeat(40),
  tree: "4".repeat(40),
  profile: "full",
  relationSet: ["CALLS", "CONSTRUCTS", "IMPORTS"],
  skippedRelationFamilies: [],
  languageTiers: { TypeScript: "semantic" },
  counts: { files: 0, parsedFiles: 0, symbols: 0, relations: 0, externals: 0 },
  partialFailures: [],
  warnings: [],
  gitlinksNotRead: [],
  goBuildExcluded: [],
  health: "ok",
  completenessLevel: "ok",
});
/** [name, start, end, container?, kind?, id?] */
type S = readonly [string, number, number, (string | null)?, string?, string?];
type Call = {
  from: string;
  to: string;
  path: string;
  line: number | null;
  res?: string;
};
const B =
  "import { x } from './x';\nconst one = x.open(1);\nconst two = x.close(2);\nconst three = x.mid(3);\n";
const T =
  "import { x } from '../x';\ntest('o', () => x.open());\ntest('c', () => x.close());\ntest('m', () => x.mid());\n";
const FILES: Record<string, string> = {
  "b.ts": B,
  "c.ts": B,
  "o.ts": B,
  "tests/t.test.ts": T,
  "tests/u.test.ts": T,
};
const both = (to: string, line = 2, res?: string): Call[] => [
  { from: "g", to, path: "b.ts", line, ...(res ? { res } : {}) },
  {
    from: "file:tests/t.test.ts",
    to,
    path: "tests/t.test.ts",
    line,
    ...(res ? { res } : {}),
  },
];
/** A structure: one span per top-level symbol, each holding the symbols that start inside it. */
const struct = (text: string, syms: ReadonlyArray<S>) => {
  const tops = syms.filter((s) => (s[3] ?? null) === null);
  const base = symbolStructure(
    text,
    tops.map((s) => ({
      start: s[1],
      end: s[2],
      kind: "declaration" as const,
      name: s[0],
    })),
  );
  return {
    ...base,
    spans: base.spans.map((span) => ({
      ...span,
      symbols: syms
        .filter((s) => s[1] >= span.start && s[1] <= span.end)
        .map((s) => ({
          name: s[0],
          kind: s[4] ?? ((s[3] ?? null) === null ? "function" : "method"),
          qualifiedName: (s[3] ?? null) === null ? s[0] : `${s[3]}.${s[0]}`,
          signature: null,
          container: s[3] ?? null,
          startLine: s[1],
          endLine: s[2],
        })),
    })),
  };
};
type LabOptions = {
  files?: Record<string, string>;
  imports?: ReadonlyArray<readonly [string, string]>;
  isTest?: (p: string) => boolean;
  context?: number;
  relSyms?: ReadonlyArray<S>;
  extraFiles?: string[];
  extraSyms?: ReadonlyArray<{
    id: string;
    name: string;
    path: string;
    start: number;
    end: number;
  }>;
  structures?: Map<string, unknown>;
};
const lab = async (
  before: string,
  after: string,
  baseSyms: ReadonlyArray<S>,
  headSyms: ReadonlyArray<S>,
  calls: ReadonlyArray<Call>,
  o: LabOptions = {},
) => {
  const H = diff(
    "x.ts",
    before,
    after,
    o.context === undefined ? {} : { context: o.context },
  );
  const p = planReadings({
    hunks: H,
    structures: (o.structures ??
      new Map([
        [oidOf(before), struct(before, baseSyms)],
        [oidOf(after), struct(after, headSyms)],
      ])) as never,
  });
  const builder = new RelationsIndexBuilder();
  const paths = [
    "x.ts",
    "b.ts",
    "c.ts",
    "o.ts",
    "tests/t.test.ts",
    "tests/u.test.ts",
    ...(o.extraFiles ?? []),
  ];
  for (const path of paths)
    builder.file({
      id: `file:${path}`,
      path,
      language: "TypeScript",
      bytes: 1,
    });
  const rel = [
    ...(o.relSyms ?? headSyms).map((s) => ({
      id: s[5] ?? s[0],
      name: s[0],
      path: "x.ts",
      start: s[1],
      end: s[2],
    })),
    { id: "g", name: "g", path: "b.ts", start: 1, end: 9 },
    { id: "k", name: "k", path: "c.ts", start: 1, end: 9 },
    ...(o.extraSyms ?? []),
  ];
  for (const s of rel)
    builder.symbol({
      id: s.id,
      name: s.name,
      qualifiedName: s.name,
      kind: "function",
      language: "TypeScript",
      path: s.path,
      startLine: s.start,
      endLine: s.end,
      containerId: null,
      signature: null,
    });
  for (const [from, to] of o.imports ?? [])
    builder.relation({
      relation: "IMPORTS",
      fromId: `file:${from}`,
      toId: `file:${to}`,
      targetKind: "file",
      resolution: "exact",
      confidence: 1,
      scope: null,
      evidence: [],
      warningCodes: [],
      evidenceDropped: 0,
    } as never);
  for (const c of calls)
    builder.relation({
      relation: "CALLS",
      fromId: c.from,
      toId: c.to,
      targetKind: "symbol",
      resolution: c.res ?? "exact",
      confidence: 0.8,
      scope: null,
      evidence: [
        {
          kind: "call_site",
          location:
            c.line === null
              ? { kind: "path", path: c.path as SourcePath }
              : { kind: "point", path: c.path as SourcePath, line: c.line },
          detail: null,
        },
      ],
      warningCodes: [],
      evidenceDropped: 0,
    });
  const index = futureShape(await builder.finish(coverage()));
  const hs = new Map(H.map((h) => [h.hunkId, h]));
  const isTest = o.isTest ?? ((path: string) => path.startsWith("tests/"));
  // Cut as the reading task cuts them now: with the test files known.
  const slices = new Map(
    relationSlices(
      { base: { gap: "over-bound", tag: null }, head: index },
      relationSubjects(p, hs),
      { base: () => false, head: isTest },
    ).map((s): [string, RelationSlice] => [s.key, s]),
  );
  const files: Record<string, string> = {
    ...(o.files ?? FILES),
    "x.ts": after,
  };
  const read: string[] = [];
  const at = (path: string, line: number) => {
    read.push(path);
    return files[path]?.split("\n")[line - 1] ?? null;
  };
  const gid = p.groups[0]!.id;
  const evidence = {
    recipe: EVIDENCE_RECIPE,
    group: gid,
    outcome: "read" as const,
    relations: { head: "k", base: null },
    sections: p.groups.flatMap((g) => chooseRows(p, g.id, slices, at, hs)),
  };
  const sections = p.sections.map((s) => {
    const e = evidence.sections.find((x) => x.key === s.key);
    return {
      name: s.name,
      state: e?.relations,
      rows: e?.rows.map(
        (r) =>
          `${r.kind} of ${r.symbol}${r.confirmed ? "" : " (unconfirmed)"}: ${r.path} line ${r.line}`,
      ),
      heads: s.removedHeads.map((h) => `${h.startLine}-${h.endLine}`),
    };
  });
  return sections.map((s) => [s.name, s.state, s.rows, s.heads]);
};
const fb = "export function f() {\n  return 1;\n}\n";
const fa = "export function f() {\n  return 2;\n}\n";
const F: S[] = [["f", 1, 3]];
const c = (line: number | null = 2, from = "g", path = "b.ts"): Call => ({
  from,
  to: "f",
  path,
  line,
});
const t = (line: number | null = 2, path = "tests/t.test.ts"): Call => ({
  from: `file:${path}`,
  to: "f",
  path,
  line,
});

test("of two symbols over one span, a section is shown only when both have caller rows", async () => {
  const two: S[] = [
    ["f", 1, 3, null, "variable"],
    ["f", 1, 3, null, "function", "f#fn"],
  ];
  expect(await lab(fb, fa, two, two, both("f"))).toEqual([
    [
      "f",
      "partial",
      ["caller of f: b.ts line 2", "test of f: tests/t.test.ts line 2"],
      ["1-3"],
    ],
  ]);
  expect(await lab(fb, fa, two, two, [...both("f"), ...both("f#fn")])).toEqual([
    [
      "f",
      "shown",
      [
        "caller of f: b.ts line 2",
        "test of f: tests/t.test.ts line 2",
        "caller of f: b.ts line 2",
        "test of f: tests/t.test.ts line 2",
      ],
      ["1-3"],
    ],
  ]);
});

test("a changed line that ends one symbol and starts a shorter one needs only the shorter one's rows", async () => {
  const before =
    "function a() {\n  let y = 1;\n  return y;\n} function b() {\n}\n";
  const after =
    "function a() {\n  let y = 1;\n  return y;\n} function b(x) {\n}\n";
  const syms: S[] = [
    ["a", 1, 4],
    ["b", 4, 5],
  ];
  expect(await lab(before, after, syms, syms, both("b"))).toEqual([
    [
      "a",
      "shown",
      ["caller of b: b.ts line 2", "test of b: tests/t.test.ts line 2"],
      ["4-5"],
    ],
  ]);
});

test("a class whose four changed methods all have rows passes the three symbols a section shows: over-cap, three shown", async () => {
  const before =
    "class C {\n  a() { return 1; }\n  b() { return 1; }\n  c() { return 1; }\n  d() { return 1; }\n}\n";
  const syms: S[] = [
    ["C", 1, 6, null, "class"],
    ["a", 2, 2, "C"],
    ["b", 3, 3, "C"],
    ["c", 4, 4, "C"],
    ["d", 5, 5, "C"],
  ];
  expect(
    await lab(
      before,
      before.replaceAll("return 1", "return 2"),
      syms,
      syms,
      ["a", "b", "c", "d"].flatMap((id) => both(id)),
    ),
  ).toEqual([
    [
      "C",
      "over-cap",
      [
        "caller of d: b.ts line 2",
        "test of d: tests/t.test.ts line 2",
        "caller of c: b.ts line 2",
        "test of c: tests/t.test.ts line 2",
        "caller of b: b.ts line 2",
        "test of b: tests/t.test.ts line 2",
      ],
      ["2-2", "3-3", "4-4", "5-5"],
    ],
  ]);
});

test("a recursive call beside a real caller is not a row: the real caller shows the section", async () => {
  const before = "export function f(n) {\n  return n ? f(n - 1) : 1;\n}\n";
  expect(
    await lab(before, before.replace(": 1", ": 2"), F, F, [
      { from: "f", to: "f", path: "x.ts", line: 2 },
      c(),
      t(),
    ]),
  ).toEqual([
    [
      "f",
      "shown",
      ["caller of f: b.ts line 2", "test of f: tests/t.test.ts line 2"],
      ["1-3"],
    ],
  ]);
});
