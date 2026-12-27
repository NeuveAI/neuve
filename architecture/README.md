# Architecture

The [feature map](feature-map/README.md) describes the product and its quality measures. The [vocabulary](../vocabulary.md) defines its terms. The records below explain how the layers communicate, where data lives and why.

These decisions describe the target architecture. The [state flows](state-flows/README.md) distinguish current behaviour from remaining work.

## Layers

Neuve has six base layers. Each owns its own internal abstractions and talks to the others only through the boundaries listed here. See [0001](decisions/0001-layers-and-responsibilities.md).

| Layer | Owns | Does not own |
| --- | --- | --- |
| **Harness** | The final-review pipeline, from scope gathering to dispositions: hybrid retrieval, refinement and reranking, deterministic checks, matching units to context, digests, the lane matrix, pre-generated dispositions and review-delivery content. It runs as a client of the system of records. | Durable state, identity, and the UI |
| **System of records** | A library that every process links, over one SQLite file in `.git/neuve/`. The append-only record of what happened: batches, units, context references, assessments, dispositions, comments, cycles, and agent identity and activity. It also holds the content-addressed computation store and the event queue that drives background work. | Model calls, retrieval logic, and agent orchestration |
| **Graph** | The semantic layer: indexing code and local docs and keeping their embeddings, with the provenance metadata needed for citation and refinement. It is updated incrementally as commits land, and served by one shared instance per machine ([0013](decisions/0013-graph-search-service.md)). | Being the only structural analyser. Structural and static analysis are separate, explicit operations ([0006](decisions/0006-hybrid-retrieval-and-context-references.md)). |
| **CLI** | The agent-facing interface for inner-loop and outer agentic reviewers: recording work, evidence and identity, and drilling into review data. It also handles install, hooks and the local-development command. | Business rules that belong to Records or the harness |
| **MCP** | Exposing Neuve's tools to coding agents over stdio, for the lifetime of the agent's session | Long-lived ports or shared daemons |
| **Web app** | An event-driven interface for humans: the batch overview and review desk, projected from Records, with commands relayed back to it | Business logic. The BFF only projects and relays. |

External coding harnesses such as Claude Code and Codex are reached through the [runtime contract](decisions/0017-runtime-contract-and-accounts.md), each by its vendor's own interface: Claude Code through its Agent SDK, and Codex through its app server. They are connections, not a layer, and final review never depends on one.

## How work flows

| Step | What happens | Where |
| --- | --- | --- |
| 1. Capture | Git hooks and agent hooks call the CLI. It writes the event, the agent's fingerprint and the commit to a spool, then returns. The worker ingests the spool. | CLI → spool → Records |
| 2. Queue | Records turns events into background jobs: embeddings for new blobs, graph updates, and pipeline runs for review requests. | Records |
| 3. Work | A worker starts when jobs are queued and exits when idle. A launchd agent or systemd user timer picks up queued work. | Worker (harness and graph) |
| 4. Reuse | Look up computations by their inputs. Reuse hits and compute missing work. Check changing sources and proof currency on every run. | Computation store |
| 5. Review | The harness writes the batch package. The web app shows it to humans, and the CLI shows it to agents. Dispositions are appended as records. | Records → web app and CLI |
| 6. Cycle | When every needed disposition is in, the cycle ends. Comments, including those on approvals, become context for the next cycle. | Records |

See [0002](decisions/0002-event-driven-processes.md) for the process model and [0004](decisions/0004-persistence-and-range-immutability.md) for storage.

Ace's [hosted workspace flow](state-flows/ace/hosted-workspace.md) follows a team member from sign-in to a turn on the server. Its channel worker keeps the conversation and runs the agent loop. The guest runs that chat's shell and file tools.

## Decision index

| # | Decision |
| --- | --- |
| [0001](decisions/0001-layers-and-responsibilities.md) | Six layers with their own abstractions. Records stores and coordinates; the harness computes. |
| [0002](decisions/0002-event-driven-processes.md) | Event-driven. Hooks capture quickly, jobs queue, and a worker runs on demand with a launchd or systemd backstop. No always-on service. |
| [Persistence](decisions/0004-persistence-and-range-immutability.md) | Immutable ranges, an append-only event log, reusable outputs, retention and eviction. |
| [0005](decisions/0005-harness-pipeline.md) | Frame and Map set the goal and batches. Lane review checks each batch, and Verify checks defect claims before code settles and publishes batches. |
| [0006](decisions/0006-hybrid-retrieval-and-context-references.md) | The semantic layer, then procedural enrichment, then agentic refinement, with one context-reference contract feeding the context margin. |
| [0007](decisions/0007-batches-units-lanes-and-cycles.md) | What batches and units own, how lanes and dispositions are decided, and when a cycle ends. |
| [0008](decisions/0008-model-routes-and-budgets.md) | How Ace and review choose among compatible servers, APIs and signed-in accounts, then bind a conversation or review to one destination and budget. |
| [0009](decisions/0009-identity-without-auth.md) | Git controls repository access. Records attributes work by fingerprint and alias. The hosted workspace checks team membership. |
| [0010](decisions/0010-release-and-distribution.md) | A binary distribution installed on the PATH. Tests never touch the installed binary, and end-to-end runs test the release. |
| [0011](decisions/0011-zod-schemas.md) | Zod is the one schema library, and Effect consumes it. |
| [Graph service](decisions/0013-graph-search-service.md) | Share keyed reads and bound prepared bases and storage. Reviews consume frozen results. |
| [0014](decisions/0014-ace-style-pi-harness.md)                    | Ace-style tasks within Effect and Bun, with pi conversations and isolated Claude Code loops behind the runtime contract. Claude stages are enabled.                                         |
| [Range snapshot](decisions/0015-range-snapshot-and-git-reader.md) | Git supplies the range and reconstructs hunk text under the same diff recipe. |
| [0016](decisions/0016-shared-work.md) | Work more than one caller can ask for runs once per idempotency key, and every other caller subscribes to its response. The only design for it; not every caller uses it yet. |
| [0017](decisions/0017-runtime-contract-and-accounts.md) | Named accounts and isolated runtime loops, with shared tools and stage policy. Claude stages are enabled; account removal and file-watch gaps stay explicit. |
| [0018](decisions/0018-work-lanes.md) | Git holds work lanes as branches, with host worktrees where needed. Isolated agents work in guest clones. Teardown saves uncommitted work before removal. |
| [0019](decisions/0019-agent-control-plane.md) | The agent control plane: one engine per machine, the budget's host with counted pools for lane builds, agents and browsers, over the stores that exist. Every heavy start asks it first and waits when the machine is full. The lane and agent pools are implemented. |

## Keeping these records true

When an owner decision changes, update the matching record in the same change and delete superseded text, which git keeps. A record describes the target until the code reaches it. Code that disagrees with a record is either a defect or a sign that the record needs the owner's revision; it never silently redefines the architecture.
