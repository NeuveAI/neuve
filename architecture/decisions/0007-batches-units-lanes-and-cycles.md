# 0007: Batches, units, lanes and cycles

## Status

Accepted.

## Context

A batch groups related work for a person. A model call has a separate context limit. Splitting a call must preserve ownership and review history.

Two batches can independently assess the same requirement without tying it to a line. If a later batch adds a file that sorts first, choosing one unit across the whole packet could move a checkpoint a person already saw.

## Decision

### Batches and reading groups

Frame sets the goal and done-when conditions. Map groups the changed files by intent. Code packs each batch's sections into bounded reading groups. Lane review gives verdicts on its assigned sections. The [shared review rules](../../packages/review-rules/src/index.ts) govern ownership and the lines that can anchor a comment. The [pipeline record](0005-harness-pipeline.md) explains scheduling, Verify and when a published batch freezes.

### Ownership and identity

- **Batches** come from behaviour and obligation. One commit range can produce several batches, each with a single focus. The batch overview shows one batch and its batch digest.
- **Review units** group all sections of one file in the same lane and batch. Cut sections at Graph symbol boundaries, keeping a class whole, using headings for Markdown and disclosing a line-based fallback. A unit owns its changed lines on both sides, including removals. Padding and neighbouring code are context.
- **Identity follows the code.** A section's key is a hash of its path, side, kind, name, span text and its own changed rows, with no line number and nothing from a model or a run. A unit's key is the hash of its section keys; its ID keeps the cycle and run key. The same ID always means the same sections, so nothing a person decided covers lines they did not see. A batch's key is the hash of its sorted file paths. How a unit relates to earlier units, unchanged or changed, is recorded as lineage.

- **Lanes.** Assess cites evidence for each section's complexity and ease of validation, including history, regressions, outages and blast radius. Code maps the two axes to a lane and raises it for a public surface or a risk floor. Keep the rationale internal.

| | Easy to validate | Hard to validate |
| --- | --- | --- |
| **Low complexity** | Static automation or agentic | Human-suggested |
| **High complexity** | Agentic or human-suggested | Human-required |

- **Assessment.** Use two levels per axis. A gap requires at least human-suggested. Cited high complexity and hard validation remain human-required. Showing trusted callers alone never drops source below human-suggested. A defect confirmed by Verify that requires changes raises both axes to high complexity and hard validation, regardless of size.
- **No decision.** A failed reading after retry, an unreadable or oversized section, an unsure answer, an unresolved finding or a request whose findings were all refuted leaves the section human-required. Record and count the cause. Show “No agent decision in this run”.
- **Static automation** needs at least one validation requirement that applies to the section and converging, current proof for each one. An anchored requirement counts only for sections that own its lines. An unanchored requirement counts for each section assessed against it. A test's presence or relation to a file is only a hint.
- **Checkpoints.** The unit's briefing names each validation requirement as a checkpoint. When the batch is created, Assemble anchors it to the owned lines that meet it and pins any external source it rests on.
  - In new reviews, mark each Map batch that was assessed independently. Records combines copies within that batch by normalized requirement, including the condition ID when the requirement’s original wording matches the condition exactly. If no owned line anchors it, Records shows one checkpoint for the first unit that holds it, by path then first new-side line. The checkpoint applies to the whole unit. Earlier packets and Assess classes spanning batches keep their original matching and placement rules.
  - Code sets the proof state from the records and their currency, checking for Missing, Out of date, Conflicting, Proven or Thin in that order. Proven needs a current test run wherever the behaviour can be tested. A ticket item no requirement covers is tied to one when the batch is created, or shown as a Missing checkpoint. Every run checks currency and pinned sources again.

- **Dispositions.** Keep section feedback separate. Leave the overall verdict empty when any section is undecided.
  - The agent approves or requests changes on agentic and human-suggested units.
  - On human-required units it writes a suggested review and comments, and never approves. A unit no agent decided has no suggested review.
  - It may request changes on any lane.

- **Delivery.** Use the [briefing contract](0005-harness-pipeline.md#review-delivery) for the batch digest on the overview and the unit's contextual briefing on the desk.
- **Cycles.** A cycle belongs to a branch. New commits never retarget an existing review. Corrections inside the implementer and independent reviewer loop are part of the same cycle. A cycle runs from scope gathering, through the inner loop and the harness pipeline, to review. It ends when every needed disposition is in; comments alone do not end it. Whether a disposition is needed and in is judged against the unit's current lane: when a unit becomes human-required, earlier agent dispositions, approvals and requests for changes alike, become context for the human reviewer and never close it. Comments, including those on approvals, become context for the next cycle. Any disposition after the first full set runs in a fresh context that reads the frozen package. Inside one review, settled batches are published one by one as cumulative packets and frozen; a follow-on run continues the same review and never re-judges a published batch.
- **Carried decisions.** A person's latest decision carries to a unit wholly unchanged from an earlier unit that holds that decision or a carried copy of it. When a later run regroups unchanged changes, it carries only if the person's latest act on every change of the new unit is a decision, those decisions are all approvals or one and the same decision, and an earlier unit sharing those changes holds the newest of them. The lowest lane of the contributing decisions limits where a regrouped approval can carry. A carried request for changes keeps the comments it rests on. A changed unit shows the earlier decision as made on an earlier version and carries nothing. A unit closed by a carried decision is no longer waiting on a person.

### Attribution

Freeze the package for its reviewed range. Record the source, revision, owner and cycle of each unit, fragment, disposition and comment. A later comment appends to history without changing the package. Preserve which inputs were shown separately from claims about their support, relevance and coverage. A unit owns only its assigned lines. Label other changes in the selected range as unapproved same-batch context. They confer no approval. Work outside the range keeps its own review status.

## Consequences

- Records keeps each section's lane, the lane rule version and the count of undecided sections by cause. Old packets remain readable.
- Gaps never stop a package from reaching people. A batch waits only while one of its sections is not reached and a follow-on run remains, or while a quota refusal leaves it pending; both are disclosed.
- Records keeps each checkpoint's anchors with its requirement, so the BFF projects them and never infers lines.
- One condition can have a checkpoint in each batch that assessed it independently. Publishing another batch or resuming the review preserves each published checkpoint's unit and the decision made there.
- How withdrawing a carried copy affects other reviews with their own copy remains open. Revising the vocabulary for cumulative packets and cycles needs the owner's approval.
