# 0013: Graph search as one shared service, with the harness as its client

## Status

Accepted.

This record is the direction for Graph's search speed and concurrency. A later agent starts here rather than reopening the questions it settles; a change to it needs the owner.

## Context

A Graph search is a new engine process per call, against a prepared snapshot of the base commit. Each Neuve process lets one run at a time, so the worker's review and its commit-preparation child can each run one, and they keep separate clones and snapshot caches because preparing moves a clone's HEAD. Snapshots accumulate, one per prepared commit, with nothing evicted. In the end-to-end check Graph answered at a median of 11.3 s against 12 ms for the harness's keyword search, and made no measured difference to lead coverage. A review waiting on a background Graph search cannot speed it up: one process cannot lift another's priority, so the budget's priority inheritance stops at the process boundary.

Every local analysis service the research studied that stays responsive under mixed load does the same few things: one instance found by identity; small keyed tasks of work in one in-process queue, with priority on queued tasks rather than processes; one run per key shared by its waiters; expensive whole-tree work only for the few bases queries use; and a bounded cache that never evicts what a live caller holds. Keeping a process warm saves milliseconds; the gain is in deciding what Graph does next.

## Decision

### 1. One Graph instance per machine, and it schedules

| | The rule |
| --- | --- |
| **Identity** | One instance per user and Graph build. It is found at an address derived from both, in the private directory the budget socket uses (not `$TMPDIR`, which sandboxes vary), and allowed in agent sandboxes as the budget socket is (10.93) |
| **Start and exit** | Started on demand by the first caller, elected race-free as the budget host is (a claim taken before it binds). It exits only when no connection, task, waiter or pin is open, after an idle period set from measurement. There is still no always-on service ([0002](0002-event-driven-processes.md)) |
| **Versions** | A caller checks the instance's build and protocol on connecting and uses only an exact match. Otherwise, or when the instance cannot be reached, it runs today's per-search process and discloses it, as the budget's floor does |
| **Upgrades** | Never interrupt. An instance from an older build finishes the work its connected callers already gave it, then exits; new callers start or join the new build's instance |
| **Work** | Small keyed tasks: one search, one lead, one snapshot preparation. Each task has a class (interactive or background) and its caller's deadline |
| **Computed once** | One run per key, shared by every caller that asks for it, at the highest class among its waiters, cancelled only when no caller still wants it. This is 10.94 applied inside the one process that runs Graph, as [record 0016's shared work](0016-shared-work.md) describes; Records' claims stay for the harness's own computations, such as a hunk's stored leads |
| **Kept answers** | Live in the instance's memory. An exact-commit read whose callers all left runs to the end and keeps its answer for the next identical request (bounded at 64 MiB, for 30 minutes); a read that depends on where HEAD is is cancelled instead and never kept. Kept answers are lost when the instance exits after its idle period, so commit preparation waits for its background-class searches and records their answers in its own store; submitting without waiting comes only once kept answers outlive the instance |
| **Priority** | Lives in the instance's queue, never in the operating system's process priority. A caller that needs a queued task moves it up; nothing already running is interrupted or reniced (the owner's answer). Smaller tasks make that leftover wait shorter |
| **Concurrency** | Reads of a prepared snapshot run in parallel. Preparing a snapshot is its own lane and never blocks reads of another. Searches at one base tree that arrive together are answered in one pass over that tree, and each blob's answer to a pattern is remembered (10.108) |
| **CPU** | The instance is one client of the machine-wide budget (10.93): it takes grants for the work it runs, so its parallelism stays within the machine's share |

### 2. What is prepared ahead of time, and for which commits

- **Per blob, for every commit:** facts that depend only on a file's content (its symbols and, with the planned text index, its index piece), keyed by blob, engine version and recipe. A rebase creates few new blobs, so this is cheap.
- **Per base, for few commits:** whole snapshots only for the bases reviews start from, which are the upstream branch's head and each active branch's merge base with it, plus the parent of a prepared commit for as long as commit-time leads are searched there. Other commits read the nearest prepared base with a layer for their changed files.
- **Bursts collapse to the newest:** per branch, one preparation running and one waiting, the newest replacing the waiting one. Preparation is declared (which bases and lead queries each branch wants) and reconciled against what is stored, not driven event by event.
- **Commit preparation submits its lead searches as background tasks** to the instance, so a review that asks for the same lead joins the task and moves it up, instead of waiting on an opaque child process.

### 3. The disk stays bounded

The instance owns one cache of snapshots and indexes. A running review pins the snapshot it reads over its connection, so the pin ends when the review does. Lasting roots (queued reviews, active branches' merge bases) are declared from Records. Eviction keeps a size cap and a free-space floor, removes unpinned and undeclared entries first and then the least recently used, records last use in a database rather than file access times, runs while idle, and never runs when the budget host cannot be reached. The engine's version is in the directory names, so an old build's entries go once nothing pins them. The cap is set against the number of indexed trees, since a text index is several times the text it indexes.

### 4. The harness is a client and never waits on Graph without a bound

No review searches Graph, and no keyword leads exist. The one search caller left is commit-time hybrid preparation ([record 0006](0006-hybrid-retrieval-and-context-references.md#hybrid-search-in-a-review)), which waits for Graph's whole answer. The bounded wait, the fallback and the lead round below no longer have a caller.

Every caller reaches Graph only through `@neuve/graph-client`, the one validated boundary. A request names the store, the base tree, the query, the class, the deadline and the caller.

- **Stored answers first.** A review reads a hunk's stored lead before it asks Graph.
- **A bounded wait, then a disclosed fallback.** Past its bound, a review's missing Graph lead becomes the keyword search's leads for that hunk, marked as a fallback with its reason, and an agent's `graph_search` answers that Graph is still working on it and points to the keyword and identifier tools. Neither cuts the search off: it finishes and stores its answer, so the next ask finds it ready.
- **Graph enriches; it does not set a review's pace.** The bound is set low enough that it never does, and tuned from the fallback rate and Graph's timings, not guessed.
- **A review's leads are one round.** Every missing hunk's Graph search starts at once and the review waits for them once, within the same bound, so a range with many hunks waits no longer than one with few.
- **A range keeps the leads it had.** The range's overview is computed once and reused, so a resumed review sees the same leads (0004); Graph leads that arrive after it serve the next range whose hunks they match.

### 5. What is measured (10.97)

Each through Effect spans, span events or metrics into the run log:

- the fallback rate, by caller (lead or agent search) and reason (bound passed, Graph unavailable, Graph failed);
- each lead and agent search's outcome: found ready, joined while running, computed within the bound, or fell back;
- Graph's own phases and reads on each search span, the CPU of the engine and its `git` children, the waits for the base and the slot, and the time any search was waiting or running (busy time);
- once the instance exists, its queue wait, the moves up, the batch sizes and its cache's hits and evictions.

A measure is stored whenever its work ends, exactly once: a Graph search, or a lead search, that ends within its review's attempt is in the attempt's records (and their OTLP copy); one that ends after writes records of its own to that review's run log as it ends. The slowest searches, which the wait is tuned from, are never the ones missing.

## Consequences

- The per-process one-engine slot (10.77) and commit preparation's separate clone go when the instance lands; the instance's queue and the budget's grants replace them.
- The budget's limit on priority inheritance, that a running background child keeps its class, no longer applies to Graph: a review moves Graph's queued tasks up inside the one process that runs them.
- Graph's answers stay byte-identical whichever caller asked, in whichever order; a change to which matches are returned still needs the owner (10.90).
- Graph keeps its place as enrichment (10.108): a review is never worse for Graph being slow, only for Graph being absent, and that is disclosed.

## Open points

- Full-profile preparation has no incremental path: each new commit is prepared from scratch: about 34 s on the Neuve repository on 24 October, about 22.5 s after the relation-phase work of 25 October, with identical snapshots ([research 08](../../research/08-graph-full-preparation.md)). Parsing is about 5%; per-file and global relation passes are most of the rest. Reusing a file's relations exactly needs per-pass dependency tracking, the open item in ADR 0006 and 0007; research 08 records what each pass reads, as groundwork. For now, the harness prepares each commit right after its commit-time job, so the next commit finds its parent ready.
- How long the instance stays alive when idle: measured, not chosen yet.
- Whether the instance's cache stays beside each repository's store or becomes user-level.
- How often leads are found ready: unknown until the ready-against-computed count has run on real reviews (the owner's answer).
- Whether bases other than a commit's parent are prepared at commit time depends on how commit-time leads are keyed for multi-commit ranges.
