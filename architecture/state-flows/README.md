# State flows

Each flow follows a [feature](../feature-map/README.md) through its inputs, transitions, outputs and checks. A regression names the feature and the stage at which it broke.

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

Each flow records missing checks in its “Shows it broken” column. To list them from the current flows, run `git grep -ni 'None today' -- 'architecture/state-flows/*/*.md'`.

Some checks need a built Graph engine or a Unix socket. CI also runs Storybook interactions in Chrome on code changes. See the [CI gates](../../docs/ci-gates.md) for what runs where.

## Open for the owner

Each flow keeps the unresolved questions beside the affected behaviour. See the [review pipeline](neuve/review-pipeline.md#open-for-the-owner), [command](neuve/neuve-command.md#open-for-the-owner), [Records](neuve/records.md#open-for-the-owner), [review desk](neuve/review-desk.md#open-for-the-owner), [Graph](neuve/graph-and-search.md#open-for-the-owner), [Ace](ace/ace.md#open-for-the-owner) and [sandbox](ace/sandboxes.md#open-for-the-owner) sections.

## Keeping it true

A change that alters a behaviour, a stage's inputs or outputs, or a check updates its row in the same change. Rows name files and symbols, not line numbers, so they survive edits nearby. A row that code contradicts is either a defect in the code or drift in this folder. Fix drift here. Report a defect, and never rewrite the row to match it.
