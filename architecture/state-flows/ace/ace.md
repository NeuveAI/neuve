# Ace

Ace runs on a personal host or in a [hosted workspace](hosted-workspace.md). The host keeps channels and chats and starts agents in work lanes for an approved plan. The [work lanes record](../../decisions/0018-work-lanes.md) says how a lane is made and found, the [agent control record](../../decisions/0019-agent-control-plane.md) says how the engine admits heavy work, and the [runtime contract record](../../decisions/0017-runtime-contract-and-accounts.md) says how accounts and runtimes are named. This part states what a person or an agent can observe.

**Crosses both products.** The engine in this flow also admits Neuve's heavy work, and the `neuve` command shows its grants; what a person does with it is in [Run heavy work within the machine's capacity](../../feature-map/neuve/run-within-capacity.md). It lives here because the agent control record places it with Ace's agents.

Reach the behaviours here in a channel of the running Ace build. The channel's worker keeps a private log per channel; "worker log" below names an event in it. On a personal host, `ace watch <channel>` prints a channel's plans and agents from a shell.

## Flow from a plan to a merged pull request

```mermaid
flowchart TD
    A["A person chooses Plan, or agrees when the agent asks"] --> B["Plan mode: the agent drafts a plan"]
    B -- "a person approves the draft" --> C{"Build host available?"}
    C -- "no" --> Y["This host cannot start plan agents"]
    C -- "yes, Agent access off" --> D["The host starts the first implementer in a new work lane"]
    C -- "yes, Agent access on" --> X["Not started"]
    X -- "access off, owner approved" --> D
    X -- "access off, teammate approved" --> Z["Channel owner chooses Start work"]
    Z -- "same current version" --> D
    D -- "the plan's branch" --> E["The coordinator may split the plan into path scopes"]
    E -- "one implementer per path scope, each in its own lane" --> F["A path scope's implementer commits and lands on the plan's branch"]
    D -- "first implementer's push or landing" --> P["Plan branch"]
    F -- "landed changes" --> P
    P -- "pushed head where pull requests are enabled" --> G["Draft pull request"]
    P -- "hosted workspace" --> K["Reviewer checks the landed head"]
    K -- "approval, branch, range and proof" --> L["Operator requests Neuve review"]
    G --> H["The reviewer's Neuve review of the pull request's head"]
    H -- "a finished review of that head" --> I["Pull request marked ready"]
    I --> J["A person merges"]
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Plan mode | The person's choice of Plan, or their yes to the agent's request | A draft plan, written only through the plan tool | The draft to the person | Only a person's own top-level chat can enter. The chat is read-only while it plans |
| Approval | A person's approval of the current text | The plan, approver and time | The host checks whether work can start | A changed or replaced plan is refused. An agent cannot approve. Approving a plan approves no work |
| Start work | The channel owner chooses **Start work** on an approved plan blocked by Agent access | `plan-approve` with the same plan ID and hash | The host checks access again when admitting work | Only the current approved version can start. Repeating the request preserves the approval and starts no second implementer |
| First implementer | The approved plan | A work lane cut from the checkout's current commit, a chat no person owns, and a brief | The plan's branch | Agent access must be off and the channel must have a build host. A live earlier start for the same chat receives the revision instead |
| Path scopes | The coordinator's request to start an implementer for a path scope | One implementer and lane per path scope | Each lane's commits | A start that names other path scopes is held until they have landed |
| Landing | A path scope's commits or the isolated first implementer's commits. A first implementer in a host worktree pushes the plan's branch directly | The host advances the plan's branch and tries to push it | Held starts are checked again | If the branches diverge, the implementer merges the plan's branch into the lane and tries again |
| Hosted review | The landed head and a base from `neuve_query` (`source.revision`) or the implementer | The reviewer checks the diff and proof, then reruns the checks | On approval, the [operator receives the branch, exact range and proof](../../../docs/hosted-workspace.md#review-and-publication) | Report defects to the implementer. For later landings, fetch the plan branch and fast-forward to `FETCH_HEAD`. The [hosted worker](../../../apps/neuve-host/src/worker-runtime.ts) has no pull request controls |
| Personal pull request | The plan's branch on origin, pushed by the first implementer or by the host after a landing | A draft, then ready once the reviewer's review covers its head | The pull request to the person | Where enabled, new commits past the reviewed head make a pull request a draft again |
| Merge | A person's merge | The merged pull request; lanes at the merged head are removed | Nothing | Merge is refused until the reviewer has finished a review of that head |

## A plan

```mermaid
stateDiagram-v2
    [*] --> Draft: the agent writes it in Plan mode
    Draft --> Draft: rewritten
    Draft --> Approved: a person approves the current text
    Approved --> Replaced: another plan of the same chat is approved
```

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| A comment stays with the passage selected in the rendered plan | A revision marks the passage changed, removed or ambiguous. A duplicated passage never takes over the comment. The open comment control stays visible while scrolling | [Anchor tests](../../../packages/review-rules/tests/file-lines-anchor.test.ts) exercise edits and repeated lines | [Plan comments](../../../packages/ui/src/components/plan/plan-comments.tsx) |
| Send delivers comments only to the drafting chat | A reply follows its queued parent. If the parent is unsent, hold the reply until the author sends the comment. Show a delivery message only on failure | [Delivery tests](../../../packages/channel/tests/plan-comments.test.ts) cover retries, held replies and their order | [Plan comment delivery](../../../packages/channel/src/plan-comments.ts) |
| Only a person approves a plan, and only the text they read | The plan reads "approved" in `ace watch` | [`plans.test.ts`]: "plan approvals are versioned, human-only, idempotent and confined to the chat" | `approve` in [`plan.ts`]; [`channel.ts`] |
| Plan mode starts only with the person's agreement, after the current turn | "Plan mode will start after this turn." | [`plan-mode.test.ts`]: "Plan mode follows the person's response of %s" | `reconcilePlanEntry` in [`plan-mode.ts`] |
| A planning chat and the chats it started cannot write files, and cannot use `live_canvas` | The call is refused | [`plan-mode.test.ts`]: "the plan tool guard refuses writes in the planning chat and its child" | `planTools` in [`plan-mode.ts`] |
| Approval takes the chat out of Plan mode, once it is idle | The composer leaves Plan | [`plan-exit.test.ts`]: "approval exits immediately once, and a revision exits with its own approval association"; "approval defers while an affected run is busy (descendant: %s)" | `reconcilePlanExit` in [`plan-mode.ts`] |
| Approving a plan approves no work. The pull request becomes ready, and can be merged, only at a head the reviewer's finished review covers | The card offers Merge only then | [`build.test.ts`]: "a plan's pull request follows its pushed and reviewed head through merge" | `mergePull` in [`build.ts`] |

## The agents of an approved plan

```mermaid
stateDiagram-v2
    [*] --> Held: its start names path scopes that have not landed
    Held --> Running: every one has landed
    [*] --> Running: the host starts it
    Running --> Queued: the engine has no free place for an agent
    Queued --> Running: a place is granted
    Running --> Waiting: it asks a person a question
    Waiting --> Running: answered
    Running --> Landed: its lane is on the plan's branch
    Running --> Done: its run ends done
    Running --> Stopped: a person stops the plan's agents, or its run ends without landing
    Running --> Failed: its run failed
    Queued --> Stopped: a person stops the plan's agents
    Waiting --> Stopped: a person stops the plan's agents
    Stopped --> Running: a new run starts in its chat
    Done --> Running: a new run starts in its chat
    Failed --> Running: a new run starts in its chat
```

A new run starts in an agent's chat when a person mentions it or another agent messages it. After a person stops the plan's agents, only a mention starts them again. A merge sets every agent of the plan to done; one that landed still reads as landed.

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| When work starts, the host gives one implementer a chat no person owns and a brief naming its branch and lane | Worker log `build.started`; a branch for the plan | [`build.test.ts`]: "approval starts one ownerless implementer with the marked brief and write access" | `firstStart` and `briefText` in [`build.ts`] |
| A new plan's lane starts from the checkout's current commit | The branch's first parent | [`build.test.ts`]: "a new plan starts from the checkout's HEAD, even when origin's default branch is elsewhere" | `buildWorktree` in [`external-lanes.ts`] |
| With Agent access on, approval records the plan without starting it. Turning access off can start the current plan only if the channel owner approved it | **Not started** explains the setting at approval time or the lack of a build host | [Build checks][`build.test.ts`] cover the latest approval, a teammate's approval and a missing build host | `share` in [`build.ts`] and `unavailableBuildReason` in [`protocol.ts`] |
| With Agent access off, only the channel owner can start the current plan a teammate approved | **Start work** on the approved card or in the **Plan** tab preserves the approver and time | [Card checks](../../../apps/app/tests/hosted.test.tsx) cover a refusal and retry. [Admission checks][`build.test.ts`] cover access changing during the read, duplicate starts, changed text and replaced plans | `plan-approve` in [`channel.ts`] and `approve` in [`plan.ts`] and [`build.ts`] |
| Turning Agent access on during a build pauses new tool calls and agent starts | The current call can finish. Turning access off releases pending work without waking an idle agent | [Pause checks][`build.test.ts`] cover a running shell, pending briefs and messages | `paused` and `share` in [`build.ts`] |
| The coordinator may split an approved plan into path scopes. Nobody outside the plan can ask for an agent, and nobody can before approval | "The implementer for … started." | [`build.test.ts`]: "agent start lets the planning chat split an approved plan"; "agent start refuses the planning chat of an unapproved plan" | `startAgent` in [`build.ts`] |
| A later implementer starts from the plan's branch | Its lane's first commit | [`build.test.ts`]: "a second implementer starts from the plan's branch with the approved settings and its own brief" | `startAgent` in [`build.ts`] |
| A start that names other path scopes is held until they land, and released when they do | Worker log `build.agent.held`, then `build.agent.released`. The card reads "Needs …" | [`build.test.ts`]: "the builds watch shows a path scope held, then started with its needs at the landed head"; "a failed need holds its dependent while independent work starts and releases it after landing" | `startAgent` in [`build.ts`] |
| A path scope lands by moving the plan's branch forward to its lane's head, once | "Landed … on …" | [`build.test.ts`]: "agent_land fast-forwards the plan worktree, pushes the branch, and records the landing once" | `landAgent` in [`build.ts`] |
| With isolates, every implementer lands by compare-and-swap of the plan's branch to the agent's ref. No plan worktree is checked out on the host | "Landed … on …" | [`build.test.ts`]: "with isolates, a plan's lanes are only branches: nothing is checked out on the host"; "with isolates, agent_land moves the plan's branch to the agent's ref by compare-and-swap and pushes it"; "with isolates, landing runs nothing the agent's commit names: a filter driver the host has configured never runs" | `landAgent` in [`build.ts`]; `buildWorktree` in [`external-lanes.ts`] |
| A lane that has diverged from the plan's branch is refused until its implementer merges the plan's branch in | "Merge … into your lane and ask again." | [`build.test.ts`]: "agent_land refuses a divergent lane until its implementer merges the plan branch" | `landAgent` in [`build.ts`] |
| The host pushes the plan's branch after a landing. A refused push keeps the landing and tells the planning chat once. In a hosted workspace, a revision sent to a running implementer keeps the branch and updates the plan title in the notice | Worker log `build.plan.pushed` or `build.plan.push.failed` | [`build.test.ts`]: "agent_land keeps a landing when origin refuses the push and tells the planning chat once" and "a hosted plan retries a failed landing push and gives its reviewer the landed branch and proof range (%s)" | `landAgent` in [`build.ts`] |
| A path scope whose turn ends without landing is stopped, and the coordinator is told once | "Its work has not landed on the plan's branch." | [`build.test.ts`]: "an unlanded path scope tells the planning chat once per turn" | `endRun` in [`build.ts`] |
| An agent that waits for a place from the engine shows as queued and starts when a place frees | Worker log `build.agent.queued`, then `build.agent.admitted` | [`workspace-chat-runtime-production.test.ts`]: "a queued plan agent starts after the first session closes"; "a stopped plan agent leaves the queue without opening a process" | `agentAdmission` in [`build.ts`]; [`bridge.ts`] |
| Only a person stops a plan's agents, and stopping ends the work they started | The card reads "Stopped", with who and when | [`build.test.ts`]: "stop-all ends the build and its child work, and a later approval starts a new agent" | `stop` in [`build.ts`] |
| The read-only work log currently shows the agents' messages to each other, and tells a failed run from a person's stop | The Work log tab | [`build.test.ts`]: "the work log distinguishes a failed run from a person's stop" | `workLog` in [`build.ts`] |

## Chats, questions and permission requests

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| Earlier pages and live events identify the same turn even across a long step. A steer joins that turn. A message queued after the answer starts a new one. | One continuous turn with the same expanded file summary | [Channel history tests](../../../packages/channel/tests/watch-history.test.ts) exercise replay and compaction. [Turn grouping tests](../../../packages/ui/tests/turn-key.test.ts) check the key as steps arrive. | The channel's turn identifier |
| Loading earlier steps preserves the reader's place and the streaming answer. Keeping the same key alone cannot guarantee scroll position when both ends of a tall turn grow. | The row being read stays put | [Scroll position tests](../../../apps/app/tests/scroll-view-place.test.tsx) cover a page above and a row below. They do not prove every draw order inside a single turn. | The scroll view |
| The host's reply clears only the matching draft | Send a draft open in two tabs. Both clear. Repeat after changing a word in the second tab. The edit stays. Leave the channel or Dashboard before confirmation and return after it. Press **Up** in the empty composer. Recall can switch between Chat and Neuve. If you sent the message in Plan or are in Plan now, the mode stays as it is. Check it before resending. A newer draft keeps its model | [Keep two tabs open or change drafts while waiting for confirmation](../../../apps/app/tests/hosted.test.tsx) and [switch the editor to another channel](../../../apps/app/tests/composer-typing.test.tsx). [Only a menu choice persists](../../../apps/app/tests/composer-mode.test.ts). [Recall never enters or leaves Plan](../../../packages/ui/tests/mode-marker.test.ts) | [The sending composer](../../../packages/ui/src/components/composer/chat-composer.tsx) records [recall history](../../../packages/ui/src/hooks/use-history.ts) on send. When confirmation arrives, [the draft hook](../../../packages/ui/src/hooks/use-draft.ts) clears only matching documents. It signals other tabs listening for the same draft through `BroadcastChannel`. Typing or clearing by hand sends no signal |
| A chat whose run waits for the person's answer is marked, and the mark lifts when they answer | The channel's row says "Waiting on you" | [`approvals.test.ts`]: "a person's invocation dismisses both waits and reaches the same chat" covers the mark appearing. **None today** for the mark lifting | [`channel.ts`] |
| A waiting agent of any of the channel's unmerged plans marks the channel's row in the sidebar, as a question does | The channel row says "Waiting on you" | [`layers.test.ts`]: "a channel's row shows every state it is in, the same in the list and on the Dashboard" | `summary` in [`build.ts`]; `wants` in [`row.ts`] |
| A channel's row shows every state the channel is in, the same in the channel list, on the Dashboard and, for what needs the person, in the command palette. What to act on first comes first and alone has the person colour. The open channel leaves out what only asks the person to open it: an answer to give, a failed run and mentions | One line for each thing that needs a person, and a word, a spinner, a count or a dot for the rest. Resting on the row says each in full, or on the Dashboard only what the row doesn't, such as why it is offline | [`layers.test.ts`]: the same test | `row` in [`row.ts`]; [`session-row.tsx`] |
| A channel's row keeps its height as work starts and ends or a message arrives. A long name is cut to make room, and what is going on goes under it only where the name would become too narrow to recognise | The list stays still under the pointer | [`layers.test.ts`]: "a channel's row keeps its height as its states change, and its name stays readable when they crowd it" | [`session-row.tsx`] |
| A channel with something new to read, or a mention, has its name in bold | The row's name | [`layers.test.ts`]: the same test | [`session-row.tsx`] |
| Until its host first answers, the window says in words what it is connecting to, unless the host answers at once | "Connecting to your host…" | [`layers.test.ts`]: "the window says in words that it is connecting until its host answers, but not in the first moment" | `Connecting` in [`app.tsx`] |
| Losing the host says so in a line over the chat, which stays where it was | "Disconnected from your host. Reconnecting…" | [`layers.test.ts`]: "losing the host says so over the chat and leaves it where it was" | [`app.tsx`] |
| A dialog opened from a channel's menu gives the keyboard back to the channel's row, however the menu was opened | Escape closes the dialog and the row has the focus ring | [`layers.test.ts`]: "the button at a row's end opens the row's own menu and leaves the keyboard on the row" | `ContextMenu` in [`context-menu.tsx`] |
| A title bar too narrow for its buttons keeps them in two menus: one for new and open tabs, one for who can use the channel's agents and desktop tools, and its permissions. The second button is tinted and named for what is on, and its menu says why a control can't be used. While the bar still holds them all, the machine's name shortens first and the tabs keep their room | The buttons "Tabs" and "Channel access" | [`layers.test.ts`]: "a narrow title bar keeps every access control and every new tab in two menus, says what is on, and says why one can't be used" | `Bar` in [`layout.tsx`]; [`channel-access.tsx`] |
| The channel list never takes the room a channel needs. In a narrow window its edge stops there, and the width a person chose returns with the room | The list's edge | [`grip.test.ts`]: "in a narrow window the sidebar's edge stops where the channel keeps its own least width, and the width kept comes back with the room" | `LeftResize` in [`components/layout.tsx`]; `--_panel-main` in [`shadcn.css`] |
| On a touch screen every control around the chat is at least 44px each way with nothing over it, down to a 320px window and with larger text | The channel list, title bar, details and Dashboard | [`buttons.test.ts`]: "on a touch screen every control around the chat takes a finger, wide and narrow, also with larger text" | `--spacing-touch` and `--spacing-bar` in [`shadcn.css`] |
| Only a person answers a permission request, and only a person sets whether a chat is attended | An agent's answer is refused | [`approvals.test.ts`]: "approval refusals check the author first and preserve the recorded response"; "attendance changes on a busy chat, persists when omitted, and stays local to the chat" | `requirePerson` in [`approvals.ts`]; the attendance check in [`channel.ts`] |
| The owner changes command rules for an idle channel, including agents on approved plans | The channel header shows the saved permission mode | [The header tests](../../../apps/app/tests/channel-permissions.test.tsx) cover confirmation and stale settings. [Channel tests](../../../packages/channel/tests/permissions.test.ts) exercise a real shell. [Plan tests](../../../packages/channel/tests/build.test.ts) check inheritance and losing grants on return to the host | [Channel access](../../../apps/app/src/channel-access.tsx) reads the settings watch from [the channel](../../../packages/channel/src/channel.ts) |
| The channel checks commands before execution. An Ask rule waits only in an attended chat | The permission request appears in the chat or the agent gets a refusal and can continue | [Channel command tests](../../../apps/neuve-cli/tests/workspace-command-permissions.test.ts) exercise the real Codex program and a Claude subscription fixture, including a new denial on the next turn | [The rule matcher](../../../packages/channel/src/permissions.ts) and [the channel’s permission requests](../../../packages/channel/src/approvals.ts) |
| A runtime asks for permission only when it has tools of its own and supports approval requests, the chat is attended, and the chat is not planning | Request cards in the chat | [`runtime-tools.test.ts`]: "an unattended runtime with its own sandbox is served only the tools that cannot widen it, and told which are withheld"; [`runtime-work.test.ts`]: "plan mode limits tools and workspace access on a $runtimeName runtime" | `approvalPolicy` in [`transcript.ts`] |
| Neuve records when a permission request closes and who answered, pressed Stop or sent a message instead. If no one acted, it records whether the turn ended, the runtime withdrew the request or Neuve restarted | The step's row says "Not answered: the channel restarted" | [`workspace-chat-runtime-approvals.test.ts`] checks what the runtime and a restart leave in storage. [Channel tests](../../../packages/channel/tests/permissions.test.ts) distinguish Stop, a turn ending and shutdown | [`approvals.ts`] records the channel’s requests. [The runtime store](../../../apps/neuve-cli/src/workspace-chat-runtime.ts) closes runtime requests and any left open at restart |
| Watch permission requests separately from the chat. Each chat with requests sends its full list, including closed requests and those of finished subagents. The main chat sends `live` once every request stored when the watch opened has been sent, even if there were none. A request made during the first read may arrive just after `live` as an update. The channel sends every watcher new requests and answers, including those in new chats. The host lets a person allow a readable request without opening its chat. An older host can refuse this watch while the chat keeps streaming | Ace doesn’t show the channel’s permission request list yet | [Channel tests](../../../packages/channel/tests/approvals.test.ts) cover changes during the first read and two readers. [Host tests](../../../apps/neuve-host/tests/permission-requests.test.ts) check readable requests and older hosts | [The channel’s permission request list](../../../packages/channel/src/channel-approvals.ts) reads existing records without creating any |
| Use the message that started the step’s turn. With no matching step, use the latest turn started by the time the request opened. The list includes each message once without attachments. Edits replace its text and deletion clears it. A step can arrive later or disappear after compaction. If the history cannot be read, the channel still sends the requests | Ace doesn’t show messages or steps in a channel-wide list yet | [Permission request tests](../../../packages/channel/tests/approvals.test.ts) compare the list with the chat and check edits, deletion and compaction | [The list](../../../packages/channel/src/channel-approvals.ts) shares [the chat’s turn rule](../../../packages/channel/src/room.ts) and reads the current message and step for each update |
| When a step’s result arrives, link to it and mark a failure only for an allowed step with an error. The list carries no output. The channel can return a history page ending at and including the matching call’s result, even after Stop or when other calls finished first | Ace doesn’t show step results from the list yet | [History tests](../../../packages/channel/tests/watch-history.test.ts) check that a page ends either before or through one entry. [Permission request tests](../../../packages/channel/tests/approvals.test.ts) cover late results | [History pages](../../../packages/channel/src/channel.ts) and [the request schema](../../../packages/channel/src/parse.ts) |
| A permission request from a newer build that this build can't read in full is never allowed. Its channel and every other one stay connected, and a request that only gained fields on its settled state still reads | "This version can’t read this request", with **Deny** and no **Allow** | [`permission-requests.test.ts`](../../../apps/neuve-host/tests/permission-requests.test.ts): "a newer channel's permission requests keep the connection, and one this version can't read is never allowed" | `frameJson` in [`frame.ts`](../../../packages/channel/src/frame.ts) reads each request for both links; `readable` in [`gateway.ts`](../../../apps/neuve-host/src/gateway.ts) refuses the rest |
| A step's result carries the time the channel stored it, the same on every replay. A result that recovery writes after a restart carries the recovery's time. An older channel sends none. No start time is stored, so no step has a duration | The `at` of a `result` event. An opened step that ran shows it | [`channel.test.ts`](../../../packages/channel/tests/channel.test.ts): "tool images stay in storage during live delivery and replay" | `events` in [`channel.ts`]; [`frame.ts`](../../../packages/channel/src/frame.ts) |
| A permission request belongs to the step it names, and a runtime's own work has a different id as a step. One step can have several requests, and a service's prompt has no step | The step's row says who answered and when, and opens to the whole request. A request with no step has its own row where it was asked. A folded turn counts the answers inside it | [`approval.test.tsx`](../../../apps/app/tests/approval.test.tsx): "each settled request is drawn once: on its step, or in its own row where it was asked". [`workspace-chat-runtime-approval-evidence.test.ts`](../../../apps/neuve-cli/tests/workspace-chat-runtime-approval-evidence.test.ts): "a step finds both of its requests, and a server's prompt belongs to no step" | `isRequestFor` in [`approval.ts`](../../../packages/runtime/src/approval.ts); `withRequests` in [`approval-card.ts`](../../../apps/app/src/approval-card.ts) |
| A review requested from a shell that carries its chat's variable, which Ace sets in the shells it starts, is tied to that chat and shows as a review card | A card with links to the batch and the desk | [`workspace-native-review.test.ts`]: "CLI review and vent and MCP proof and query record their owning Ace chats". [`session.test.ts`]: "an Ace chat reaches the Codex process and its restricted shell environment" and [`runtime.test.ts`]: "a Claude Code subprocess inherits its Ace chat" check that the two runtimes pass on a chat's variable they are given. **None today** for Ace setting it, in the worker's shell environment or in a runtime chat's settings | `aceChatEnvironment` in [`identity.ts`] |
| A review requested in any chat of a channel also shows as a card in the main chat, and only the chat that requested it is woken | The same card in both chats | [`review-feed.test.ts`]: "a review requested in another chat shows in the main chat too, and only its own chat is woken" | `share` in [`native-review.ts`] |
| A review that finishes with human-required units waiting on a person brings the Review tab into view, in whichever chat of the channel the person reads, once per review and one at a time, at its batch overview, also from behind another tab or the narrow layout, waiting while the keyboard is in the pane whose front tab it would change, also while the window is in the background, except in a window showing one pane, with requests of one range that share a run counted once; one with none does not, and one stops counting once a person decides its units | The Review tab beside the chat | [`review-card.test.ts`]: "only finished reviews that need a person wait, whichever chat requested them" , "waiting reviews bring the tab forward one at a time, newest first", "requests that share one run's page come forward once", "a decided incomplete review doesn't hide a new run of its range" "only a Review tab a pane shows in front counts as open", "a decided review never brings the tab forward" and "a finished review waits while the keyboard is in the pane it would change". [`review-tab-focus.test.tsx`]: "a click inside the Review tab's pane keeps the waiting review held", "a press on something that takes no focus counts where it lands", "the keyboard falling to the page body lets a held review come forward" and "a window wider than the narrow layout that shows one pane brings the review forward at once". [`review-feed.test.ts`]: "a finished card's undecided count follows the person's decisions" and, for another chat, "a review requested in another chat shows in the main chat too, and only its own chat is woken". [`workspace-native-review.test.ts`]: "finished Records packets supply counts by review lane, open human judgment and completeness" | `finishedReviews`, `reviewInView`, `held` and `nextRaised` in [`review-card.ts`]; the Review tab effect in [`layout.tsx`] and the pane holding the keyboard in [`typing.ts`]; the main chat's cards in each chat's watch in [`channel.ts`] |
| The main chat's copy of another chat's finished card offers no new review | The card's actions | [`review-card-plan.test.ts`]: "only the requesting chat's finished card offers a new review after newer commits" | `reviewCardPlan` in [`ui review.tsx`] |
| A call the channel refused before it began is not a failure. The record of a runtime's own work is never marked so, as the work may have begun first | The step says "Not run", beside who allowed it if someone did, and opens to the reason. Its turn doesn't count it. A call that a person denied says "Denied" instead. A call that a person allows while its plan is paused never starts either, but still says "Failed" and opens to the reason. A step that had not begun when a person pressed Stop says "Stopped", as the engine stores nothing that tells it from one that had | [`transcript.test.ts`](../../../apps/app/tests/transcript.test.ts): "a call the channel says never began is not run and keeps the reason". [`approval.test.tsx`](../../../apps/app/tests/approval.test.tsx): "a step a restart left unanswered says no part of it ran, and one blocked after an answer keeps who allowed it". [`conversation.test.ts`](../../../apps/app/browser/conversation.test.ts): "a step cut short says Stopped and one that never began Not run, as it happens and after a reload" | The `unrun` of a `result` event, from `events` in [`channel.ts`] |
| A step with no result is under way only while its own turn is. A later turn never brings it back, nor a question left without its answer | The step, the details sidebar's sub-agent, the asked review's card and the question | [`transcript.test.ts`](../../../apps/app/tests/transcript.test.ts): "a call with no result is under way only in the turn that is". [`conversation.test.ts`](../../../apps/app/browser/conversation.test.ts): "the details sidebar says of a sub-agent what its step in the chat says". [`plan-enter-card.test.tsx`](../../../apps/app/tests/plan-enter-card.test.tsx): "a question left unanswered in one turn is not asked again in the next" | `underWay` in [`under-way.ts`](../../../apps/app/src/under-way.ts) |
| A finished review with no units for a person is green only when it is complete and covers the branch's newest commit | The colour of the card's state | [`review-card-plan.test.ts`]: "a finished review is green only when it is complete and covers the branch's newest commit" | `reviewCardPlan` in [`ui review.tsx`] |
| A review, plan, build or canvas card has the height the chat kept for it before drawing it. Its state stays whole beside a long title, and a long path breaks inside the card. Like a message, it keeps its size when the browser's text is larger | The card in the chat, at a phone's width and at its widest | [`conversation.test.ts`](../../../apps/app/browser/conversation.test.ts): "each card in each state is as tall as counted and shows its whole state, at a phone's width and at the widest" | `textHeight`, `WrappedText`, `RequestCard` and `StatePill` in [`card.tsx`](../../../packages/ui/src/components/requests/card.tsx) |
| The main chat's agent reads the channel's latest review when it names none; any other chat's agent reads its own | The review's status or result | [`workspace-native-review.test.ts`]: "request-only lookup resolves the chat's latest job/run and the Records watch reports queue and stage progression" | `resolveReview` in [`workspace-native-review.ts`] |
| The main chat's agent is told, with its next request, which review another chat of the channel requested last | The instruction names the review and its branch; it changes only when another chat requests a review | [`channel review.test.ts`]: "the main chat's agent is told which review another chat requested" | The `neuve-review` section in [`review.ts`] |
| A person opens a live canvas beside a chat | The browser gives the canvas its own origin. It cannot read the chat. The app sends canvas values, theme and pointer target names through a message channel. The frame sends positions back. The app checks requested edits. A person can use Ace's controls by keyboard. Outside a text field, a preview ends with its press or key. Typed text stays until it is recorded. Escape gives up a preview. If a drag’s final edit changes neither the values its preview started from nor the values on screen, Ace records nothing and keeps what someone else set meanwhile. A failure in the canvas leaves the chat available | [Chrome canvas tests](../../../apps/app/browser/canvas.test.ts) exercise the canvas tool's own example, keyboard actions on all five controls after a mouse press focuses the slider, a pointer on a control in another window, and shared values after Escape or a drag back to its start. They also exercise document isolation in both directions, edits across windows and render and button errors followed by a chat message | [The app](../../../apps/app/src/panels/canvas.tsx) opens a sandboxed frame. [The local listener](../../../apps/neuve-host/src/app-gateway.ts) lets the frame load [only the built stylesheets and its own script](../../../apps/neuve-host/tests/app-gateway.test.ts) from the app. [The frame](../../../apps/app/src/panels/canvas-frame.ts) renders the agent’s interface |
| A live canvas keeps every recorded change with its author. The channel accepts **Undo** only for your own or an agent's change. **Undo** and **Redo** restore each field only where no later edit to it still stands. From **Changes**, a person can take back anyone's changes by going back to an earlier point. An agent that replaces an interface that has moved on records nothing and gets the current one back | All windows show the change. A partially undone change remains in **Changes** with its author and can still be undone when the remaining fields allow it | [`panels.test.ts`]: "concurrent changes keep both authors and only the last write to a field wins"; "undo restores the floor and interface set by %s in another window"; "the channel refuses Undo of Jo's edit but accepts going back"; "undo keeps Jo's floor"; "undo keeps Jo's floor when Jo undid only the caps"; "Jo can undo the floor when only the cap was redone"; "live_canvas skips the whole stale change and accepts an edit of the returned version". [Undo in the app](../../../apps/app/tests/panel-state.test.ts) covers the step remaining after a partial Undo | `changePanel` and `canvasTool` in [`panels.ts`]; `applyChange` and `takenBack` in [`panel-change.ts`] |
| A teammate’s host lists whether it accepts canvas watches | A chat on an older host still opens with ordinary updates. A host that supports canvases also sends their changes | [Peer watch test](../../../apps/neuve-host/tests/host.test.ts) and [direct service tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) verify that older hosts receive ordinary watch options without the canvas field | [The gateway](../../../apps/neuve-host/src/gateway.ts) reads the flag from the peer’s existing listing |
| An archived canvas stays readable. It accepts no edits or previews. Pointers reach other windows watching the canvas and are never stored | The displayed values stay fixed. A direct edit returns "The channel is archived". Pointers disappear when their window leaves | [Chrome canvas tests](../../../apps/app/browser/canvas.test.ts) exercise a button after archive. [Cloud channel tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) cover the owner and a peer. [Worker tests](../../../apps/neuve-host/tests/host.test.ts) cover direct edits. [Channel tests](../../../packages/channel/tests/panels.test.ts) cover pointer delivery | [The gateway](../../../apps/neuve-host/src/gateway.ts) checks the catalog or listing. [The worker](../../../apps/neuve-host/src/worker.ts) checks direct requests. `panel-pointer` in [`channel.ts`] |

## Work lanes

The [storage flows](sandboxes.md) show how the host maps worktrees and sandboxes to chats and saves their work before cleanup from Settings or chat.

```mermaid
stateDiagram-v2
    [*] --> Present: a chat's first message outside Plan mode, the lane tool, or a plan's start
    Present --> Removed: the channel is archived or deleted, after uncommitted work is saved as a snapshot
    Present --> Kept: a snapshot cannot hold its state, or Git refuses
    Removed --> Present: a chat runs in it again, and the snapshot is restored
    Present --> Removed: a host plan merged and its branch is at the merged head
    Present --> Kept: an isolated plan merged with a host worktree or a saved draft
    Present --> Removed: an isolated plan merged with all the lane’s commits and only its branch remains
```

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| A lane is a Git worktree in the channel's lanes folder, on a branch under the channel's prefix | `git worktree list` | [`host/chat-lanes.test.ts`]: "lane preferences choose new worktree locations and branch namespaces without moving old lanes" | `lanePrefix` and `paths` in [`catalog.ts`]; `buildWorktree` in [`external-lanes.ts`] |
| A chat's lane starts from the checkout's current commit | The lane's first parent | [`channel/chat-lanes.test.ts`]: "a chat lane starts from the checkout's HEAD, even when local main is ahead of origin" | `buildWorktree` in [`external-lanes.ts`] |
| A lanes folder inside the project is refused | The preference is not saved | [`host/chat-lanes.test.ts`]: "a lanes folder inside the project is refused, whichever path names the project" | [`catalog.ts`] |
| A channel's lanes are found from Git's worktree list, the worktree it was given included | Archive, review and a move to the cloud count the same lanes | [`host/chat-lanes.test.ts`]: "a cloud move and a review count the worktree a channel was given, wherever it lives" | `workLanes` in [`projects.ts`] |
| Archive and delete remove every lane the host made, saving uncommitted work as a snapshot first, and keep every branch | A snapshot ref for the branch | [`host/chat-lanes.test.ts`]: "archive removes every lane the host made, saving a draft first, and retains refs/history and repeats safely"; "delete removes every lane it made, saving uncommitted work as a snapshot first, and keeps all branches" | `disposeLanes` and `snapshotLane` in [`manage.ts`] |
| A lane whose state a snapshot cannot hold is kept: a merge in progress, a nested repository, staged changes that differ from its files. A locked lane is kept too | Worker log `lane.retained` with the reason | [`host/chat-lanes.test.ts`]: "archive keeps a lane with a merge in progress, whose state a snapshot can't hold"; "archive keeps a lane holding a nested repository, whose files a snapshot can't hold"; "archive keeps a lane with ${reason}, with a warning" | `disposeLanes` in [`manage.ts`] |
| A removed lane comes back when its chat runs again, with its saved work. A snapshot is never restored onto a branch that moved on | The work is back, uncommitted | [`channel/chat-lanes.test.ts`]: "the named lane build-draft comes back with its saved work (isolated: true)"; "a snapshot of build-draft stays in Git when the branch moves on" | `buildWorktree` in [`external-lanes.ts`] |
| When an isolated plan merges, a host worktree or a draft in either location keeps the lane branch. An interrupted move out of isolation can leave a worktree on the host | The branch remains in Git. The worker logs `build.lane.kept` | [`build.test.ts`]: “with isolates, a moved plan keeps the original branch for a worktree or draft” | `mergePull` in [`build.ts`] checks Git’s worktree path and both refs from `laneSnapshots` in [`external-lanes.ts`] |
| With isolates, an isolate is torn down when its plan merges or stops, and when its channel is archived or deleted. Each clone's uncommitted work, and its HEAD when no branch holds it, leave through the door as a snapshot, kept under a plan lane's branch or else the chat's own name once every clone is saved, then its VM and the chat's refs go, and the place's next isolate restores the snapshot. Every clone gets the submodules the person set up from their mirrors; such a submodule leaves first as its own snapshot, which the folder's points at, and comes back with it | Worker log `isolate.snapshot`, then `isolate.torn.down` | [`isolate.test.ts`]: "teardown sends a lane's uncommitted work and unlanded commits through the door as a snapshot, leaves nothing of the isolate, and the lane's next isolate restores it"; "a chat's own lane is saved under the chat's name, not the branch the host restores its lane folder from, and the chat's next isolate restores it"; "a snapshot ref left by a restore that stopped before deleting it is replaced by the clone's next teardown"; "a folder whose path holds a newline is saved, not taken for two folders that are gone"; "archiving tears down a channel's isolates, leaving no snapshot when every commit is on a branch and nothing is uncommitted"; "a submodule's work leaves as its own snapshot that the lane's points at, and the lane's next isolate restores both"; "a clone gets the submodules the person set up from their mirror, and an untouched one leaves nothing behind"; [`build.test.ts`]: "with isolates, stopping a plan tears down each agent's isolate, and the planning chat is told why one was kept" | `teardown` and `teardownChannel` in [`isolate.ts`]; `mergePull` and `finishStops` in [`build.ts`]; `archive` and `remove` in [`manage.ts`] |
| An isolate whose work can't leave is kept and stopped, with no new snapshot refs: work the door refuses, work one commit on its HEAD can't carry (a stash, commits of another branch or a tag that no branch in the host's mirror holds, a nested repository other than a submodule the person set up, a repository inside an ignored folder, a file staged for removal but on disk), or an earlier snapshot of the place still waiting while the clone holds work. A plan that stops or merges tells its planning chat why, a refused delete says why, and an archive tells whoever archived why. Automatic archiving only logs it. A teardown that fails stops the VM it started | Worker log `isolate.kept` with the reason | [`isolate.test.ts`]: "teardown keeps an isolate whose work the door refuses, and deletes nothing of it"; "teardown keeps an isolate whose work only its own repository holds, and says why"; "a side branch's commits that only the chat's own ref in the mirror holds, as after a failed last push, keep the isolate"; "teardown leaves nothing of a clone whose other branches the host's repository holds and whose ignored folders hold no repository"; "a teardown kept for one folder leaves no snapshot ref of another, so the next teardown saves that folder's newer work"; "a teardown that fails after starting a stopped VM stops it again"; [`build.test.ts`]: "with isolates, stopping a plan tears down each agent's isolate, and the planning chat is told why one was kept"; [`host/chat-lanes.test.ts`]: "deleting or archiving a channel whose isolate is kept says why it was kept" | `teardown` in [`isolate.ts`]; `#tearDown` in [`build.ts`]; `archive` and `remove` in [`manage.ts`] |
| A snapshot left behind by newer commits on its place's branch is not restored, since that would undo them; it stays, and the first shell call in the folder each time the chat's isolate starts says where it waits | Worker log `isolate.snapshot.behind`; the call's output | [`isolate.test.ts`]: "a snapshot left behind by newer commits on its branch is kept, and the first shell call each time the isolate starts says where"; "the notice for a snapshot left behind is said again after the worker restarts"; "after a worker restarts, a clone restored from a snapshot whose ref a stopped restore left is not told the snapshot was left behind, though commits came after it" | `#clone` in [`isolate.ts`] |

## The engine

```mermaid
stateDiagram-v2
    [*] --> Waiting: the pool is full
    [*] --> Held: a place is free
    Waiting --> Held: a place frees, in arrival order
    Held --> [*]: the process that holds the place ends
```

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| One engine per machine admits whole processes into two pools, lane builds and agents, and grants places in arrival order | `neuve jobs` lists each grant and what waits | [`machine-budget.test.ts`]: "pools cap whole processes independently of CPU and grant in arrival order even when a later request outranks the first" | `Pool` in [`scheduler.ts`]; `hostBudget` in [`local.ts`] |
| Each pool's size comes from the machine's threads: four threads per lane build and one per agent | The engine's log gives held, waiting and the pool's size | [`machine-budget.test.ts`]: "pool caps fit whole jobs into the engine's threads and accept positive overrides" | `machinePoolCaps` in [`local.ts`] |
| Any process that asks starts the engine, and the engine exits after its last holder goes | One engine process | [`budget-generations.test.ts`]: "concurrent cold askers share one cap and the engine exits after the last holder dies" | `startEngine` in [`local.ts`] |
| Pool work never runs outside a current engine. An older engine is reported once and waited out | "Waiting for a current runtime engine." | [`budget-generations.test.ts`]: "pool work reports an older host once and waits until a current host can enforce its cap"; "unavailable pool work reports engine startup failure instead of taking the floor" | `admitPoolOnArrival` in [`local.ts`] |
| An agent started inside a lane build or another agent uses that grant. A lane build inside a lane build is refused | "A lane build can't start inside a lane build." | [`workspace-lane-pool.test.ts`]: "pool nesting prevents a second lane from deadlocking and lets agents use their parent's grant" | `poolAdmission` in [`pool.ts`] |
| A place is given back when its holder's connection closes, however the holder ended | The next waiter starts | [`machine-budget.test.ts`]: "engine jobs keep their declarations until their connections close" | [`local.ts`] |

## Accounts and runtimes

These account choices belong to a personal host. A [hosted turn](hosted-workspace.md#a-hosted-turn) uses the team's managed endpoints.

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| A chat names an account, and the account's runtime runs it. A review route names an account the same way | The built-in accounts | [`workspace-chat-runtime-production.test.ts`]: "production sources deliver a worker chat through a fake Claude executable and reject the signed-out account" covers a chat. [`runtime-branch.test.ts`]: "a Claude route on a loop-owning account runs the contract engine through openAttempt" covers a review route's account running its stage on that account's runtime | `DEFAULT_ACCOUNTS` in [`defaults.ts`] |
| An account that is refused is told apart from one that is absent | The readiness answer | [`contract-refused-account.test.ts`]: "a refused account is distinct from absent through lookup, checkTurn, capabilities and readiness" | [`registry.ts`] |

## Open for the owner

| Point | A record or decision says | The code does |
| --- | --- | --- |
| The words of the waiting mark | The [vocabulary](../../../vocabulary.md): "Waiting on you" | A step that waits says "Waiting for an answer" |
| What "stopped" means for an agent | The agent control record: its starter or owner ended | Also a path scope whose turn ended without landing, and a run that ended not done: `endRun` in [`build.ts`] |

The browser pool and starting channel workers under the channel owner remain unimplemented.

[`channel.ts`]: ../../../packages/channel/src/channel.ts
[`protocol.ts`]: ../../../packages/channel/src/protocol.ts
[`plan.ts`]: ../../../packages/channel/src/plan.ts
[`panels.ts`]: ../../../packages/channel/src/panels.ts
[`panel-change.ts`]: ../../../packages/channel/src/panel-change.ts
[`panels.test.ts`]: ../../../packages/channel/tests/panels.test.ts
[`plan-mode.ts`]: ../../../packages/channel/src/plan-mode.ts
[`build.ts`]: ../../../packages/channel/src/build.ts
[`approvals.ts`]: ../../../packages/channel/src/approvals.ts
[`external-lanes.ts`]: ../../../packages/channel/src/external-lanes.ts
[`catalog.ts`]: ../../../apps/neuve-host/src/catalog.ts
[`projects.ts`]: ../../../apps/neuve-host/src/projects.ts
[`manage.ts`]: ../../../apps/neuve-host/src/manage.ts
[`isolate.ts`]: ../../../apps/neuve-host/src/isolate.ts
[`isolate.test.ts`]: ../../../apps/neuve-host/tests/isolate.test.ts
[`transcript.ts`]: ../../../packages/harness/src/chat-runtime/transcript.ts
[`bridge.ts`]: ../../../packages/harness/src/chat-runtime/bridge.ts
[`scheduler.ts`]: ../../../packages/harness/src/budget/scheduler.ts
[`local.ts`]: ../../../packages/harness/src/budget/local.ts
[`pool.ts`]: ../../../packages/harness/src/budget/pool.ts
[`defaults.ts`]: ../../../packages/runtime/src/defaults.ts
[`registry.ts`]: ../../../packages/runtime/src/registry.ts
[`identity.ts`]: ../../../packages/records-core/src/identity.ts
[`plans.test.ts`]: ../../../apps/neuve-host/tests/plans.test.ts
[`host/chat-lanes.test.ts`]: ../../../apps/neuve-host/tests/chat-lanes.test.ts
[`channel/chat-lanes.test.ts`]: ../../../packages/channel/tests/chat-lanes.test.ts
[`plan-mode.test.ts`]: ../../../packages/channel/tests/plan-mode.test.ts
[`plan-exit.test.ts`]: ../../../packages/channel/tests/plan-exit.test.ts
[`build.test.ts`]: ../../../packages/channel/tests/build.test.ts
[`approvals.test.ts`]: ../../../packages/channel/tests/approvals.test.ts
[`workspace-chat-runtime-production.test.ts`]: ../../../apps/neuve-cli/tests/workspace-chat-runtime-production.test.ts
[`workspace-chat-runtime-approvals.test.ts`]: ../../../apps/neuve-cli/tests/workspace-chat-runtime-approvals.test.ts
[`workspace-native-review.test.ts`]: ../../../apps/neuve-cli/tests/workspace-native-review.test.ts
[`workspace-lane-pool.test.ts`]: ../../../apps/neuve-cli/tests/workspace-lane-pool.test.ts
[`machine-budget.test.ts`]: ../../../packages/harness/tests/machine-budget.test.ts
[`budget-generations.test.ts`]: ../../../packages/harness/tests/budget-generations.test.ts
[`contract-refused-account.test.ts`]: ../../../packages/harness/tests/contract-refused-account.test.ts
[`app.tsx`]: ../../../apps/app/src/app.tsx
[`row.ts`]: ../../../apps/app/src/row.ts
[`session-row.tsx`]: ../../../packages/ui/src/components/session-item/session-row.tsx
[`layers.test.ts`]: ../../../apps/app/browser/layers.test.ts
[`layout.tsx`]: ../../../apps/app/src/layout/layout.tsx
[`channel-access.tsx`]: ../../../apps/app/src/channel-access.tsx
[`buttons.test.ts`]: ../../../apps/app/browser/buttons.test.ts
[`grip.test.ts`]: ../../../apps/app/browser/grip.test.ts
[`components/layout.tsx`]: ../../../packages/ui/src/components/layout/layout.tsx
[`context-menu.tsx`]: ../../../packages/ui/src/ui/context-menu.tsx
[`shadcn.css`]: ../../../packages/ui/src/shadcn.css
[`review.ts`]: ../../../packages/channel/src/review.ts
[`channel review.test.ts`]: ../../../packages/channel/tests/review.test.ts
[`review-card.ts`]: ../../../apps/app/src/review-card.ts
[`review-card.test.ts`]: ../../../apps/app/tests/review-card.test.ts
[`review-tab-focus.test.tsx`]: ../../../apps/app/tests/review-tab-focus.test.tsx
[`typing.ts`]: ../../../apps/app/src/layout/typing.ts
[`review-card-plan.test.ts`]: ../../../packages/ui/tests/review-card-plan.test.ts
[`ui review.tsx`]: ../../../packages/ui/src/components/requests/review.tsx
[`native-review.ts`]: ../../../apps/neuve-host/src/native-review.ts
[`review-feed.test.ts`]: ../../../apps/neuve-host/tests/review-feed.test.ts
[`workspace-native-review.ts`]: ../../../apps/neuve-cli/src/workspace-native-review.ts
[`runtime-tools.test.ts`]: ../../../packages/harness/tests/chat-runtime/runtime-tools.test.ts
[`runtime-work.test.ts`]: ../../../packages/harness/tests/chat-runtime/runtime-work.test.ts
[`runtime-branch.test.ts`]: ../../../packages/harness/tests/pi/stages/runtime-branch.test.ts
[`session.test.ts`]: ../../../packages/runtime-codex/tests/session.test.ts
[`runtime.test.ts`]: ../../../packages/runtime-claude/tests/runtime.test.ts
