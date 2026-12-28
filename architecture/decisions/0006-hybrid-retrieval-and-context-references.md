# 0006: Hybrid retrieval and context references

## Status

Accepted.

## Context

A similarity match can point to useful context, but it cannot establish a caller, dependency or obligation. The reviewer must be able to trace every fragment to the revision and the reason it was selected.

## Decision

Index committed code and documents incrementally by blob, engine and recipe. Search code, documentation and other sources separately. Merge and rerank with scope, prior Records, Git history and explicit static analysis as available. An agent can refine the selection. Preserve provenance, contradictions, failed lookups, omissions and relevant uncertainty. Measure whether the extra context improves attribution and decisions relative to its token cost.

- **Scope.** The first read pins named files, including uncommitted text, by hash and copy. Do not search the working tree for other files. Bind the approved plan and any originating issue to the cycle. Check changes to a pinned source on rerun. They can change the review key even on the same range. Newly selected scope enters the next cycle. Follow the [retention rules](0004-persistence-and-range-immutability.md) for copies and dated excerpts. Whether a ticket follows every named-file rule remains open.
- **Integrations.** For review, read tickets and documents through user-configured SDKs or read-only tools. Never load a repository’s `.mcp.json` or maintain a mirror. Cite the item and snapshot date.
- **Discovery target.** Search code using scope text and find other documents through links or relevant content. Show why each was found. Discovery supplies context. A requirement binds only after confirmation.
- **Structure.** Use explicit, bounded lookups against the reviewed revision and report their coverage. The intended operations are `read`, `uses`, `defs`, `outline`, `symbol_at`, `tree` and `same_batch`. Symbol support is a provider capability. Keep static analysis separate. The [Graph service](0013-graph-search-service.md) owns its indexes.
- **Context budget.** The requirement for at least 4,000 tokens of context per hunk remains unresolved against the bounded relation slices in use. Account for the model route's window and the cost of each reading.

## Hybrid search in a review

The harness wires the semantic layer into a review as an opt-in choice for new requests.

- **Prepared ahead.** BM25 keyword search, the Neuve Graph fork and untuned EmbeddingGemma 2 (local inference) are fused and reranked per changed hunk at commit time, behind `search.hybrid.prepare`, or for a range by `neuve hybrid prepare --range`. Results are stored per hunk, keyed by the file's two blobs, its query and the search's configuration. A review never searches or backfills missing results. The intended expansion between similarity search and reranking would record the starting point, relationship and depth of every step. Current fusion is described in the [search flow](../state-flows/neuve/graph-and-search.md).
- **Asked per run.** The local owner can opt in through Ace Settings or `neuve settings review.hybridSearch true`. An explicit `--hybrid-search` or `--no-hybrid-search` takes precedence for that request. A review with hybrid search freezes the search's configuration and the hunks that had prepared results into the run's configuration, so they are in the run key, and the run reads no other hunk's results. If the range has searchable hunks, at least one must have prepared results. The command reports how many have none.
- **Shown to two readings and the claim check.** Assess, Lane review and the claim check get at most 2 excerpts per section and 12 per reading group, 20 lines and 1,200 characters each, from the merge base. A result is left out when it is in the group's own files, is no longer that blob in the merge base, covers a removed line, or repeats a caller or test row. The claim check takes the excerpts after the claim's section and cited source, in the room those leave. Excerpts are similarity, never caller evidence: no rule reads them and none is published. Framing, mapping and briefing get nothing.
- **Never shared.** Each of those steps keys apart in a run with search. A run without it reads no result and starts no search work.

## Context-reference contract

The same context reference passes through the store, Records, packet, CLI and BFF. It supplies the context margin with the following fields.

| Layer           | Fields it needs                                                                                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L0 pin          | Anchor on a changed line in the unit (hunk, side, lines), marker kind, count, the other units that cite it                                                                                                     |
| L1 peek         | One-line reason, source label and revision                                                                                                                                                                     |
| L2 card         | Kind and title, a body specific to the kind (for example a graph path with hop depth), "Before you decide" (one sentence and one action), a link to the source                                                 |
| L3 source sheet | Source kind, committed or same-batch, revision, the full source with the cited range, coverage and limits, the units citing it                                                                                 |
| Attribution     | Reference identity, batch and cycle, retriever, query, rank and score, provenance (repo, revision, blob, path and lines, or record or URL and version), stance (supports, contradicts, background, unresolved) |

Surrounding context always anchors on a changed line, even when it describes code elsewhere. The server derives quotes and offsets.

## Source chunks and responsibility sections

The harness uses Graph's outline as the source of chunks and code-position identifiers for every language Graph parses. Repository indexes read bounded symbol batches through `graph-client`. Provider identity and the chunk recipe invalidate older computations. Markdown keeps heading sections. When Graph is unavailable, does not parse a language, or reports a parse or partial failure, the file gets line windows with a named fallback. Non-empty input always has a chunk; a single line over 4 KiB remains an indivisible window.

Responsibility sections use outline ranges for imports, declarations, functions, classes and exposed test blocks. A class remains one section. Missing outlines produce one section per hunk with the reason stated. The [section ownership rule](../../packages/review-rules/src/index.ts) continues to separate these sections from retrieval chunks.

## Consequences

Callers pass references to source. Retrieval may add context, but an unavailable result leaves an explicit gap in what the reviewer can establish.
