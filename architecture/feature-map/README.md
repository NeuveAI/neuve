# Feature map and state flows

This folder states what Neuve promises to do, how to reach each behaviour, and what shows it working or broken. The owner asked for it on 5 December 2026, in the [ruling that Neuve keeps a feature map and state flows](../../process/decisions.md#reviews-and-isolates-4-december-2026), so that a regression names the behaviour and the stage where it broke. It builds what the [verification principle](../../foundations/07-verification-and-evidence.md#what-the-reference-contributes) already asked for.

The [architecture records](../README.md) say how the system is built and why. This folder says what a person or an agent can observe. It points at code, records and decisions and repeats none of them.

## Parts

| Part | Covers | Status |
| --- | --- | --- |
| [Review pipeline](review-pipeline.md) | A review of a commit range, stage by stage, from reading the range to publishing batches | Sample: the hand-off from Frame to Lane review |
| The `neuve` command | Setup, sign-in, scope reads, proof, review requests and receipts | Not written |
| Records | The store, the worker and its jobs, cycles and dispositions | Not written |
| Review desk and batch overview | What a person sees and decides | Not written |
| Graph and search | Scope retrieval, relations and commit-time preparation | Not written |
| Ace | The host, channels, plans and work lanes | Not written |

## How to read a part

Each part has the same three sections.

1. **Flow.** A diagram of the process. A process whose stages pass artefacts on is drawn as a flowchart with the artefact on each arrow. A thing that has states of its own, such as a job or a cycle, is drawn as a state diagram.
2. **Stages.** One row per stage: what it receives, what it produces, what it passes on, and the conditions that change the path.
3. **Behaviours.** One row per promise, with the five fields below.

| Field | Answers |
| --- | --- |
| Behaviour | What the product promises, in product terms |
| How to reach it | The command, screen or condition that makes it happen |
| Shows it working | What you can observe when it holds |
| Shows it broken | The test, log line or stored value that changes when it fails. "None today" when nothing would |
| Rests on | The code, record or decision the row was drawn from |

A row marked **Open** is a point where code, a record and a decision disagree. It waits for the owner and states no product meaning. A row marked **Not built** is a target an architecture record already calls unbuilt.

## From a symptom to a stage

Start here when a measurement or a person reports that something got worse.

| Symptom | Look at | Why there |
| --- | --- | --- |
| A review stops raising a defect or risk it raised before, and its done-when rows read as met | [What Frame hands to Lane review](review-pipeline.md#what-frame-hands-to-lane-review) | Lane review judges scope fit against Frame's rows. A requirement missing from the rows is one Lane review is never asked about |
| A review says a change was not requested when a commit message asks for it | [What Frame hands to Lane review](review-pipeline.md#what-frame-hands-to-lane-review) | Frame is shown each commit's subject and not its body |

## Where this shape comes from

| Taken | From |
| --- | --- |
| An index plus one file per part; each behaviour answers what it is, how to reach it and what end state proves it; a list of traps | The feature-map example in the `create-verification-skill` skill of pstack, the reference the [verification research memo](../../research/04-pstack-verification-and-supervision.md#verification-is-a-maintained-capability) reads |
| Upkeep by feature: read each entry against source, fix drift in the map, report a product regression instead of editing the map to match it | The `maintain-verification-skill` skill of pstack |
| A state diagram beside the scenarios that walk it | Entire's checkpoint scenarios document and the Model Context Protocol's task status diagram |
| Each invariant named beside the one command that checks it, and a warning about a check that passes on the wrong path | T3 Code's performance regression checks document |
| A few representative runtime scenarios, drawn as flowcharts or state machines | [arc42's runtime view](https://docs.arc42.org/section-6/) |
| A table that relates each requirement to the check that covers it | The [requirements traceability matrix](https://en.wikipedia.org/wiki/Traceability_matrix) |
| Mermaid in fenced blocks, which GitHub renders in Markdown files | [GitHub's diagram documentation](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/creating-diagrams) |

## Keeping it true

A change that alters a behaviour, a stage's inputs or outputs, or a check updates its row in the same change. Rows name files and symbols, not line numbers, so they survive edits nearby. A row that code contradicts is either a defect in the code or drift in the map. Fix drift here. Report a defect, and never rewrite the row to match it.
