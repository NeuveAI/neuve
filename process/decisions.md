# Product and engineering constraints

The [foundations](../foundations/01-product-purpose.md) describe the product. The [vocabulary](../vocabulary.md) defines its terms. The [architecture index](../architecture/README.md#decision-index) identifies accepted technical decisions, including targets that have yet to ship. Use the [feature map](../architecture/feature-map/README.md) to locate a user outcome and the [state flows](../architecture/state-flows/README.md) for its transitions and checks. Change a rule where it is defined. Git keeps earlier wording and superseded decisions.

## Review

A review starts with a Git range and its available scope. A ticket is optional. [Review modes and cycles](../foundations/02-review-modes-and-cycles.md) define when work is reconsidered. The [range reader](../architecture/decisions/0015-range-snapshot-and-git-reader.md) defines what can be reconstructed from Git. [Records](../architecture/decisions/0004-persistence-and-range-immutability.md) owns the durable record. A missing input, corrupt record or failed read must stay distinguishable from a successful empty result.

[The harness](../architecture/decisions/0005-harness-pipeline.md) assigns one reviewer per batch. Lane review follows its group's assessment so the reviewer can weigh the readers' findings. [Shared review rules](../packages/review-rules/src/index.ts) determine ownership, lineage and anchors. Carry unchanged work only under the [unit and cycle rules](../architecture/decisions/0007-batches-units-lanes-and-cycles.md). Keep a person's disposition separate from an agent's finding.

[Context retrieval](../architecture/decisions/0006-hybrid-retrieval-and-context-references.md) prepares hybrid results at commit time. Invocation controls whether assessment and lane review receive them. The claim check sees the same excerpts. The [Graph boundary](../architecture/decisions/0013-graph-search-service.md) owns structural observations. Language support comes from providers. Apply the [source inclusion rules](../CONSTITUTION.md) before omitting generated or vendored files. Neither Linguist list excludes TSX or files under a src folder.

[Verification and evidence](../foundations/07-verification-and-evidence.md) govern claims and gaps. Expose missing evidence. A successful command alone cannot approve work. Reproduce a reported defect at its public boundary before adding a regression test.

<a id="the-desks-dial-keeps-its-choice-14-december-2026"></a>

## Review desk

The [review delivery setting](../vocabulary.md) persists the reader's chosen stop across batches. Switching a reviews filter changes the view. Finding text on a page stays local to the current page. Use the [design system](../design/neuve-web/design-system.md) and shared components. Ace state belongs in Jotai atoms. Vet additional dependencies before installation.

## Accounts and execution

[Runtime accounts](../architecture/decisions/0017-runtime-contract-and-accounts.md) own credentials and session lifetimes. [Model routing](../docs/model-routing.md) defines which account and model a call can use. The [harness execution contract](../architecture/decisions/0014-ace-style-pi-harness.md) covers captures and evaluation. An export that cannot be certified clean stays held.

[Shared work](../architecture/decisions/0016-shared-work.md) has one run per key. A second caller subscribes. The [machine's engine](../architecture/decisions/0019-agent-control-plane.md) manages admission. A missing engine leaves pool work waiting. It does not authorize another independent allocation.

<a id="a-plans-work"></a>

## Plans and channels

The planning chat coordinates a plan. The host holds a dependent path scope until Git shows its prerequisites on the plan branch. It starts ready work from that branch when the machine has capacity. Distinguish a missing prerequisite from waiting for a place or a person's answer.

[Work lanes](../architecture/decisions/0018-work-lanes.md) define branches, host worktrees, guest clones, pushes, cleanup and restoration. Git owns checkout registration and locks. When storage is unavailable, stop the affected work and explain what must be reconnected. Opening a channel never authorizes repair, relocation or deletion.

Use the system folder chooser on the machine that owns the folder. Worktrees and sandboxes share storage management. The host chooses locations, isolation policy and sandbox budget. Show what prune and purge remove before confirmation, including in chat. Follow the [hosted workspace rules](../docs/hosted-workspace.md) for remote operation, access and isolation.

## Building and distributing Neuve

[Repository guidance](../AGENTS.md) defines ownership, validation and the use of native primitives. The [lane loop](neuve-in-the-loop.md) defines scope retrieval, review and evidence. The [review standard](adversarial-review-standard.md) defines blocking findings. [Release and distribution](../architecture/decisions/0010-release-and-distribution.md) separates development from installed copies. The browser version of Ace is optional.

## Open product questions

- How should bounded relations satisfy context requirements per hunk, and how should cumulative packets be described?
- How does withdrawing a carried copy affect other reviews with their own copy?
- Which second model and route should review at scale, and at what cost?
- How should the desk distinguish missing proof from a failed condition without a tied defect? When must missing proof prevent approval?
- Who may advance a plan branch outside the host, and how should a plan update its originating Linear issue?
- How should an isolated agent submit a review to Records and its channel?
- Which account and machine serve a shared channel, and who authors or merges unattended work?
