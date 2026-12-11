// Why: files GitHub Linguist's generated or vendored list marks skip the model readings, with the
// repository's own attributes winning in both directions (the map's exclusion is fed by the
// `linguist` reader). These tests hold the reader to each list's rule and pattern kinds, to
// kept files, to the attributes in both directions, to the unsure read and the read bound (the
// safe direction: no mark, so the file is read) and to its `by` text.
import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import {
  DECLARATION_GAPS,
  DECLARATION_READERS,
  DECLARATIONS_RECIPE,
  LINGUIST_GAP,
  LINGUIST_READER_RECIPE,
  readDeclarations,
  type Suggestion,
} from "../src/declarations.ts";
import { lsTree } from "../src/git-objects.ts";
import {
  KEPT_FILES,
  KEPT_FILES_RECIPE,
  READ_BOUND_BYTES,
  linguistListMarks,
  linguistMarkOf,
  allUnspecified,
  ambiguousAttributes,
  readCommitAttributes,
} from "../src/linguist-lists.ts";
import { INDEX_BOUNDS } from "../src/search-index.ts";

const root = mkdtempSync(join(tmpdir(), "declarations-linguist-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const scratchRepository = (name: string) => {
  const repository = join(root, name);
  const run = (...args: Array<string>) => {
    const done = Bun.spawnSync(["git", "-C", repository, ...args], {
      env: GIT_ENV,
    });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
    return done.stdout.toString().trim();
  };
  Bun.spawnSync(["git", "init", "-q", repository], { env: GIT_ENV });
  const commit = (files: Readonly<Record<string, string>>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), text);
    }
    run("add", "-A");
    run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "c");
    return run("rev-parse", "HEAD");
  };
  /** A commit built from paths as bytes, past the file system's normalisation. */
  const commitPaths = (files: Readonly<Record<string, string>>) => {
    for (const [path, text] of Object.entries(files)) {
      const blob = Bun.spawnSync(
        ["git", "-C", repository, "hash-object", "-w", "--stdin"],
        { stdin: new TextEncoder().encode(text), env: GIT_ENV },
      );
      run(
        "-c",
        "core.precomposeUnicode=false",
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${blob.stdout.toString().trim()},${path}`,
      );
    }
    const tree = run("-c", "core.precomposeUnicode=false", "write-tree");
    const author = ["-c", "user.name=t", "-c", "user.email=t@t"];
    const created = run(...author, "commit-tree", tree, "-m", "c");
    run("update-ref", "HEAD", created);
    return created;
  };
  /** The repository's local attributes file: written, removed, or a directory in its place. */
  const infoAttributes = (content: string | null | { directory: true }) => {
    const file = join(repository, ".git", "info", "attributes");
    rmSync(file, { recursive: true, force: true });
    if (content === null) return;
    mkdirSync(dirname(file), { recursive: true });
    if (typeof content === "string") writeFileSync(file, content);
    else mkdirSync(file);
  };
  const link = (path: string, target: string) => {
    mkdirSync(dirname(join(repository, path)), { recursive: true });
    symlinkSync(target, join(repository, path));
  };
  return { repository, run, commit, commitPaths, infoAttributes, link };
};

/**
 * The isolated attribute read of a revision: per path the attributes Git printed as anything but
 * unspecified, and where a printed word is in doubt, with the files that put it there.
 */
const attributeRead = async (
  repository: string,
  revision: string,
  paths: ReadonlyArray<string>,
) => {
  const read = await Effect.runPromise(
    readCommitAttributes(repository, revision, paths),
  );
  const printed = Object.fromEntries(
    [...read.values].flatMap(([path, values]) => {
      const named = Object.entries(values).flatMap(([attribute, value]) =>
        value.state === "unspecified"
          ? []
          : [`${attribute}=${value.value ?? value.state}`],
      );
      return named.length === 0 ? [] : [[path, named]];
    }),
  );
  const doubts = Object.fromEntries(
    [...ambiguousAttributes(read.files, read.values, paths)].map(
      ([path, list]) => [
        path,
        list.map(({ attribute, word, files, unread }) =>
          [
            `${attribute}=${word}`,
            ...files.map((file) => `in ${file}`),
            ...unread.map((file) => `unread ${file}`),
          ].join(" "),
        ),
      ],
    ),
  );
  return { printed, doubts };
};

const filesOf = (paths: ReadonlyArray<string>) =>
  Object.fromEntries(paths.map((path) => [path, "one\n"]));

const declarationsAt = async (
  repository: string,
  revision: string,
  paths: ReadonlyArray<string>,
  linguist = true,
) => {
  const tree = await Effect.runPromise(lsTree(repository, revision));
  return Effect.runPromise(
    readDeclarations({ repository, revision, tree, paths, linguist }),
  );
};

/** The `linguist` reader's suggestions per path, as `[standard, by]`. */
const linguistOf = (byPath: ReadonlyMap<string, ReadonlyArray<Suggestion>>) =>
  Object.fromEntries(
    [...byPath]
      .map(
        ([path, list]) =>
          [
            path,
            list
              .filter((entry) => entry.standard !== undefined)
              .map((entry) => [entry.standard, entry.by]),
          ] as const,
      )
      .filter(([, list]) => list.length > 0),
  );

// A minified script: one line far above Linguist's average of 110 characters, no marker words.
const minified = (bytes: number) => `var a=${"1+".repeat(bytes / 2 - 6)}1;\n`;
const PLAIN = "export const one = 1;\n";

const FILES = {
  // A generated rule by path.
  "htmlcov/report.txt": "coverage\n",
  // A generated rule by content.
  "web/app.js": minified(600),
  // A vendor pattern.
  "dist/out.txt": "bundle\n",
  // Over Linguist's Git reader's 131,072 bytes and within the read bound: both views agree.
  "web/mid.js": minified(300_000),
  // Over the read bound: only a content rule could mark it.
  "web/big.js": minified(READ_BOUND_BYTES + 4_096),
  // No rule marks these.
  "src/plain.ts": PLAIN,
  "src/other.ts": PLAIN,
  "src/unsure.ts": PLAIN,
};
const PATHS = Object.keys(FILES);

test("the read bound is the index's size bound", () => {
  // Why: the bound is held equal, not imported.
  expect(READ_BOUND_BYTES).toBe(INDEX_BOUNDS.maxFileBytes);
});

test("linguist: a path rule, a content rule (within and above Linguist's 131,072 bytes) and a vendor pattern mark; a content rule over the read bound does not; by names the version, the list and what fired", async () => {
  const repo = scratchRepository("marks");
  const revision = repo.commit(FILES);
  const declarations = await declarationsAt(repo.repository, revision, PATHS);
  expect(linguistOf(declarations.byPath)).toEqual({
    "htmlcov/report.txt": [
      ["linguist-generated", "linguist v9.7.0 generated: htmlcov?"],
    ],
    "web/app.js": [
      ["linguist-generated", "linguist v9.7.0 generated: minified_files?"],
    ],
    "web/mid.js": [
      ["linguist-generated", "linguist v9.7.0 generated: minified_files?"],
    ],
    "dist/out.txt": [
      ["linguist-vendored", "linguist v9.7.0 vendored: (^|/)dist/"],
    ],
  });
  // Every mark is of kind generated; the reader is listed and its gap disclosed.
  for (const list of declarations.byPath.values())
    for (const entry of list) expect(entry.kind).toBe("generated");
  expect(declarations.readers).toEqual([...DECLARATION_READERS]);
  expect(declarations.gaps).toEqual([...DECLARATION_GAPS, LINGUIST_GAP]);
}, 120_000);

test("linguist: the repository's attributes win in both directions: false takes each list's mark away; set or any string but false marks a file no rule marks, by naming the attribute; an unsure read gives none", async () => {
  const repo = scratchRepository("attributes");
  const revision = repo.commit({
    ...FILES,
    ".gitattributes": [
      "htmlcov/** linguist-generated=false",
      "web/app.js linguist-generated=false",
      "web/mid.js -linguist-generated",
      "dist/** linguist-vendored=false",
      "src/plain.ts linguist-generated",
      "src/other.ts linguist-vendored=yes",
      // A literal word Git prints like the state: the read cannot be sure.
      "src/unsure.ts linguist-vendored=unset",
      "",
    ].join("\n"),
    // The same for a file the vendored list marks: taking the printed word as the state
    // (unspecified) would let the pattern mark it; the unsure read gives none. In a nested file,
    // so that only `dist/` is unsure (the scan refuses every path under a file holding the word).
    "dist/.gitattributes": "unsure.txt linguist-vendored=unspecified\n",
    "dist/unsure.txt": "bundle\n",
  });
  const declarations = await declarationsAt(repo.repository, revision, [
    ...PATHS,
    "dist/unsure.txt",
  ]);
  expect(linguistOf(declarations.byPath)).toEqual({
    "src/plain.ts": [
      [
        "linguist-generated",
        "linguist v9.7.0 generated: gitattributes: linguist-generated=set",
      ],
    ],
    "src/other.ts": [
      [
        "linguist-vendored",
        "linguist v9.7.0 vendored: gitattributes: linguist-vendored=yes",
      ],
    ],
  });
  // The repository's own reader still gives its declaration of `src/plain.ts`, with no standard.
  expect(declarations.byPath.get("src/plain.ts")).toContainEqual({
    kind: "generated",
    by: "gitattributes: linguist-generated=set",
  });
}, 120_000);

test("linguist: off unless asked, so every other caller reads unchanged; the declarations recipe is unchanged", async () => {
  const repo = scratchRepository("off");
  const revision = repo.commit(FILES);
  const declarations = await declarationsAt(
    repo.repository,
    revision,
    PATHS,
    false,
  );
  expect(linguistOf(declarations.byPath)).toEqual({});
  expect(declarations.readers).toEqual(
    DECLARATION_READERS.filter((reader) => reader !== "linguist"),
  );
  expect(declarations.gaps).toEqual([...DECLARATION_GAPS]);
  // The linguist reader leaves the declarations recipe as it is.
  expect(DECLARATIONS_RECIPE).toBe("neuve-declarations-v4");
}, 120_000);

test("linguist: an attribute read that cannot see the revision's .gitattributes marks nothing and says so in a gap", async () => {
  // Why: on such a read the reader takes the safe direction.
  const repo = scratchRepository("unreadable");
  const revision = repo.commit({
    ...FILES,
    ".gitattributes": "dist/** linguist-vendored=false\n",
  });
  const oid = repo.run("rev-parse", `${revision}:.gitattributes`);
  rmSync(
    join(repo.repository, ".git", "objects", oid.slice(0, 2), oid.slice(2)),
  );
  const declarations = await declarationsAt(repo.repository, revision, PATHS);
  expect(linguistOf(declarations.byPath)).toEqual({});
  expect(
    declarations.gaps.filter((gap) =>
      gap.startsWith("linguist: The attribute"),
    ),
  ).toHaveLength(1);
  expect(declarations.gaps.at(-1)).toContain("cannot see .gitattributes");
}, 120_000);

// A VCR cassette's last line but one: Linguist's generated list marks such a `.yml` (`vcr_cassette?`).
const VCR = "---\nhttp_interactions: []\nrecorded_with: VCR 6.0.0\n";

/** Each kept file, with the entry that keeps it; each near miss, with the pattern that excludes it. */
const KEPT = {
  ".github/workflows/ci.yml": "github-actions-workflow",
  ".github/workflows/cassette.yaml": "github-actions-workflow",
  ".github/workflows/recorded.yml": "github-actions-workflow",
  Jenkinsfile: "jenkins-pipeline",
  ".teamcity/settings.kts": "teamcity-versioned-settings",
  ".gitmodules": "git-submodules",
  ".gitignore": "git-ignore",
  "sub/.gitignore": "git-ignore",
  "sub/.gitattributes": "git-attributes",
  "vendor/ui/Button.tsx": "tsx-file",
  "src/dist/index.js": "src-folder",
  "vendor/src/recorded.yml": "src-folder",
} as const;
const NEAR_MISSES = {
  ".github/workflows/sub/x.yml": "linguist v9.7.0 vendored: (^|/)\\.github/",
  "docs/.github/workflows/x.yml": "linguist v9.7.0 vendored: (^|/)\\.github/",
  ".github/dependabot.yml": "linguist v9.7.0 vendored: (^|/)\\.github/",
  ".github/workflows/x.json": "linguist v9.7.0 vendored: (^|/)\\.github/",
  "ci/Jenkinsfile": "linguist v9.7.0 vendored: (^|/)Jenkinsfile$",
  "sub/.gitmodules": "linguist v9.7.0 vendored: (^|/)\\.gitmodules$",
  "sub/.teamcity/x.kts": "linguist v9.7.0 vendored: (^|/)\\.teamcity/",
  "vendor/srcs/x.js": "linguist v9.7.0 vendored: (^|/)vendors?/",
  "vendor/x.tsx.js": "linguist v9.7.0 vendored: (^|/)vendors?/",
  "vendor/SRC/x.js": "linguist v9.7.0 vendored: (^|/)vendors?/",
} as const;
const keptFiles = (): Record<string, string> =>
  Object.fromEntries(
    [...Object.keys(KEPT), ...Object.keys(NEAR_MISSES), ".teamcity2/x.kts"].map(
      (path) => [path, path.endsWith("/recorded.yml") ? VCR : "one\n"],
    ),
  );

test("kept files: the entries and recipe are pinned in the manifest's Linguist recipe", () => {
  // Why: a change to the list must change every key that rests on it.
  expect(KEPT_FILES.map((entry) => entry.id)).toEqual([
    "github-actions-workflow",
    "jenkins-pipeline",
    "teamcity-versioned-settings",
    "git-submodules",
    "git-ignore",
    "git-attributes",
    "tsx-file",
    "src-folder",
  ]);
  expect(KEPT_FILES_RECIPE).toBe(
    "neuve-kept-files:sha256:a483399beb890119b1424075ce5d21bf2525b286fea7a8704b56b9e0bfb0daa9",
  );
  expect(LINGUIST_READER_RECIPE.keptFiles).toBe(KEPT_FILES_RECIPE);
});

test("kept files: both lists can mark a control or source file, and the result records why it is kept", () => {
  // Why: both kinds of kept file need a reason that identifies the entry and both matches.
  for (const { path, by, pattern } of [
    {
      path: ".github/workflows/recorded.yml",
      by: "kept: control file (github-actions-workflow)",
      pattern: "(^|/)\\.github/",
    },
    {
      path: "vendor/src/recorded.yml",
      by: "kept: source (src-folder)",
      pattern: "(^|/)vendors?/",
    },
  ] as const) {
    const mark = linguistMarkOf(path, new TextEncoder().encode(VCR));
    expect(
      linguistListMarks({ attributes: allUnspecified(), mark }, path),
    ).toEqual({
      marks: [],
      kept: {
        entry: KEPT[path],
        by,
        lists: [
          { standard: "linguist-generated", match: "vcr_cassette?" },
          { standard: "linguist-vendored", match: pattern },
        ],
      },
    });
  }
  // A near miss is marked and not kept.
  const near = linguistListMarks(
    {
      attributes: allUnspecified(),
      mark: linguistMarkOf(".github/workflows/sub/x.yml"),
    },
    ".github/workflows/sub/x.yml",
  );
  expect([near.marks.length, near.kept]).toEqual([1, null]);
});

test("kept files: each entry keeps a file the lists mark, and each near miss stays excluded", async () => {
  // Why: the declarations reader must keep the requested paths and still mark near misses.
  const repo = scratchRepository("kept-files");
  const files = keptFiles();
  const revision = repo.commit({ ...files, ".gitattributes": "# none\n" });
  const paths = Object.keys(files);
  const declarations = await declarationsAt(repo.repository, revision, paths);
  const marked = linguistOf(declarations.byPath);
  // The kept files get no suggestion; each near miss is excluded by its pattern; `.teamcity2/` is
  // marked by nothing.
  expect(Object.keys(marked).sort()).toEqual(Object.keys(NEAR_MISSES).sort());
  for (const [path, by] of Object.entries(NEAR_MISSES))
    expect(marked[path]).toEqual([["linguist-vendored", by]]);
}, 240_000);

test("kept files: the repository still wins when it sets or unsets an attribute", async () => {
  // Why: the keep must respect explicit attributes on control files and source files.
  const repo = scratchRepository("kept-attributes");
  const paths = [
    ".gitignore",
    ".gitmodules",
    "src/dist/index.js",
    "vendor/ui/Button.tsx",
  ];
  const marked = repo.commit({
    ...filesOf(paths),
    ".gitattributes": [
      ".gitignore linguist-vendored",
      ".gitmodules -linguist-vendored",
      "src/dist/index.js linguist-vendored",
      "vendor/ui/Button.tsx linguist-generated",
      "",
    ].join("\n"),
  });
  const declarations = await declarationsAt(repo.repository, marked, paths);
  expect(linguistOf(declarations.byPath)).toEqual({
    ".gitignore": [
      [
        "linguist-vendored",
        "linguist v9.7.0 vendored: gitattributes: linguist-vendored=set",
      ],
    ],
    "src/dist/index.js": [
      [
        "linguist-vendored",
        "linguist v9.7.0 vendored: gitattributes: linguist-vendored=set",
      ],
    ],
    "vendor/ui/Button.tsx": [
      [
        "linguist-generated",
        "linguist v9.7.0 generated: gitattributes: linguist-generated=set",
      ],
    ],
  });
  const unmarked = repo.commit({
    ".gitattributes": [
      ".gitignore -linguist-vendored",
      ".gitmodules -linguist-vendored",
      "src/dist/index.js -linguist-vendored",
      "vendor/ui/Button.tsx -linguist-generated",
      "",
    ].join("\n"),
  });
  expect(
    (await declarationsAt(repo.repository, unmarked, paths)).byPath.size,
  ).toBe(0);
}, 240_000);

// The isolated attribute read: what the commit declares, and nothing of the machine's.

test("attribute read: a printed word is in doubt only where a file over the path holds it; a root macro reaches every path; a comment line holds nothing", async () => {
  const repo = scratchRepository("ambiguous-scope");
  const paths = ["top.ts", "sub/a.ts", "sub/deep/b.ts"];
  const folder = repo.commit({
    ...filesOf(paths),
    "sub/.gitattributes": "a.ts linguist-generated=unspecified\n",
  });
  const inSub = ["linguist-generated=unspecified in sub/.gitattributes"];
  expect((await attributeRead(repo.repository, folder, paths)).doubts).toEqual({
    "sub/a.ts": inSub,
    "sub/deep/b.ts": inSub,
  });

  const macro = repo.commit({
    "sub/.gitattributes": "*.md text\n",
    ".gitattributes": "[attr]odd linguist-generated=unspecified\n",
  });
  const everywhere = ["linguist-generated=unspecified in .gitattributes"];
  expect((await attributeRead(repo.repository, macro, paths)).doubts).toEqual({
    "top.ts": everywhere,
    "sub/a.ts": everywhere,
    "sub/deep/b.ts": everywhere,
  });

  // The root's token covers every path, and puts in doubt only those Git printed that word for.
  const word = repo.commit({
    ".gitattributes": "sub/a.ts linguist-vendored=unset\n",
  });
  expect((await attributeRead(repo.repository, word, paths)).doubts).toEqual({
    "sub/a.ts": ["linguist-vendored=unset in .gitattributes"],
  });

  const comment = repo.commit({
    ".gitattributes":
      "# top.ts linguist-generated=unspecified\n  # x linguist-vendored=unspecified\n",
  });
  expect((await attributeRead(repo.repository, comment, paths)).doubts).toEqual(
    {},
  );
}, 120_000);

test("attribute read: info/attributes, as a file or a directory, and a quoted macro of the root file change nothing, from a linked worktree too", async () => {
  const repo = scratchRepository("local-file");
  const paths = ["bun.lock", "plain.ts"];
  // Git takes a C-quoted first token as the name: these define the macros gen, " gen2" and oct.
  const revision = repo.commit({
    ...filesOf(paths),
    ".gitattributes":
      '"[attr]gen" linguist-generated\n"[attr] gen2" linguist-generated\n"\\133attr]oct" linguist-vendored\n',
  });
  const without = { printed: {}, doubts: {} };
  expect(await attributeRead(repo.repository, revision, paths)).toEqual(
    without,
  );
  for (const local of [
    "plain.ts linguist-generated\n* linguist-vendored\n",
    "plain.ts gen gen2 oct\n",
    "* -diff\n",
    "* binary\n",
    { directory: true } as const,
  ]) {
    repo.infoAttributes(local);
    expect([
      local,
      await attributeRead(repo.repository, revision, paths),
    ]).toEqual([local, without]);
  }
  // The repository's own Git does read the file, so what is kept out is real.
  repo.infoAttributes("* linguist-generated -diff\n");
  expect(
    repo.run("check-attr", "linguist-generated", "--", "plain.ts"),
  ).toEndWith("linguist-generated: set");
  const worktree = join(root, "local-file-worktree");
  repo.run("worktree", "add", "-q", "--detach", worktree, revision);
  expect(await attributeRead(worktree, revision, paths)).toEqual(without);
}, 120_000);

test("attribute read: the scan reads what Git reads: a .gitattributes committed as a symbolic link, text up to a NUL, a quoted pattern with no blank after it, and a file too large to read", async () => {
  const repo = scratchRepository("scan-reads");
  const paths = ["link/bun.lock", "q/q.ts", "nul/x.ts", "big/x.ts", "top.ts"];
  // Git reads a link's target text as attribute lines on a tree read.
  repo.link("link/.gitattributes", "bun.lock linguist-generated=unset");
  const revision = repo.commit({
    ...filesOf(paths),
    "q/.gitattributes": '"q.ts"linguist-vendored=unset\n',
    // Git ends an attributes blob at its first NUL: the token ends there.
    "nul/.gitattributes": "x.ts linguist-vendored=unset\0junk\n",
    // Over the read bound: not read, so whether it holds a token is not known.
    "big/.gitattributes": `# ${"x".repeat(1_100_000)}\n`,
  });
  const unread = "unread big/.gitattributes";
  expect(
    (await attributeRead(repo.repository, revision, paths)).doubts,
  ).toEqual({
    "link/bun.lock": ["linguist-generated=unset in link/.gitattributes"],
    "q/q.ts": ["linguist-vendored=unset in q/.gitattributes"],
    "nul/x.ts": ["linguist-vendored=unset in nul/.gitattributes"],
    "big/x.ts": [
      `linguist-generated=unspecified ${unread}`,
      `linguist-vendored=unspecified ${unread}`,
      `diff=unspecified ${unread}`,
    ],
  });
}, 120_000);

test("attribute read: GIT_DIR, GIT_ATTR_SOURCE and GIT_LITERAL_PATHSPECS in the caller's environment do not reach it", async () => {
  const repo = scratchRepository("environment");
  const other = scratchRepository("environment-other");
  const elsewhere = other.commit({
    ...filesOf(["bun.lock"]),
    ".gitattributes": "* linguist-generated\n",
  });
  // Read there, the other repository's local file would mark every path.
  other.infoAttributes("* linguist-vendored\n");
  const paths = ["bun.lock", "sub/plain.ts"];
  const revision = repo.commit({
    ...filesOf(paths),
    "sub/.gitattributes": "plain.ts linguist-generated=unspecified\n",
  });
  const expected = {
    printed: {},
    doubts: {
      "sub/plain.ts": ["linguist-generated=unspecified in sub/.gitattributes"],
    },
  };
  expect(await attributeRead(repo.repository, revision, paths)).toEqual(
    expected,
  );
  const names = ["GIT_DIR", "GIT_ATTR_SOURCE", "GIT_LITERAL_PATHSPECS"];
  const saved = names.map((name) => [name, process.env[name]] as const);
  try {
    process.env.GIT_DIR = join(other.repository, ".git");
    process.env.GIT_ATTR_SOURCE = elsewhere;
    process.env.GIT_LITERAL_PATHSPECS = "1";
    expect(await attributeRead(repo.repository, revision, paths)).toEqual(
      expected,
    );
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}, 120_000);

test("attribute read: paths go to check-attr as arguments (a leading dash, a space, a non-ASCII character), in its own Git directory with GIT_ATTR_NOSYSTEM=1, which is gone after the read, whether it succeeds or fails", async () => {
  // The system attributes file sits at Git's compiled-in prefix and no variable moves it, so a git
  // wrapper first on PATH records, for each check-attr, its directory argument and the variable,
  // and fails it where asked.
  const repo = scratchRepository("argument-paths");
  const paths = ["-dash.ts", "sp ace é.ts", "plain.ts"];
  const revision = repo.commit({
    ...filesOf(paths),
    ".gitattributes":
      "-dash.ts linguist-generated\nsp?ace* linguist-vendored\n",
  });
  const bin = join(root, "wrapper-bin");
  const log = join(root, "wrapper.log");
  const fail = join(root, "wrapper.fail");
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\ncase " $* " in *" check-attr "*) printf '%s\\t%s\\n' "$*" "\${GIT_ATTR_NOSYSTEM-absent}" >> '${log}'; if [ -e '${fail}' ]; then exit 7; fi ;; esac\nexec '${Bun.which("git")!}' "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  try {
    expect(
      (await attributeRead(repo.repository, revision, paths)).printed,
    ).toEqual({
      "-dash.ts": ["linguist-generated=set"],
      "sp ace é.ts": ["linguist-vendored=set"],
    });
    writeFileSync(fail, "");
    await expect(
      attributeRead(repo.repository, revision, paths),
    ).rejects.toThrow();
  } finally {
    process.env.PATH = path;
    rmSync(fail, { force: true });
  }
  const calls = readFileSync(log, "utf8").trim().split("\n");
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    const [args = "", variable] = call.split("\t");
    expect(variable).toBe("1");
    const directory = /--git-dir=(\S+)/.exec(args)?.[1] ?? "";
    expect(directory).toStartWith(join(tmpdir(), "neuve-attributes-"));
    expect(existsSync(directory)).toBe(false);
  }
}, 120_000);

test("attribute read: a partial clone's missing .gitattributes blob fails the read without fetching it", async () => {
  const source = scratchRepository("partial-source");
  source.run("config", "uploadpack.allowFilter", "true");
  const revision = source.commit({
    ...filesOf(["bun.lock"]),
    ".gitattributes": "bun.lock -linguist-generated\n",
  });
  const clone = join(root, "partial-clone");
  const cloned = Bun.spawnSync(
    [
      "git",
      "clone",
      "-q",
      "--filter=blob:none",
      "--no-checkout",
      `file://${source.repository}`,
      clone,
    ],
    { env: GIT_ENV },
  );
  expect(cloned.exitCode).toBe(0);
  const blob = source.run("rev-parse", `${revision}:.gitattributes`);
  const present = () =>
    Bun.spawnSync(["git", "-C", clone, "cat-file", "-e", blob], {
      env: { ...GIT_ENV, GIT_NO_LAZY_FETCH: "1" },
    }).exitCode === 0;
  expect(present()).toBe(false);
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(attributeRead(clone, revision, ["bun.lock"])).rejects.toThrow(
      "cannot see .gitattributes",
    );
    expect(present()).toBe(false);
  }
}, 120_000);

test("attribute read: a decomposed path is answered as it was asked, beside its composed neighbour", async () => {
  // `git init` writes `precomposeunicode = true` on macOS; a decomposed argument would be composed
  // and its answer would come back under another path.
  const repo = scratchRepository("decomposed");
  const decomposed = "vendor/é.ts";
  const composed = "vendor/é.ts";
  const generated = "gen/é.ts";
  const paths = [decomposed, composed, generated];
  const revision = repo.commitPaths({
    ...filesOf(paths),
    ".gitattributes":
      "vendor/** -linguist-vendored\ngen/** linguist-generated\n",
  });
  expect(
    (await attributeRead(repo.repository, revision, paths)).printed,
  ).toEqual({
    [decomposed]: ["linguist-vendored=unset"],
    [composed]: ["linguist-vendored=unset"],
    [generated]: ["linguist-generated=set"],
  });
}, 120_000);

test("attribute read: patterns match with case, as GitHub matches them", async () => {
  // `git init` writes `ignorecase = true` on macOS; the commit's declaration is read as GitHub
  // reads it.
  const repo = scratchRepository("case");
  const upper = repo.commit({
    ...filesOf(["plain.ts"]),
    ".gitattributes": "PLAIN.TS linguist-generated\n",
  });
  const lower = repo.commit({
    ".gitattributes": "plain.ts linguist-generated\n",
  });
  const read = async (revision: string) =>
    (await attributeRead(repo.repository, revision, ["plain.ts"])).printed;
  expect(await read(upper)).toEqual({});
  expect(await read(lower)).toEqual({
    "plain.ts": ["linguist-generated=set"],
  });
}, 120_000);
