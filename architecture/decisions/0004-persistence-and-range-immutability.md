# 0004: Persistence and range immutability

## Status

Accepted.

## Context

Copying the full projection on every write duplicates history, makes snapshots expensive and obscures which records are authoritative. Rebuilding an immutable Git range and checking the currency of external evidence have different lifetimes.

## Decision

Persistence has two kinds, with filesystem and database abstractions under both.

| Store | Holds | Identity |
| --- | --- | --- |
| **Record log** | Append-only events: batches, units, context references, assessments, dispositions, comments, cycles, and agent identity and activity. Current state is a projection that can always be rebuilt from the log. | Event ID, with references to ranges, units and cycles |
| **Computation store** | Reusable stage outputs, embeddings, retrieval results, and large blobs including masked raw session captures. It does not schedule pi tasks or mirror their live execution state | A hash of the computation's inputs: range or blob, pipeline version and configuration |

- **Reuse by input.** Look up the input hash before running a computation. Reuse every hit across retries and reruns. Rerank old and new results together when needed.
- **The first read fixes the cycle's scope.** Fetch external scope from its provider at the start of every cycle. The implementer and reviewer use the same snapshot through reruns. If requirements change, flag the change and take it up in the next cycle, starting with a fresh read.
- **Check freshness on every run.** Check proof commits and owned files against the selected head and verify pinned external sources with their providers. Mark affected checkpoints Out of date when evidence no longer applies or cannot be verified. Disclose immaterial changes. Recompute only work whose inputs change. Derive currency when reading a record.
- **Records reference computations by hash** and never copy them. Each event is recorded once, not once per unit.
- **The prepared package is transient,** assembled from references for its review cycle. Each published package gets a small, durable, content-addressed manifest of hashes. Dispositions are recorded so they are never regenerated.
- **Retention.** Keep published facts and reusable outputs. Only the producer can mark an output recomputable. Evict it within its kind's byte cap only if no person or model wrote it and no event references it. Graph callers have a 1 GiB cap. Git supplies [hunk text](0015-range-snapshot-and-git-reader.md).
- **Scope.** Keep the source copy through review and desk citation. Dated excerpts and references survive. Prune unmasked copies at a later cycle start only after the cycle ends, all its jobs finish and every human-required unit is decided.
- **Captures.** Mask raw review dumps and expire them after 30 days. A new fetch records a new attempt. Query and inner-loop transcripts have a separate retention target below.
- **Location.** Each clone shares a SQLite file in its common Git directory under `.git/neuve/` across checkouts. Records uses `@effect/sql-sqlite-bun` and keeps a user-level repository list. Until durable records have a mirror, losing a clone can lose its Records.

### Transcript retention target

Limit query and inner-loop transcripts to 5 GiB per store, oldest first. Protect graded or labelled sessions awaiting dataset transfer. Keep capturing on overflow and warn in doctor. Analyse, independently grade and label before transfer, with the owner adjudicating disputes. Until transfer is available, export copies only.

### Pi review execution and capture lifetime

The [harness](0014-ace-style-pi-harness.md) keeps resumable execution in pi's native database under the run folder. Records retains reusable outputs and review facts.

Before an ended run folder is removed, the capture boundary exports the native pi state together with the request journal and captured artifacts into masked raw-capture blobs in Records. The harness owns pi's SQLite connection. After pi seals Session admission and joins its scheduler, capture copies and hashes the database on that connection, then pi closes storage. Removal verifies the stored capture and unchanged journal under source ownership and removes the database, sidecars, journal, and working files together without reopening the closed database. No pi writer can run between capture and close; a later claim appends to the journal before doing pi work, invalidating the receipt. This also applies to legacy receipts taken at the same close barrier. The ended-run sweep opens a dead process's surviving database as a writer and copies it on that connection before close. Direct exports of restored credential backups still require a certificate for the exact whole source when its WAL is absent. A clean close and a lost WAL look the same on disk, and a Records store has no capture to check against, so a reader of one with no WAL reads it as it stands without writing beside it and says so, or refuses if it must see every commit; only a writer's open accepts the file. The read-only module and the macOS behaviour test cover these read paths, and review covers new code. Existing run-folder cleanup and the 30-day raw-capture limit apply; retaining pi state outside that lifecycle would bypass pruning. Capture failure is explicit and cannot produce a complete dataset claim.

Evaluation exports are separate immutable artifacts under the dataset's stated retention policy. Exporting does not change the age or identity of a stored raw capture. The coding environment's operational conversation history follows its own session lifecycle; this record does not authorize deleting coding sessions or retaining review raw captures permanently.

## Consequences

- No time lease: exclusivity comes from the worker socket singleton ([0002](0002-event-driven-processes.md)). Errors are logged with their cause, not swallowed.
- Masked review session captures become raw blobs in the computation store. Live pi task state has one owner and remains in the run folder until capture and removal.
- Pruning is a supported operation that never breaks provenance; tombstones record what expired.
