# Journeys

A journey crosses features. Each one below is a path a person or an agent takes, the features it passes through in order, and what happens in between that is nobody's feature on its own. The in-between steps are told in the [state flows](../state-flows/README.md).

## From a commit to a decided review unit

Neuve only.

```mermaid
flowchart LR
    A["Read scope"] --> B["Commit"]
    B --> C["Record proof"]
    C --> D["Start a review"]
    D --> E["See what a batch needs"]
    E --> F["Record a disposition"]
    F -- "requests for changes" --> B
```

| Step | Feature | What happens in between |
| --- | --- | --- |
| 1 | [Read scope before starting work](neuve/read-scope.md) | The first read opens the branch's review cycle |
| 2 | The implementer commits | With capture on, the commit's hook asks the worker to prepare Graph data for it: [from a commit to prepared data](../state-flows/neuve/graph-and-search.md#flow-from-a-commit-to-prepared-data) |
| 3 | [Record proof of a change](neuve/record-proof.md) | The record is tied to the commit it observed |
| 4 | [Start a review and get review units to decide](neuve/start-a-review.md) | The request becomes one job. The worker takes it, and the [review pipeline](../state-flows/neuve/review-pipeline.md#flow) reads the range, splits it into batches, places each unit in a review lane and publishes each batch as it settles |
| 5 | [See what a batch needs](neuve/see-what-a-batch-needs.md) | Records works out which units wait on a person from the dispositions on each: [dispositions](../state-flows/neuve/records.md#dispositions) |
| 6 | [Assess a review unit and record a disposition](neuve/decide-a-review-unit.md) | The person's disposition closes the unit |
| 7 | [Review again after changes](neuve/review-again-after-changes.md) | Requests for changes send the work back to step 2, in a new cycle |

**Where it stops most often.** Both are between steps 4 and 5. A requested review waits when no worker has the sign-in its route needs. A cut-off publishes what settled and leaves the rest for a follow-on run. [Start a review](neuve/start-a-review.md) lists both under its gotchas.

## The lane loop: an implementer, a reviewer, then one review

Neuve only.

The [shipped skill](../../apps/neuve-cli/skills/neuve/SKILL.md) puts Neuve's review after the loop that produces the work, not inside it.

| Step | Who | Feature |
| --- | --- | --- |
| 1 | Implementer | [Read scope before starting work](neuve/read-scope.md) |
| 2 | Implementer | Builds and commits, then [records proof](neuve/record-proof.md) |
| 3 | Reviewer | [Reads the same scope](neuve/read-scope.md), judges the work with Git and the recorded proof, and requires corrections, which send the work back to step 2 |
| 4 | Reviewer, once it approves | [Starts one review](neuve/start-a-review.md) of the whole range |
| 5 | Person | [Sees what the batch needs](neuve/see-what-a-batch-needs.md) and [decides](neuve/decide-a-review-unit.md) the human-required units |

No review is requested per correction round, and the implementer does not request it.

## From a team link to a result, in Ace

| Step | Who | Feature |
| --- | --- | --- |
| 1 | Team owner or operator | Admits a teammate to the [hosted workspace](ace/hosted-workspace.md) |
| 2 | Channel owner | Turns on Agent access and copies the channel link |
| 3 | Teammate | Signs in, [asks an agent in the thread](ace/work-in-a-thread.md) and closes the browser |
| 4 | Either person | Reopens the link to answer a request or see the result |

## From a plan to a merged pull request, in Ace

**Crosses both products.** This journey uses a personal host with pull requests enabled. The plan, its agents and the merge are Ace's. Scope, proof, the review and the dispositions are Neuve's.

| Step | Who | Feature |
| --- | --- | --- |
| 1 | Person | [Plans and approves](ace/plan-and-build.md) in a channel |
| 2 | The plan's implementers | Build, each taking [a place from the engine](neuve/run-within-capacity.md). Each lands on the plan's branch, except a first implementer in a host worktree who pushes it directly |
| 3 | The plan's implementers | [Read scope](neuve/read-scope.md) and [record proof](neuve/record-proof.md) with Neuve, from their chats |
| 4 | The plan's reviewer, started once the plan's branch has been pushed | Judges the work and, once it approves, [starts the review](neuve/start-a-review.md) of the plan's branch |
| 5 | Person | [Decides](neuve/decide-a-review-unit.md) what waits on them, then merges once the reviewer's finished review covers the pull request's head |

A question or a permission request at any step marks the chat as waiting on the person: [work with an agent in a thread](ace/work-in-a-thread.md).

## A first day with Neuve

Neuve only.

| Step | Feature |
| --- | --- |
| 1 | [Set Neuve up in a repository](neuve/set-up-neuve.md): setup, the sign-in, capture and the skill |
| 2 | [Start a review](neuve/start-a-review.md) of a branch |
| 3 | [See what the batch needs](neuve/see-what-a-batch-needs.md) and [decide](neuve/decide-a-review-unit.md) |
| 4 | Later: [see which agents did the work](neuve/see-agents-work.md) and [what holds the machine](neuve/run-within-capacity.md) |
