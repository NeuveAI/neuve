# 0013: Graph search as one shared service, with the harness as its client

## Status

Accepted. See the [Graph flow](../state-flows/neuve/graph-and-search.md) for current coverage.

## Context

Searches and background preparations share costly snapshots. Separate engines duplicate work and make it impossible for an interactive caller to promote a queued request. A snapshot per commit grows without bound.

## Decision

### Service lifecycle

| | The rule |
| --- | --- |
| **Identity** | One instance per user and Graph build. It is found at an address derived from both, in the private directory the budget socket uses (not `$TMPDIR`, which sandboxes vary), and allowed in agent sandboxes as the budget socket is |
| **Start and exit** | Started on demand by the first caller, elected race-free as the budget host is (a claim taken before it binds). It exits only when no connection, task, waiter or pin is open, after an idle period set from measurement. There is still no always-on service ([0002](0002-event-driven-processes.md)) |
| **Versions** | A caller checks the instance's build and protocol on connecting and uses only an exact match. Otherwise, or when the instance cannot be reached, it runs today's per-search process and discloses it, as the budget's floor does |
| **Upgrades** | Never interrupt. An instance from an older build finishes the work its connected callers already gave it, then exits; new callers start or join the new build's instance |
| **Work** | Searches, reads and snapshot preparations are keyed tasks with an interactive or background class and a deadline. |
| **Computed once** | Follow the [shared-work contract](0016-shared-work.md). Run once per key at the highest class among waiters. Records still owns the harness's computations. |
| **Kept answers** | Live in the instance's memory. An exact-commit read whose callers all left runs to the end and keeps its answer for the next identical request (bounded at 64 MiB, for 30 minutes); a read that depends on where HEAD is is cancelled instead and never kept. Kept answers are lost when the instance exits after its idle period, so commit preparation waits for its background-class searches and records their answers in its own store; submitting without waiting comes only once kept answers outlive the instance |
| **Priority** | Promote queued work when an interactive caller joins. Leave running tasks alone. |
| **Concurrency** | Reads of a prepared snapshot run in parallel. Preparing a snapshot is its own lane and never blocks reads of another. Searches at one base tree that arrive together are answered in one pass over that tree, and each blob's answer to a pattern is remembered |
| **CPU** | The instance is one client of the machine-wide budget: it takes grants for the work it runs, so its parallelism stays within the machine's share |

### Preparation and retention

With hybrid preparation enabled, key reusable facts by blob, engine and recipe. Reconcile declared bases with existing snapshots. For each branch, run one preparation and keep only the newest pending request. Declare the following bases.

- Merge bases for queued or running reviews.
- Local branches active in the past 14 days against the default branch, and the default branch against its upstream.
- Available first parents of pending preparations and those in the last day.

Keep whole snapshots only for declared bases. Read other commits over a prepared base and their changed files. Bound the separate Graph store beside each repository store to 4 GiB and keep 10 GiB free. Protect the running engine, active reads and declared bases. Release read pins on disconnect. Evict expired engine versions first, then the oldest last use recorded by the store. Run eviction while idle with the budget host reachable. Report size and evictions.

### Review boundary

[Hybrid preparation](0006-hybrid-retrieval-and-context-references.md#hybrid-search-in-a-review) waits for complete Graph results. It is off by default. Review uses only the prepared results frozen into its inputs. Missing results are disclosed. Structural reads still require an explicit operation and coverage.

## Consequences

The service shares work across callers while keeping results independent of arrival order. Changes to the search performance and concurrency design or to which matches Graph returns require the owner's approval. Measure cache hits and misses, joined and computed work, failures, queue and execution time, engine phases, CPU including Git children, and concurrency through Effect telemetry. Record work that completes after its caller stops waiting. Choose the idle timeout from measurements.
