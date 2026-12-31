# Plan work and have agents build it

A person asks for a plan in Plan mode. With **Agent access** off, the channel owner's approval can start work. Implementers work in their own lanes and bring their changes to the plan's branch for review.

**Crosses both products.** The plan's implementers [read scope](../neuve/read-scope.md) and [record proof](../neuve/record-proof.md) with Neuve. On a personal host, the plan's reviewer [requests a Neuve review](../neuve/start-a-review.md). In a [hosted workspace](hosted-workspace.md), the operator requests it.

## Sub-features

- **Plan mode.** The chat drafts a plan and cannot write files while it plans.
- **Approval.** Only a person approves the exact text they read. The chat stores that text and its hash. Agents read through the channel. The first scope read keeps the approved plan and links the originating issue.
- **Destinations.** The product target lets a person save the plan to the repository, Linear or both. Each chosen copy provides scope. Authorisation covers saving that plan only. Reusing the originating issue versus creating a new one and who performs the write remain open. The read-only review bridge and signed-in plugins are separate from planned GitHub, Linear and Slack sync.
- **The first implementer.** The host starts one implementer. In an isolate it lands its work on the plan's branch. In a host worktree it pushes that branch itself.
- **Path scopes.** The coordinator, or one of the plan's agents, may ask the host to start an implementer for a path scope, with its own work lane. A start that needs other path scopes is held until they have landed.
- **Landing.** Independent paths can start together. Keep dependent work waiting on a failed or stopped prerequisite and tell the coordinator. Git serializes fast-forwards. If the branch moved, merge it into the agent's own lane inside its sandbox and retry. A refused push leaves the landing intact.
- **Personal pull requests.** Restore a missing or behind remote plan branch. After a pull request closes or merges, use a fresh branch and draft for a later landing. A changed head goes back to draft until reviewed. Who else may advance the plan branch remains open.
- **The plan's reviewer.** After pushing or landing work, an implementer asks the host to start a reviewer in a separate lane.
- **Continuing the plan.** Approval permits the plan's normal continuations, including notifying the reviewer and requesting final review after independent approval in each correction cycle. Approval of a plan approves no work. Keep start restrictions, hosted operator duties and human decisions in force. There is no automatic cap on correction cycles or reviews. Without an approved plan, ask first, notify only by agreement and offer a fresh review after new commits.
- **Stop.** Only a person stops a plan's agents.
- **Merge.** On a personal host with pull requests enabled, the person can merge only at a head the reviewer's finished review covers.
- **The work log and agent thread.** Work log is read-only and lists each agent’s work by the time it happened: its steps, which open to what ran and what came back, what it wrote, what it landed, and why a run failed. The [Agent thread](work-in-a-thread.md#sub-features) beside it holds the agents’ conversation and lets people write to them.

## How a person reaches it

- In a channel of Ace, choose Plan in the composer, or say yes when the agent asks to plan.
- Approve on the plan's card. If **Agent access** is on, the card reads **Not started**. The reason records the setting when you approved.
- Turning **Agent access** off can start the current plan if the channel owner approved it. A teammate's approval still needs the owner to choose **Start work** on the approved card or in the **Plan** tab. The approval stays with the teammate.
- Follow the agents on the card and in the Work log tab, and read and write to them in the Agent thread tab. The card opens the Work log and stops the agents.
- On a personal host, `ace watch <channel>` with `--plans` and `--builds` prints the channel's plans and agents.

## How an agent reaches it

- The planning chat drafts the plan with the plan tool, and after approval is the coordinator: it messages the plan's agents.
- The coordinator and the plan's agents ask the host to start another agent. Nobody outside the plan can, and nobody can before approval.
- Each path scope's implementer calls `agent_land`. In an isolate the first implementer does too.
- After landing, the first hosted implementer starts the reviewer with `agent_start` and sends later heads with `agent_message`.
- The hosted reviewer checks the landed head, inspects the proof and reruns the checks. On approval, it [hands the branch, commit range and proof to the operator](../../../docs/hosted-workspace.md#review-and-publication).
- No agent approves a plan, stops the plan's agents, or merges.

## What shows it worked

- Approval records who approved the plan and when. Once work starts, the card lists the first implementer.
- The card shows each agent's state. The implementer sees "Landed" with the head and branch. Check the host's push result separately.
- Where pull requests are enabled, the card offers Merge only once the reviewer's finished review covers the pull request's head.
- After the merge the card reads "Merged". An agent that landed still reads as landed, and the others as done.

## Gotchas

- Plan implementers and reviewers work unattended. If a command needs permission, the agent skips it. The owner can run it in an attended chat or allow the specific command in the [channel permissions](../../../apps/neuve-cli/SETUP.md#channel-permissions) before starting.
- Approving a plan approves no work. Only dispositions and the review do.
- Turning **Agent access** on during a build lets the current tool call finish and pauses new calls. Turning it off releases pending work. An idle agent with nothing pending stays idle.
- A host that cannot start plan agents shows **Not started** even with Agent access off. Hosted workspaces support plan agents but have no pull request or merge controls.
- On a personal host, only the review requested by the plan's reviewer can make a pull request ready.
- A lane that has diverged from the plan's branch is refused until its implementer merges the plan's branch in.
- A path scope whose turn ends without landing is marked stopped, and the coordinator is told once. The card's "Stopped" title, with who and when, appears only when a person stops the agents. So stopped does not always mean a person stopped it, which is [open for the owner](../../state-flows/ace/ace.md#open-for-the-owner).
- An agent waiting for [a place from the engine](../neuve/run-within-capacity.md) reads queued. One whose start waits for other work reads "Needs" with what it needs. Neither is waiting on a person.
- After a person stops the plan's agents, only a person's mention starts them again.
- A refused push keeps the landing. In a hosted workspace the planning chat gets one notice naming the plan, branch and commit. An approved revision can keep the same implementer. [Check which branch the latest plan uses before retrying](../../../docs/hosted-workspace.md#review-and-publication).

## Flows behind it

- [Flow from a plan to a merged pull request](../../state-flows/ace/ace.md#flow-from-a-plan-to-a-merged-pull-request).
- [A plan](../../state-flows/ace/ace.md#a-plan) and [the agents of an approved plan](../../state-flows/ace/ace.md#the-agents-of-an-approved-plan).
- [Work lanes](../../state-flows/ace/ace.md#work-lanes).
