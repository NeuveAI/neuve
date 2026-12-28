# Records

Records is the system of records: one SQLite file per repository, an append-only event log, the tables rebuilt from it, a queue of jobs, and the one background worker that runs them. The [persistence record](../../decisions/0004-persistence-and-range-immutability.md) says what is kept, the [event-driven record](../../decisions/0002-event-driven-processes.md) says how the worker and its jobs run, and the [shared-work record](../../decisions/0016-shared-work.md) says how callers share one run. This part states what the store, the queue and the worker promise and what shows each working or broken.

**Parts it touches:** Command, which runs the worker and the hooks and prints jobs; Web app, which records a person's dispositions. The store's own code is Records, which is none of the three parts.

Reach the behaviours here through the commands that read the store: `neuve records history`, `neuve jobs`, `neuve worker status` and `neuve agents`. The store is the `neuve` folder inside the repository's Git common directory, so every worktree shares it.

A "job" on this page is a row in the store's queue, as `neuve jobs` lists it. The [vocabulary's](../../../vocabulary.md) job is the machine's heavy work, which the engine in [Ace](../ace/ace.md#the-engine) admits.

## Flow from a hook to a finished job

```mermaid
flowchart TD
    H["A Git or agent hook, or a command"] -- "one event per file" --> S["Spool folder"]
    C["A command or the review desk"] -- "events" --> L
    S -- "events, oldest first" --> W["Worker ingests the spool"]
    W --> L["Event log, append-only"]
    L -- "same write" --> P["Tables rebuilt from the log"]
    L -- "same write" --> Q["Queue: one job per request key"]
    Q -- "most urgent job per slot" --> R["Worker runs the job's handler"]
    R -- "more events" --> L
    R -- "outputs keyed by their inputs" --> K["Computation store and blobs"]
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Spool | An event from a hook, written as one file | A file in the spool folder | The file to the worker, which the hook wakes or starts | A hook never opens the database and never fails its caller |
| Ingest | Spool files in order of their ids | Appended events. Each file is removed once appended | Events to the log | A faulty file is moved to a rejected folder with its reason. An event refused by a workflow rule is tried once more after the pass |
| Append | Events checked against the schema and the workflow rules | In one write: the event, its index rows, its jobs and its table rows | Jobs to the queue | The same key with the same content returns the stored event. The same key with different content fails the whole batch |
| Queue | A job request with a key | One job per key | The job to the worker's slot for its kind | A second request with the same key returns the existing job |
| Run | A waiting job | A completed or failed job, with its cause | Events, and outputs in the computation store | A review denied admission stays waiting. A handler hold returns the active job to waiting. The running worker rechecks recoverable holds after 30 seconds. Only an incompatible saved contract waits for a replacement worker. A replacement checks for itself |

## A job

This chart was made by a model checker from [the job model](models/job/Job.tla), not drawn by hand. Each step in the model is one write in [`queue.ts`] or the event log's job insert in [`log.ts`].

```mermaid
stateDiagram-v2
  s0: Not requested
  s1: Delayed
  s2: Waiting
  s3: Failed
  s4: Active
  s5: Active, its worker dead
  s6: Completed
  [*] --> s0
  s0 --> s1: requested for a later time
  s0 --> s2: requested
  s1 --> s2: its time came
  s1 --> s3: dropped
  s2 --> s3: dropped
  s3 --> s2: commit preparation requested again
  s2 --> s4: the worker takes it
  s4 --> s1: paused, the attempt not counted or an attempt failed with attempts left
  s4 --> s2: the worker stopped or holds the job, the attempt not counted
  s4 --> s5: the worker dies
  s4 --> s6: the handler succeeded
  s4 --> s3: dropped or a failure that cannot be retried or the last attempt failed
  s5 --> s2: the next worker puts it back
  s5 --> s3: the next worker finds it past its stall limit or last attempt
```

The checker walks every order of those steps and holds each one to two rules from the job policy's description in [`jobs.ts`]: a job has no more counted attempts than its kind allows, plus one for each time failed commit preparation was asked for again; and a dead worker leaves a job active no more often than its stall limit, plus the one time that fails it. Both hold, and each was first shown to fail on a model broken on purpose. The model has one job, one worker at a time, three attempts, one stall allowed and at most two revivals. It leaves out other jobs, slots and priorities, and the order in which two requests for the same key arrive.

To make the chart again after a queue write changes, run the `statechart` skill of pstack on the model with [its settings](models/job/Job.cfg) and [its view](models/job/view.mjs). A rule that breaks is a finding for the owner. Never loosen the rule to make it hold.

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| An event's jobs are written in the same write as the event, once per key | `neuve jobs` lists one job for a commit however often it is recorded | [`log.test.ts`]: "a commit event enqueues its job in the same transaction, once per commit" | `appendOne` in [`log.ts`]; `jobsFor` in [`jobs.ts`] |
| A failed job is retried after a growing delay and fails with its cause after its last attempt | `neuve jobs inspect` shows attempts, stalls and the last error | [`queue.test.ts`]: "a job is de-duplicated, retried with exponential jittered backoff, then failed with its cause" | `fail` in [`queue.ts`]; `JOB_POLICIES` in [`jobs.ts`] |
| A job a dead worker left active goes back to waiting when the next worker starts, and fails past its stall limit. A stop does not count as an attempt | The job's stall count | [`queue.test.ts`]: "jobs left active by a dead worker go back to waiting, then fail past the stall limit or at their last attempt; a stop does not count" | `recoverStalled` and `release` in [`queue.ts`] |
| Each slot takes its most urgent job: priority first, then the kind's own order | `neuve worker status` shows what each slot runs | [`queue.test.ts`]: "each slot takes its most urgent job: priority first, then the kind's order" | `take` in [`queue.ts`] |
| A job has no lease and no timed lock. Only the one worker takes jobs | `neuve jobs inspect` shows no expiry | **None today** for the absence itself. The dead-worker test above covers recovery | `JobQueue` in [`queue.ts`] |
| Dropping a waiting or delayed job fails it with the cause "Dropped". Dropping an active job asks the worker to abort it | The job's last error | [`queue.test.ts`]: "a retired kind's job drops while waiting or delayed, and while active only once no worker holds the store"; [`stop-and-drop.test.ts`]: "an active review dropped mid-stage ends dropped at once, never retried, with its run folder gone", skipped where a socket cannot be bound | `drop` in [`queue.ts`]; `dropActiveJob` in [`handler.ts`]; `runJob` in [`worker.ts`] |
| Failed commit preparation is revived by a later request or event for the same key. A failed capture scan can be sent back by hand, as a new job. No other failed job comes back | The same job is waiting again | [`precompute-retry.test.ts`]: "later triggers retry failed preparation once while preserving active and completed jobs"; "a new review request revives failed discovery for the same range" | `enqueue` and `retryFailedScan` in [`queue.ts`]; `appendOne` in [`log.ts`] |

## The worker

```mermaid
stateDiagram-v2
    [*] --> Claiming: a writer wakes it and none answers
    Claiming --> Running: it holds the lock and the socket
    Claiming --> [*]: another worker holds them
    Running --> Released: 60 seconds with nothing to do
    Released --> Running: a rescan found work
    Released --> [*]: nothing in the spool or the queue
    Released --> [*]: another worker claimed meanwhile
    Running --> [*]: its build is gone
    Running --> [*]: stopped on request
```

Most tests in this table bind a Unix socket and are skipped without a word where that is not allowed, a lane's sandbox included.

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| One worker per repository. Two started together: one claims and the other exits | `neuve worker status` names one process | [`worker.test.ts`]: "two workers started at once: one claims, ingests, runs the job and exits idle; the other exits" | `claim` and `run` in [`worker.ts`]; `takeWorkerLock` in [`worker-socket.ts`] |
| A worker starts when work is written and exits after 60 idle seconds, checking the spool and the queue once more before it goes | Worker log: "claimed", then the idle line | [`worker.test.ts`]: "a worker does not idle out while work its handler left running still runs" covers the idle exit. **None today** for the last check before it goes | `loop` in [`worker.ts`]; `ensureWorker` in [`starter.ts`] |
| A review starts at once beside a burst of commits, which keep preparing during it | `neuve worker status` shows both slots busy | [`worker.test.ts`]: "a review starts at once beside a commit burst, which keeps preparing during the review" | `loop` in [`worker.ts`] |
| Admission checks the waiting job before a claim. A drop or change in queue order during that check cancels the claim. Other jobs stay runnable | The worker reports the phase and reason when a hold changes. A held review spends no attempt | [`worker-hold.test.ts`]: "a job the worker cannot run is held: never run, never counted, and the worker still idles out"; "a held job leaves the other jobs runnable", "only an incompatible contract waits for a replacement (%s)" | `candidate` and `take` in [`queue.ts`], `hold` in [`worker.ts`] |
| A worker whose build has gone stops before its next job, and one wake replaces it | The queued job completes under the new worker | [`worker-handoff.test.ts`]: "one wake replaces a worker whose build disappeared and completes the queued job" | `checkBuild` in [`worker.ts`] |
| An older build's worker never takes a newer build's review jobs | The job stays waiting | [`newer-build.test.ts`]: "main's worker never claims or recovers the newer build's review jobs" | `take` in [`queue.ts`] |
| A backstop starts a worker for every repository that has spool files, queued jobs or a prune due, at login and every five minutes | The sweep's log | [`systemd-native.test.ts`]: "native systemd sweep completes queued work and idles out: KillMode=…" covers a repository with queued jobs, on Linux with systemd only. **None today** for spool files, a prune due, or leaving idle repositories alone | `sweep` in [`sweep.ts`]; [`launchd.ts`]; [`systemd.ts`] |

## The log, the tables and the stores

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| The log is append-only. A retry of the same event returns the stored one; the same key with different content fails and rolls the whole batch back | Nothing new in `neuve records history` | [`log.test.ts`]: "a retry with a new ULID and time but the same key and content returns the stored event"; "the same key with different content fails and rolls back the whole batch, job included" | `append` and `appendOne` in [`log.ts`] |
| Every projection table can be rebuilt from the log, and a rebuild gives the same projections. The queue's job rows are not among them: a job's state is written straight to its table | `neuve records rebuild --verify` exits 0 | [`rebuild.test.ts`]: "rebuild reproduces the appended projections, and equal logs project identically" | `rebuild` in [`admin.ts`] |
| A hook's event is spooled and ingested once, in order. A malformed file is refused and set aside | The spool empties; a rejected file keeps its reason | [`spool.test.ts`]: "a spooled event parses back unchanged; malformed spool files are refused" covers writing and reading one file; [`vents.test.ts`]: "through the spool, a second vent keeps the earlier one, and durable vent text is refused; ingestion goes on" covers setting a file aside. **None today** for ingesting in order, or for the one retry of an event a workflow rule refused | `writeSpoolLine` in [`spool.ts`]; `ingestSpool` in [`ingest.ts`] |
| A finished computation is looked up by the hash of its inputs and never run again. Callers that ask at once share one attempt | A second review of the same range reuses its stored stages | [`computations.test.ts`]: "a finished computation is looked up, never recomputed; failed attempts stay; concurrent requests share one attempt" | `run` in [`computations.ts`] |
| When more than one caller asks for the same work, one runs it and every other caller gets its answer | A span marks a run that may have been duplicated | [`shared-work.test.ts`]: "all callers subscribe in arrival order and one cancellation leaves the other running" | `SharedWork` in [`shared-work.ts`] |
| Blobs are stored by the hash of their bytes and hashed again on read | `neuve records fsck` reports changed bytes | [`computations.test.ts`]: "blobs are content-addressed inline or as files, re-hashed on read, and fsck reports tampered bytes" | [`blobs.ts`] |
| Raw captures expire after 30 days. SQLite protects bytes shared with a recent proof or capture even when an older worker prunes. A refused recording leaves expired bytes pruned | `neuve records stats` and `neuve records prune --dry-run` count eligible bytes once. Pruning keeps the row and date | [Proof expiry](../../../packages/records-core/tests/proofs.test.ts) and [shared capture parts](../../../packages/records-core/tests/retention.test.ts) | [Eligibility and SQLite guards](../../../packages/records-core/src/raw-capture-parts.ts) and `prune` in [`retention.ts`] |
| Only outputs of a kind declared recomputable are evicted, oldest first, down to the kind's size limit. An output an event names, or a model produced, is never evicted | `neuve records stats` shows each kind's size and limit | [`evict-pass.test.ts`]: "over the cap the oldest stored go first, the pass stops at the cap, every trace goes, and nothing stored in the last 15 minutes is taken"; [`evict-store-refuses.test.ts`]: "raw deletes are refused for an undeclared kind, an event-named output and a model-produced output; the allowed one goes only in order" | [`evictable.ts`] |
| An older store is backed up and migrated on open. A store that requires a newer build is refused | "migrated the Records store", with the backup's path | [`gate.test.ts`] checks both outcomes | `checkVersions` and `migrate` in [`store.ts`] |
| Before pruning, check publications in both review formats since the last successful check. Keep cited bytes available at publication and the last checked event number in one transaction. When bytes return after expiry, SQLite saves the last event number at restoration, even if the writer records no new proof | Previews only read. If a named event or its content cannot be read, cleanup warns and leaves proof alone until it can check again. Other raw captures still expire | [Older publishers, unavailable content and new captures](../../../packages/records-core/tests/packet-chain-read.test.ts) | [Published citations](../../../packages/records-core/src/published-packets.ts) and `prune` in [`retention.ts`] |
| The store holds no second copy of state the log already holds | `neuve records stats` exits 0 | [`stats.test.ts`]: "stats finds no state copy and no undeclared table on a store at the current migration" covers a sound store. **None today** for a planted copy being found | [`schema.ts`] |

The schema package that defines every event, `RecordEvent` in [`events.ts`], has no tests of its own. The store's tests exercise it.

## Dispositions

```mermaid
stateDiagram-v2
    [*] --> Open: the unit is recorded
    Open --> Closed: a disposition that counts under the unit's lane
    Closed --> Open: its author withdraws or replaces it with none standing
    Closed --> Open: the unit becomes human-required and only an agent had decided
    Open --> Closed: static-automation needs no disposition
```

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| Only a person approves human-required work | An agent's approval there is refused | [`log.test.ts`]: "only a human approves human-required work, and only the author retracts"; [`human-commands.test.ts`]: "through the human commands, a person approves human-required work and nobody else does" | `checkWorkflowRules` in [`rules.ts`] |
| A unit is judged against its current lane. An agent's earlier approval becomes context once the unit is human-required | The unit reads as open again | [`log.test.ts`]: "dispositions are judged against the current lane; earlier agent approvals become context" | `judgeDispositions` and `LANE_NEEDS` in [`dispositions.ts`] |
| A person's disposition stands over an agent's | The unit shows the person's | [`human-commands.test.ts`]: "an unassessed unit closes on the agent's approval until a person adds judgement" | `judgeDispositions` in [`dispositions.ts`] |
| Only its author withdraws or replaces a disposition | Another author's attempt is refused | [`log.test.ts`], the first test above; [`human-commands-carried.test.ts`]: "a person cannot retract another person's carried decision, nor an agent's" | `checkWorkflowRules` in [`rules.ts`]; `liveDisposition` in [`dispositions.ts`] |
| A person's request for changes needs a comment, on lines the unit owns | The desk refuses it | [`human-commands.test.ts`] expects both refusals, by their reasons `request-without-comment` and `anchor-outside-owned-lines` | `recordDisposition` in [`human-commands.ts`] |
| A person's decision carries to a new unit made of the same unchanged sections. A regrouping carries only when every section's last act is an approval, or all its sections share one decision. One that is partly decided, or has a changed section, carries nothing | The new unit opens already decided, marked as carried | [`lineage-last-act.test.ts`]: "a regrouped unit carries the newest approval and a third run carries its copy"; "a partly decided regrouping and a regrouping with a changed section are withheld"; "a regrouping with $label is withheld" | `lastActs` in [`lineage.ts`] |
| Feedback from the desk never counts as a disposition and never moves a lane | The unit's state is unchanged | [`feedback.test.ts`]: "feedback never appends as a disposition and never moves a lane, a closure or a disposition" | `checkFeedbackRules` in [`rules.ts`] |

## Identity

When capture misses a session start, recover only from the exact repository session path without following symlinks. Disputes, replies and settlements are attributed separately. The inner-loop verdict stays outside Records.

The [compatible reader](../../decisions/0011-zod-schemas.md#store-versions) handles additive data and distinguishes a corrupt known record from a newer one. Follow the [retention policy](../../decisions/0004-persistence-and-range-immutability.md) for recomputable outputs and transcript targets.

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| Each agent session and subagent gets a three-word alias made from its identity | `neuve agents` lists it | [`capture.test.ts`]: "hook events are accepted by Records and list the session, its subagent and the linked commit" | `agentFingerprint` and `baseAlias` in [`identity.ts`] |
| When two aliases clash, the later one gets a longer alias | A four-word alias | [`rebuild.test.ts`]: "the same events appended in different orders project identically" | `assignAliases` in [`identity.ts`] |

The [shared-work contract](../../decisions/0016-shared-work.md) covers `sharedTreeIndex` in [`lookups.ts`], `ReviewWebs` in [`workspace-review-build.ts`] and `SharedWorkHost` in [`local.ts`].

## Open for the owner

| Point | A record says | The code does |
| --- | --- | --- |
| How many slots the worker has | The event-driven record: two, one for reviews and one for everything else | Three. Capture scans have a slot of their own: `JobSlot` in [`operational.ts`] |
| How long raw captures last | Raw review dumps expire after 30 days | 30 days and up to one more, since the prune runs once a day: `pruneKey` in [`retention.ts`]. A raw capture that is part of a newer capture is kept with that one, so it can last longer |
| When a review cycle ends | The [batch and unit record](../../decisions/0007-batches-units-lanes-and-cycles.md): when every needed disposition is in | Records has no dedicated projection of a cycle's end. Each unit is open or closed, and each run has a state |
| Whether a file lock may judge a holder dead by its process id | The shared-work record forbids that for shared work | `withFileLock` in [`file-lock.ts`] does so, and waits by retrying. It guards files, not shared work, so the record may not apply |
| Where the backstop runs | The event-driven record: a macOS launchd agent | Also a systemd timer on Linux: [`systemd.ts`] |

**Not built**, as the persistence record says: a mirror of durable records in Git, so that records survive a fresh clone.

[`log.ts`]: ../../../packages/records-core/src/log.ts
[`jobs.ts`]: ../../../packages/records-core/src/jobs.ts
[`queue.ts`]: ../../../packages/records-core/src/queue.ts
[`worker.ts`]: ../../../packages/records-core/src/worker.ts
[`worker-socket.ts`]: ../../../packages/records-core/src/worker-socket.ts
[`starter.ts`]: ../../../packages/records-core/src/starter.ts
[`sweep.ts`]: ../../../packages/records-core/src/sweep.ts
[`launchd.ts`]: ../../../packages/records-core/src/launchd.ts
[`systemd.ts`]: ../../../packages/records-core/src/systemd.ts
[`admin.ts`]: ../../../packages/records-core/src/admin.ts
[`spool.ts`]: ../../../packages/records-core/src/spool.ts
[`ingest.ts`]: ../../../packages/records-core/src/ingest.ts
[`computations.ts`]: ../../../packages/records-core/src/computations.ts
[`shared-work.ts`]: ../../../packages/records-core/src/shared-work.ts
[`blobs.ts`]: ../../../packages/records-core/src/blobs.ts
[`retention.ts`]: ../../../packages/records-core/src/retention.ts
[`evictable.ts`]: ../../../packages/records-core/src/evictable.ts
[`store.ts`]: ../../../packages/records-core/src/store.ts
[`schema.ts`]: ../../../packages/records-core/src/schema.ts
[`rules.ts`]: ../../../packages/records-core/src/rules.ts
[`dispositions.ts`]: ../../../packages/records-core/src/dispositions.ts
[`human-commands.ts`]: ../../../packages/records-core/src/human-commands.ts
[`lineage.ts`]: ../../../packages/records-core/src/lineage.ts
[`identity.ts`]: ../../../packages/records-core/src/identity.ts
[`file-lock.ts`]: ../../../packages/records-core/src/file-lock.ts
[`events.ts`]: ../../../packages/records-schema/src/events.ts
[`operational.ts`]: ../../../packages/records-schema/src/operational.ts
[`lookups.ts`]: ../../../packages/harness/src/lookups.ts
[`handler.ts`]: ../../../packages/harness/src/handler.ts
[`workspace-review-build.ts`]: ../../../apps/neuve-cli/src/workspace-review-build.ts
[`stop-and-drop.test.ts`]: ../../../packages/harness/tests/stop-and-drop.test.ts
[`systemd-native.test.ts`]: ../../../tests/release/systemd-native.test.ts
[`vents.test.ts`]: ../../../packages/records-core/tests/vents.test.ts
[`local.ts`]: ../../../packages/harness/src/budget/local.ts
[`log.test.ts`]: ../../../packages/records-core/tests/log.test.ts
[`queue.test.ts`]: ../../../packages/records-core/tests/queue.test.ts
[`precompute-retry.test.ts`]: ../../../packages/records-core/tests/precompute-retry.test.ts
[`worker.test.ts`]: ../../../packages/records-core/tests/worker.test.ts
[`worker-hold.test.ts`]: ../../../packages/records-core/tests/worker-hold.test.ts
[`worker-handoff.test.ts`]: ../../../packages/records-core/tests/worker-handoff.test.ts
[`newer-build.test.ts`]: ../../../packages/records-core/tests/newer-build.test.ts
[`rebuild.test.ts`]: ../../../packages/records-core/tests/rebuild.test.ts
[`spool.test.ts`]: ../../../packages/records-core/tests/spool.test.ts
[`computations.test.ts`]: ../../../packages/records-core/tests/computations.test.ts
[`shared-work.test.ts`]: ../../../packages/records-core/tests/shared-work.test.ts
[`evict-pass.test.ts`]: ../../../packages/records-core/tests/evict-pass.test.ts
[`evict-store-refuses.test.ts`]: ../../../packages/records-core/tests/evict-store-refuses.test.ts
[`gate.test.ts`]: ../../../packages/records-core/tests/gate.test.ts
[`stats.test.ts`]: ../../../packages/records-core/tests/stats.test.ts
[`human-commands.test.ts`]: ../../../packages/records-core/tests/human-commands.test.ts
[`human-commands-carried.test.ts`]: ../../../packages/records-core/tests/human-commands-carried.test.ts
[`lineage-last-act.test.ts`]: ../../../packages/records-core/tests/lineage-last-act.test.ts
[`feedback.test.ts`]: ../../../packages/records-core/tests/feedback.test.ts
[`capture.test.ts`]: ../../../apps/neuve-cli/tests/capture.test.ts
