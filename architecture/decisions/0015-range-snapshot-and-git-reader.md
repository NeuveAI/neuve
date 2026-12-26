# 0015: Range snapshot and Git reader

## Status

Accepted as a target. The range snapshot is not implemented.

## Context

Several stages read the same immutable Git range. Persisting a second copy of every hunk makes retention and replay depend on two sources.

## Decision

The Git reader stops being a hidden cache under review stages. It is the service that produces a range's snapshot and answers questions about that range.

| Layer                 | Holds                                                                                                     | Lifetime                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Git**               | Commits, trees and blobs. The only source of hunk text                                                    | The repository's own                                                              |
| **Durable record**    | The range's identity, hunk coordinates and hashes, the Graph facts used, and each drilldown's commit hash | As Records                                                                        |
| **Range diff blob**   | The consolidated diff for the range, and nothing per commit                                               | A strict expiry, rebuilt on a miss                                                |
| **Reader warm cache** | Objects, the range's text and any per-commit diff asked for                                               | In memory, bounded, for the range while it is in use. Losing it is never an error |

The default view is the whole range, as a pull request shows it. Per-commit detail is there on request, and is answered from memory the second time.

The [review stages](0005-harness-pipeline.md) read the files, Graph facts and excerpts they need from that range.

## The stored shape

```ts
type RangeSnapshot = {
  format: number;
  key: {
    repository: string;
    baseOid: string;
    headOid: string;
    graphGeneration: string | null;
    diffRecipe: number; // the pinned settings below
  };
  mergeBaseOid: string;
  baseTree: string;
  headTree: string;
  commits: { oid: string; parents: string[] }[];
  files: ChangedFile[];
  hunks: HunkEntry[]; // ordered; position is the hunk ordinal
  noNetChange: { path: string; commits: string[] }[];
  graph: GraphFacts;
  gaps: Gap[];
  diffSha256: string; // the consolidated diff, for rebuild checks
};

type ChangedFile = {
  path: string;
  oldPath: string | null;
  oldOid: string | null;
  newOid: string | null;
  status: "added" | "deleted" | "modified" | "renamed" | "type-changed";
  added: number;
  deleted: number;
  binary: boolean;
  commits: string[];
  declared: { kind: "generated" | "test" | "doc"; by: string }[];
  area: string;
  hunks: [first: number, count: number];
};

type HunkEntry = {
  hunkId: string;
  contentKey: string;
  file: number;
  kind: "text" | "binary" | "metadata";
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  ownedRanges: OwnedRange[];
  textSha256: string; // the text itself is not stored
  enclosing: { symbols: string[]; language: string } | null;
};

type GraphFacts = {
  profile: "full" | "syntax-only";
  relations: GraphRelationObservation[];
  byHunk: Record<string, number[]>;
  dropped: { hunkId: string; count: number }[];
};

type Gap = {
  kind:
    | "graph-unavailable"
    | "unreadable-text"
    | "over-bound"
    | "source-gone"
    | "rebuild-mismatch";
  path?: string;
};
```

Commit messages and file lists per commit come from Git through the reader. A session's drilldowns are recorded as a commit hash and path.

## The reader's surface

The surface is a proxy to `git diff` and `git show` for one range. It refuses commits outside the range.

```ts
interface RangeReader {
  snapshot(): Promise<RangeSnapshot>;
  diff(options?: { paths?: string[] }): Promise<string>; // consolidated, for the range
  hunk(hunkId: string): Promise<string>;
  // Short hash and title, or with the message too. Never the author. Pages past the limit.
  log(options?: {
    commit?: string;
    paths?: string[];
    format?: "oneline" | "message";
    cursor?: string;
  }): Promise<{ lines: string[]; remaining: number; cursor?: string }>;
  commit(
    oid: string,
  ): Promise<{ subject: string; body: string; files: string[]; diff: string }>;
  commitFile(oid: string, path: string): Promise<string>;
  blob(
    oid: string,
    options?: { headBytes?: number },
  ): Promise<Uint8Array | undefined>;
}
```

Code that works on hunk text today keeps a text-bearing hunk in memory. The reader fills it in from the stored entry when a stage loads the range, so the change is in what's stored, not in each stage.

## Rules

- **A rebuilt diff must match.** The same range has to produce the same bytes, because `hunkId` and `textSha256` are hashes of the text. The recipe fixes every setting that alters the output, and `diffRecipe` names it. A mismatch is reported as a `rebuild-mismatch` gap. It never attaches the wrong text to a stored hunk.
- **Missing source is stated, not hidden.** If the objects are gone anyway, the review's findings, dispositions and comments still show, with a `source-gone` gap in place of the code. The review desk already reads its source from Git ([`git-source.server.ts`](../../apps/neuve-web/apps/web/src/server/git-source.server.ts), the precedent for this rule).
- **Unaddressed reviews keep their commits.** A review holds a ref on its head, `refs/neuve/reviews/<head>`, from the start of its run. The head reaches every commit of the range, so one ref is enough, and the ref stops Git pruning them after a rewrite. It is released once the review is addressed, and nothing expires it by age.
- **Coverage.** A model's reading order never excludes a file from review. Only the [source inclusion policy](../../CONSTITUTION.md#repository-language-neutrality) may do that. Missing Graph edges and untrusted markers prove nothing about relevance.

## Warm cache

- Keys are immutable: object ids, and the range key with its recipe. Nothing is invalidated, only evicted.
- Bound memory by bytes, keep the active range and evict least recently used first.
- Identical requests in flight share one read. Bodies are hashed against their id before they are kept.
- An idle reader releases its Git child and its memory. A process restart only costs a rebuild.
- Building the snapshot warms the range's blobs in one batch.
- The range diff blob has an expiry from last read and a total byte cap, evicts oldest last use first, as [Graph's store](0013-graph-search-service.md) does, and leaves no tombstone.
- Hit rate, evictions, peak bytes and rebuilds are in telemetry.

### Reproduction

Share one pinned diff recipe between the desk and the pipeline. Check rebuilt bytes and hashes against Git even under different local attributes and diff settings. Preserve existing keys, hunk coordinates, owned ranges, anchors and older manifests. Include file statuses and a range with no net change. The same checks apply cold, warm, after eviction or restart and after refs move. Pin objects before dropping stored text. Missing Graph coverage remains a separate gap.

### Reading order

Rank files by their positions in changed-line count and Graph relationships to other changed files. Without Graph use changed lines alone and disclose the gap. Under a log budget, favour commits that cover the highest-ranked files not yet represented. Keep omitted commits reachable through the log.

## Consequences

A held ref also retains content someone rewrote out of history. An export that leaves the repository must include the text it evaluates. Releasing pins on completed or abandoned reviews, keeping hunk identity stable between Git versions and choosing a diff cache lifetime remain open. A persistent diff cache would need a separate retention class and migration. Existing durable text must stay readable.
