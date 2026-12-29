# Review pipeline

A review reads a commit range and publishes batches of review units, each with a lane and, where an agent may decide, a disposition. The [pipeline record](../../decisions/0005-harness-pipeline.md) gives the design and the [batch and unit record](../../decisions/0007-batches-units-lanes-and-cycles.md) says what a batch, a unit and a lane are. This part states what each stage hands to the next, which behaviours a measurement can name, and what shows each one working or broken.

**Parts it touches:** Graph, in Precompute and wherever a stage reads prepared data. The stages' own code is the harness, which is none of the three parts; a review is started from the command or the web app, and those flows are [the `neuve` command](neuve-command.md) and the [review desk](review-desk.md).

Reach every behaviour here the same way: `neuve review <base>..<head>`, then `neuve review show <base>..<head>` for the receipt. A run's log is one file per run in the `run-logs` folder of the repository's Neuve store. The "run log" entries below name the `type` of a line in that file.

## Flow

```mermaid
flowchart TD
    REQ(["Review request"])
    P["Precompute"]
    F["Frame"]
    M["Map"]
    PL["Plan"]
    B["Briefing"]
    A["Assess"]
    L["Lane review"]
    V["Verify"]
    D["Decide"]
    PUB["Publish"]
    REC[("Records")]

    REQ -->|"range, frozen settings, run clock"| P
    P -->|"scope sections, done-when candidates,<br/>commit messages, changed areas"| F
    P -->|"range manifest: changed files and hunks"| M
    F -->|"goal and done-when rows"| M
    P -->|"range manifest"| PL
    M -->|"groups of files, one batch each"| PL
    PL -->|"reading groups of changed sections,<br/>riskiest first"| A
    PL -->|"the same reading groups"| L
    A -->|"impact entries and requirements"| L
    F -->|"goal and every done-when row"| L
    M -->|"the rows each file is judged on"| L
    L -->|"defect and met claims"| V
    A -->|"complexity, ease of validation, gaps"| D
    L -->|"verdict per section, comments"| D
    V -->|"each claim confirmed, refuted<br/>or unconfirmed"| D
    A -->|"what Assess observed"| B
    B -->|"unit texts and the batch digest"| D
    D -->|"settled batches: units, lanes,<br/>dispositions, shown comments"| PUB
    PUB -->|"packets, one more batch each time"| REC

    P -. "no range manifest" .-> PUB
    M -. "no Frame and no Map" .-> PUB
```

## Conditions and proof

- **Record the conditions.** At the [scope read](neuve-command.md#the-review-cycle-as-reads-see-it), Records keeps the checklist lines of the named plan, ticket or request digest word for word (`cycle.conditions-recorded@1`). Headings use the same visible text as plan quotes. Records retains the original headings. “Done when”, “Definition of done” and “Acceptance criteria” can occur anywhere. “Acceptance” on its own must begin the heading or follow punctuation and a space. Section headings containing “Out of scope”, “Not in scope”, “Non-goal” or “Non-goals” exclude all nested items, even above a checklist. In a document’s opening level-one title an exclusion label must begin the title or follow punctuation and a space. “Warn when a file is out of scope” can title a plan without excluding its contents. Matching ignores case. Each nested list keeps its own indentation. When its section ends, the enclosing list resumes. A cycle that opened without stated lines can take them from a later read (`later-read`). Where no stated list is in force, the first review records what Frame inferred (`first-review`). The next cycle offers those lines to Frame again and replaces them with its answer.
- **Keep the branch’s scope.** An open read cycle keeps its stated list. The next cycle inherits it until a read names another plan, ticket or digest, even after an amend, squash, rebase, reset, merge or reuse of the branch name. Unchanged lines keep their IDs. Rewording retires the old ID. Frame receives the complete stated list in force and its exclusions. It selects by position. Code takes the selected words in recorded order and assigns D1 to D5 for this review alone.
- **Match the record.** A proof record naming a condition (`requirement.scopeItem`) serves only that ID in force on the reviewed branch. Assess excludes records naming IDs outside a fixed list. While the list is provisional, Assess can see those candidates. Once Frame settles the list, assessments, Lane review and checkpoints exclude proof with an unknown ID, a retired ID or one from another branch, even if the words match. Both publishers list each unmatched record’s ID and reason even when Frame falls back with no conditions. When Frame first infers conditions on resume, only newly matched records leave that list. Earlier packets stay unchanged. Only a record without a condition ID can match by exact wording. The [delivery check](neuve-command.md#proof-and-vents) uses the same rule.
- **Check the file.** A review attaches a condition to each published unit where it found the condition met or not met (`unit.conditions-attached@1`). Each attachment is written once. A changed unit gets its own. Later reviews show that Frame row on the file while the condition remains in force, whatever Map links. The packet saves the files attached to the condition before this review. For both Guided and the checkpoint, proof naming the condition must be current for the file being judged and every file on that saved list. When the condition is attached only elsewhere and this file reads no evidence, it shows no proof state.
- **Keep the judgments separate.** The run log’s `conditions.judged` lists each unit’s judgment and an overall result. Any required unit reading not met makes the condition not met. At least one unit must be required and all required units must read met for the condition to be met. Otherwise the result is no evidence. For a partial result the digest says “met on n of m units”. The overall proof state is the weakest across attached units, or across every unit showing the condition if none is attached.
- **Keep the readings independent.** Lane review receives the goal and rows from Frame. Assess receives neither. Only a defect Verify confirms can support a request for changes. A person decides work the agent could not settle.

## Stages

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Precompute | The range, the review cycle, the frozen settings | The range manifest (changed files, hunks, owned ranges, files marked generated or vendored) and the scope snapshot (tickets, plans, documents, commit messages) | The manifest to Map and Plan; scope to Frame | A scope fetch that fails becomes a gap, never a stop. At the cut-off it is skipped and the run falls back to the plain range diff. With no manifest at all the run goes straight to Publish |
| Frame | The stated list and exclusions, or candidate checklist items where no list is in force. Scope sections that fit the allowance, commit messages and changed areas | The requested goal, up to five done-when rows, their sources and any gaps | The goal and rows to Map and every Lane review | One turn and one resend, three model calls at worst. Code can repair citations. If selection fails, the stated conditions remain unchecked and a gap says why. Without a recorded list the fallback uses changed areas and up to five checklist items, or one row per area if none are available |
| Map | Frame's output and one entry per changed file, rolled up by folder past 1,000 entries or 30,000 tokens, with lockfiles and generated or vendored files left out | At most six groups of files, each linked to the done-when rows it serves; the excluded files; the rows no group links | Groups to Plan as batches; per-file rows to Lane review | One turn and one resend, three model calls at worst. An answer that leaves a done-when row linked by no group is sent back once with that advice. Files the answer misses are placed by code. No usable answer groups files by folder. Excluded files form one batch that no model reads |
| Plan | The manifest and Map's groups. It waits for both Frame and Map | Changed sections cut at each file's own structure, packed into reading groups inside each batch | One Assess and one Lane review task per group, riskiest group first | No Frame or no Map means no readings. The plan has its own time limit, 270 seconds from when Frame and Map have ended, or 75 seconds before the cut-off if that is earlier, and past it makes no readings. Every reading waits for the head commit's relations before it is built, at most 180 seconds from the review's start. A section too large for one group is read alone. A larger one still is not read and goes to a person |
| Assess | The reading of its group alone: changed rows, caller and test rows, proof records, search excerpts when the run has hybrid search | Per section: complexity, ease of validation, requirements, impact entries, gaps | Levels and gaps to Decide; impact entries and requirements to Lane review | Two turns, no lookups, one resend of a refused answer, four model calls at worst |
| Lane review | The goal and all rows, each file’s linked and previously attached rows, the reading, what Assess observed on its sections and any hybrid search excerpts | Per section a verdict (approve, request changes, unsure), what it checked, comments on lines the section owns, and claims about changed lines elsewhere | Defect and met claims to Verify, verdicts and comments to Decide | It starts when its group's Assess ends. Four turns, six model calls at worst, lookups in the first two. Code checks the answer, resends a refused one once, then repairs it. A section in breach becomes unsure. Unanswered sections are read once more |
| Verify | One defect with its cited condition, section, caller rows, pinned source, remaining stated conditions, exclusions and search excerpts, or one met claim with its file, row, condition, cited observations and applicable exclusions | A decision with a reason for a defect, or one classified excerpt per cited record for a met claim | Confirmed, refuted or unconfirmed to Decide | One turn, no lookups, two resends of a refused answer, four model calls at worst. Identical claims share one check. A defect check that never started before the cut-off waits for a follow-on run |
| Briefing | Each reading group receives Frame, Map, Assess observations, code facts and section text. Briefing and digest describe the source and what the listed tests assert. Neither receives proof records or run results, so neither infers whether tests ran or proof exists or suffices | The texts a reviewer reads at each review delivery stop, each unit's lead, and the group's part of the batch digest | The texts to Decide and Publish | Two tasks per reading group: its briefing, and a digest task that writes the digests of batches the group shares with other groups and owns. That task makes one child task per such batch and ends at once when the group owns none. Each part of a briefing, the group's sections in one batch and at most eight, is a call of two turns and one resend. A batch spread over several parts gets one more call for its digest. No call starts in the last 60 seconds before the cut-off. A failed call falls back to code's text, marked as a gap |
| Decide | Assess and Lane review outcomes per section, claim results, proof records, excluded files | Per section a lane and a verdict; units formed from a file's sections that share a lane; which comments are shown | Settled batches to Publish | Code only. A section no agent could decide is human-required with its cause |
| Publish | Settled batches, in batch order | Packets in Records, each holding the earlier batches plus one more; gaps; the receipt | The batch overview and review desk read Records | A batch waiting on a check of a claim from another group lets ready batches publish first. A published batch is frozen |

## The run's clock

| Point | When | What happens | Shows in |
| --- | --- | --- | --- |
| Start | First attempt | The clock is stored once and survives retries | Run log `run.started` |
| Frame and Map deadlines | 90 and 120 seconds after each step is created | Checked only when a turn ends, never during a call. Past it the step asks for its final answer. With one turn each, the deadline changes only how the stage reads as ended | Stage record ended by `timeout` |
| Cut-off | 9 minutes 10 seconds into a default 10-minute run | No new model work starts. Five seconds later the run's tasks are stopped | Run log `cutoff` |
| Ending | After the cut-off | Settled batches publish, the rest wait, and one follow-on run is asked for | Receipt `timed-out`; run log `publish.follow-on` |
| Follow-on cap | After eight follow-on runs | Sections still not reached, and those waiting on a claim check that never ran, are settled as human-required | Gap `undecided-not-reached` |
| Owner stop | Any time | Nothing more is published from that attempt | Review ends `aborted` |

Tests for the clock are in [`review-deadline.test.ts`], [`run-clock.test.ts`], [`cutoff-stop.test.ts`] and [`pi-review-publish-phase.test.ts`]. The constants are `RUN_LIFETIME` in [`budget.ts`], the margins in [`run-schedule.ts`] and `FOLLOW_ON_CAP` in [`batch-waiter-task.ts`].

## A review across its runs

A review request freezes the pipeline version in its run key. Before opening or resuming a review, [the worker](../../../packages/harness/src/handler.ts) checks that version. A different version stops the job and asks for a fresh request on the current build. [The handler test](../../../packages/harness/tests/contract-handler-readiness.test.ts) checks that the worker stops before loading the runtime. Already published packets stay readable.

This chart was made by a model checker from [the review model](models/review-run/ReviewRun.tla), not drawn by hand. Each step in the model is one ending in `publishEnding` or the Publish phase of [`review-task.ts`], or the follow-on ask in [`batch-waiter-task.ts`].

```mermaid
stateDiagram-v2
  s0: The first run is going
  s1: Stopped by the owner
  s2: Cut off, a follow-on run asked for
  s3: Ended, batches a quota refusal stopped stay pending
  s4: A follow-on run is going
  s5: Ended, batches not reached wait for the next request
  s6: Completed
  s7: Ended at the last run allowed, every batch published
  [*] --> s0
  s0 --> s1: the owner stops the review
  s0 --> s2: the cut-off, batches not reached
  s0 --> s3: the cut-off of the last run allowed, batches not reached go to a person or the cut-off, only refused batches left
  s2 --> s1: the owner stops the review
  s2 --> s4: the follow-on run starts
  s2 --> s5: the ask for a follow-on is refused or fails
  s4 --> s1: the owner stops the review
  s4 --> s2: the cut-off, batches not reached or the cut-off, before the follow-on made any batch
  s4 --> s5: the follow-on ends early with no batches to publish
  s0 --> s6: the cut-off, nothing left unread or every batch published
  s4 --> s3: the cut-off of the last run allowed, batches not reached go to a person or the cut-off, only refused batches left
  s4 --> s7: the cut-off of the last run allowed, batches not reached go to a person
  s4 --> s6: the cut-off, nothing left unread or every batch published
```

The checker walks every order of those steps and holds each one to these rules from the [pipeline record](../../decisions/0005-harness-pipeline.md):

| Rule | Holds |
| --- | --- |
| A review asks for no more follow-on runs than its cap | Yes |
| A batch the run did not reach waits for a follow-on run, or the newest packet says it waits for the next review request | Yes |
| A published batch never changes | Yes |
| An owner's stop publishes nothing more | Yes |
| A batch a provider quota refusal stopped is never in a completed review | Only by how the model is built: its quota refusal follows the record, and the code's path is [open for the owner](#open-for-the-owner) |

Each rule was first shown to fail on a model broken on purpose. The model has two batches, two follow-on runs allowed where the product allows eight, and one review request. It leaves out a run attempt that fails and is retried, a second review request, everything inside a stage, and a follow-on with no batches that cannot read what the earlier runs published, which then writes no packet.

To make the chart again after the ending or the follow-on ask changes, run the `statechart` skill of pstack on the model with [its settings](models/review-run/ReviewRun.cfg) and [its view](models/review-run/view.mjs). A rule that breaks is a finding for the owner. Never loosen the rule to make it hold.

## What Frame hands to Lane review

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| Lane review is told the goal and every done-when row Frame wrote, and nothing else about what was asked | The Lane review task opens with "The goal of the change" and "Its done-when conditions" | [`readings-steps.test.ts`]: "the Assess key holds only what was read; the Lane review key also holds the goal" | `laneReviewTask` in [`prompts.ts`]; `readingStep` in [`reading-task.ts`] |
| Each file is judged on the Frame rows its Map group links and those previously attached to that file. A file no row covers says so | The reading lists “done-when rows it may be judged on” per file. Run log `map.groups` counts rows no group links as `unlinked` | [`readings-scope-and-tests.test.ts`] and [`pi-review-conditions.test.ts`] | `rowsOf` in [`reading-task.ts`] and `composeMap` in [`review-map.ts`] |
| Frame receives requirements in commit subjects and bodies | Run log `frame.inputs` counts commits shown against the range | [`frame.test.ts`] covers a requirement found only in the body | `frameTask` in [`frame.ts`] |
| A selected condition keeps its wording and identity, even when it was seventh in the plan | Compare the ordered words in `frame.result` with the condition IDs, handles and skip reasons in `conditions.judged` | [`pi-review-conditions.test.ts`] follows the seventh condition through Map, Lane review, Verify and publication. It also checks separate gaps for exclusions and failed selection | `frameStep` in [`front-steps.ts`] and `conditionIdsOf` in [`conditions.ts`] |
| A stated condition outside Frame’s five selected rows stays in the packet with any matching records | Compare the rows in the run log’s `frame.result` with the full list in `neuve review show`. A skipped condition keeps its reason | [`pi-review-conditions.test.ts`] checks a sixth condition with two matching records | [Frame’s recorded rows](../../../packages/harness/src/pi/stages/front-steps.ts) and [the packet’s conditions](../../../packages/harness/src/conditions.ts) |
| Frame writes at most five rows, with distinct text. A row may cite nothing; a citation it gives names scope Frame was shown | Same line | [`frame.test.ts`]: "repair removes unknown citations, duplicates and an unsupported stratum" | `frameProblems` and `repairFrame` in [`frame.ts`] |
| A section whose change neither the goal nor a row asks for is answered unsure and listed as not asked | Run log `reading.call` counts `notAsked` | [`readings-scope-and-tests.test.ts`], the same test | `NOT_ASKED` in [`prompts.ts`] |

Frame follows the requested goal, the part of the plan assigned to this change and its exclusions. Each condition and exclusion keeps the headings above and below the checklist that qualify it. The scope listing and carried list show the plan’s relative path or just its file name for an absolute path. Frame need not repeat a single path already in its scope listing. Map and Lane review see the assignment beside each selected row. When a stated row could apply to several files, Map also sees the added and removed lines from Git, masked and grouped by file. It sees them only if every file in the list fits in the space for its path and symbols and the complete list fits the token limit. Otherwise it keeps the original list. A folder roll-up never includes changed lines. Verify checks the assigned subject on both source objections and proposed met claims. A change of subject requires a fresh check even if the words and proof records are unchanged.

A plan or request digest can identify the subject in its file name, before, inside or after a checklist, or in a separate file the person supplied. Verify keeps the file name with the assignment when no stated condition or exclusion already names it. Verify reads the complete set of files pinned with the conditions, including any without checklist items. A file discovered through a link stays outside that set. A missing or unreadable part leaves a proposed met claim unconfirmed. Frame uses the same masked text when the list carries into a later cycle. It gives that text priority within the scope allowance and cites only sources listed in the current snapshot. Both steps keep mixed sections intact so each item stays beside the words that qualify it. When a section repeats the complete ordered list, a reference keeps the list’s place in the surrounding text. A file with only those lists adds no further context. When Records keeps repeated wording once, Frame, Map, Lane review and Verify name all distinct sources together on one row. The original headings stay with the condition even when a later assignment changes only the surrounding text. When space is tight, Verify gives the cited row’s label priority over the other request clauses for a source objection. When checking a proposed met claim, Verify sees the assigned line and the remaining stated conditions with their headings and selection status. When the list has other conditions, Verify keeps the checked row’s ID in its original place and labels the other selected rows `Scope`. They and any lines beyond the limit can identify the subject of the check. Each check judges one condition against its own cited observations. A labelled line may also appear in its original mixed section. Only the recorded conditions count as requested outcomes. Exclusions limit the scope. A source objection keeps its cited evidence first, then whole request clauses with a warning when some are missing.

The branch keeps a stated list’s IDs and original source links when a later cycle names an assignment without a new list. Frame and Verify follow the latest named assignment and its exclusions, including on a later review with no new selection. An earlier review’s inferred conditions are candidates for Frame. In that case only the current cycle supplies the written assignment and exclusions. An unreadable selection leaves a proposed met claim unconfirmed.

Frame keeps all applicable lines that fit. When more than five apply, explicit priorities, central outcomes and consequential exceptions take precedence regardless of position, implementation or available proof. An unchecked line can still be mandatory. A skipped condition is never evidence that the change meets it.

With a stated list, Frame lists context-only sources without their bodies. A repository document found only through the agent guide or a path in a commit is context for this step. Frame cannot cite that listing. A document named by the request or identified by a recorded condition or exclusion keeps its place as a source. The commit messages keep their own allowance. A scope section that repeats a complete list in the same order refers to that list. Sections with additional instructions keep their text. Frame matches a checklist line by its file, heading and exact words. Its citation points to the section containing the line, which can have a different title. When an older record has only the checklist heading, a unique match under that heading in the original snapshot can still supply the link. A later copy cannot add missing headings. If the assignment no longer matches, the line keeps its identity without that link. The scope snapshot and what a query can read stay unchanged.

**Trap.** The five rows limit what Lane review reads. Proof listed for a skipped condition remains available while kept, but the review has made no judgment on that condition.

To tell this from a defect that Lane review raised and Verify dropped, read the run log: every claim Verify checked has a `stage` line there whose agent starts with `verify.claim`, and `reading.section` counts refuted comments. With neither, the defect was never raised, and the loss is here.

## Precompute, Map and Plan

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| A scope source that cannot be fetched is a gap, not a failed review | Run log `precompute.scope`; a `gap` of kind `scope` | [`scope-integration.test.ts`] covers one missing source inside a fetched snapshot. **None today** for a whole fetch that fails | `precomputeWithScope` in [`pipeline.ts`] |
| Lockfiles and files marked generated or vendored are left out of Map and read by no model. They form one human-suggested batch | Run log `map.manifest` counts `excluded` | [`linguist-exclusion.test.ts`]: "mapExclusion: a lockfile name first, then the repository's declaration…" | `mapExclusion` in [`review-map.ts`]; `fillGroups` in [`link.ts`] |
| Map places every remaining file exactly once, in at most six groups | Run log `map.groups` with no missing or duplicate files | [`review-map.test.ts`]: "repair places every remaining entry once and marks code placements" | `mapProblems` and `repairMap` in [`review-map.ts`] |
| A reading group closes at 16 files, 48,000 characters or 40 sections, inside one batch. A section larger than the character bound is read alone, whole, in a group of its own. A file and its test land together when they fit | Run log `readings.plan` gives sections, groups and unread counts | [`reading-groups.test.ts`]: "each bound alone closes a group: files, characters, items" | `ReadingBoundsSchema` in [`reading-groups.ts`]; `planReadings` in [`plan.ts`] |
| A section over 160,000 characters is not read and goes to a person as too large | `readings.plan` counts it under `too-large` | [`readings-plan.test.ts`]: "every owned row is in exactly one section, each read section in exactly one group, and each unread one has its cause" | `READING_TOO_LARGE` in [`plan.ts`] |
| Groups run riskiest first. Risk here is code facts only: source before tests before documents, a public name, more rows removed than added, size | Run log `reading.call` carries each group's `rank` | [`pi-readings-priority.test.ts`] | `rankOf` in [`plan.ts`]; `byRank` in [`collect.ts`] |
| With no Frame or no Map there are no readings, and the review says no section was judged | Run log `readings.prepare` with status `failed` | [`pi-review-readings-hook.test.ts`]: "when Frame falls back, no reading starts and the review publishes its fallback". The real front task returns both Frame and Map or neither, so the same test covers the case with no Map | `readingsPlanTask` in [`readings-plan-task.ts`] |

## Assess and Lane review

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| Assess sees neither the goal, the rows nor the lane | Its task is the reading alone | [`readings-reading.test.ts`]: "an Assess reading holds no goal, done-when row or decision word…" | `assessTask` in [`prompts.ts`] |
| Lane review starts after its group's Assess and is shown what Assess observed on its sections: impact entries and requirements | The reading holds "assessed impact" and "assessed must hold" lines | [`pi-readings-task.test.ts`]: "a Lane review given its group's Assess task reads after it ends and is shown what it observed" | `assessSteps` in [`reading-task.ts`]; `assessedLines` in [`reading.ts`] |
| Lane review never sees a complexity or validation level | No such line in the reading | **None today.** No test checks the "assessed" lines carry no level | `assessedLines` in [`reading.ts`] |
| For each changed symbol the reading shows at most one caller row and one test row. A test row is context and proves nothing | Run log `reading.call` gives `evidenceRows` | [`readings-evidence.test.ts`]: "the reading holds exactly the capped rows, from the head commit…" | [`evidence.ts`] |
| With hybrid search, the reading shows at most two search excerpts per section | Run log `search.rows` per group | [`hybrid-search.test.ts`] | [`found.ts`] |
| Lane review may look up code in its first two turns, within 200,000 characters | Run log `tool.call` lines of the `lane-review.<group>` agent give each lookup's `resultBytes`, and `BudgetSpent` once the budget ran out. No line gives the total | **None today** for the two-turn limit. The character budget is covered by [`read-many.test.ts`] | `laneReviewStep` in [`steps.ts`] |
| Code checks every answer. A request for changes needs a defect comment on lines its section owns. An approval cannot sit beside a defect, a row marked not met, or its own unsure note | Run log `reading.call` gives `problems`; a `gap` of kind `output-repaired` | [`readings-answers.test.ts`]: "Lane review: a request with no defect, an approval beside one or beside a not-met row, become unsure" | `laneReviewIssues` and `laneReviewRepair` in [`answers.ts`] |
| When an Assess class spans files, a requirement tied to lines counts for the sections that own them. Guided checks an unanchored requirement on every file it covers. Records places its one checkpoint on the first unit that holds it, by path then first new-side line | A file cannot borrow the owner’s confirmation. If both files need telemetry, missing telemetry leaves both Thin. If only the greeting’s lines require it, the farewell can read Proven | [Checkpoint placement](../../../packages/records-core/tests/checkpoints-per-unit.test.ts) and [`pi-review-conditions.test.ts`] | [`Checkpoints.requirementPlacement`](../../../packages/records-core/src/checkpoints.ts) and `assessedOf` in [`reading-task.ts`] |
| If the requirement’s original words match a condition exactly, only records serving it count. The 90-character display limit leaves the match unchanged, even if another condition ends in a literal “…”. A differently worded requirement can cite proof for several stated conditions. Its single checkpoint applies the proof rule separately to each condition, including [exact wording matches without a condition ID](#conditions-and-proof). Each row keeps its own proof and judgment. Lane review receives none of Assess’s judgments about applicable kinds or testability | A log for one condition and a test run for another leave the checkpoint Thin. When both kinds are required, each condition needs its own current, agreeing pair for Proven. One can be met while the other remains unverified | [Proof states](../../../packages/harness/tests/proof-state.test.ts), [shortened requirements](../../../packages/harness/tests/readings-steps.test.ts) and [`pi-review-conditions.test.ts`] | `assessOutcomes` in [`steps.ts`], `rowsOf` in [`reading-task.ts`], `rowChecks` in [`proof-state.ts`] and [the Records proof rule](../../../packages/records-core/src/checkpoints.ts) |
| Check each matching requirement separately. A stale record it relies on makes its proof Out of date. The row takes the weakest result. Where no requirement applies, check the records serving the row, using current ones when available and requiring a test run | Two requirements with one current kind each stay Thin. `greet("Ada")` and `greet("ADA")` keep separate requirements. With a complete listing, a requirement naming no records reads Missing even when the condition lists candidates | [Independent requirements](../../../packages/harness/tests/proof-state.test.ts) and [`pi-review-conditions.test.ts`] | `rowProofState` in [`proof-state.ts`] and `laneReviewExpand` in [`answers.ts`] |
| Guided and the checkpoint use one proof rule for the same requirement on the same file. Records checks for missing or out-of-date proof, then disagreement. Proven requires at least two agreeing kinds and all applicable kinds. A current test run is required unless Assess explains why the behaviour cannot be tested. Assess trims whitespace before shortening the explanation. A blank reason never waives the test. The rest read Thin | Current, agreeing logs and telemetry still read Thin for testable behaviour without a test run. If an earlier assessment reports disagreement among a test run, a log and a record for another condition, removing the third leaves the pair’s agreement unverified | [Proof states](../../../packages/harness/tests/proof-state.test.ts), [agreement](../../../packages/records-core/tests/checkpoints.test.ts), [`pi-review-conditions.test.ts`] and [checkpoints by unit](../../../packages/records-core/tests/checkpoints-per-unit.test.ts) | [`Checkpoints.proofState` and its explanation](../../../packages/records-core/src/checkpoints.ts) and `agreementFor` in [`proof-state.ts`] |
| Lane review can propose met with current citations sufficient for every applicable check on the file. Verify receives all cited records serving the row. Agreement remains unknown until Verify checks the observations | A current pair without a confirmed result remains Thin. A lone test cannot establish disagreement | [`readings-answers.test.ts`], [`pi-review-conditions.test.ts`] and [`readings-settled.test.ts`] | [`proof-state.ts`] and [`answers.ts`] |
| A section left unanswered is read once more, alone, then left not judged | Run log `reading.call` with part `reread` | [`pi-readings-task.test.ts`]: "a reading answered whole needs no re-read…" | The `reread` phase of `readingTask` in [`reading-task.ts`] |
| A claim about changed lines outside the reviewer's own sections is checked and lands on the unit that owns those lines | A comment on the owning unit citing the answer that raised it | [`pi-review-shape.test.ts`]: "a claim on another reading group reaches the same batch" | `claimsOf` in [`reading-task.ts`] |

**Traps.**

- Assess and Lane review see an index of proof records. It names each requirement and shows which files are unchanged. Neither reader sees the recorder’s claim or the observation. Assess names one independently checkable behaviour per requirement. It takes the expected outcome from a listed requirement, a contract or a test. When the implementation is the only evidence, Assess names what to check and leaves the expected outcome open. Lane review describes the code and tests in its reading and puts proof IDs in its citations. It leaves the verification status to the later check. A defect needs the lines that establish the failure, including in another file. Code alone leaves a run-time claim at no evidence.
- A "could not check" note is Lane review's unsure answer. It can be false: the code may settle the question and the reviewer did not look, or ran out of lookups.
- A test that calls the changed code is shown as context. It lifts no gap and lowers no lane.

## Verify and Decide

```mermaid
stateDiagram-v2
    [*] --> Raised: Lane review raises a defect
    Raised --> Confirmed: Verify keeps it
    Raised --> Refuted: Verify drops it
    Raised --> Unconfirmed: Verify gave no answer
    Raised --> NotReached: the cut-off came first
    NotReached --> Raised: a follow-on run
    Confirmed --> [*]: a request for changes rests on it
    Refuted --> [*]: never shown
    Unconfirmed --> [*]: shown as a question, a person decides
    NotReached --> [*]: after eight follow-on runs, a person decides
```

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| Each distinct defect or met claim is checked once, in a fresh context with no lookups | One `stage` line per claim in the run log, its agent starting with `verify.claim` | [`pi-readings-task.test.ts`]: "identical defect claims make one check…" and [`readings-evidence.test.ts`] covers met claim keys and excerpt bounds | `claimKey`, `metClaim` and `claimVerifyStep` in [`claims.ts`] |
| Verify drops a defect claim its evidence does not support. Missing or cut evidence cannot establish a defect | The stored check says drop | [`pi-review-shape.test.ts`] covers evidence missing at the cited revision | `verifySystem` in [`verify.ts`] |
| A defect check considers the recorded request even across groups or without a cited row. After the cited condition and source, whole clauses with their section headings take space before search excerpts. Verify sees Frame's assignment, distinguishing a condition past the limit, one outside this part and an unresolved selection from an explicit exclusion. Omissions are marked. Requested behaviour alone cannot justify an objection. Independent defects still count | The stored check and published comments agree. Changing a visible clause, section or assignment changes the check's key | [`pi-review-conditions.test.ts`] swaps section headings between the same two lines. [`pi-readings-task.test.ts`] follows the Frame key when a reading starts early. [`hybrid-search.test.ts`] checks the input limit | `readingStep` in [`reading-task.ts`] and `claimVerifyStep` in [`claims.ts`] |
| A request for changes stands only on confirmed defects. Its note counts confirmed defect reports. Several reports can describe the same defect | Run log `reading.section` gives the verdict and what it rests on | [`readings-settled.test.ts`] covers three reports on one line. [`readings-decide.test.ts`] covers "every row of the outcome table gives its lane, undecided cause and disposition" | `requestMessage` in [`settled.ts`] and `decideSection` in [`decide.ts`] |
| When Lane review asked for changes and no defect was confirmed, a person decides. The unit carries the note "The Lane review asked for changes here, but no defect it raised was confirmed, so a person decides it." | Gap `undecided-disagreed` in Records | Same test | `undecidedOf` in [`decide.ts`]; `UNDECIDED_NOTES` in [`settled.ts`] |
| An unconfirmed defect is shown as a question. A refuted one is never shown | Run log `reading.section` counts shown and refuted comments | [`readings-settled.test.ts`]: "a defect claim Verify neither confirmed nor refuted is handed over as a question with its claim's ID…" | [`settled.ts`] |
| Verify checks each proposed met claim against the condition and the bounded, masked observations for that file. Each observation shows its kind and any distinct requirement. Verify answers in order. Code binds each position to its proof ID for reuse, inspection and publication. Within 24,000 characters, Verify reserves room for a quote and a cut marker per record, fits complete records shortest first and shows them in the offered order. A cut condition leaves every observation unchecked. An unavailable plan or request digest, an incomplete recorded list and a request that does not fit alongside the observations each leave the claim unconfirmed without a model call. The condition shows which of these prevented the check. Verify reports a short excerpt for each artefact in order and classifies it against the condition. Code checks the excerpts. A named set needs an outcome for each record. Only observed kinds count toward agreement. An observed contradiction requires both support and refutation. The Lane reading and recorder’s claim stay in Records, outside the question. Verify receives no screenshot or video contents. Defects and met claims use separate agent kinds so each keeps its own submission schema throughout the same review | Each result must occur in the corresponding complete artefact. A named test’s printed pass or fail is an outcome. A setup or an expectation alone leaves its result empty. Inspection distinguishes complete and truncated text from unsupported, pruned, missing or unreadable contents. A test and an unsupported video leave proof Thin. An agreeing log can complete the proof when the video is optional. Only the test and log are credited | [`readings-evidence.test.ts`] and [`pi-review-conditions.test.ts`] | `metEvidence` and `metClaimTask` in [`claims.ts`] |
| Before choosing lanes, Records places one checkpoint per independently assessed batch for a requirement without line anchors. On the same file, all sections sharing the requirement must account for each other’s disputes, unverified agreement and unavailable observations, regardless of section order. Each file needs its own confirmation. An observed dispute on any copy reaches every owner. Each section keeps the records behind its own dispute. If any reading requires a test, each file needs a current test run | Each section keeps its own assessment and proof citations for its explanation and any approval. The owner’s lane and Guided outcome reflect the combined checkpoint. A file without that checkpoint keeps its own observations. A static check and a log give both files shallow coverage if either reading requires a test. Neither qualifies for [static automation](../../decisions/0007-batches-units-lanes-and-cycles.md#ownership-and-identity), even when a separate anchored assertion passes. Stored judgements keep a Boolean for older readers. A local unknown writes false with `agreementUnverified` and `unverifiedHere`. The unverified marker alone withholds agreement across files after filtering a larger disputed set | [`pi-review-conditions.test.ts`], [`readings-settled.test.ts`] and [checkpoint placement](../../../packages/records-core/tests/checkpoints-per-unit.test.ts) | `decideSections` and `settledBatches` in [`settled.ts`] use [`Checkpoints.requirementPlacement`](../../../packages/records-core/src/checkpoints.ts) |
| An assessed requirement needs agreement on the same condition, file and complete set of observations. Without a matching requirement, positive credit requires that Verify was offered every current candidate for this file and condition. The check uses only the IDs Lane review cited. A pruned, truncated or unsupported attachment stays linked but contributes no kind to the agreement. Two contradictory outcomes can refute the condition even when another record has no result or a narrower checkpoint stays Thin. Only the records with observed outcomes appear in the refutation. A checked condition cannot settle a differently worded assessment just because it names the same records. When that shared assessment already has agreement, a separate local assertion can cite its own observations if it meets the same or stronger requirements for kinds and tests. The condition can have its own check when a compound assessment also names records for another condition. After placement, Guided checks the records with observed results against the final requirements on that file. Only a confirmed claim with sufficient proof keeps met | A named test and an input-only log leave a claim unconfirmed. A third record remains linked and its currency still matters, even when it has no observed outcome | [`readings-settled.test.ts`] and [`pi-review-conditions.test.ts`] | [`collect.ts`] supplies Verify’s answers, inspections and proof records. `guidedOf` in [`settled.ts`] calls `sufficient` in [`proof-state.ts`] |
| A not-met answer stands only if at least one defect tied to that row on that file in the same Lane review step survives Verify. An unconfirmed defect counts. Otherwise the row reads no evidence and keeps its reading. Limits: a defect withheld as too long becomes an unsure note with no row, and a defect off its section's owned lines becomes a question, so in either case the row can read no evidence | `neuve review show --json` shows the row's status and reading on each unit of the file | [`readings-settled.test.ts`] covers "a not-met row with no tied comment reads no evidence and keeps its reading" and "a not-met row with only refuted defects reads no evidence across the file and in the digest" | `rowsWithDefectsOf` and `guidedOf` in [`settled.ts`] |
| Each unit has at most one `review-gap` per condition. With a complete listing, a missing record takes precedence unless the unit reads no evidence for a condition attached only elsewhere. A rejected met claim adds a gap only when the row settles at no evidence. Refutation takes precedence over an unconfirmed check. The unconfirmed gap explains when the original request digest was unavailable, when its scope could not fit alongside the observations or when only some linked records have inspection results. A surviving defect already explains a not-met judgment | Records writes `gap.disclosed@1` for the unit. The desk distinguishes missing records, refuted claims and claims the check could not confirm. The detail omits codes and fits 2,000 characters. The key `review-gap:<unit tag>:<condition id>` uses the first 16 hex digits of the SHA-256 of the unit’s section keys joined by newlines as its tag. Without a condition ID, the full Guided row text supplies the hash for the ID in the same way | [`readings-settled.test.ts`] checks the keys, words, attachments and published unit | `guidedOf` and `settledBatches` in [`settled.ts`] supply the gaps to [`publish-sections.ts`] |
| For a low-complexity section that is easy to validate, the lane is static automation if at least one validation requirement applies and all applicable requirements are Proven. Otherwise it is agentic. Low and hard is human-suggested. High and easy is agentic unless the reading asks for a person. High and hard is human-required. A gap sends work to human-suggested. A section stays human-required if the full assessment cites evidence for both high complexity and hard validation | Run log `reading.section` gives the lane and how it was reached. In one Assess class, a section can qualify for static automation while another with Thin proof or no applicable requirement stays agentic | [`lane-rule.test.ts`] covers “each cell of the matrix gives its lane, and a move raises its axis to the top” and [`pi-review-conditions.test.ts`] covers shared Assess classes | `MATRIX` and `laneOf` in [`lane-rule.ts`] |
| Every section of a source file carries a gap for its callers, so it never goes below human-suggested. Only tests, documents and generated files can reach static automation | Run log `reading.section` lists the gap | [`readings-decide.test.ts`]: "recordedLane over a stored entry gives the entry's lane"; "the relations gap names what the read found…"; [`lane-rule.test.ts`]: "a move's cites count as cited evidence, so its gap cannot lower a cited high and hard section" | `codeGaps` in [`decide.ts`]; `laneOf` in [`lane-rule.ts`] |
| A section that adds a public name, flag, environment variable or option is at least human-suggested | Run log `reading.section` records `surfaced` | [`lane-rule.test.ts`]: "the live public-surface raise only lifts an agent's or automation's unit, and only to human-suggested" | `withPublicSurface` in [`lane-rule.ts`] |
| A confirmed claim that another group's reviewer raised on a section overrides that section's own approval | The section reads request for changes and human-required | **None today** found by name | [`settled.ts`]; `decideSection` in [`decide.ts`] |
| A confirmed request for changes is human-required at any complexity | The lane note says a confirmed defect raises both axes | [`lane-rule.test.ts`]: "a confirmed request for changes with low complexity is human-required…" | `confirmedMoveOf` in [`lane-rule.ts`] |
| A unit is a file's sections that share a lane in one batch. A unit with any undecided section has no verdict | Run log `reading.unit` | [`readings-units.test.ts`]: "a file's decided and undecided sections in one lane are one unit with no verdict; a file across two lanes is two units" | `composeUnits` in [`units.ts`] |
| An agent never approves human-required work. On that lane only its request for changes is recorded, and its review is a suggestion | Gap `approval-withheld` if an approval arrives | [`publish-sections-read.test.ts`]: "an agent approval on a human-required unit is withheld, and Records refuses one" | `applyLane` in [`disposition.ts`]; [`publish-sections.ts`] |
| The desk shows every comment a request rests on, then three more | Run log `reading.unit` counts `shown` and `belowCut` | [`readings-units.test.ts`]: "a confirmed defect a request rests on is shown even behind three impact comments" | `rankComments` in [`units.ts`] |
| Work no agent could judge is human-required with a note that says why: no reading completed, not reached, unsure, unconfirmed, too large, no text | Gap `undecided-` followed by the cause | [`readings-decide.test.ts`], the outcome table test | `UNDECIDED_NOTES` in [`settled.ts`] |
| A claim on lines no section owns, or on another group's lines and never published, is kept in the run log with its anchor | Run log `review.claim-unpublished` with a reason | [`pi-review-shape.test.ts`]: "a claim on an unchanged line is kept in the run log" | `claimsOf` in [`reading-task.ts`]; `retainUnpublishedClaims` in [`batch-waiter-task.ts`] |
| A defect claim on another group's lines is dropped when it gives no failure path, or when those lines' file is in no Map group | Nothing | **None today.** No log line and no test | `claimsOf` in [`reading-task.ts`] |

**Trap.** "A person decides" notes and false defects move together. A reviewer that raises more defects sends more claims to Verify; each one Verify drops removes the request it rested on and leaves the note behind. That is one of seven causes of the note. The `cause` on the run log's `reading.section` line tells them apart.

## Publish

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| Batches publish in batch order as they settle. A batch waiting on a claim check lets ready batches go first | Run log `publish.waiter` per batch | [`pi-review-publish-phase.test.ts`]: "a decided batch publishes while an earlier batch waits for Verify" | `batchWaiterTask` in [`batch-waiter-task.ts`] |
| Each packet holds the earlier batches plus any newly settled batches. Offering a published batch again leaves it unchanged | `packet.published` events in Records; run log `publish` with a rising `ordinal` | [`publish-sections-chain.test.ts`]: "three calls give three packets, each the previous one plus its batch" | `publishSettled` in [`publish-sections.ts`] |
| Publish marks independently assessed Map batches for [checkpoint placement within the batch](../../decisions/0007-batches-units-lanes-and-cycles.md#ownership-and-identity). Unmarked batches keep their shared placement when a follow-on adds batches | Two batches independently assess the same requirement with no line anchor. One condition has a checkpoint in each batch. Even if the second file sorts first, the earlier checkpoint and decision stay with their unit | [`pi-review-conditions.test.ts`] and [placement across batches](../../../packages/records-core/tests/checkpoints-per-unit.test.ts) | [`publish-sections.ts`] and [the packet read from Records](../../../packages/records-core/src/published-packets.ts) |
| If more than 1,000 records match the range, [Records lists the newest 1,000](../../../packages/records-core/src/proofs.ts). Listed records still count where they apply. Inspections and judgments stand | The packet gives each unmatched record’s ID and reason, either no such condition in force or different wording on a record without an ID | [Range listing](../../../packages/harness/tests/readings-publish-input.test.ts) and [`pi-review-conditions.test.ts`] | `publicationScope` in [`reading-task.ts`] and [condition matching](../../../packages/harness/src/conditions.ts) |
| Later publications keep one `proof-listing-truncated` or `proof-listing-failed` gap for each affected run’s batches, even after a complete listing | `neuve review show` distinguishes a partial listing from a failed one. In either case, proof stays unknown for checkpoints with no listed records | [`publish-sections-chain.test.ts`] and [printed checkpoints](../../../packages/harness/tests/packet-view-new-shape.test.ts) | [`publish-sections.ts`] and [the printed result](../../../packages/harness/src/packet-view.ts) |
| `neuve review show` explains once per packet that independent checks use the change and listed evidence. It gives the checkpoint’s current coverage and, if different, the coverage the assessment recorded | A Conflicting checkpoint can show shallow coverage alongside the original solid coverage | [Printed checkpoints](../../../packages/harness/tests/packet-view-new-shape.test.ts) | [The printed result](../../../packages/harness/src/packet-view.ts) |
| The packet keeps the order and IDs of the conditions in force. It marks an inferred list and reports how many conditions Records omitted. A row outside the five that Frame can hold, a row absent from Frame and a row assigned to no unit have different reasons. Until publication finishes, an unassigned row is pending. None of those reasons says proof is missing | `neuve review show --json` lists the conditions in `packet.conditions.rows`. A proof ID there is available for inspection while kept. It does not show what a reviewer checked | [A review with proof beyond Frame](../../../packages/harness/tests/pi-review-conditions.test.ts) | [The conditions in force](../../../packages/harness/src/conditions.ts) and [the packet read from Records](../../../packages/records-core/src/published-packets.ts) |
| The receipt groups a run’s repeated gaps by condition and reason. The packet does the same across all its batches, with the unit IDs and gap events. For an unconfirmed claim, `neuve review show` prints each distinct recorded explanation once under the affected condition. Each unit keeps its judgment, proof state and reason, proof IDs, inspections and rejected met claims, even when a defect settles the row as not met. A later packet replaces the earlier view of that cycle | A missing record on two units appears once with both unit links. A refuted claim on another unit appears separately. Earlier reviews without inspection details keep their recorded judgments. No gap decides a disposition | [Resumed publication](../../../packages/harness/tests/publish-sections-chain.test.ts), [distinct claim checks](../../../packages/harness/tests/readings-settled.test.ts) and [receipt grouping](../../../packages/harness/tests/receipt-records.test.ts) | [Published gaps and judgments](../../../packages/records-core/src/published-packets.ts) and [the run receipt](../../../packages/harness/src/receipt.ts) |
| A batch that fails the publisher's checks is refused alone and named in a gap | Run log `publish.settled` lists `refused` | [`publish-sections-refusals.test.ts`] | `checkBatch` in [`publish-sections-input.ts`] |
| Both publishers keep proof cited by an accepted publication, including Guided requirements beyond the assessment limit and records cited for Verify beyond a Guided row’s eight evidence links. Staging, listing a candidate or refusing a publication leaves expiry unchanged | A reader can inspect the citation after ordinary captures expire. Already pruned artefacts stay pruned | [`pi-review-conditions.test.ts`], [Guided requirements](../../../packages/harness/tests/requirement-basis.test.ts), [citations beyond eight links](../../../packages/records-core/tests/packet-chain-read.test.ts), [staged batches](../../../packages/harness/tests/publish-sections-chain.test.ts), [section links](../../../packages/harness/tests/publish-line-cites.test.ts), [unit and digest links](../../../packages/harness/tests/dispose-publish.test.ts) and [carried decisions](../../../packages/harness/tests/publish-sections-carried.test.ts) | [Citation IDs](../../../packages/records-core/src/published-packets.ts) and [`publish-sections.ts`] |
| At the cut-off what settled is published and the rest is disclosed | The receipt's timeout line reads "reached: published what completed, disclosed the rest" | [`pi-review-publish-phase.test.ts`]: "at the cut-off the settled batches publish, the partial one never does, and one follow-on is asked" | `publishEnding` in [`review-task.ts`] |
| A follow-on run continues the same packets and judges only what is left | The decided batch is unchanged after the follow-on | Same file: "a chain under one run key: the follow-on leaves the decided batch byte-equal and decides only the rest" | [`publish-sections.ts`] |
| The receipt gives the route, time, cost, each stage's status, gaps and disclosures | `neuve review show` | [`receipt-pi-parity.test.ts`] pins the printed text | `formatReceipt` in [`receipt.ts`] |
| Prompt bodies, tool content and credentials never enter the run log. It does hold short error text in its gap lines | The file itself | **None today** for the promise as a whole. [`readings-probe.test.ts`]: "the rows name each section's relation evidence…" checks that those rows hold no path, name or source text | [`run-log.ts`]; [`call-telemetry.ts`] |

### Unresolved review policy

Whether missing required proof must block approval or the inner loop remains open. Separately, a condition marked not met without a tied defect may indicate absent evidence. Keep that distinction visible. Reviewer safeguards and a second model, route and cost at scale remain open.

## Open for the owner

These are points where the code and a record say different things. The map states neither as the product's meaning.

| Point | The record says | The code does |
| --- | --- | --- |
| A provider quota refusal | The [pipeline record](../../decisions/0005-harness-pipeline.md) says it leaves its batches pending with a disclosed gap | Publish has that path and a test for it. Nothing marks a reading as refused. A quota refusal holds the reading step, and the held step ends the run attempt as failed (`holdsFor` in [`agent-step.ts`]; the `held-failure` stop in [`handler.ts`]). What is published after that was not traced |
| The note on work no agent judged | Both records give the note "No agent decision in this run" | The current path writes one note per cause, such as "No reading of this section completed, so a person decides it." The recorded wording is only in the older digest code in [`link.ts`] |
| How many calls the briefing makes | The [review delivery target](../../decisions/0005-harness-pipeline.md): one call per Map group | Two tasks per reading group: its briefing, and a digest task that writes the digests of batches the group shares with other groups and owns. That task makes one child task per such batch and ends at once when the group owns none. A briefing makes a call for each part of its group (`briefingTaskInputs` in [`collect.ts`]; [`briefing-task.ts`]) |
| Risk floors | Both records say Decide applies risk floors | The one floor, for removals, is switched off in every review (`decideSections` in [`settled.ts`]) |
| Frame and Map deadlines | The pipeline record says 90 and 120 seconds from their starts | The deadline is checked only when a turn ends and never interrupts a call. Past it the step asks for a final answer, sent back once if refused, bounded only by the cut-off. Frame and Map have one turn each, so the deadline changes only whether the stage reads as ended by `timeout` or by its turn limit |

## Judging a measurement

Run the same ranges on both builds with matching search and Graph settings. Compare what each published against the variation between runs on the same build.

### The rule a judge follows

One judge reads every stored item under this rule, without knowing which build produced it. An item is a published review comment, an unsure note, or a defect a reviewer raised that was not published.

| Kind of item | True when | False when |
| --- | --- | --- |
| A description of the change | It describes the code at head, or the change, correctly, even when it is unimportant | It misdescribes the code |
| A defect or risk | The failure it names can happen in this code | The code prevents it, or the claim misreads the code |
| A missing test | No test in the range or at head covers what it names | A test covers it |
| A "not requested" note | No commit message, subject or body, asks for or describes the change | A commit message does |
| A "could not check" note | The question is real and stays open in the code | The code at head settles it with no failure |
| A note on a section that only adds or removes a blank line | The section is whitespace only | It is not |
| An "a person decides" note | Not judged. It is counted on its own | |

The judge checks each item against the code and never trusts its wording. "Unclear" is for an item the code cannot settle.

Each item also gets its kind from the left column as a class, and a tag when it names a tracked defect: a known defect in one of the measured ranges. An item earns the tag only when it names that defect's actual failure. Naming the same lines is not enough.

### What a change must hold to

A review should leave an unsupported finding out. Compare the candidate with main on all four conditions.

1. False items stay inside main's spread.
2. Lane review's own false defects stay at main's rate.
3. Each tracked defect is found at main's rate.
4. "A person decides" notes stay at main's count.

### Main's spread

Measure false items, true comments and referrals to a person across repeated runs on main. Track how often each known defect is found, including incorrect grouping of sign-ins in the accounts range. Reused readings with identical inputs count as the same judgement.

A result inside the observed range establishes neither a gain nor a regression. If a result falls outside it, inspect the transcripts before drawing a conclusion. No fixed drop in detection rate defines a regression.

### From the class that moved to a stage

| Class that moved | Where to look | Section |
| --- | --- | --- |
| A tracked defect is found less often | Frame's rows, then what Lane review was shown | [What Frame hands to Lane review](#what-frame-hands-to-lane-review), then [Assess and Lane review](#assess-and-lane-review) |
| More false "not requested" notes | Lane review writes them against Frame's goal and rows, so look at Frame first: a requirement did not reach the rows. The judging rule checks commit messages only, so a requirement lost from a ticket does not show as a false note | [What Frame hands to Lane review](#what-frame-hands-to-lane-review) |
| More false "could not check" notes | Lane review: its lookups or what the reading showed | [Assess and Lane review](#assess-and-lane-review) |
| More false defects | Lane review raised them. Verify decides only which are shown | [Verify and Decide](#verify-and-decide) |
| More "a person decides" notes | Decide wrote them, for one of seven causes: no reading completed, not reached, Lane review unsure, a defect unconfirmed, a request Verify dropped, too large, no text. The `cause` on `reading.section` says which | [Verify and Decide](#verify-and-decide) |
| Fewer true missing-test comments | Lane review: test rows are context only | [Assess and Lane review](#assess-and-lane-review) |
| Units change lane with the same code | Assess levels, the lane rule, a gap, or a public name the section adds | [Verify and Decide](#verify-and-decide) |
| More reviews end timed out, or batches go missing | The clock or the publisher | [The run's clock](#the-runs-clock), [Publish](#publish) |

[`front-steps.ts`]: ../../../packages/harness/src/pi/stages/front-steps.ts
[`conditions.ts`]: ../../../packages/harness/src/conditions.ts
[`frame.ts`]: ../../../packages/harness/src/frame.ts
[`scope-text.ts`]: ../../../packages/harness/src/scope-text.ts
[`review-map.ts`]: ../../../packages/harness/src/review-map.ts
[`pipeline.ts`]: ../../../packages/harness/src/pipeline.ts
[`link.ts`]: ../../../packages/harness/src/link.ts
[`budget.ts`]: ../../../packages/harness/src/budget.ts
[`run-schedule.ts`]: ../../../packages/harness/src/run-schedule.ts
[`reading-groups.ts`]: ../../../packages/harness/src/reading-groups.ts
[`lane-rule.ts`]: ../../../packages/harness/src/lane-rule.ts
[`disposition.ts`]: ../../../packages/harness/src/disposition.ts
[`proof-state.ts`]: ../../../packages/harness/src/proof-state.ts
[`verify.ts`]: ../../../packages/harness/src/verify.ts
[`receipt.ts`]: ../../../packages/harness/src/receipt.ts
[`run-log.ts`]: ../../../packages/harness/src/run-log.ts
[`call-telemetry.ts`]: ../../../packages/harness/src/call-telemetry.ts
[`publish-sections.ts`]: ../../../packages/harness/src/publish-sections.ts
[`publish-sections-input.ts`]: ../../../packages/harness/src/publish-sections-input.ts
[`prompts.ts`]: ../../../packages/harness/src/readings/prompts.ts
[`steps.ts`]: ../../../packages/harness/src/readings/steps.ts
[`plan.ts`]: ../../../packages/harness/src/readings/plan.ts
[`collect.ts`]: ../../../packages/harness/src/readings/collect.ts
[`reading.ts`]: ../../../packages/harness/src/readings/reading.ts
[`evidence.ts`]: ../../../packages/harness/src/readings/evidence.ts
[`found.ts`]: ../../../packages/harness/src/readings/found.ts
[`answers.ts`]: ../../../packages/harness/src/readings/answers.ts
[`claims.ts`]: ../../../packages/harness/src/readings/claims.ts
[`decide.ts`]: ../../../packages/harness/src/readings/decide.ts
[`settled.ts`]: ../../../packages/harness/src/readings/settled.ts
[`units.ts`]: ../../../packages/harness/src/readings/units.ts
[`briefing.ts`]: ../../../packages/harness/src/readings/briefing.ts
[`review-task.ts`]: ../../../packages/harness/src/pi/review-task.ts
[`reading-task.ts`]: ../../../packages/harness/src/pi/stages/reading-task.ts
[`readings-plan-task.ts`]: ../../../packages/harness/src/pi/stages/readings-plan-task.ts
[`batch-waiter-task.ts`]: ../../../packages/harness/src/pi/stages/batch-waiter-task.ts
[`frame.test.ts`]: ../../../packages/harness/tests/frame.test.ts
[`review-map.test.ts`]: ../../../packages/harness/tests/review-map.test.ts
[`linguist-exclusion.test.ts`]: ../../../packages/harness/tests/linguist-exclusion.test.ts
[`scope-integration.test.ts`]: ../../../packages/harness/tests/scope-integration.test.ts
[`reading-groups.test.ts`]: ../../../packages/harness/tests/reading-groups.test.ts
[`readings-plan.test.ts`]: ../../../packages/harness/tests/readings-plan.test.ts
[`pi-readings-priority.test.ts`]: ../../../packages/harness/tests/pi-readings-priority.test.ts
[`pi-review-readings-hook.test.ts`]: ../../../packages/harness/tests/pi-review-readings-hook.test.ts
[`readings-reading.test.ts`]: ../../../packages/harness/tests/readings-reading.test.ts
[`readings-steps.test.ts`]: ../../../packages/harness/tests/readings-steps.test.ts
[`readings-scope-and-tests.test.ts`]: ../../../packages/harness/tests/readings-scope-and-tests.test.ts
[`readings-evidence.test.ts`]: ../../../packages/harness/tests/readings-evidence.test.ts
[`hybrid-search.test.ts`]: ../../../packages/harness/tests/hybrid-search.test.ts
[`read-many.test.ts`]: ../../../packages/harness/tests/read-many.test.ts
[`readings-answers.test.ts`]: ../../../packages/harness/tests/readings-answers.test.ts
[`pi-readings-task.test.ts`]: ../../../packages/harness/tests/pi-readings-task.test.ts
[`pi-review-conditions.test.ts`]: ../../../packages/harness/tests/pi-review-conditions.test.ts
[`pi-review-shape.test.ts`]: ../../../packages/harness/tests/pi-review-shape.test.ts
[`readings-decide.test.ts`]: ../../../packages/harness/tests/readings-decide.test.ts
[`readings-settled.test.ts`]: ../../../packages/harness/tests/readings-settled.test.ts
[`readings-units.test.ts`]: ../../../packages/harness/tests/readings-units.test.ts
[`lane-rule.test.ts`]: ../../../packages/harness/tests/lane-rule.test.ts
[`publish-sections-read.test.ts`]: ../../../packages/harness/tests/publish-sections-read.test.ts
[`publish-sections-chain.test.ts`]: ../../../packages/harness/tests/publish-sections-chain.test.ts
[`publish-sections-refusals.test.ts`]: ../../../packages/harness/tests/publish-sections-refusals.test.ts
[`pi-review-publish-phase.test.ts`]: ../../../packages/harness/tests/pi-review-publish-phase.test.ts
[`receipt-pi-parity.test.ts`]: ../../../packages/harness/tests/receipt-pi-parity.test.ts
[`review-deadline.test.ts`]: ../../../packages/harness/tests/review-deadline.test.ts
[`run-clock.test.ts`]: ../../../packages/harness/tests/run-clock.test.ts
[`cutoff-stop.test.ts`]: ../../../packages/harness/tests/cutoff-stop.test.ts
[`agent-step.ts`]: ../../../packages/harness/src/pi/stages/agent-step.ts
[`handler.ts`]: ../../../packages/harness/src/handler.ts
[`readings-probe.test.ts`]: ../../../packages/harness/tests/readings-probe.test.ts
[`briefing-task.ts`]: ../../../packages/harness/src/pi/stages/briefing-task.ts
