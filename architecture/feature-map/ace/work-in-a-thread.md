# Work with an agent in a thread

A person writes in a thread and an agent works in the chat's work lane, on the model the person chose. When the agent needs an answer or a permission, the chat is marked as waiting on the person until they answer.

## Sub-features

- **A chat and its work lane.** The agent works on its own branch, in a Git worktree or in the chat's own isolate.
- **Questions.** Show model work, tool work and waits separately. Mark a waiting chat and its sidebar row with the question or permission kind. Route a woken chat's question to its sender when appropriate. Otherwise surface it to the caller. An unanswered question waits without timing out the turn. A timer cannot supply an answer.
- **Plan agents.** The target gives a plan’s agents one shared thread. People can join it. Anyone with agent access can mention any plan agent in the main channel, the shared thread or another thread. The agent replies where it was mentioned. A separate read-only work log shows each agent’s work. People with agent access can start plans and wake stopped agents. While revising a plan, its planning chat can message the last approved plan's agents. Eligible plan agents can ask questions across the person's channels under the runtime's tool rules. Thread naming and placement remain open.
- **Live panels.** The target lets local agents build task-specific panels on demand with the UI SDK, beside Review and Diff. When the panel tool is available, guide agents to consider it for visual and interface requests. People and agents can edit together with presence. Keep the thread and work log available.
- **Permission requests.** Show one effect with the full request, working folder, diff or requested scope, escaped hidden characters and raw request, then offer Allow or Deny. Planning stays read-only. Apply [command refusals](../../../apps/neuve-cli/SETUP.md) first. Ambiguous commands require Ask even under Full access and are skipped unattended.
- **History.** Name actions and stored results consistently, only once they occur. Show the actor when known and stored dates and times in the reader’s time zone. Leave unknown durations unstated. Preserve scroll position, expansion and streaming output when loading older turns.
- **Archive and return.** Archiving a channel removes the lanes the host made in it and keeps their branches. Uncommitted work is saved first, and comes back when the channel is unarchived and the chat runs again.
- **Review cards.** A review requested in a chat shows there and in the channel's main chat, with links to the batch and the desk. When it finishes with human-required units waiting, the Review tab opens at its batch overview. The review itself is Neuve's: [Start a review and get review units to decide](../neuve/start-a-review.md).

## How a person reaches it

- Write in a thread of a coding channel in Ace. Choose the model in the composer.
- To [work together in a hosted workspace](hosted-workspace.md), open the team's link. Archive and review cards below are available on a personal host.
- Answer a question or a request on its card in the chat.

## How an agent reaches it

- The chat's tools run in its work lane. [The host's sandbox choice](manage-sandboxes.md) determines where a new channel runs.
- Raise a question, or a permission request, and wait. An agent cannot answer a permission request or set whether a chat is attended.

## What shows it worked

- When you load earlier messages, keep your place in the conversation. Expanded turns and file summaries stay open, and an answer that is streaming stays visible. A long pause inside a step does not split a turn.
- When your browser receives confirmation, the composer clears the sent message even if you left the channel and came back. Newer words stay in place. Press **Up** in the empty composer to recall the message. Check the mode before sending again. Recall can switch between Chat and Neuve. It never switches into or out of Plan.
- The channel's Diff shows the agent's changes. On a host using worktrees, `git worktree list` shows the lane.
- While a chat waits, its channel's row in the sidebar carries a mark labelled "Needs you: the agent is waiting for your answer". It lifts when the person answers.
- After a channel is archived, each lane's branch is still there. Once it is unarchived, running a chat again brings its lane back with its uncommitted work.

## Gotchas

- A runtime asks for permission only when it has tools of its own and supports such requests, the chat is attended, and the chat is not planning.
- A request left open when the runtime ends, or when Neuve restarts, is closed with its reason.
- The composer is not available while the channel is archived.
- A lane whose state a snapshot cannot hold is kept on archive, not removed: a merge in progress, a nested repository, staged changes that differ from its files, or a locked lane.
- Saved work is never restored onto a branch that has moved on.
- A lanes folder inside the project is refused.
- A stopped sandbox keeps its files and counts toward the storage budget. [Manage storage in Settings](manage-sandboxes.md#how-a-person-reaches-it) or [ask the main agent](manage-sandboxes.md#how-an-agent-reaches-it) to free space or raise the budget.
- The app's words for the waiting mark differ from the vocabulary's "Waiting on you", which is [open for the owner](../../state-flows/ace/ace.md#open-for-the-owner).

## Flows behind it

- [Chats, questions and permission requests](../../state-flows/ace/ace.md#chats-questions-and-permission-requests).
- [Work lanes](../../state-flows/ace/ace.md#work-lanes).
- [A hosted turn](../../state-flows/ace/hosted-workspace.md#a-hosted-turn).
- [Accounts and runtimes](../../state-flows/ace/ace.md#accounts-and-runtimes).
