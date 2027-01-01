# Work with an agent in a thread

A person writes in a thread and an agent works in the chat's work lane, on the model the person chose. When the agent needs an answer or a permission, the chat is marked as waiting on the person until they answer.

## Sub-features

- **A chat and its work lane.** The agent works on its own branch, in a Git worktree or in the chat's own isolate.
- **Questions.** Show model work, tool work and waits separately. Mark a waiting chat and its sidebar row with the question or permission kind. Route a woken chat's question to its sender when appropriate. Otherwise surface it to the caller. An unanswered question waits without timing out the turn. A timer cannot supply an answer.
- **Plan agents.** The channel’s plans share one **Agent thread** tab beside **Work log**. People write there with the channel’s composer. Anyone with agent access can mention a plan agent in a chat or in the agent thread. In the agent thread, mentioning Neuve asks the planning chat. The agent replies where it was mentioned. A message without an agent mention starts no run. The read-only work log shows each agent’s work and failures. People with agent access can start plans and wake stopped agents. While revising a plan, its planning chat can message the last approved plan's agents. Eligible plan agents can ask questions across the person's channels under the runtime's tool rules.
- **Live canvas.** Ask to see or try how something behaves, and the agent builds a small interface beside the chat that people and agents change together. Agents build it with Ace's own controls. **Undo** and **Redo** step through changes. **Changes** shows edits with their authors and who kept suggestions. Hold **Compare** to see the values without the suggestion. Choose **Keep** or **Put back**. **Point** opens a question beside the part you pick. If the part goes away before you send, your words wait for the next part you pick. When a canvas button offers words, read them below the canvas and choose **Start** to send them or **Cancel** to give them up. Other people's pointers show their names. Guide agents to consider the canvas tool for visual and interface requests. Keep the thread and work log available.
- **Permission requests.** The Permission requests tab lists every one in the channel under the message that led to it, with the answer, who gave it and when. Filter the list to what was allowed, denied or not answered. Answer a readable request there without opening its chat, or go to its step while the chat still holds it. Requests whose step is gone still list. Show one effect with the full request, working folder, diff or requested scope, escaped hidden characters and raw request, then offer Allow or Deny. Planning stays read-only. Apply [command refusals](../../../apps/neuve-cli/SETUP.md) first. Ambiguous commands require Ask even under Full access and are skipped unattended.
- **History.** Name actions and stored results consistently, only once they occur. Show the actor when known and stored dates and times in the reader’s time zone. Leave unknown durations unstated. Preserve scroll position, expansion and streaming output when loading older turns.
- **Archive and return.** Archiving a channel removes the lanes the host made in it and keeps their branches. Uncommitted work is saved first, and comes back when the channel is unarchived and the chat runs again.
- **Review cards.** A review requested in a chat shows there and in the channel's main chat, with links to the batch and the desk. When it finishes with human-required units waiting, the Review tab opens at its batch overview. The review itself is Neuve's: [Start a review and get review units to decide](../neuve/start-a-review.md).

## How a person reaches it

- Write in a thread of a coding channel in Ace. Choose the model in the composer.
- To [work together in a hosted workspace](hosted-workspace.md), open the team's link. Archive and review cards below are available on a personal host.
- Answer a question or a request on its card in the chat.
- Fold or open a plan, build, review or live canvas card from its top line. The newest card and any card that needs you start open. A folded card keeps its state and its main button in view.
- Read a chat from the keyboard. **Tab** stops at the chat once, on the newest message in view or where you last were. **Up** and **Down** move between messages and cards, **Left** and **Right** between the buttons and links on one, and **Tab** leaves.
- Search channels, tabs and actions with the magnifier beside your account in the navigation, also on a phone.
- On a touch screen, tap a message for **More**, which holds everything its buttons do. In the channel list, hold a finger on a row or hover over it with a mouse to find its options when available. Hold a finger on a tab to open its menu. On a phone, choosing a channel closes the list. The page bar keeps its icons and hides labels as room runs out.
- On a narrow title bar, **Tabs** opens new tabs or switches between open ones. **Channel access** shows where the channel runs and holds **Agent access**, **Channel desktop tools** where available, **Permissions**, and **Copy channel link** in a hosted workspace. With a project open, the window title names the page or channel.
- Choose **Remove project…** from the project picker when offered.
- Open a live canvas from its card in the chat, or from **New tab**. Everyone who can open the channel can see all its canvases, change their values and undo. **Undo** takes back your own latest change, a suggestion you kept, or a direct agent edit. Choosing a line in **Changes** goes back to that point, other people's later changes included.

## How an agent reaches it

- The chat's tools run in its work lane. [The host's sandbox choice](manage-sandboxes.md) determines where a new channel runs.
- Build, read or change a live canvas, or suggest values for a person to keep. In `preview()`, `change()` and `change.ops`, write to the paths of the fields that changed. The agent's tool reaches only the canvases of its own channel: no file, command or address. A planning chat does not have it.
- Raise a question, or a permission request, and wait. An agent cannot answer a permission request or set whether a chat is attended.

## What shows it worked

- When you load earlier messages, keep your place in the conversation. Expanded turns and file summaries stay open, and an answer that is streaming stays visible. A long pause inside a step does not split a turn.
- When your browser receives confirmation, the composer clears the sent message even if you left the channel and came back. Newer words stay in place. Press **Up** in the empty composer to recall the message. Check the mode before sending again. Recall can switch between Chat and Neuve. It never switches into or out of Plan.
- The channel's Diff shows the agent's changes, **Stacked** with the old and new line numbers or **Split** side by side. Files are listed under Uncommitted, Untracked and Committed, in that order. Mark a file viewed to fold it. The mark is yours, in this browser, stays when the file is committed as it is, and goes if the file changes. Lines wrap until you turn **Wrap** off, and the unchanged lines between changes open 20 at a time or all at once, and stay open when you fold the file. On a host using worktrees, `git worktree list` shows the lane.
- A step’s line says what it did only once it did it. A command that a person refused keeps its name and says who denied it, one waiting for a permission request says “Waiting for an answer”, and the line for the whole turn counts only the steps that ran. A step that a person, a restart or another agent’s message cut short says “Stopped”, never “Failed”, and the turn counts it apart. A step that never began says “Not run” and opens to the reason: a command Ace blocks, a call that names a missing tool or has invalid input, or one that a restart or another agent’s message kept from beginning. If a person had allowed it, the step says both. A step still waiting for permission when the channel restarted never began either, and says that the restart left it unanswered. A sub-agent that was cut short or never began says so in the details sidebar too. When Ace has no result for a step, its line says nothing about how it ended.
- A screen reader hears once that a reply finished, that a question is asked and that a permission is requested. It hears nothing about replies the chat already held. A question or request still waiting is told each time the chat opens.
- The channel list and Dashboard can say "Waiting on you" when a run you started or an agent on an unmerged plan needs an answer. The mark can disappear while your run still waits. The list leaves it off the open channel's row.
- A row asks only for what you can do. Review units that need a person and a pull request ready to merge ask the channel's owner. In a teammate's channel, the Dashboard says them in plain ink and the list keeps them for the card you see when you rest on the row. A channel that is offline, starting or stopping shows only that word, and its card says the rest. A stopped one shows "Stopped" and still asks.
- **Channels** in the navigation counts the channels, in every project, whose rows ask you for something. A folded group counts its own, and the command palette shows the first thing each asks. Archived channels ask for nothing. A pull request ready to merge counts only while its channel is in the list, because Ace asks GitHub only about those: the project you picked, your pinned channels, or every project under **All Projects**.
- A row says "Plan ready" when a plan in your channel waits for approval. **All Projects** lists each project's ten latest channels, and any older one that needs you.
- Under **Pick back up** on the Dashboard, plans in your channels that wait for approval stand first. **Continue** opens the chat that wrote the plan, whichever tab the channel was left on. A channel whose pull request is already listed there shows only the pull request. Plans in a channel whose agents run in a hosted service or the cloud, or whose host can't be reached, are not listed. A channel that came back from a hosted service lists its waiting plans again once it is opened.
- An issue or pull request that a channel works on names the channel, and **Continue** opens it. A channel works on the pull request its lane pushed and on the items it was started on. Yours wins over a teammate's.
- With GitHub names available, **Here** in the details or **Channel access** names the other people in the channel and says who is away. Their pictures appear beside the tabs when there's room.
- You can try a value privately before sharing it and press Escape to give it up. A recorded change shows for everyone who has the canvas open. What a person undid stays away when the agent changes the canvas again. A suggestion becomes part of the canvas when someone keeps it. An applied write to a value it covers drops the suggestion, even if the value stays the same.
- After a channel is archived, each lane's branch is still there. Once it is unarchived, running a chat again brings its lane back with its uncommitted work.

## Gotchas

- A runtime asks for permission only when it has tools of its own and supports such requests, the chat is attended, and the chat is not planning.
- A request left open when the runtime ends, or when Neuve restarts, is closed with its reason.
- The composer is not available while the channel is archived, and its live canvases cannot be changed.
- With [Agent access](hosted-workspace.md) off, teammates can still change a live canvas and keep or put back a suggestion, since that starts no agent.
- The browser runs each live canvas in a sandboxed frame. The agent’s code can read the canvas values and ask to change them. It cannot read the surrounding chat. If it fails, the error stays in the tab and the chat still works.
- A lane whose state a snapshot cannot hold is kept on archive, not removed: a merge in progress, a nested repository, staged changes that differ from its files, or a locked lane.
- Saved work is never restored onto a branch that has moved on.
- A lanes folder inside the project is refused.
- A stopped sandbox keeps its files and counts toward the storage budget. [Manage storage in Settings](manage-sandboxes.md#how-a-person-reaches-it) or [ask the main agent](manage-sandboxes.md#how-an-agent-reaches-it) to free space or raise the budget.
- A step awaiting permission says "Waiting for an answer", which differs from the vocabulary's "Waiting on you" and is [open for the owner](../../state-flows/ace/ace.md#open-for-the-owner).

## Flows behind it

- [Chats, questions and permission requests](../../state-flows/ace/ace.md#chats-questions-and-permission-requests).
- [Work lanes](../../state-flows/ace/ace.md#work-lanes).
- [A hosted turn](../../state-flows/ace/hosted-workspace.md#a-hosted-turn).
- [Accounts and runtimes](../../state-flows/ace/ace.md#accounts-and-runtimes).
