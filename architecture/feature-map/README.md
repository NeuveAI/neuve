# Feature map and state flows

This folder states what Neuve promises to do, how to reach each behaviour, and what shows it working or broken. The owner asked for it on 5 December 2026, in the [ruling that Neuve keeps a feature map and state flows](../../process/decisions.md#reviews-and-isolates-4-december-2026), so that a regression names the behaviour and the stage where it broke. It builds what the [verification principle](../../foundations/07-verification-and-evidence.md#what-the-reference-contributes) already asked for.

The [architecture records](../README.md) say how the system is built and why. This folder says what a person or an agent can observe. It points at code, records and decisions and repeats none of them.

## Parts

| Part | Covers | Status |
| --- | --- | --- |
| [Review pipeline](review-pipeline.md) | A review of a commit range, stage by stage, from reading the range to publishing batches, and how a measurement of it is judged | Written |
| The `neuve` command | Setup, sign-in, scope reads, proof, review requests and receipts | Not written |
| Records | The store, the worker and its jobs, cycles and dispositions | Not written |
| Review desk and batch overview | What a person sees and decides | Not written |
| Graph and search | Scope retrieval, relations and commit-time preparation | Not written |
| Ace | The host, channels, plans and work lanes | Not written |

## How to read a part

Each part has the same three kinds of section.

1. **Flow.** A diagram of the process. A process whose stages pass artefacts on is drawn as a flowchart with the artefact on each arrow. A thing that has states of its own, such as a claim or a job, is drawn as a state diagram.
2. **Stages.** One row per stage: what it receives, what it produces, what it passes on, and the conditions that change the path.
3. **Behaviours.** One row per promise, with the fields below.

| Field | Answers |
| --- | --- |
| Behaviour | What the product promises, in product terms |
| How to reach it | The command, screen or condition that makes it happen. A part whose behaviours are all reached the same way says so once at its top |
| Shows it working | What you can observe when it holds |
| Shows it broken | The test, log line or stored value that changes when it fails. "None today" when nothing would |
| Rests on | The code, record or decision the row was drawn from |

A part ends with the points **open for the owner**: places where code and a record or decision say different things. The map states neither side as the product's meaning. A target an architecture record already calls unbuilt is marked **Not built** and is not a disagreement.

## From a symptom to a stage

Start here when a measurement or a person reports that something got worse.

| Symptom | Look at | Why there |
| --- | --- | --- |
| A review stops raising a defect or risk it raised before, and its done-when rows read as met | [What Frame hands to Lane review](review-pipeline.md#what-frame-hands-to-lane-review) | Lane review judges scope fit against Frame's rows. A requirement missing from the rows is one Lane review is never asked about |
| A review says a change was not requested when a commit message asks for it | [What Frame hands to Lane review](review-pipeline.md#what-frame-hands-to-lane-review) | Frame is shown each commit's subject and not its body |
| A review says it could not check something the code settles | [Assess and Lane review](review-pipeline.md#assess-and-lane-review) | That note is Lane review's unsure answer. Its lookups end after two turns |
| More units carry "a person decides" with no defect shown | [Verify and Decide](review-pipeline.md#verify-and-decide) | Verify dropped the claim a request for changes rested on |
| A false defect reaches the desk | [Verify and Decide](review-pipeline.md#verify-and-decide) | Verify kept a claim, or left it unconfirmed and it was shown as a question |
| A unit changes lane though its code did not change | [Verify and Decide](review-pipeline.md#verify-and-decide) | The lane comes from Assess's two levels and the lane rule |
| Reviews end timed out, or a batch is missing from the desk | [The run's clock](review-pipeline.md#the-runs-clock) and [Publish](review-pipeline.md#publish) | A cut-off publishes what settled and asks for a follow-on run |
| Two measurement rounds differ and nobody can say whether it matters | [Judging a measurement](review-pipeline.md#judging-a-measurement) | The written rule and main's spread from run to run |

## Behaviours nothing checks today

Each row is a behaviour whose "Shows it broken" field reads "None today". These are the places a regression can enter unseen.

| Behaviour | Part |
| --- | --- |
| Frame sees each commit's subject, not its body. Under test in the [pull request that makes Frame read commit bodies](https://github.com/NeuveAI/neuve/pull/203) | [Review pipeline](review-pipeline.md#what-frame-hands-to-lane-review) |
| A requirement Frame was shown reaches its done-when rows | [Review pipeline](review-pipeline.md#what-frame-hands-to-lane-review) |
| A first run that ends with no Map publishes with the disclosure that no section was judged | [Review pipeline](review-pipeline.md#precompute-map-and-plan) |
| Lane review never sees a complexity or validation level | [Review pipeline](review-pipeline.md#assess-and-lane-review) |
| Lane review's lookups end after its first two turns | [Review pipeline](review-pipeline.md#assess-and-lane-review) |
| A defect claim on another group's lines with no failure path is dropped without a trace | [Review pipeline](review-pipeline.md#verify-and-decide) |
| The run log never holds prompt text or credentials | [Review pipeline](review-pipeline.md#publish) |

Some tests that do exist run only where the built Graph engine is present and pass silently without it. A row that rests on one of them is checked in CI and not in a lane's worktree.

## Open for the owner

Each part lists its own. Together so far:

| Point | Part |
| --- | --- |
| What a provider quota refusal does to a reading | [Review pipeline](review-pipeline.md#open-for-the-owner) |
| The wording of the note on work no agent judged | [Review pipeline](review-pipeline.md#open-for-the-owner) |
| Whether risk floors apply | [Review pipeline](review-pipeline.md#open-for-the-owner) |
| Who writes the batch digest | [Review pipeline](review-pipeline.md#open-for-the-owner) |
| Whether an agent's request for changes can stay on an agentic or human-suggested unit | [Review pipeline](review-pipeline.md#open-for-the-owner) |
| What Frame's and Map's deadlines do | [Review pipeline](review-pipeline.md#open-for-the-owner) |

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
