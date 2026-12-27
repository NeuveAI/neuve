# 0016: Shared work: one run per request, and every caller subscribes

## Status

Accepted. Adoption is partial.

## Context

Independent callers can request the same expensive operation. Separate queues or claims can duplicate work and make cancellation or recovery depend on which caller arrived first.

## Decision

A request is identified by its idempotency key: the operation, its version and its inputs. The same key is the same request, and a different key is a different request.

|                                      | What happens                                                                                                                      |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| **First caller**                     | Claims the key and runs the work                                                                                                  |
| **Every other caller with that key** | Subscribes to the one run and is pushed the response when it's ready. It is never polled for and never run twice                  |
| **Where the result lives**           | The result is stored, or published atomically, before the claim ends. The push only wakes subscribers, who then read it           |
| **Failure**                          | Each subscriber gets the run's recorded failure, and its own retry policy decides what happens next. A retry claims the key again |
| **The claimant dies**                | Its claim is a connection, so it ends with the process. A waiting subscriber takes over the claim                                 |
| **Cancellation**                     | A run is cancelled only when no subscriber still wants it ([0013](0013-graph-search-service.md))                                  |

**Where the claim is held:**

| Scope                           | Claim                                                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Inside one process              | A map of keys in flight, with each subscriber awaiting the run                                                                                                                                                                                   |
| Across processes on one machine | The budget host holds one socket claim per store and key. Use the [worker's election rule](0002-event-driven-processes.md) to start the host. |
| Cloudflare                      | The repository's Durable Object holds the keys in flight and wakes waiters with an event |

A [hosted workspace with one controller](../../docs/hosted-workspace.md) runs on one machine. Its callers share that controller and use the same in-process and cross-process rules above. The deployment must stop the previous controller before assigning the volume to its replacement. A persistent volume alone cannot coordinate multiple controllers.

On one machine, use the shared claim. Do not start a duplicate, poll for readiness, add a timed lease, use a process ID for liveness or maintain another map of keys in flight. A hosted deployment may use a lease across machines.

**Loss of coordination.** If the budget host is unreachable, a caller may compute independently and must disclose it. When the host changes, a grant that was never re-declared can overlap a replacement.

## Consequences

The [shared helper](../../packages/records-core/src/shared-work.ts) and its Effect wrapper, host, protocol and socket cover Records computations, the Graph clone, tree indexing and review desk builds. Another authority for the same key violates the single-run guarantee and blocks under the [review standard](../../CONTRIBUTING.md#how-review-works).
