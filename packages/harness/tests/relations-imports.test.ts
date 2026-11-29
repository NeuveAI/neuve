import { expect, test } from "bun:test";
import type {
  GraphImportTarget,
  GraphSnapshotCoverage,
  SourcePath,
} from "@neuve/graph-client";
import {
  RelationsIndex,
  RelationsIndexBuilder,
  type RelationsIndex as Index,
} from "../src/relations.ts";
import { storedImport } from "./fixtures/relations-imports.ts";

/*
 * The imports a small hand-built index stores, through the builder that stores them. The real
 * engine's targets are read in relations-real.test.ts.
 */

const coverage = (
  over: Partial<GraphSnapshotCoverage> = {},
): GraphSnapshotCoverage => ({
  provider: {
    name: "entire-graph",
    version: "fixture",
    identityRevision: "4",
    executable: { sha256: "e".repeat(64), buildIdentity: "verified" },
  },
  repoKey: "local/r",
  schema: { version: "1.3", newerMinor: false, skippedRows: 0 },
  commit: "1".repeat(40),
  tree: "2".repeat(40),
  profile: "full",
  relationSet: ["IMPORTS"],
  skippedRelationFamilies: [],
  languageTiers: { TypeScript: "semantic", Python: "semantic" },
  counts: { files: 0, parsedFiles: 0, symbols: 0, relations: 0, externals: 0 },
  partialFailures: [],
  warnings: [],
  gitlinksNotRead: [{ path: "vendor/lib", commit: null }],
  goBuildExcluded: [],
  health: "ok",
  completenessLevel: "ok",
  importTargets: {
    status: "classified",
    languages: ["Go", "JavaScript", "Python", "TypeScript"],
  },
  ...over,
});

const path = (value: string) => value as SourcePath;

/** One IMPORTS relation per specifier, each carrying its target as graph-client gives it. */
const build = (
  imports: readonly (readonly [
    from: string,
    specifier: string,
    target: GraphImportTarget,
  ])[],
  over: Partial<GraphSnapshotCoverage> = {},
): Promise<Index> => {
  const builder = new RelationsIndexBuilder();
  for (const [file, language] of [
    ["src/a.ts", "TypeScript"],
    ["src/b.ts", "TypeScript"],
    ["src/broken.ts", "TypeScript"],
    ["pkg/mod.py", "Python"],
  ] as const)
    builder.file({ id: `file:${file}`, path: file, language, bytes: 1 });
  for (const [from, specifier, target] of imports)
    builder.relation({
      relation: "IMPORTS",
      fromId: `file:${from}`,
      toId: target.kind === "file" ? `file:${target.path}` : `x:${specifier}`,
      targetKind: target.kind === "file" ? "file" : "external",
      resolution: "import_resolved",
      confidence: 0.9,
      scope: "module",
      evidence: [
        {
          kind: "import_statement",
          location: { kind: "path", path: path(from) },
          detail: specifier,
        },
        {
          kind: `import_target_${target.kind.replace("-", "_")}`,
          location: { kind: "absent" },
          detail: specifier,
          importTarget: { specifier, target },
        },
      ],
      warningCodes: [],
      evidenceDropped: 0,
    });
  return builder.finish(coverage(over));
};

const FIVE = [
  ["src/a.ts", "./b", { kind: "file", path: path("src/b.ts") }],
  [
    "src/a.ts",
    "@scope/pkg/deep",
    {
      kind: "declared-package",
      name: "@scope/pkg",
      manifest: path("package.json"),
    },
  ],
  ["src/a.ts", "node:fs", { kind: "builtin" }],
  ["src/a.ts", "./gone", { kind: "unresolved" }],
  ["pkg/mod.py", "yaml", { kind: "not-classified" }],
  ["src/broken.ts", "./b", { kind: "file", path: path("src/b.ts") }],
] as const;

const answer = (
  kind: string,
  target: string | null = null,
  name: string | null = null,
) => ({ kind, target, name });

// Why: "unresolved" must be only Graph's own answer, and a specifier the file does not import has
// no row at all.
test("the index stores each of Graph's five answers by importing file and specifier", async () => {
  const index = await build(FIVE);
  // The stored form round-trips through its schema.
  expect(RelationsIndex.parse(JSON.parse(JSON.stringify(index)))).toEqual(
    index,
  );
  const at = (path: string, specifier: string) =>
    storedImport(index, path, specifier);
  expect(at("src/a.ts", "./b")).toEqual(answer("file", "src/b.ts"));
  expect(at("src/a.ts", "@scope/pkg/deep")).toEqual(
    answer("declared-package", "package.json", "@scope/pkg"),
  );
  expect(at("src/a.ts", "node:fs")).toEqual(answer("builtin"));
  expect(at("src/a.ts", "./gone")).toEqual(answer("unresolved"));
  expect(at("pkg/mod.py", "yaml")).toEqual(answer("not-classified"));
  expect(at("src/b.ts", "./a")).toBeUndefined();
  expect(at("src/a.ts", "./B")).toBeUndefined();
});

// Why: a specifier Graph classified twice for one file (two statements) is one fact.
test("a repeated specifier of one file keeps its first answer", async () => {
  const index = await build([
    ["src/a.ts", "./b", { kind: "file", path: path("src/b.ts") }],
    ["src/a.ts", "./b", { kind: "unresolved" }],
  ]);
  expect(index.imports.path).toHaveLength(1);
  expect(storedImport(index, "src/a.ts", "./b")?.kind).toBe("file");
});

// Why: a Python `from . import x` statement's specifier is `.` in the tokens record. The engine
// classifies `.` itself (the package's `__init__.py`, or unresolved) on the relation of the first
// imported name, beside `.x`, with its own kind; the index keeps both specifiers of that relation.
test("a Python relative from-import stores `.` and its module, from one relation", async () => {
  const relative = async (dot: GraphImportTarget) => {
    const builder = new RelationsIndexBuilder();
    builder.file({
      id: "file:pkg/mod.py",
      path: "pkg/mod.py",
      language: "Python",
      bytes: 1,
    });
    builder.relation({
      relation: "IMPORTS",
      fromId: "file:pkg/mod.py",
      toId: "file:pkg/x.py",
      targetKind: "file",
      resolution: "import_resolved",
      confidence: 0.9,
      scope: "module",
      evidence: [
        {
          kind: "import_target_file",
          location: { kind: "path", path: path("pkg/x.py") },
          detail: ".x",
          importTarget: {
            specifier: ".x",
            target: { kind: "file", path: path("pkg/x.py") },
          },
        },
        {
          kind: `import_target_${dot.kind}`,
          location: { kind: "absent" },
          detail: ".",
          importTarget: { specifier: ".", target: dot },
        },
      ],
      warningCodes: [],
      evidenceDropped: 0,
    });
    return builder.finish(coverage());
  };
  const package_ = await relative({
    kind: "file",
    path: path("pkg/__init__.py"),
  });
  expect(package_.imports.path).toHaveLength(2);
  expect(storedImport(package_, "pkg/mod.py", ".")).toEqual(
    answer("file", "pkg/__init__.py"),
  );
  expect(storedImport(package_, "pkg/mod.py", ".x")).toEqual(
    answer("file", "pkg/x.py"),
  );
  expect(
    storedImport(await relative({ kind: "unresolved" }), "pkg/mod.py", "."),
  ).toEqual(answer("unresolved"));
  // `..` was never imported here: no row, not unresolved.
  expect(storedImport(package_, "pkg/mod.py", "..")).toBeUndefined();
});
