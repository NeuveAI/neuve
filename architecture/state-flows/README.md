# State flows

This folder tells how Neuve works underneath its features: each process as a flow, each stage with what it receives and passes on, and each rule with the check that covers it. The owner asked for it on 5 December 2026, in the [ruling that Neuve keeps a feature map and state flows](../../process/decisions.md#reviews-and-isolates-4-december-2026), so that a regression names the feature and the stage where it broke. It builds what the [verification principle](../../foundations/07-verification-and-evidence.md#what-the-reference-contributes) already asked for.

The [feature map](../feature-map/README.md) says what a person or an agent can do and see, one file per feature. The [architecture records](../README.md) say how the system is built and why. This folder sits between them: it follows a feature down to the stage and the check. It points at code, records and decisions and repeats none of them.

## Parts

The flows are grouped by product, as the [feature map](../feature-map/README.md) is. Each Neuve flow is tagged with the parts of Neuve it touches: the **command** (`apps/neuve-cli`), the **web app** (`apps/neuve-web`) and **Graph** (`apps/neuve-graph`, through `packages/graph-client`). A flow whose own code is Records or the harness says so at its top; those are not parts a user reaches and carry no tag.

### Neuve

| Flow | Covers | Command | Web app | Graph |
| --- | --- | --- | --- | --- |
| [Review pipeline](neuve/review-pipeline.md) | A review of a commit range, stage by stage, from reading the range to publishing batches, and how a measurement of it is judged. Its own code is the harness | | | Yes |
| [The `neuve` command](neuve/neuve-command.md) | Setup, sign-in, scope reads, proof, review requests and receipts, and the review cycle as reads see it | Yes | Yes | Yes |
| [Records](neuve/records.md) | The store, the worker and its jobs, dispositions and identity. Its own code is Records | Yes | Yes | |
| [Review desk and batch overview](neuve/review-desk.md) | How a person starts a review, finds files and units, and records a decision | Yes | Yes | |
| [Graph and search](neuve/graph-and-search.md) | The boundary to Graph, commit-time preparation, and what a review reads of it | Yes | | Yes |

### Ace

| Flow | Covers |
| --- | --- |
| [Hosted workspace](ace/hosted-workspace.md) (crosses into Neuve) | Team links, sign-in, membership, Agent access, team models, disconnects and each chat's guest |
| [Ace](ace/ace.md) (crosses into Neuve) | Plans and their agents, chats, work lanes and the engine. The engine also admits Neuve's heavy work |
| [Folders, worktrees and sandboxes](ace/sandboxes.md) | How the host maps Git worktrees and guest disks, checks storage before a start and verifies cleanup from Settings and chat |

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

A part ends with the points **open for the owner**: places where code and a record or decision say different things. These flows state neither side as the product's meaning. A target an architecture record already calls unbuilt is marked **Not built** and is not a disagreement.

## From a symptom to a feature and a flow

Start here when a measurement or a person reports that something got worse. The feature says what the user lost. The flow says where to look for the cause.

| Symptom | Feature | Flow to look at | Why there |
| --- | --- | --- | --- |
| Find misses a file or opens the wrong unit | [See what a batch needs](../feature-map/neuve/see-what-a-batch-needs.md) | [Find on the current page](neuve/review-desk.md#find-on-the-current-page) | The overview and desk use the unit's displayed paths. File names alone can refer to several units |
| A worktree takes space or a chat needs its draft back | [Manage worktrees and sandboxes](../feature-map/ace/manage-sandboxes.md) | [Git mapping and recovery](ace/sandboxes.md#mapping-and-reclaiming-worktrees) | Git identifies the checkout and the channel records which chat restores it |
| The main agent asks for permission to reclaim space | [Storage from the main chat](../feature-map/ace/manage-sandboxes.md#how-an-agent-reaches-it) | [Who can approve a change](ace/sandboxes.md#managing-storage-in-chat) | The local owner approves each change in the same chat turn |
| A folder change leaves earlier work in place | [Manage worktrees and sandboxes](../feature-map/ace/manage-sandboxes.md) | [Choosing a folder](ace/sandboxes.md#choosing-a-folder) | Each existing channel keeps its original location |
| An agent cannot start or a stopped sandbox still takes space | [Manage worktrees and sandboxes](../feature-map/ace/manage-sandboxes.md) | [Starting a guest](ace/sandboxes.md#starting-a-guest) and [reclaiming space](ace/sandboxes.md#reclaiming-space) | The host checks the budget at a cold start and keeps a guest whose work it cannot save |
| A review stops raising a defect or risk it raised before, and its done-when rows read as met | [Start a review](../feature-map/neuve/start-a-review.md) | [What Frame hands to Lane review](neuve/review-pipeline.md#what-frame-hands-to-lane-review) | Lane review judges scope fit against Frame's rows. A requirement missing from the rows is one Lane review is never asked about |
| A review says a change was not requested when a commit message asks for it | [Start a review](../feature-map/neuve/start-a-review.md) | [What Frame hands to Lane review](neuve/review-pipeline.md#what-frame-hands-to-lane-review) | Frame is shown each commit's subject and not its body |
| A review says it could not check something the code settles | [Start a review](../feature-map/neuve/start-a-review.md) | [Assess and Lane review](neuve/review-pipeline.md#assess-and-lane-review) | That note is Lane review's unsure answer. Its lookups end after two turns |
| More units carry "a person decides" with no defect shown | [Assess a review unit](../feature-map/neuve/decide-a-review-unit.md) | [Verify and Decide](neuve/review-pipeline.md#verify-and-decide) | Verify dropped the claim a request for changes rested on. The note has six other causes, named on the run log's `reading.section` line |
| A false defect reaches the desk | [Assess a review unit](../feature-map/neuve/decide-a-review-unit.md) | [Verify and Decide](neuve/review-pipeline.md#verify-and-decide) | Verify kept a claim, or left it unconfirmed and it was shown as a question |
| A unit changes lane though its code did not change | [Review again after changes](../feature-map/neuve/review-again-after-changes.md) | [Verify and Decide](neuve/review-pipeline.md#verify-and-decide) | The lane comes from Assess's two levels and the lane rule |
| Reviews end timed out, or a batch is missing from the desk | [Start a review](../feature-map/neuve/start-a-review.md) | [The run's clock](neuve/review-pipeline.md#the-runs-clock) and [Publish](neuve/review-pipeline.md#publish) | A cut-off publishes what settled and asks for a follow-on run |
| A review was requested and nothing happens | [Start a review](../feature-map/neuve/start-a-review.md) | [Flow of a review request](neuve/neuve-command.md#flow-of-a-review-request), then [the worker](neuve/records.md#the-worker) | The job waits for a worker that has the route's sign-in, or is held by one that lacks it |
| A commit was made and the next review has no caller rows or search excerpts | [Start a review](../feature-map/neuve/start-a-review.md) | [Flow from a commit to prepared data](neuve/graph-and-search.md#flow-from-a-commit-to-prepared-data) | A review searches nothing, and a reading waits only so long for relations not yet stored. At commit time relations are skipped off a branch tip, and hybrid preparation is off unless the settings turn it on |
| "work may have been duplicated" appears | [Run heavy work within capacity](../feature-map/neuve/run-within-capacity.md) | [The boundary to Graph](neuve/graph-and-search.md#the-boundary-to-graph) | The machine's engine could not hold a shared-work claim. The work ran anyway |
| A unit shows as waiting on a person, or stops waiting, with no new decision | [See what a batch needs](../feature-map/neuve/see-what-a-batch-needs.md) | [Batch overview](neuve/review-desk.md#batch-overview), then [Dispositions](neuve/records.md#dispositions) | What waits is read from Records' judgement against the unit's current lane |
| A teammate can open the link but cannot see the channel | [Hosted workspace](../feature-map/ace/hosted-workspace.md) | [Sign-in and membership](ace/hosted-workspace.md#sign-in-and-membership) | Opening the link and admission to the project are separate |
| A member can chat but cannot ask an agent | [Hosted workspace](../feature-map/ace/hosted-workspace.md) | [A hosted turn](ace/hosted-workspace.md#a-hosted-turn) | The channel checks Agent access and the service checks the team model |
| A hosted agent loses a file after a restart | [Hosted workspace](../feature-map/ace/hosted-workspace.md) | [The chat's guest](ace/hosted-workspace.md#the-chats-guest) | An idle stop keeps the disk. Teardown must save work before removal |
| A plan's agent does not start | [Plan work and have agents build it](../feature-map/ace/plan-and-build.md) | [The agents of an approved plan](ace/ace.md#the-agents-of-an-approved-plan) | Check the card. If a teammate approved the plan with Agent access on, the owner must turn it off and choose **Start work**. A start can also depend on an earlier landing or a place from the engine |
| A work lane or its uncommitted work is gone after an archive | [Work with an agent in a thread](../feature-map/ace/work-in-a-thread.md) | [Work lanes](ace/ace.md#work-lanes) | Uncommitted work is saved as a snapshot before a lane is removed, and restored when its chat runs again |
| Two measurement rounds differ and nobody can say whether it matters | [Start a review](../feature-map/neuve/start-a-review.md) | [Judging a measurement](neuve/review-pipeline.md#judging-a-measurement) | The written rule and main's spread from run to run |

## Behaviours nothing checks today

Each row is a behaviour whose "Shows it broken" field reads "None today". These are the places a regression can enter unseen.

| Behaviour | Part |
| --- | --- |
| Frame sees each commit's subject, not its body. Under test in the [pull request that makes Frame read commit bodies](https://github.com/NeuveAI/neuve/pull/203) | [Review pipeline](neuve/review-pipeline.md#what-frame-hands-to-lane-review) |
| A requirement Frame was shown reaches its done-when rows | [Review pipeline](neuve/review-pipeline.md#what-frame-hands-to-lane-review) |
| A whole scope fetch that fails becomes a gap and the review goes on | [Review pipeline](neuve/review-pipeline.md#precompute-map-and-plan) |
| Lane review never sees a complexity or validation level | [Review pipeline](neuve/review-pipeline.md#assess-and-lane-review) |
| Lane review's lookups end after its first two turns | [Review pipeline](neuve/review-pipeline.md#assess-and-lane-review) |
| A defect claim on another group's lines is dropped without a trace when it gives no failure path or its file is in no Map group | [Review pipeline](neuve/review-pipeline.md#verify-and-decide) |
| A confirmed claim from another group overrides a section's own approval | [Review pipeline](neuve/review-pipeline.md#verify-and-decide) |
| Prompt bodies, tool content and credentials never enter the run log | [Review pipeline](neuve/review-pipeline.md#publish) |
| A hook that fails still exits 0, and a Git hook's exit | [The `neuve` command](neuve/neuve-command.md#setup-and-health) |
| What `neuve hybrid prepare` prints and how it exits | [The `neuve` command](neuve/neuve-command.md#worker-jobs-and-pools) |
| Recording the same proof twice writes nothing new | [The `neuve` command](neuve/neuve-command.md#proof-and-vents) |
| `neuve worker status` exits 3 with no worker | [The `neuve` command](neuve/neuve-command.md#worker-jobs-and-pools) |
| The table `neuve agents` prints | [The `neuve` command](neuve/neuve-command.md#worker-jobs-and-pools) |
| The vent tool of `neuve mcp`, and the list of its tools | [The `neuve` command](neuve/neuve-command.md#worker-jobs-and-pools) |
| The `neuve records` commands that check, rebuild, measure, prune, ingest and export, run as commands | [The `neuve` command](neuve/neuve-command.md#worker-jobs-and-pools) |
| A job has no lease and no timed lock | [Records](neuve/records.md#a-job) |
| The backstop picks a repository for its spool files or a prune due, and leaves idle ones alone | [Records](neuve/records.md#the-worker) |
| The worker checks the spool and the queue once more before it exits idle | [Records](neuve/records.md#the-worker) |
| Spool files are ingested in order, and an event a workflow rule refused is tried once more | [Records](neuve/records.md#the-log-the-tables-and-the-stores) |
| A branch that moved after it was shown is refused a review | [Review desk](neuve/review-desk.md#starting-a-review-from-the-reviews-list) |
| A running review says it is queued or has no worker | [Review desk](neuve/review-desk.md#starting-a-review-from-the-reviews-list) |
| A file marked viewed folds, and the mark stays in the browser | [Review desk](neuve/review-desk.md#review-desk) |
| Feedback controls show only when feedback is turned on | [Review desk](neuve/review-desk.md#review-desk) |
| The decision dock offers each lane its own actions | [Review desk](neuve/review-desk.md#review-desk) |
| The context margin opens in layers | [Review desk](neuve/review-desk.md#review-desk) |
| The unit rail switches between units and files, and collapses | [Review desk](neuve/review-desk.md#review-desk) |
| Sending the suggested review at the guided stop | [Review desk](neuve/review-desk.md#review-desk) |
| A comment set aside is kept as a draft | [Review desk](neuve/review-desk.md#review-desk) |
| Each engine run in the harness has a time limit once it starts | [Graph and search](neuve/graph-and-search.md#the-boundary-to-graph) |
| With hybrid preparation off, a commit queues no hybrid job and nothing says so | [Graph and search](neuve/graph-and-search.md#commit-time-preparation) |
| Lookups never read the working tree | [Graph and search](neuve/graph-and-search.md#lookups-a-reviewing-agent-may-call) |
| Ace sets its chat's variable in the shells it starts | [Ace](ace/ace.md#chats-questions-and-permission-requests) |
| `neuve records stats` finds a second copy of state when there is one | [Records](neuve/records.md#the-log-the-tables-and-the-stores) |
| The waiting mark lifts when the person answers | [Ace](ace/ace.md#chats-questions-and-permission-requests) |
| A waiting agent of a plan marks the channel's row in the sidebar | [Ace](ace/ace.md#chats-questions-and-permission-requests) |

Some tests that do exist run only where the built Graph engine is present, or where a Unix socket can be bound, and pass silently otherwise. A row that rests on one of them is checked in CI and not in a lane's worktree. Many of the review desk's controls have Storybook stories and no other test; CI plays every story that has a play function, in Chrome, on every code change.

## Open for the owner

Each part lists its own, with both sides. Together:

| Point | Part |
| --- | --- |
| What a provider quota refusal does to a reading | [Review pipeline](neuve/review-pipeline.md#open-for-the-owner) |
| The wording of the note on work no agent judged | [Review pipeline](neuve/review-pipeline.md#open-for-the-owner) |
| How many calls the briefing makes | [Review pipeline](neuve/review-pipeline.md#open-for-the-owner) |
| Whether risk floors apply | [Review pipeline](neuve/review-pipeline.md#open-for-the-owner) |
| What Frame's and Map's deadlines do | [Review pipeline](neuve/review-pipeline.md#open-for-the-owner) |
| When idleness ends a review cycle | [The `neuve` command](neuve/neuve-command.md#open-for-the-owner) |
| Whether a query always reports its cycle | [The `neuve` command](neuve/neuve-command.md#open-for-the-owner) |
| When setup exits 0 | [The `neuve` command](neuve/neuve-command.md#open-for-the-owner) |
| What the top-level help lists | [The `neuve` command](neuve/neuve-command.md#open-for-the-owner) |
| The `neuve capacity` command the vocabulary names | [The `neuve` command](neuve/neuve-command.md#open-for-the-owner) |
| How many slots the worker has | [Records](neuve/records.md#open-for-the-owner) |
| Whether reused outputs are ever removed | [Records](neuve/records.md#open-for-the-owner) |
| How long raw captures last | [Records](neuve/records.md#open-for-the-owner) |
| When a review cycle ends | [Records](neuve/records.md#open-for-the-owner) |
| Which callers share work the recorded way | [Records](neuve/records.md#open-for-the-owner) |
| Whether a file lock may judge a holder dead by its process id | [Records](neuve/records.md#open-for-the-owner) |
| Where the worker's backstop runs | [Records](neuve/records.md#open-for-the-owner) |
| Whether a person can approve agentic or static-automation work | [Review desk](neuve/review-desk.md#open-for-the-owner) |
| A comment with an approval | [Review desk](neuve/review-desk.md#open-for-the-owner) |
| The stage names a running review shows | [Review desk](neuve/review-desk.md#open-for-the-owner) |
| Where "Start a review" is | [Review desk](neuve/review-desk.md#open-for-the-owner) |
| What the lane bar shows | [Review desk](neuve/review-desk.md#open-for-the-owner) |
| Where review delivery is set | [Review desk](neuve/review-desk.md#open-for-the-owner) |
| One rule for the lines a unit owns | [Review desk](neuve/review-desk.md#open-for-the-owner) |
| Which Graph cache a query uses | [Graph and search](neuve/graph-and-search.md#open-for-the-owner) |
| Whether any wait on Graph is unbounded | [Graph and search](neuve/graph-and-search.md#open-for-the-owner) |
| How harness searches are shared | [Graph and search](neuve/graph-and-search.md#open-for-the-owner) |
| Which structural lookups exist | [Graph and search](neuve/graph-and-search.md#open-for-the-owner) |
| Whether parallel Graph reads are built | [Graph and search](neuve/graph-and-search.md#open-for-the-owner) |
| What of the agent control record is built | [Ace](ace/ace.md#open-for-the-owner) |
| Whether held starts are built | [Ace](ace/ace.md#open-for-the-owner) |
| How many built-in accounts there are | [Ace](ace/ace.md#open-for-the-owner) |
| The words of the waiting mark | [Ace](ace/ace.md#open-for-the-owner) |
| What "stopped" means for an agent | [Ace](ace/ace.md#open-for-the-owner) |

## Where this shape comes from

| Taken | From |
| --- | --- |
| An index plus one file per part; each behaviour answers what it is, how to reach it and what end state proves it; a list of traps | The feature-map example in the `create-verification-skill` skill of pstack, the reference the [verification research memo](../../research/04-pstack-verification-and-supervision.md#verification-is-a-maintained-capability) reads |
| Upkeep by feature: read each entry against source, fix drift in the map, report a product regression instead of editing the map to match it | The `maintain-verification-skill` skill of pstack |
| A state chart made by a model checker from a model whose steps are the code's own writes, held to rules a record states | The `statechart` and `create-formal-verification-skill` skills of pstack |
| A state diagram beside the scenarios that walk it | Entire's checkpoint scenarios document and the Model Context Protocol's task status diagram |
| Each invariant named beside the one command that checks it, and a warning about a check that passes on the wrong path | T3 Code's performance regression checks document |
| A few representative runtime scenarios, drawn as flowcharts or state machines | [arc42's runtime view](https://docs.arc42.org/section-6/) |
| A table that relates each requirement to the check that covers it | The [requirements traceability matrix](https://en.wikipedia.org/wiki/Traceability_matrix) |
| Mermaid in fenced blocks, which GitHub renders in Markdown files | [GitHub's diagram documentation](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/creating-diagrams) |

## Keeping it true

A change that alters a behaviour, a stage's inputs or outputs, or a check updates its row in the same change. Rows name files and symbols, not line numbers, so they survive edits nearby. A row that code contradicts is either a defect in the code or drift in this folder. Fix drift here. Report a defect, and never rewrite the row to match it.
