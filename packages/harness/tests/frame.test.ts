// Why: citations determine the scope basis passed to later review. Unknown or unshown
// sources must not become scope, and the fallback must preserve candidate wording.
import { expect, test } from "bun:test";
import {
  Frame,
  composeFrame,
  fallbackFrame,
  frameProblems,
  frameTask,
  recordedRows,
  sourceQualifier,
  repairFrame,
  type FrameSubmission,
} from "../src/frame.ts";
import {
  ScopeSnapshot,
  sectionsOf,
  textHash,
  type ScopeSource,
} from "../src/scope.ts";
import type { ReviewConditions } from "../src/conditions.ts";
import { keepScopeText } from "../src/scope-storage.ts";
const source = (id: string, stratum: ScopeSource["stratum"]): ScopeSource => ({
  id,
  kind: "repository-document",
  stratum,
  fetchedAt: "2026-11-03T00:00:00Z",
  ms: 0,
  status: "fetched",
  ref: { found: "test", path: `${id}.md` },
  title: id,
  sections: [
    {
      id: `${id}.s1`,
      title: "Done when",
      startLine: 1,
      endLine: 3,
      bytes: 100,
      sha256: "0".repeat(64),
    },
  ],
  capture: null,
  gap: null,
});
const snapshot = ScopeSnapshot.parse({
  cycleId: "cycle",
  fetchedAt: "2026-11-03T00:00:00Z",
  ms: 0,
  range: { baseOid: "base", headOid: "head", mergeBase: "base" },
  integrations: { file: "absent", detail: null, servers: [] },
  named: [],
  sources: [
    source("base", "plan-or-ticket-at-base"),
    source("range", "plan-inside-range"),
    source("commit", "commit-or-pr-text"),
  ],
  strata: {
    strongest: "plan-or-ticket-at-base",
    present: [
      "plan-or-ticket-at-base",
      "plan-inside-range",
      "commit-or-pr-text",
    ],
  },
  gaps: [],
});
const candidates = [
  {
    id: "O1",
    sourceId: "range",
    sectionId: "range.s1",
    heading: "Done when",
    text: "The saved value survives restart",
  },
];
const checks = { snapshot, candidates };
const submission: FrameSubmission = {
  goal: "Persist the saved value",
  stratum: "plan-inside-range",
  sourceIds: ["range"],
  doneWhen: [
    { text: candidates[0]!.text, candidateId: "O1", sectionId: "range.s1" },
  ],
};
const figures = {
  sectionsInlined: 1,
  sectionsListed: 3,
  commitsShown: 1,
  commitsTotal: 1,
};
test("frame accepts cited scope and code assigns ids and obligation basis", () => {
  expect(frameProblems(submission, checks)).toEqual([]);
  const frame = Frame.parse(composeFrame(submission, figures));
  expect(frame.doneWhen).toEqual([
    { ...submission.doneWhen[0]!, id: "D1", basis: "done-when" },
  ]);
});
test("repair removes unknown citations, duplicates and an unsupported stratum", () => {
  const invalid: FrameSubmission = {
    ...submission,
    stratum: "plan-or-ticket-at-base",
    sourceIds: ["missing"],
    doneWhen: [
      {
        text: "Inspect the change",
        candidateId: "missing",
        sectionId: "missing",
      },
      { text: "Inspect the change", candidateId: null, sectionId: null },
      submission.doneWhen[0]!,
    ],
  };
  expect(frameProblems(invalid, checks).length).toBeGreaterThan(0);
  const repaired = repairFrame(invalid, checks);
  expect(frameProblems(repaired, checks)).toEqual([]);
  expect(repaired.stratum).toBe("plan-inside-range");
  expect(repaired.sourceIds).toEqual([]);
  expect(repaired.doneWhen).toHaveLength(2);
});
test("inferred frame has no citations; valid citations from a different stratum cannot justify the claimed one", () => {
  expect(
    frameProblems({ ...submission, stratum: "nothing" }, checks),
  ).toContain("An inferred frame cannot cite scope.");
  expect(
    frameProblems({ ...submission, stratum: "plan-or-ticket-at-base" }, checks),
  ).toContain("The stratum must have a citation in it.");
  const inferred = repairFrame(
    {
      ...submission,
      sourceIds: [],
      doneWhen: [{ text: "Inspect", candidateId: null, sectionId: null }],
    },
    checks,
  );
  expect(inferred.stratum).toBe("nothing");
  expect(frameProblems(inferred, checks)).toEqual([]);
});
test("candidate citations are exact and unshown commit sections are rejected", () => {
  expect(
    frameProblems(
      {
        ...submission,
        doneWhen: [
          { ...submission.doneWhen[0]!, text: "A changed paraphrase" },
        ],
      },
      checks,
    ),
  ).toContain("Quote O1 exactly and cite its section.");
  const hidden: FrameSubmission = {
    ...submission,
    sourceIds: [],
    stratum: "commit-or-pr-text",
    doneWhen: [{ text: "Inspect", candidateId: null, sectionId: "commit.s1" }],
  };
  const limited = { ...checks, sections: new Set(["range.s1"]) };
  expect(frameProblems(hidden, limited)).toContain(
    "Unknown section commit.s1.",
  );
  expect(repairFrame(hidden, limited).doneWhen[0]?.sectionId).toBeNull();
});
test("fallback uses first five exact candidates, including text longer than the model's output cap", () => {
  const long = "Saved values " + "must survive restart. ".repeat(12);
  const items = Array.from({ length: 6 }, (_, i) => ({
    id: `O${i + 1}`,
    sourceId: "range",
    sectionId: "range.s1",
    heading: "Done when",
    text: `${i} ${long}`,
  }));
  const frame = Frame.parse(
    fallbackFrame({ snapshot, candidates: items }, ["src"], 420, figures),
  );
  expect(frame.source).toBe("fallback");
  expect(frame.doneWhen.map((d) => d.text)).toEqual(
    items.slice(0, 5).map((c) => c.text),
  );
  expect(frame.stratum).toBe("plan-inside-range");
  expect(frame.gaps).toHaveLength(1);
  const inferred = fallbackFrame(
    { snapshot: undefined, candidates: [] },
    [],
    0,
    figures,
  );
  expect(inferred.doneWhen.map((d) => d.basis)).toEqual(["gathered"]);
  expect(inferred.stratum).toBe("nothing");
});

test("repair deduplicates conditions after restoring their candidate wording", () => {
  const invalid: FrameSubmission = {
    ...submission,
    doneWhen: [
      { ...submission.doneWhen[0]!, text: "first paraphrase" },
      { ...submission.doneWhen[0]!, text: "second paraphrase" },
    ],
  };
  const fixed = repairFrame(invalid, checks);
  expect(fixed.doneWhen).toHaveLength(1);
  expect(frameProblems(fixed, checks)).toEqual([]);
});

// Why: Frame has no lookup tools, including when its scope exceeds the input bound.
import { Effect } from "effect";
import { lookupContext } from "../src/pipeline.ts";
import { scopeBlock } from "../src/scope-text.ts";
import { view } from "./find-fixture.ts";
import { storeFixture } from "./fixtures/link.ts";
import { frameStep, mapStep } from "../src/pi/stages/front-steps.ts";
import { buildMapManifest } from "../src/review-map.ts";
import { hunk } from "./fixtures/map-manifest.ts";
test("Frame lists omitted scope without naming an unavailable tool", async () => {
  const store = storeFixture("frame-scope-");
  const text = await store.run(
    Effect.gen(function* () {
      const ctx = yield* store.ctx();
      const lookup = lookupContext(ctx, { ...view(), snapshot });
      return (yield* scopeBlock(lookup, 0)).text;
    }),
  );
  expect(text).toContain("not included");
  expect(text).toContain("base.s1");
  expect(text).not.toContain("scope_section");
});

const renderCommitMessages = (body: string) => {
  const store = storeFixture("frame-commits-");
  return store.run(
    Effect.gen(function* () {
      const ctx = yield* store.ctx();
      const range = view();
      const commits = [
        { oid: range.head.commit, subject: "Manage lane builds", body },
        {
          oid: "3".repeat(40),
          subject: "Explain shutdown",
          body: "Record why the build stopped.",
        },
      ];
      const commitSource: ScopeSource = {
        ...source("S1", "commit-or-pr-text"),
        kind: "commit-text",
        ref: { found: "test", commits: commits.map((commit) => commit.oid) },
        sections: sectionsOf(
          "S1",
          commits
            .map((commit) => `# ${commit.subject}\n\n${commit.body}`)
            .join("\n\n"),
        ),
      };
      return yield* frameTask({
        ctx: lookupContext(ctx, {
          ...range,
          commits,
          snapshot: { ...snapshot, sources: [commitSource] },
        }),
      });
    }),
  );
};

test("Frame sees a body-only requirement under its commit subject", async () => {
  const { text } = await renderCommitMessages(
    "  Archiving or deleting a channel stops builds for its lanes.\n\nKeep the shutdown reason. \n\t",
  );
  expect(text).toContain(
    'kind="commits">\nS1.1 [S1] Manage lane builds\n  Archiving or deleting a channel stops builds for its lanes.\n\nKeep the shutdown reason.\nS1.2 [S1] Explain shutdown\nRecord why the build stopped.\n0 more\n</data-',
  );
});

test("Frame keeps the subjects when the commit bodies exceed the bound", async () => {
  const { text } = await renderCommitMessages(
    "Release details. ".repeat(2_000),
  );
  expect(text).toContain(
    'kind="commits">\nS1.1 [S1] Manage lane builds\nS1.2 [S1] Explain shutdown\n0 more\n</data-',
  );
});

// Why: a source and one of its sections must remain distinct citation kinds on every route.
test("frame sourceIds cite the source containing a done-when section", () => {
  const cited = source("S1", "plan-inside-range");
  cited.sections[0]!.id = "S1.1";
  const scoped = {
    snapshot: { ...snapshot, sources: [cited] },
    candidates: [],
  };
  const output: FrameSubmission = {
    ...submission,
    sourceIds: ["S1"],
    doneWhen: [
      {
        text: "Preserve the saved value",
        candidateId: null,
        sectionId: "S1.1",
      },
    ],
  };
  expect(frameProblems(output, scoped)).toEqual([]);
  expect(frameProblems({ ...output, sourceIds: ["S1.1"] }, scoped)).toEqual([
    "Unknown source S1.1.",
  ]);
});

// The recorded lists often come from the same plan. Deduplication must preserve any
// additional instructions and citations without making background documents requirements.
test("Frame shows an identical plain list once, retaining mixed and reordered sections", async () => {
  const store = storeFixture("frame-lists-");
  await store.run(
    Effect.gen(function* () {
      const ctx = yield* store.ctx();
      const plan =
        "# Save\nOnly local saves.\n## Done when\n- Save drafts\n- Keep history\n## Out of scope\n- Uploads\n## Acceptance\n### Hosted callers\nHandled later.\n- Save drafts\n- Keep history";
      const background = "# Guide\nProject-wide conventions.";
      const sources: ScopeSource[] = [];
      for (const [id, text] of [
        ["S1", plan],
        ["S2", background],
      ] as const) {
        yield* keepScopeText(ctx.location, ctx.cycleId, id, text);
        sources.push({
          ...source(id, "plan-or-ticket-at-base"),
          title: `${id}.md`,
          kind: "working-file",
          contextOnly: id === "S2" ? true : undefined,
          sha256: textHash(text),
          sections: sectionsOf(id, text),
        });
      }
      const range = { ...view(), snapshot: { ...snapshot, sources } };
      const lookup = lookupContext(ctx, range);
      const { conditions, outOfScope } = stated(
        ctx.cycleId,
        ["Save drafts", "Keep history"],
        "Uploads",
      );
      const task = yield* frameTask({
        ctx: lookup,
        conditions,
        outOfScope,
      });
      expect(task.text.match(/Save drafts/g)).toHaveLength(2);
      expect(task.text.match(/Uploads/g)).toHaveLength(1);
      expect(task.text).toContain("Only local saves.");
      expect(task.text).toContain(
        "Handled later.\n- Save drafts\n- Keep history",
      );
      expect(task.sectionIds).toContain("S1.2");
      // The referenced list and the nested list have identical words. Their own
      // checklist headings pick the occurrence, and its containing section is the link.
      const { candidates } = task;
      const links = (section: string, statedIn = range.snapshot.cycleId) =>
        recordedRows(
          conditions.map((row) => ({
            ...row,
            sourceRef: { path: "S1.md", section, sectionId: null },
          })),
          {
            snapshot: range.snapshot,
            statedIn,
            candidates,
            sections: new Set(task.sectionIds),
          },
        ).map((row) => row.sectionId);
      expect(task.text).toContain('S1.2 "Done when"');
      expect(task.text).toContain('S1.5 "Hosted callers"');
      expect(links("Done when")).toEqual(["S1.2", "S1.2"]);
      expect(links("Save · Acceptance · Hosted callers", "earlier")).toEqual([
        "S1.5",
        "S1.5",
      ]);
      expect(links("Save · Acceptance · Local callers")).toEqual([null, null]);
      // A parent-only record can cite its original checklist, never a later rediscovery.
      expect(links("Acceptance")).toEqual(["S1.5", "S1.5"]);
      expect(links("Acceptance", "earlier")).toEqual([null, null]);
      const named = yield* frameTask({
        ctx: lookup,
        conditions: conditions.map((row) => ({
          ...row,
          sourceRef: { path: "S1.md", section: "Done when", sectionId: null },
        })),
        outOfScope,
      });
      expect(named.text).toBe(task.text);
      expect(task.text).toContain('S2.1 "Guide"');
      expect(task.text).not.toContain("Project-wide conventions.");
      const reordered = yield* frameTask({
        ctx: lookup,
        conditions: [...conditions].reverse(),
      });
      expect(reordered.text.match(/Save drafts/g)).toHaveLength(3);
      const unstated = yield* frameTask({ ctx: lookup });
      expect(unstated.text).toContain(background);
    }),
  );
});

const stated = (
  statedIn: string,
  texts: string[],
  exclusion: string,
): ReviewConditions => ({
  branchCycle: 1,
  writtenAt: "cycle-open",
  statedIn,
  conditions: texts.map((text, i) => ({
    text,
    conditionId: `c${i + 1}`,
    source: "request-digest",
    sourceRef: null,
    carriedFrom: null,
    applicableKinds: [],
  })),
  outOfScope: [{ itemId: "x", text: exclusion, sourceRef: null }],
  omitted: { conditions: 0, outOfScope: 0 },
  attached: [],
  offered: [],
});

// Names alone can send the ordering check to the file that trims the query.
// A partial patch would hide the ordering line or give only one file an advantage.
test("Map sees complete changes or the original inventory to assign stated outcomes", async () => {
  const store = storeFixture("map-stated-");
  const ctx = await store.run(store.ctx());
  const requested = ["Ignore surrounding spaces", "List local matches first"];
  const recorded = stated(ctx.cycleId, requested, "Change the result count");
  const doneWhen = recordedRows(recorded.conditions, checks);
  const selected = composeFrame(
    { ...submission, goal: "Match and order destinations", doneWhen },
    figures,
  );
  const frame = { key: "frame", value: { ...selected, outside: [] } };
  const order = {
    ...hunk("a.ts"),
    added: 2,
    newLines: 2,
    text: "@@ -1 +1,2 @@\n-return all;\n+const local = find(page);\n+return [...all, ...local];\n",
  };
  const query = {
    ...hunk("b.ts"),
    text: "@@ -1 +1 @@\n-return raw;\n+return raw.trim();\n",
  };
  const inventory = {
    key: "map",
    value: buildMapManifest(view([order, query]).manifest),
  };
  const original = mapStep(ctx, frame, inventory);
  const withQuery = (text: string) =>
    mapStep(ctx, frame, inventory, view([order, { ...query, text }]).hunks);
  const first = withQuery(query.text);
  expect(first.spec.task).toContain(
    "-return all;\n+const local = find(page);\n+return [...all, ...local];",
  );
  expect(first.spec.task).toContain("-return raw;\n+return raw.trim();");
  expect(withQuery(query.text).inputs).toEqual(first.inputs);
  expect(withQuery(query.text.replace("trim", "trimStart")).inputs).not.toEqual(
    first.inputs,
  );
  // Moving the same small change under a long path or using CRLF must not hide either file.
  const moved = {
    ...hunk("directory/".repeat(18) + "b.ts"),
    text: query.text.replace("trim", "界".repeat(120)).replaceAll("\n", "\r\n"),
  };
  const relocated = view([order, moved]);
  const full = mapStep(
    ctx,
    frame,
    {
      key: inventory.key,
      value: buildMapManifest(relocated.manifest),
    },
    relocated.hunks,
  );
  expect(full.spec.task).toContain("+return [...all, ...local];");
  expect(full.spec.task).toContain("+return raw." + "界".repeat(120));
  const large = withQuery(query.text.replace("trim", "界".repeat(30_000)));
  expect(large.spec.task).toBe(original.spec.task);
  expect(large.inputs).toEqual(original.inputs);
  const missing = mapStep(ctx, frame, inventory, view([order]).hunks);
  expect(missing.spec.task).toBe(original.spec.task);
});

// A section ID alone cannot certify a heading when the same file is rediscovered.
test("a recorded citation keeps its heading across duplicate candidates and section fallback", async () => {
  const text =
    "## Acceptance for hosted\n- Save drafts\n## Acceptance for local\n- Save drafts";
  const plan = {
    ...source("S1", "plan-or-ticket-at-base"),
    kind: "working-file" as const,
    sha256: textHash(text),
    sections: sectionsOf("S1", text),
  };
  const current = { ...snapshot, sources: [plan] };
  const held = stated("earlier", ["Save drafts"], "Upload");
  const row = {
    ...held.conditions[0]!,
    sourceRef: {
      path: "S1.md",
      section: "Acceptance for local",
      sectionId: "S1.2",
    },
  };
  const choices = plan.sections.map((entry, i) => ({
    id: `O${i + 1}`,
    sourceId: plan.id,
    sectionId: entry.id,
    heading: entry.title,
    text: row.text,
  }));
  const resolve = (sectionId: string | null, candidates = choices) =>
    recordedRows([{ ...row, sourceRef: { ...row.sourceRef, sectionId } }], {
      snapshot: current,
      candidates,
    })[0];
  expect(resolve(null)).toMatchObject({ candidateId: "O2", sectionId: "S1.2" });
  const empty = { candidateId: null, sectionId: null, text: row.text };
  expect(resolve("S1.2", choices.slice(0, 1))).toEqual(empty);
  expect(resolve("S1.2", [])).toMatchObject({
    candidateId: null,
    sectionId: "S1.2",
  });
  expect(resolve("S1.1", [])).toEqual(empty);
  expect(resolve("S1.3", [])).toEqual(empty);

  // The selector sees the same text. Its stored answer also holds the resolved citation.
  const store = storeFixture("frame-citation-");
  await store.run(
    Effect.gen(function* () {
      const ctx = yield* store.ctx();
      const range = { ...view(), snapshot: current };
      yield* keepScopeText(ctx.location, ctx.cycleId, "S1", text);
      const key = (sectionId: string) =>
        frameStep(ctx, "precomputed", range, {
          ...held,
          conditions: [{ ...row, sourceRef: { ...row.sourceRef, sectionId } }],
        });
      const bound = yield* key("S1.2");
      const moved = yield* key("S1.1");
      expect(bound.spec.task).toBe(moved.spec.task);
      expect(bound.inputs).not.toEqual(moved.inputs);
      expect((yield* key("S1.2")).inputs).toEqual(bound.inputs);
    }),
  );
});

// A carried list may be the only evidence of which work was assigned.
test("Frame keeps carried conditions and exclusions under their own headings and files", async () => {
  const store = storeFixture("frame-carried-");
  await store.run(
    Effect.gen(function* () {
      const ctx = yield* store.ctx();
      const range = view();
      const commit = {
        oid: range.head.commit,
        subject: "Local saves only",
        body: "",
      };
      const held = stated(
        "earlier",
        ["Keep drafts", "Keep history", "Discard drafts"],
        "Upload drafts",
      );
      const ref = (section: string, path = "/private/local.md") => ({
        section,
        path,
        sectionId: null,
      });
      const step = (recorded: ReviewConditions, priority?: string) =>
        frameStep(
          ctx,
          "precomputed",
          { ...range, commits: [commit] },
          recorded,
          priority ? new Map([["/private/local.md", priority]]) : undefined,
        );
      const request = (
        first: string,
        last: string,
        exclusion: string,
        other?: string,
      ) =>
        step({
          ...held,
          conditions: held.conditions.map((row, i) => ({
            ...row,
            sourceRef: i < 2 ? ref(first) : ref(last, other),
          })),
          outOfScope: [
            { ...held.outOfScope[0]!, sourceRef: ref(exclusion, other) },
          ],
        });
      for (const [first, last] of [
        ["local", "hosted"],
        ["hosted", "local"],
      ]) {
        const { spec } = yield* request(
          `Acceptance for ${first}`,
          `Acceptance for ${last}`,
          `Out of scope for ${first}`,
        );
        expect(spec.task).toContain(
          `[Acceptance for ${first}]\n1 Keep drafts\n2 Keep history\n[Acceptance for ${last}]\n3 Discard drafts`,
        );
        expect(spec.task).toContain(
          `[Out of scope for ${first}]\nUpload drafts`,
        );
      }
      const plain = (other?: string) =>
        request("Done when", "Done when", "Out of scope", other);
      const single = (yield* plain()).spec.task;
      expect(single).toContain(
        "1 Keep drafts\n2 Keep history\n3 Discard drafts",
      );
      expect(single).toContain("Upload drafts");
      expect(single).not.toContain("/private/");
      expect(single).not.toContain("local.md");
      expect((yield* step(held)).spec.task).not.toContain("local.md");
      // Keep priorities from the opening plan intact, without inventing a current source to cite.
      const pinned = {
        ...held,
        conditions: held.conditions.map((row) => ({
          ...row,
          sourceRef: ref("Done when"),
        })),
      };
      // An unqualified occurrence still counts when the same requirement has another subject.
      const firstLine = pinned.conditions[0]!;
      const other = { ...firstLine, sourceRef: ref("Hosted · Done when") };
      expect(sourceQualifier(pinned)(firstLine, [firstLine, other])).toBe(
        "Done when AND Hosted · Done when",
      );
      const priority = "Put history first.";
      const carried = yield* step(pinned, priority);
      expect(carried.spec.task).toContain('kind="carried-scope"');
      expect(carried.spec.task).toContain(priority);
      expect(carried.spec.task).not.toContain("/private/");
      expect(carried.inputs).toEqual((yield* step(pinned, priority)).inputs);
      expect(carried.inputs).not.toEqual(
        (yield* step(pinned, "Put drafts first.")).inputs,
      );
      const unfit = yield* step(pinned, priority + "界".repeat(24000));
      expect(unfit.spec.task).toContain(
        "An earlier plan's context did not fit.",
      );
      expect(unfit.spec.task).not.toContain(priority);
      expect(unfit.spec.task).toContain("1 Keep drafts");
      const split = yield* plain("/private/hosted.md");
      expect(split.spec.task).toContain("[Plan 1]\n1 Keep drafts");
      expect(split.spec.task).toContain("[Plan 2]\n3 Discard drafts");
      expect(split.spec.task).toContain("[Plan 2]\nUpload drafts");
      expect(split.spec.task).not.toContain("/private/");
      expect(split.spec.task).not.toContain("hosted.md");
      const renamed = yield* plain("/other/local.md");
      expect(renamed.spec.task).toBe(split.spec.task);
      expect(renamed.inputs).toEqual(split.inputs);
    }),
  );
});

// The same Git blob can be a named plan or a passing reference. A carried list must
// keep the author's words without letting a path mention stand in for a missing plan.
test("Frame distinguishes an explicit plan from incidental documents while keeping its snapshot intact", async () => {
  const store = storeFixture("frame-origins-");
  const text = "Apply only to local saves.";
  Bun.spawnSync(["git", "init", "-q", store.directory]);
  const blob = Bun.spawnSync(
    ["git", "-C", store.directory, "hash-object", "-w", "--stdin"],
    { stdin: Buffer.from(text) },
  )
    .stdout.toString()
    .trim();
  await store.run(
    Effect.gen(function* () {
      const ctx = yield* store.ctx();
      const range = view();
      const path = "plan.ts";
      const commit = {
        oid: range.head.commit,
        subject: "Save drafts",
        body: "See plan.ts for details.",
      };
      const mention = `named in commit ${commit.oid.slice(0, 12)}`;
      const ref = { path, section: "Acceptance", sectionId: null };
      const recorded = stated("earlier", ["Save drafts locally"], "No upload");
      const input = (
        found: string,
        kind: ScopeSource["kind"] = "repository-document",
      ) => ({
        ...range,
        commits: [commit],
        snapshot: {
          ...snapshot,
          sources: [
            {
              ...source("S1", "plan-or-ticket-at-base"),
              kind,
              ref: { path, found, blob },
              sections: sectionsOf("S1", text),
            },
            {
              ...source("S2", "commit-or-pr-text"),
              kind: "commit-text" as const,
              ref: { found: "commits", commits: [commit.oid] },
              sections: sectionsOf(
                "S2",
                "# Save drafts\n\nSee plan.ts for details.",
              ),
            },
          ],
        },
      });
      const answer = {
        goal: "Save drafts",
        stratum: "plan-or-ticket-at-base",
        sourceIds: ["S1"],
        selected: [1],
        outside: [],
      };
      for (const found of [
        mention,
        "agent guide (agents-md-root-v1)",
        "linked from AGENTS.md",
      ]) {
        const original = input(found);
        const before = structuredClone(original.snapshot);
        const { spec } = yield* frameStep(
          ctx,
          "precomputed",
          original,
          recorded,
        );
        expect(spec.task).not.toContain(text);
        expect(spec.task).toContain("strongest stratum commit-or-pr-text");
        expect(spec.task).toContain("S1 repository-document · context only");
        expect(spec.task).toContain("1 Save drafts locally");
        expect(spec.task).toContain(commit.body);
        expect(spec.check!(answer)).toContain("Unknown source S1.");
        expect(
          spec.check!({
            ...answer,
            stratum: "commit-or-pr-text",
            sourceIds: ["S2"],
          }),
        ).toEqual([]);
        expect(original.snapshot).toEqual(before);
        const inferred = yield* frameStep(ctx, "precomputed", original);
        expect(inferred.spec.task).toContain(text);
      }
      yield* keepScopeText(ctx.location, ctx.cycleId, "S1", text);
      for (const [found, kind, origin] of [
        ["named by the request"],
        ["named by the request through a link at alias"],
        ["unknown"],
        ["named in commit abc"],
        [mention, "ticket"],
        [mention, "pull-request"],
        [
          mention,
          "repository-document",
          { conditions: [{ ...recorded.conditions[0]!, sourceRef: ref }] },
        ],
        [
          mention,
          "repository-document",
          { outOfScope: [{ ...recorded.outOfScope[0]!, sourceRef: ref }] },
        ],
      ] satisfies [
        string,
        ScopeSource["kind"]?,
        Partial<ReviewConditions>?,
      ][]) {
        const { spec } = yield* frameStep(
          ctx,
          "precomputed",
          input(found, kind),
          { ...recorded, ...origin },
        );
        expect(spec.task).toContain(text);
        expect(spec.check!(answer)).toEqual([]);
      }
    }),
  );
});

// A stale Frame or a repaired guess would silently redirect a real condition's evidence.
test("Frame sees the full list and exclusions, and refuses ambiguous, missing or invented numbers", async () => {
  const store = storeFixture("frame-stated-");
  const common = "The saved value ".repeat(30);
  const lines = ["A", "B", "C", "D", "E", common + "before", common + "after"];
  const get = (texts: string[], exclusion: string) =>
    store.run(
      Effect.gen(function* () {
        const ctx = yield* store.ctx();
        const context: ScopeSource = {
          ...source("Guide", "plan-inside-range"),
          contextOnly: true,
        };
        return yield* frameStep(
          ctx,
          "precomputed",
          { ...view(), snapshot: { ...snapshot, sources: [context] } },
          stated(ctx.cycleId, texts, exclusion),
        );
      }),
    );
  const step = await get(lines, "No export");
  const { spec } = step;
  expect(spec.task).toContain(`7 ${common}after`);
  expect(spec.task).toContain("No export");
  expect(
    (await get([...lines.slice(0, 6), "different"], "No export")).inputs,
  ).not.toEqual(step.inputs);
  expect((await get(lines, "No import")).inputs).not.toEqual(step.inputs);
  const valid = {
    goal: "Save",
    stratum: "nothing",
    sourceIds: [],
    selected: [7, 2, 1, 3, 5],
    outside: [6],
  };
  expect(spec.check!(valid)).toEqual([]);
  const invented = {
    ...valid,
    sourceIds: ["Guide"],
    stratum: "plan-inside-range",
  };
  expect(spec.check!(invented)).not.toEqual([]);
  expect(spec.repair!(invented)).toEqual(valid);
  for (const selected of [
    [7, 7, 1, 2, 3],
    [8, 1, 2, 3, 4],
    [6, 1, 2, 3, 4],
    [7, 1],
  ]) {
    const invalid = { ...valid, selected };
    expect(spec.check!(invalid)).not.toEqual([]);
    expect(spec.check!(spec.repair!(invalid))).not.toEqual([]);
  }
  for (const selected of [[0], [-1], [1.5], ["7"], [1, 2, 3, 4, 5, 6]])
    expect(spec.submit.schema.safeParse({ ...valid, selected }).success).toBe(
      false,
    );
});
