# Graph and search

Neuve Graph answers questions about code at a commit: which code matches a question, and how symbols relate. Neuve reaches it through one validated boundary, and prepares its data when a commit is recorded. During a review it searches nothing, and reads relations in the background only where they are not already stored. The [Graph search service record](../../decisions/0013-graph-search-service.md) says how the engine is run and shared, and the [hybrid retrieval record](../../decisions/0006-hybrid-retrieval-and-context-references.md) says what a review may look up. This part states what the TypeScript side promises. Graph's own code is a separate repository and is not mapped here.

**Parts it touches:** Graph throughout. Command, which starts commit-time preparation from its worker and runs the preparation commands.

Reach the behaviours here with `neuve query`, `neuve relations prepare`, `neuve hybrid prepare`, a commit in a repository whose capture is on, and `neuve review --hybrid-search`. The worker's log and `neuve jobs` show the commit-time work.

## Choosing what runs

Ace's Settings → Neuve uses the [local owner check](../../../apps/neuve-host/src/gateway-extensions.ts) and the [same settings writer as the command](../../../apps/neuve-cli/src/settings-file.ts). The [settings adapter](../../../apps/neuve-cli/src/workspace-review-settings.ts) checks local prerequisites without starting a model. Missing setup blocks switching either option on. A person can still turn either off. Only the two choices, the deadline and setup availability reach the page. Setup availability says nothing about a particular range.

| Choice | When it takes effect | What to do if it fails |
| --- | --- | --- |
| `search.hybrid.prepare` | After [commit preparation](../../../packages/harness/src/commit-prepare.ts) and again when the [hybrid job starts](../../../packages/harness/src/commit-hybrid.ts), off by default. This can include commits already in the queue | Check the local setup and `neuve jobs` |
| `review.hybridSearch` | At a new review request, off by default. An explicit `--hybrid-search` or `--no-hybrid-search` wins | If the range has searchable hunks and none have results, wait for preparation, explicitly prepare the range or request a review with search off. Partial results provide excerpts only for prepared hunks |
| `review.deadline` | New reviews use the saved minutes, 10 by default | Enter a whole number from 10 to 30 |

Ace records the search choice with the review handoff. Submission freezes the available results into the [review request](../../../packages/harness/src/request.ts). Recovering an admitted handoff reuses the saved configuration. The [request test](../../../apps/neuve-cli/tests/review-hybrid-search.test.ts) compares the saved request with the command. The [gateway test](../../../apps/neuve-host/tests/hosted-gateway.test.ts) checks who can change the choices.

## Flow from a commit to prepared data

```mermaid
flowchart TD
    A["A commit is recorded"] -- "the commit" --> B["Commit preparation job"]
    B -- "the commit" --> C["Range manifest for the commit"]
    B -- "another caller holds the diff" --> E
    C --> D["Search index of the commit's tree"]
    D --> E{"A branch tip or the checked-out commit?"}
    E -- yes --> F["Graph relations of the commit, then of its merge base"]
    E -- no --> G["Relations skipped, with a log line"]
    F --> H{"Hybrid preparation turned on in settings?"}
    G --> H
    H -- no --> Z["Nothing more is queued, and nothing says so"]
    H -- yes --> I["Hybrid preparation job"]
    I -- "vectors for the parent tree and the changed code" --> J["Search results per changed section"]
    J --> K["Graph prepares this commit as the next commit's base"]
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Commit preparation | The recorded commit | Its changed sections, its range manifest, the search index of its tree | The commit to the relations step | It runs as a low-priority child and refuses normal priority. Work another caller holds is left to that caller |
| Relations | The commit and its merge base with the default branch | A stored relations index per side | Stored relations to later reviews | Only for a branch tip or the checked-out commit, and only if it starts within four minutes. A failure is logged and never fails the job |
| Hybrid preparation | The commit, when the setting is on | Vectors, and search results for each changed section | Stored results to a review that asks for hybrid search | Low disk or high swap pauses it. Past its time budget it continues later. When Graph fails for a section, the result is fused without Graph and says so |
| A review's read | Stored relations and stored search results | Caller and test rows, and search excerpts, in a reading | The reading to Assess and Lane review | A review starts no search. Its relations task reads the range's head and merge base in the background, joining a read already running or finding it stored. Each reading waits for the head's relations up to its own bound, then decides from what is stored. What is not stored is a stated gap |

## The boundary to Graph

For each engine change, pin a regression case to its source revision and name the failing stage and expected relationship or retrieval result. Measure semantic changes against the benchmark. Report any regression in another measure when tuning ranking. Keep inferred relationships distinct from exact ones.

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| Every answer from the engine is checked and put in one shape. Callers never read the engine's own output | `neuve query` reports coverage, candidates, warnings, partial failures and limitations | [`graph-client-inspection.test.ts`]: "preserves budget loss, optional language, and capability limitations"; [`cli.test.ts`]: "does not expose Graph command streams in public JSON" | `graphCommand` in [`graph-client`]; `queryOutcome` in [`graph-query.ts`] |
| A prepared-only read never builds an index, and is accepted only when the engine confirms a complete prepared answer | The answer's prepared-read block, or a named failure | [`graph-client-cache-boundary.test.ts`]: "prepared reads require declared support and confirmed complete scope without index" | `confirmPreparedRead` in [`graph-client`] |
| A failure reason from the engine is read from one fixed line and never echoed | A named reason only | [`graph-client-cache-boundary.test.ts`]: "prepared failure classification cannot echo hostile provider diagnostics" | [`graph-client`] |
| Every engine call that uses one cache folder runs the same copy of one engine build with the same environment, so those calls reach the same shared service. Searches and base declarations use the store's folder; `neuve query` and relations reads use the machine's. Today that is two copies, and so two services: one for searches and base declarations, one for `neuve query`. A relations read uses the machine's copy with the service off, in an engine process of its own | One service per cache folder | [`graph-client-cache-boundary.test.ts`]: "every engine call of one build gets the same environment"; "every inspection of one engine build runs the same copy of it" | `engineBaseEnvironment` in [`graph-client`] |
| An engine run that is stopped takes its whole process group with it | No engine process is left | [`graph-client-process-group.test.ts`]: "an engine that dies leaves no child running"; [`snapshot.test.ts`]: "an abort stops the engine's whole process group" | `terminateCommand` in [`graph-client`] |
| A search tells the shared service whether someone waits on it and until when. When the service passes that time, the search is reported as still working and its answer is kept | Span `harness.graph.search` with its queue class and deadline | [`graph-queue.test.ts`]: "a review's search asks as interactive with its wait, background work as background, and exit 75 is Graph still working" | `searchOnce` in [`graph-search.ts`]; `engineEnvironment` in [`graph-client`] |
| Two searches run at once while the shared service answers, and one when it does not. A search someone waits on goes first | The same span's service fields | [`graph-slots.test.ts`]: "the slots follow the service: two calls at once while it answers, one when it is off, waited-on first" | `observeService` and `wakeNext` in [`graph-search.ts`] |
| Each engine run in the harness has a time limit once it starts | "Graph did not answer within … s of running" | **None today** | `runBound` in [`graph-search.ts`] |

**Trap.** "work may have been duplicated" is not about the Graph service. It is printed when the machine's engine cannot hold a shared-work claim: it could not be reached within two seconds, it is an older build, or it changed while the claim was held. The work still runs, possibly twice. See [the engine in Ace](../ace/ace.md#the-engine).

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| When a shared-work claim cannot be held, the caller runs the work anyway and says it may have been duplicated | One JSON line on the error stream naming the reason | [`graph-outline-sharing.test.ts`]: "an unreachable outline host discloses the duplicate-work floor". Runs only where the built Graph engine is present | `atFloor` in [`shared-work.ts`]; [`shared-work-socket.ts`] |

## Commit-time preparation

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| A held diff skips the manifest and search index. The same tip and time checks still govern relations | The log shows the skipped diff followed by the relations result | [Held diff with the real engine](../../../packages/harness/tests/commit-relations-real.test.ts) | `prepareCommit` in [commit preparation](../../../packages/harness/src/commit-prepare.ts) |
| A commit on a branch gets its relations read, then its merge base's | Worker log: "commit.prepare relations … commit …; merge base …" | [`commit-relations.test.ts`]: "a branch commit on top of a default-branch commit gets both read, the commit first" | `commitRelations` in [`commit-prepare.ts`] |
| A commit that is no longer a branch tip is skipped with a log line, and nothing is read past the start budget | The log line | [`commit-relations.test.ts`]: "a commit that is no longer a branch tip nor HEAD is skipped with a log line"; "past the start budget nothing is read" | `commitRelations` in [`commit-prepare.ts`] |
| A failed relations read is logged with its reason, stores nothing and never fails the job | "failed (…); left to the review" | [`commit-relations.test.ts`]: "a failed read is logged with its reason and stores nothing; the step never fails" | `commitRelations` in [`commit-prepare.ts`] |
| Hybrid preparation is off unless the settings turn it on | `neuve jobs` lists a hybrid job per commit only when on | [`hybrid-settings.test.ts`]: "hybrid preparation is off unless the settings turn it on" covers the setting's default. **None today** for the off path queuing nothing | `enqueueHybrid` in [`commit-hybrid.ts`]; `hybridPrepare` in [`settings.ts`] |
| With the setting off, a commit queues no hybrid job and no line says so | No job, no log line | **None today** | `enqueueHybrid` in [`commit-hybrid.ts`] |
| Hybrid preparation pauses on low disk or high swap, waiting two minutes and then twice as long each time, up to thirty | The job is delayed and its attempt is not counted | [`hybrid-processes.test.ts`]: "a paused job waits two minutes, then twice as long each time, at most thirty" | `prepareHybrid`, `nextPauseMs` and `HybridPaused` in [`commit-hybrid.ts`] |
| A job out of its time budget continues with the sections left, and stops when it cannot progress | The job's report | [`hybrid-leads.test.ts`]: "a job out of budget continues with the hunks left, and stops continuing when it cannot progress" | `prepareHybrid` in [`commit-hybrid.ts`] |
| When Graph fails for a section, its search result is fused from the other searches and says so | The stored result's note | [`hybrid-leads.test.ts`]: "a hunk whose Graph search fails is fused without Graph, and its lead says so" | [`hybrid.ts`] |
| Stored relations are limited in size. Over the limit the oldest index goes and is computed again when needed | `neuve records stats` | [`evict-relations.test.ts`]: "the relations index is declared; over the cap the oldest index goes, and the next side that needs it computes it again under the same key" | [`relations-index.ts`] |
| The worker tells Graph which bases are still needed while hybrid preparation is on | Worker log: "Graph cache declared … base(s)" | [`graph-declare.test.ts`]: "the worker declares the bases still needed, none that ended, and looks again after a failure". Runs only where the built Graph engine is present | `graphBasesTurn` in [`graph-declare.ts`] |

## Prepared data and a review

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| With hybrid search off a review searches nothing and reads none of the prepared results | No search line in the request | [`hybrid-search.test.ts`]: "without the flag a review searches nothing, and reads none of the results prepared for it" | `requestReview` in [`request.ts`], which freezes a search into the request only when requested; the reading task in [`reading-task.ts`], which checks for it |
| With hybrid search on, a review reads only results prepared before it was requested, and is refused if the range has searchable hunks but none have results | "Hybrid search: … of … hunk(s) had prepared results" | [`hybrid-search.test.ts`]: "a run reads only the hunks that were prepared when it was requested"; [`review-hybrid-search.test.ts`]: "a review with hybrid search says what was prepared for it" | `hybridSearchFor` in [`found.ts`] |
| Search excerpts are shown to Assess, Lane review and Verify, bounded in number and size, and to no other step | Run log `search.rows` per reading group | [`hybrid-search.test.ts`]: "with the flag Assess, Lane review and the claim check are shown bounded excerpts, and no other step" | `withFound` in [`found.ts`] |
| An excerpt over a removed line, or over a line a caller row already shows, is left out | The excerpt is missing from the reading's text, and the next usable result may take its place. No count records it: `stale` counts only results whose file changed since the merge base | [`hybrid-search.test.ts`]: "a result over a removed line, or over a caller's line in the base, is left out" | `withFound` in [`found.ts`] |
| Prepared data is matched to a revision by its key. A change of recipe or of engine build makes it not found, never wrongly reused | A side reads as not stored | [`relations-round.test.ts`]: "an index stored under the previous recipe is not found, and the round computes"; [`relations-memo.test.ts`]: "another engine's index is its own: the memo never serves it for the first engine's" | `relationsSpec` in [`relations-index.ts`] |
| A reading's stored-only read of relations starts nothing. A side not stored is a gap | Two "not stored" gaps | [`relations-round.test.ts`]: "the stored-only lookup with nothing stored gives two not-stored gaps and starts nothing" | [`relations-index.ts`] |

## Lookups a reviewing agent may call

The provider declares its structural coverage. Use line windows or textual matches when symbols are unavailable.

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| Every lookup returns a bounded page and says how to read on | A result ends with where the next page starts | [`result-cap.test.ts`]: "every pager's whole result stays within 3,000 estimated tokens, and uses loses no match" | [`lookups.ts`] |
| Repository text is handed to the model as data, in a block that only its own tag closes | Every result sits inside a data block | [`id-tagged-blocks.test.ts`]: "data blocks and proof records close only on their own digest tag, whatever closers the text plants" | `dataBlock` in [`data-block.ts`]; `DATA_NOTE` in [`lookups.ts`] tells the model so |
| A search for uses answers as a search of the whole tree does, and says which way it ran | Span `harness.lookup.uses` | [`uses-route.test.ts`]: "uses through the index answers as a whole-tree git grep does, and its span names the route" | [`lookups.ts`] |
| Lookups read committed code at the range's head and merge base, never the working tree | The revision named in each result | **None today** | `revisionViews` in [`lookups.ts`] |

## Queries and preparation commands

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| `neuve query --prepared-only` never sends an index command, and reports a missing capability from the engine's version and capabilities alone, without running a query or an index | The answer's prepared-read block | [`cli.test.ts`]: "prepared CLI returns confirmed scope and never sends an index command"; "prepared CLI reports unsupported capability without invoking query or index" | [`boundary.ts`]; [`graph-query.ts`] |
| `neuve query --refresh-cache` rebuilds before it retrieves and keeps the same answer shape | The same JSON fields | [`cli.test.ts`]: "refresh flag rebuilds before retrieval and preserves the public schema" | [`boundary.ts`] |
| Options that contradict each other are refused before the engine is found | A usage error naming both | [`cli.test.ts`]: "prepared public boundary rejects refresh, duplicate and valued flags" | [`boundary.ts`] |
| `neuve relations prepare` joins a read already under way for the same side | "joined" on that side's line | [`relations-prepare.test.ts`]: "a run started while another caller reads the head joins that read: one engine start for the head" | [`relations-cli.ts`] |
| `neuve hybrid prepare --range` stores what a review of that range looks up | The range line counts sections searched now and already prepared | [`hybrid-leads.test.ts`]: "preparing a range stores what a review of it looks up, where its commits did not". **None today** for the command's printed lines and exit codes | [`hybrid-cli.ts`] |

## Open for the owner

| Point | A record says | The code does |
| --- | --- | --- |
| Cache location | The [Graph service](../../decisions/0013-graph-search-service.md#preparation-and-retention) budgets storage per repository | `graphCacheDirectory` in [`graph-query.ts`] uses the machine cache. [Harness searches](../../../packages/harness/src/search-config.ts) use the repository store’s Graph directory. |
| Overall command deadline | The [service](../../decisions/0013-graph-search-service.md) gives individual tasks deadlines | [`relations-cli.ts`] bounds the whole preparation only with `--timeout`. [`graph-query.ts`] passes a cancellation signal but sets no overall deadline for inspection. |
| Search coordination | The [shared-work contract](../../decisions/0016-shared-work.md) calls for one claim per key on a machine | [`graph-search.ts`] uses the shared helper for the clone. The `running` map joins search callers only within one harness process. |
| Structural lookup coverage | The [retrieval design](../../decisions/0006-hybrid-retrieval-and-context-references.md#decision) also calls for `symbol_at`, `tree` and `same_batch` | [`lookups.ts`] provides `read`, `read_many`, `uses`, `defs` and `outline`. |

**Not built.** The [snapshot policy](../../decisions/0013-graph-search-service.md#preparation-and-retention) limits whole snapshots to declared bases. The worker declares bases, but the service can still keep other snapshots.

[`graph-client`]: ../../../packages/graph-client/src/index.ts
[`graph-query.ts`]: ../../../apps/neuve-cli/src/graph-query.ts
[`boundary.ts`]: ../../../apps/neuve-cli/src/boundary.ts
[`relations-cli.ts`]: ../../../apps/neuve-cli/src/relations-cli.ts
[`hybrid-cli.ts`]: ../../../apps/neuve-cli/src/hybrid-cli.ts
[`graph-search.ts`]: ../../../packages/harness/src/graph-search.ts
[`commit-prepare.ts`]: ../../../packages/harness/src/commit-prepare.ts
[`commit-hybrid.ts`]: ../../../packages/harness/src/commit-hybrid.ts
[`hybrid.ts`]: ../../../packages/harness/src/hybrid.ts
[`settings.ts`]: ../../../packages/harness/src/settings.ts
[`relations-index.ts`]: ../../../packages/harness/src/relations-index.ts
[`graph-declare.ts`]: ../../../packages/harness/src/graph-declare.ts
[`found.ts`]: ../../../packages/harness/src/readings/found.ts
[`lookups.ts`]: ../../../packages/harness/src/lookups.ts
[`data-block.ts`]: ../../../packages/harness/src/data-block.ts
[`reading-task.ts`]: ../../../packages/harness/src/pi/stages/reading-task.ts
[`shared-work.ts`]: ../../../packages/records-core/src/shared-work.ts
[`shared-work-socket.ts`]: ../../../packages/records-core/src/shared-work-socket.ts
[`graph-client-inspection.test.ts`]: ../../../packages/graph-client/tests/graph-client-inspection.test.ts
[`graph-client-cache-boundary.test.ts`]: ../../../packages/graph-client/tests/graph-client-cache-boundary.test.ts
[`graph-client-process-group.test.ts`]: ../../../packages/graph-client/tests/graph-client-process-group.test.ts
[`snapshot.test.ts`]: ../../../packages/graph-client/tests/snapshot.test.ts
[`graph-queue.test.ts`]: ../../../packages/harness/tests/graph-queue.test.ts
[`graph-slots.test.ts`]: ../../../packages/harness/tests/graph-slots.test.ts
[`graph-outline-sharing.test.ts`]: ../../../packages/harness/tests/graph-outline-sharing.test.ts
[`commit-relations.test.ts`]: ../../../packages/harness/tests/commit-relations.test.ts
[`hybrid-settings.test.ts`]: ../../../packages/harness/tests/hybrid-settings.test.ts
[`hybrid-processes.test.ts`]: ../../../packages/harness/tests/hybrid-processes.test.ts
[`hybrid-leads.test.ts`]: ../../../packages/harness/tests/hybrid-leads.test.ts
[`hybrid-search.test.ts`]: ../../../packages/harness/tests/hybrid-search.test.ts
[`evict-relations.test.ts`]: ../../../packages/harness/tests/evict-relations.test.ts
[`graph-declare.test.ts`]: ../../../packages/harness/tests/graph-declare.test.ts
[`relations-round.test.ts`]: ../../../packages/harness/tests/relations-round.test.ts
[`relations-memo.test.ts`]: ../../../packages/harness/tests/relations-memo.test.ts
[`result-cap.test.ts`]: ../../../packages/harness/tests/result-cap.test.ts
[`id-tagged-blocks.test.ts`]: ../../../packages/harness/tests/id-tagged-blocks.test.ts
[`uses-route.test.ts`]: ../../../packages/harness/tests/uses-route.test.ts
[`cli.test.ts`]: ../../../apps/neuve-cli/tests/cli.test.ts
[`review-hybrid-search.test.ts`]: ../../../apps/neuve-cli/tests/review-hybrid-search.test.ts
[`relations-prepare.test.ts`]: ../../../apps/neuve-cli/tests/relations-prepare.test.ts
[`request.ts`]: ../../../packages/harness/src/request.ts
