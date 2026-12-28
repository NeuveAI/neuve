# 0005: Harness pipeline

## Status

Accepted.

## Context

Review stages need one owner for each changed section and one way to combine the readers' evidence.

## Decision

```mermaid
flowchart TD
    subgraph FRONT [" "]
        direction LR
        P["Precompute"] --> F["Frame"] --> M["Map"] --> PL["Plan"]
    end
    subgraph GROUPS ["Reading groups, side by side"]
        subgraph G1 ["Group 1"]
            A1["Assess"] --> L1["Lane review"] --> V1["Verify each claim"]
            A1 --> B1["Briefing"]
        end
        subgraph G2 ["Group 2"]
            A2["Assess"] --> L2["Lane review"] --> V2["Verify each claim"]
            A2 --> B2["Briefing"]
        end
        subgraph G3 ["Group 3, and so on"]
            A3["Assess"] --> L3["Lane review"] --> V3["Verify each claim"]
            A3 --> B3["Briefing"]
        end
    end
    PL --> A1
    PL --> A2
    PL --> A3
    V1 & V2 & V3 --> D["Decide<br/>per batch, code only"]
    B1 & B2 & B3 --> D
    M -. "excluded files, read by no model" .-> D
    D --> PUB["Publish<br/>each batch as ready"]
    subgraph KEY ["Key"]
        direction LR
        K1["Code, no model"] ~~~ K2["Model, reads text only"] ~~~ K3["Model, reads the code"]
    end
    PUB ~~~ KEY

    classDef code fill:#efeee9,stroke:#8a8a8a,color:#222
    classDef front fill:#eeeefc,stroke:#6b63d6,color:#2d2a7a
    classDef reading fill:#e6f3ee,stroke:#4f8a6e,color:#1d4b36
    class P,PL,D,PUB,K1 code
    class F,M,K2 front
    class A1,L1,V1,B1,A2,L2,V2,B2,A3,L3,V3,B3,K3 reading
    style FRONT fill:none,stroke:none
    style GROUPS fill:#ffffff,stroke:#c8c8c8,stroke-dasharray:5 5
    style G1 fill:none,stroke:none
    style G2 fill:none,stroke:none
    style G3 fill:none,stroke:none
    style KEY fill:#ffffff,stroke:#c8c8c8
```

Precompute reads the committed range, commit subjects and bodies, and scope. Frame states the goal and up to five done-when conditions. With a stated list, the same turn selects positions by the requested outcomes, priorities and exclusions for this part of the plan. Code retains the selected wording and identity in the plan's order. A failed selection leaves a gap. Without a stated list, Frame can infer provisional conditions. Map groups the changed files by intent and checks that each retained file belongs to one group. Lockfiles and generated or vendored files that Map excludes form a code-only batch.

The plan task waits for Frame and Map. If the front task ends without a Map, it gives the run no readings.

| Work | Shape |
| --- | --- |
| Plan | Code packs changed sections into bounded reading groups within each Map batch. Groups run riskiest first. |
| Assess | Assess records evidence for complexity and ease of validation, the requirements it can identify, and the gaps. It sees neither the goal nor the lane. |
| Lane review | Lane review checks scope fit, correctness, risky edges and tests for its assigned sections. It may use its first two turns to read surrounding code. It starts once its group's Assess ends and weighs what Assess observed there (the impact entries and the requirements on the section's lines, never a level) beside the caller and test rows and search excerpts. It returns a verdict per section, what it checked and comments on lines those sections own. |
| Verify | A fresh context checks each claim against pinned source and any cited condition. For defects, the remaining space carries whole stated conditions and exclusions from the same cycle record. A requested change by itself cannot justify an objection. A reviewer can report a defect, risk or question on another group's lines separately from its own verdicts. Identical checks share a computation. |
| Decide | Code applies the lane rule and risk floors, forms units from sections of a file that share a lane, and uses the verified claims to decide which comments a request for changes rests on. The [batch and unit record](0007-batches-units-lanes-and-cycles.md) describes ownership and dispositions. |
| Publish | A batch waits for its readings and the incoming checks registered before the publisher selects its input. A batch with a pending incoming check lets ready batches publish first. One publisher writes cumulative packets. Its publication chain tells the harness which batches are frozen. For any incoming claim left off the desk, the run log records its anchor and points to the answer and any stored check. |

[Native tasks](0014-ace-style-pi-harness.md) own the model conversations and waits. The [shared review rules](../../packages/review-rules/src/index.ts) decide which lines a unit owns. A reading group only decides which changed sections reach the same model call. The [shared-work contract](0016-shared-work.md) gives each publication plan one run for its cycle, review key and place in the packet chain.

Frame and Map have one turn and one invalid-answer retry each. Their deadlines are 90 and 120 seconds from their respective starts. Assess can resend a refused answer. Lane review can look up context, answer, and resend a refused answer. Verify uses one turn. A reading may reread unanswered sections once.

A default run lasts ten minutes and stops model work at 9:10. A cut-off retains stored readings and checks. A batch with sections the run did not reach waits for a follow-on run, up to eight follow-ons, or for the next review request when no follow-on starts. At the cap, work no agent could judge is human-required with the note "No agent decision in this run". Work too large for a reading has the same lane. A provider quota refusal leaves its batches pending with a disclosed gap. An owner stop ends publication from that attempt.

### Review delivery

Default reviews supply Facts, Briefed, Explained and Guided, a unit lead where needed, a batch digest, the review message and comments. Explain before and after, effects on users and control flow, system changes and side effects. Flag functionality that disappears, narrows or stops working. Tie exact phrases to their sources and name other units in the batch where relevant.

Brief each Map group after its assessment, with bounded parallelism and reuse by key. The target is one call per Map group. The [pipeline](../state-flows/neuve/review-pipeline.md) describes the current split by reading group and digest. On failure, supply code's text and a gap. Compare a real batch at every stop before changing the readings, packet or desk.

## Consequences

Lookups read committed source, keep bounded results and treat repository text as data. Bound agent and provider retries. The [proof rules](../feature-map/neuve/record-proof.md) explain what an observation supports. A completed execution or cached result cannot grant approval.

Disagreements deserve investigation. Most in the evaluated sample were valid or partly valid. Repetition and presentation order prevented a reliable conclusion about final code quality. Record disputes and their resolution separately from the reviewer's verdict.

Records keeps published packets and retained computation outputs. A person's decision can carry to a unit with the same sections.
