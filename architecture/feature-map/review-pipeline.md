# Review pipeline

A review reads a commit range and publishes batches of review units. The [pipeline record](../decisions/0005-harness-pipeline.md) gives the design. This part states what each stage hands to the next and which behaviours a measurement can name.

> Sample. Only the hand-off from Frame to Lane review is written. The other stages, Records and the desk follow in the same shape.

## Flow

```mermaid
flowchart TD
    P["Precompute<br/>reads the range and its scope"]
    F["Frame<br/>states the goal and up to five done-when rows"]
    M["Map<br/>groups changed files by intent"]
    A["Assess<br/>records complexity, requirements and gaps"]
    L["Lane review<br/>judges its sections"]

    P -->|"done-when candidates, scope sections,<br/>commit subjects, changed areas"| F
    F -->|"goal and done-when rows"| M
    P -->|"range manifest"| M
    M -->|"which rows each file is judged on"| L
    F -->|"goal and every done-when row"| L
    A -->|"impact entries and requirements,<br/>never a level"| L
    F -. "no goal, no rows" .-> A
```

Frame is the only source of the goal and the done-when rows. Lane review receives nothing else that says what the change was asked to do. Assess receives neither.

## Stages

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Frame | Checklist items found under "Done when" and acceptance headings of fetched scope; scope sections that fit its allowance, tickets and pull requests first; each commit's subject; the changed areas | A goal, one to five done-when rows, the kind of source they rest on, and its gaps | The goal and rows to Map and to every Lane review | An answer with a bad citation is repaired by code. No usable answer gives a fallback goal built from the changed areas, with the first five checklist items as rows |
| Lane review | The goal and all rows; per file, the rows its Map group links; the reading of its sections; what Assess observed there | A verdict per section, what it checked, comments | Defect claims to Verify | A front task that ended with no Frame or Map ends the reading before it starts |

## What Frame hands to Lane review

| Behaviour | How to reach it | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- | --- |
| Lane review is told the goal and every done-when row Frame wrote, and nothing else about what was asked | `neuve review <base>..<head>` | The Lane review call opens with "The goal of the change" and "Its done-when conditions", holding the same rows Frame stored | The test of the Lane review task text in [`readings-reading.test.ts`](../../packages/harness/tests/readings-reading.test.ts) | `laneReviewTask` in [`prompts.ts`](../../packages/harness/src/readings/prompts.ts); the Lane review branch of `readingStep` in [`reading-task.ts`](../../packages/harness/src/pi/stages/reading-task.ts) |
| Each file is judged only on the rows its Map group links | Same | A reading lists, per file, the linked rows | A row no group links is counted as `unlinked` in the run log's Map result | `rowsOf` in [`reading-task.ts`](../../packages/harness/src/pi/stages/reading-task.ts); `unlinkedDoneWhen` in [`review-map.ts`](../../packages/harness/src/review-map.ts) |
| Frame sees each commit's subject, not its body | Same | The run log's `frame.inputs` line gives commits shown against commits in the range | None today. No test or log line tells whether a requirement written only in a commit body reached the rows | `frameTask` in [`frame.ts`](../../packages/harness/src/frame.ts); `scopeBlock` in [`scope-text.ts`](../../packages/harness/src/scope-text.ts), which lists commit messages without their sections |
| Frame writes at most five rows, with distinct text | Same | The run log's `frame.result` line gives the number of rows, the gaps and whether the answer was the model's, repaired or the fallback | [`frame.test.ts`](../../packages/harness/tests/frame.test.ts) | `FrameSubmission`, `repairFrame` and `fallbackFrame` in [`frame.ts`](../../packages/harness/src/frame.ts) |

**Trap.** Nothing checks that a requirement survives from one version of Frame to the next. When a change to Frame gives it more to read, new rows can take the place of old ones inside the limit of five, and Lane review then reads the code as meeting what remains. The third row above is where that shows, and it has no check.

## Judging a measurement

Not written in this sample. It will hold the written rule a judge follows for each stored review item, and main's measured spread from run to run, so that a difference inside the spread is not read as a regression.
