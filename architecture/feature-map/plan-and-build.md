# Plan work and have agents build it

A person asks for a plan in Plan mode and approves it. The host then starts agents that build the approved plan in their own work lanes, path scope by path scope, each landed on the plan's branch, up to a pull request the person merges once a finished review covers its head.

## Sub-features

- **Plan mode.** The chat drafts a plan and cannot write files while it plans.
- **Approval.** Only a person approves, and only the text they read.
- **The first implementer.** On approval the host starts one implementer on the plan's branch.
- **Path scopes.** The coordinator may split the plan into path scopes, each with its own implementer and work lane. A start that needs other path scopes is held until they have landed.
- **Landing.** A path scope lands by moving the plan's branch forward to its lane's head, and the host pushes the branch.
- **Stop.** Only a person stops a plan's agents.
- **Merge.** The pull request becomes ready, and can be merged, only at a head the reviewer's finished review covers.
- **The work log.** The agents' messages to each other, and how each run ended.

## How a person reaches it

- In a channel of Ace, choose Plan in the composer, or say yes when the agent asks to plan.
- Approve on the plan's card. Follow the agents on the card and in the Work log tab.
- Stop the agents, or merge, on the card.
- From a shell, `ace watch <channel>` prints the channel's plans and agents.

## How an agent reaches it

- The planning chat drafts the plan with the plan tool, and after approval is the coordinator: it messages the plan's agents and asks the host to start an implementer for a path scope.
- An implementer works in its lane and asks the host to land its path scope.
- No agent approves a plan, stops the plan's agents, or merges.

## What shows it worked

- The plan reads "approved" and a branch for the plan exists.
- Each path scope's card reads "Landed" with its branch, and the plan's branch on origin holds its commits.
- The card offers Merge only once the review covers the pull request's head. After the merge every agent of the plan reads done.

## Gotchas

- Approving a plan approves no work. Only dispositions and the review do.
- No agents start in a shared or hosted channel. The card reads "Not started" with the reason, and turning sharing off starts them.
- A lane that has diverged from the plan's branch is refused until its implementer merges the plan's branch in.
- A path scope whose turn ends without landing reads "Stopped", and the coordinator is told once. So "stopped" does not always mean a person stopped it, which is [open for the owner](../state-flows/ace.md#open-for-the-owner).
- An agent waiting for a place from the engine reads queued. One whose start waits for other work reads "Needs" with what it needs. Neither is waiting on a person.
- After a person stops the plan's agents, only a person's mention starts them again.
- A refused push keeps the landing and tells the coordinator once.

## Flows behind it

- [Flow from a plan to a merged pull request](../state-flows/ace.md#flow-from-a-plan-to-a-merged-pull-request).
- [A plan](../state-flows/ace.md#a-plan) and [the agents of an approved plan](../state-flows/ace.md#the-agents-of-an-approved-plan).
- [Work lanes](../state-flows/ace.md#work-lanes).
