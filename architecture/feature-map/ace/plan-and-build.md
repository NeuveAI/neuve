# Plan work and have agents build it

A person asks for a plan in Plan mode and approves it. The host then starts agents that build the approved plan: a first implementer on the plan's branch, implementers for path scopes in their own work lanes whose work lands on that branch, and the plan's reviewer. On a personal host with pull requests enabled, the person merges once the reviewer's finished review covers the head.

**Crosses both products.** The plan's implementers read scope and record proof with Neuve, and its reviewer requests a Neuve review. The feature lives with Ace because the person gets the outcome, a pull request ready to merge, in Ace. Neuve's side is in [Start a review and get review units to decide](../neuve/start-a-review.md), and the places agents wait for are in [Run heavy work within the machine's capacity](../neuve/run-within-capacity.md).

## Sub-features

- **Plan mode.** The chat drafts a plan and cannot write files while it plans.
- **Approval.** Only a person approves, and only the text they read.
- **The first implementer.** The host starts one implementer. In an isolate it lands its work on the plan's branch. In a host worktree it pushes that branch itself.
- **Path scopes.** The coordinator, or one of the plan's agents, may ask the host to start an implementer for a path scope, with its own work lane. A start that needs other path scopes is held until they have landed.
- **Landing.** A path scope's implementer asks the host to land its work. Landing moves the plan's branch forward to the lane's head, and the host pushes the branch.
- **The plan's reviewer.** Once an implementer has pushed or landed its work, it asks the host to start a reviewer. The host writes the reviewer's brief. The reviewer judges the work and, once it approves, requests the review of the plan's branch.
- **Stop.** Only a person stops a plan's agents.
- **Merge.** The pull request becomes ready, and can be merged, only at a head the reviewer's finished review covers.
- **The work log.** The agents' messages to each other, and how each run ended.

## How a person reaches it

- In a channel of Ace, choose Plan in the composer, or say yes when the agent asks to plan.
- Approve on the plan's card. Follow the agents on the card and in the Work log tab.
- Stop the agents, or merge, on the card.
- From a shell, `ace watch <channel>` with `--plans` and `--builds` prints the channel's plans and agents.

## How an agent reaches it

- The planning chat drafts the plan with the plan tool, and after approval is the coordinator: it messages the plan's agents.
- The coordinator and the plan's agents ask the host to start another agent. Nobody outside the plan can, and nobody can before approval.
- Each path scope's implementer asks the host to land its work. In an isolate the first implementer does too.
- The plan's reviewer requests the review. Only a finished review in the reviewer's chat makes the pull request ready.
- No agent approves a plan, stops the plan's agents, or merges.

## What shows it worked

- The plan reads "approved" and a branch for the plan exists.
- The plan's card lists each agent with a mark for its state. A landed path scope's implementer is told "Landed" with the head and the branch in its chat, `ace watch` prints it as landed, and the plan's branch on origin holds its commits.
- The card offers Merge only once the reviewer's finished review covers the pull request's head.
- After the merge the card reads "Merged". An agent that landed still reads as landed, and the others as done.

## Gotchas

- Plan implementers and reviewers work unattended. If a command needs permission, the agent skips it. The owner can run it in an attended chat or allow the specific command in the [channel permissions](../../../apps/neuve-cli/SETUP.md#channel-permissions) before starting.

- Approving a plan approves no work. Only dispositions and the review do.
- With **Agent access** on, approval is recorded and the card reads "Not started". Turning it on during a build pauses plan agents. Turning it off lets the host take up the current plan if its approver still has access to agents.
- In a [hosted workspace](hosted-workspace.md) the channel owner can start a plan with Agent access off. Hosted agents cannot request a Neuve review and the workspace has no pull request or merge controls. A channel with no host to build plans always shows "Not started" on approval.
- A review the person starts themself does not make the pull request ready. Only the plan's reviewer's does.
- A lane that has diverged from the plan's branch is refused until its implementer merges the plan's branch in.
- A path scope whose turn ends without landing is marked stopped, and the coordinator is told once. The card's "Stopped" title, with who and when, appears only when a person stops the agents. So stopped does not always mean a person stopped it, which is [open for the owner](../../state-flows/ace/ace.md#open-for-the-owner).
- An agent waiting for a place from the engine reads queued. One whose start waits for other work reads "Needs" with what it needs. Neither is waiting on a person.
- After a person stops the plan's agents, only a person's mention starts them again.
- A refused push keeps the landing and tells the coordinator once. In a hosted workspace, restore repository access and ask the implementer to land again. The [operator handles final review and publication](../../../docs/hosted-workspace.md#review-and-publication).

## Flows behind it

- [Flow from a plan to a merged pull request](../../state-flows/ace/ace.md#flow-from-a-plan-to-a-merged-pull-request).
- [A plan](../../state-flows/ace/ace.md#a-plan) and [the agents of an approved plan](../../state-flows/ace/ace.md#the-agents-of-an-approved-plan).
- [Work lanes](../../state-flows/ace/ace.md#work-lanes).
