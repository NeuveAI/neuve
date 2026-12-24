# Hosted workspace

[Work together in a hosted workspace](../../feature-map/ace/hosted-workspace.md) follows one project through one team's HTTPS address. The [hosted workspace decision](../../../process/decisions.md#hosted-workspaces) puts the shared sandbox on the server even when just one person is present. The browser watches the work. The channel worker owns the session, agent loop and model calls. Each chat gets its own guest for shell and file tools.

## Sign-in and membership

```mermaid
stateDiagram-v2
    [*] --> Checking : open team or channel link
    Checking --> Connected : valid member session
    Checking --> SignIn : no session
    SignIn --> Connected : provider verifies a member
    SignIn --> Denied : account outside the team
    Denied --> SignIn : try another account
    Connected --> Checking : reconnect
    Connected --> SignIn : session ends
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Open | A browser visit or a link pasted into local Ace | The team's origin and optional channel | The browser checks `/ws` | A hosted sign-in response offers the configured provider. A network failure waits for the server |
| Admit | A browser-bound callback and a GitHub account number or OpenID Connect issuer and subject | A session for a member | The gateway identifies the person on the socket | A callback is spent once. If the account isn't a member, ask the [team owner or workspace operator to add it](../../../docs/hosted-workspace.md#invite-a-teammate) |
| Open the project | A live session | This project's hosted channels | The requested channel, or the last one for a plain address | A broken or inaccessible channel link opens nothing. A different person signing in clears the previous person's local message drafts |
| End a session | Sign-out, expiry, removal or controller restart | Closed sockets | On return to sign-in, the browser clears local message drafts. Channel history, saved plan comments and the guest's saved files remain | Sign-out ends one session. Removal ends all sessions for that identity. Restarting the controller ends every session |

| Behaviour | How to reach it | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- | --- |
| The local app opens the same destination without handing over local access | Paste a link on Welcome or in Team settings | A separate browser page opens at the team's address | [Team link checks](../../../apps/app/tests/team-link.test.tsx) cover rejected links and the browser opener | [`parseTeamLink`](../../../apps/app/src/team-link.ts) and [OpenTeamLink](../../../apps/app/src/team-setup.tsx) |
| Account names and links grant nothing | Try a different account, then return to the same link | Only the admitted identity sees the channel | [Callback and identity checks][login-tests] and [linked channel and draft checks][app-tests] | [`hostedAccess`][login] and [`enter` in the browser](../../../apps/app/src/hosted.ts) |
| The team owner confirms the account before admitting a person | Choose **Invite teammate**, find the GitHub account and confirm it | Membership survives restart. A reused username inherits no access | [Confirmation and removal checks](../../../apps/app/tests/team-members.test.tsx) and [roster checks][login-tests] | [`githubMembers`](../../../apps/neuve-cli/src/hosted-members.ts) binds the roster to owner, origin and project |
| Revocation reaches open pages | Remove a teammate in Ace or atomically replace the operator's membership list | Only the removed person's sockets close on a valid update. An invalid settings file ends all sessions | [Replacement and expiry checks][login-tests] | [`readPrivate`](../../../apps/neuve-cli/src/hosted-members.ts) retries a file replaced during a read. [`refresh`][login] rechecks sessions |

## A hosted turn

```mermaid
flowchart TD
    A["Signed-in member"] -->|message| B{"Asks an agent?"}
    B -->|Chat only| C["Channel history"]
    B -->|request| D["Check channel access and team model"]
    D -->|refusal| E["Keep the draft"]
    D -->|accepted turn| F["Channel worker"]
    F -->|unattended command needs permission| I["Skip command"]
    I -->|explain why| F
    F -->|question or attended approval| G["Waiting for an answer"]
    G -->|permitted answer| F
    F -->|shell or file call| H["Chat's guest"]
    H -->|tool result| F
    F -->|events and result| C
    C -->|history on reconnect| A
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Authorize | A session and an action on a channel | A request attributed to the verified person | The channel checks who may act | The creator owns the channel. Only the owner can change Agent access. Teammates can always use Chat |
| Choose a model | A requested model or the team default | An allowed endpoint | The worker checks the route again before dispatch | A missing policy or withdrawn route blocks model work. Chat history remains available |
| Confirm a send | The host accepts a message | The message joins the channel history | When the browser receives confirmation, [the sender’s open tabs clear only the matching draft](ace.md#chats-questions-and-permission-requests) | A refusal or a lost reply leaves the draft in the signed-in browser. Check history before retrying. [Returning to sign-in clears local drafts](#sign-in-and-membership) |
| Run | An admitted request | Events in the channel log | Updates to everyone watching | An attended turn can wait for a decision. [Unattended agents skip commands that need permission](../../../packages/channel/src/approvals.ts). Turning off Agent access restricts the next action. [Plan starts](ace.md#the-agents-of-an-approved-plan) have a separate rule |
| Disconnect | A closed connection | Its watches stop | A member reconnects to the stored history and live updates | The worker retires only when idle. Reopening a channel submits no new turn |

| Behaviour | How to reach it | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- | --- |
| Membership and Agent access are separate | As a teammate, ask before and after the owner enables Agent access | Chat works both times. Asking, stopping and answering require access | [Verified author, command denial and stop checks][gateway-tests] | [`requireHostedAccess`](../../../apps/neuve-host/src/hosted-access.ts) and [`#mayInvoke` in the channel](../../../packages/channel/src/channel.ts) |
| Dashboard waits for the host to create the channel | Start a channel, leave Dashboard and let creation fail | The words are still there when you return | [Hold or refuse channel creation][app-tests] | [Dashboard keeps the submitted document](../../../apps/app/src/dashboard.tsx). If creation succeeds but the agent refuses the prompt, [the app carries it into the new channel](../../../apps/app/src/app.tsx) |
| Earlier messages keep their authors | Reopen a chat after a controller restart | Ace uses the sender's current name. Without it, Ace uses the latest verified name saved for that sender in the loaded messages, or **Teammate** if none is available | [Message replay checks](../../../packages/channel/tests/channel.test.ts) and [sender display checks][app-tests] | [Saved names](../../../packages/channel/src/room.ts) and [`chatNames`](../../../apps/app/src/timeline.ts) |
| Saving a plan comment and asking the agent are separate | Highlight plan text, write a comment and choose **Comment** | A teammate sees the comment on the plan while its author still sees **Send 1 comment** | [Comment and delivery checks](../../../packages/channel/tests/plan-comments.test.ts) and [send button checks](../../../apps/app/tests/plan-send-control.test.tsx) | [The Plan tab](../../../apps/app/src/panels/plan.tsx) makes separate [`plan-comment` and `plan-comments-send` requests](../../../packages/channel/src/protocol.ts) |
| Pending plan messages keep their speaker | Resume an interrupted mention, plan revision or stop | The agent sees the original name or "A teammate" for older messages without a name | [Speaker and stop checks][build-tests] | [Plan delivery][build] and [message labels](../../../packages/channel/src/room.ts) |
| Personal accounts never supply a missing team model | Withdraw an endpoint, then restore policy and choose **Check again** | A refused prompt stays editable. Further tool rounds cannot use the withdrawn route | [Model checks](../../../apps/neuve-cli/tests/workspace-models.test.ts), [dispatch checks](../../../packages/channel/tests/routing.test.ts) and [draft checks][app-tests] | [Managed routes](../../decisions/0008-model-routes-and-budgets.md#choose-a-deployment) |
| An accepted turn outlives the browser | Close the last page during work and reopen the same channel link | The result or pending request appears in the same conversation | A premature `worker.exit` with reason `idle` while work is live. [Gateway checks][gateway-tests] exercise replay and permissions on reconnect | [`serve` and idle retirement][worker]. The [deployment check](../../../docs/hosted-workspace.md#linux-service) exercises the whole route |

## The chat's guest

```mermaid
stateDiagram-v2
    [*] --> Waiting : first call
    Waiting --> Running : grant and verified boot
    Waiting --> Failed : guest cannot start
    Running --> Saving : idle after the last call
    Saving --> Stopping : save settles or shutdown cuts it short
    Running --> Stopping : worker or grant lost
    Stopping --> Stopped : exit confirmed
    Stopping --> Kept : exit unconfirmed
    Stopped --> Waiting : next call reuses disk
    Stopped --> Removed : teardown saves work
    Stopped --> Kept : work cannot be saved
    Kept --> Waiting : reopen after confirming the guest stopped
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Start | Calls for one chat | One guest after an agent pool grant | Tools operate on the assigned checkout or lane | Concurrent starts share the guest. Failure runs no command in a host folder |
| Save | Shell completion or the end of the turn | Commits and a working tree sent through the door | Git refs for the chat and its Diff | Idle stops the VM and retains its disk. Shutdown allows a limited time for a save already in progress. Even when a shell command succeeds, a failed save can leave the latest draft only on disk |
| Land | A plan implementer's `agent_land` | The controller's plan branch includes the commit | The host refreshes the plan's mirrors and attempts the remote push | If the lane diverged, fetch the plan branch from `origin`, merge `FETCH_HEAD` into the lane, rerun checks, record proof and land again |
| Recover | Retained project, refs, channel state and disks | One controller with the same history | A new worker lists the channel's guests and stops those it can verify are running | If the worker cannot list guests or confirm a stop, it logs `isolate.recover.failed` and exits. [Controller replacement](../../../docs/hosted-workspace.md#replace-or-roll-back-the-controller) requires a drain and fresh sign-in |

| Behaviour | How to reach it | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- | --- |
| Guest tools stay isolated | Start two chats on the [Linux service](../../../docs/hosted-workspace.md#linux-service) | Separate guests with no network or controller credentials. No host fallback | [Guest and boot checks][runtime-tests] and [refused host conversion](../../../apps/neuve-host/tests/chat-lanes.test.ts) | [Guest launcher](../../../apps/neuve-host/guest/guest.py) and [`requireHostedIsolation`](../../../apps/neuve-host/src/host-config.ts) |
| A hosted agent can read scope and record proof for its lane | Run `neuve query`, `neuve proof record` or `neuve proof list` there | The controller handles the request. [Final review belongs to the operator](../../../docs/hosted-workspace.md#review-and-publication). Guest review and feedback commands are unavailable | [Guest command checks][guest-tests] | [`answerNeuve`](../../../apps/neuve-host/src/isolate-neuve.ts) |
| A hosted plan agent can fetch later landings | Open its assigned lane or fetch the plan branch after a landing | The implementer or reviewer sees the plan's head. Its mirror receives no unrelated plan update | [Late start and reopen checks][guest-tests] and [plan membership checks][build-tests] | [`isolatePlanRef`][build] and [clone and landing updates][isolate] |
| Arrival on the controller and delivery to the remote are separate | After an access failure, restore access and [retry the lane or plan push](../../../docs/hosted-workspace.md#review-and-publication) | `isolate.arrived` records arrival. `build.plan.push.failed` leaves the landed commit in place. The notice and the planning chat use the same build to find the implementer. A revision can keep that build. A different branch needs the operator to retry. `isolate.outbox.pushed` or `build.plan.pushed` confirms the push | [Lane push checks][guest-tests] and [plan push and reviewer handoff checks][build-tests] | [`bringIn` and `forwardOutbox`](../../../apps/neuve-host/src/arrivals.ts) and [`landAgent`][build] |
| A lane push can remain in the outbox at shutdown | Stop the worker during a push and reopen the same lane | The next turn can forward an unchecked fast-forward with a complete guest log. If the controller recorded the attempt, it checks whether the commit already arrived. For an unconfirmed push, [check the remote](../../../docs/hosted-workspace.md#review-and-publication) and push again only if the commit is missing and still wanted. The host leaves Git locks intact and never automatically replays an incomplete entry or a request to replace history. Only the chat holding the lane can retry. To replace history, it must also be the approved plan's coordinator. An intact rollback sets the base even if the config is locked. A saved commit alone can prevent a repeat push. A gap or a cut entry breaks the sequence of pushes. Neither a status check nor several ordinary pushes in one command can then replace a teammate’s work. If the last push shares a line with a partial entry, the host tries to save its commit on a recovery branch and asks the chat to check the remote before retrying. A later complete push still has to pass Git’s normal fast-forward check | [Shutdown and retry checks](../../../apps/neuve-host/tests/arrivals.test.ts) and [restart and commit recovery checks][guest-tests] | [`forwardOutbox`](../../../apps/neuve-host/src/arrivals.ts) and [the guest's outbox][isolate] |
| A refused commit survives an amendment | Amend the lane before or after a push is refused, then reopen the guest | Before checking a live push, the controller saves its tip in the clone's Git mirror and syncs the directory. If the write fails, the host skips sending. The next check can send an ordinary push if the chat still holds the lane. When Git rejects the branch update, the hosted chat is told to merge newer work and check the branch rules. With no definitive reply, the first notice and later checks ask the chat to check the remote, even if recovery is blocked. After a handoff, only the chat holding the lane can retry. Replacing history requires a new request. A refusal saves the commit on a [local recovery branch](../../../docs/hosted-workspace.md#review-and-publication) and resets the outbox to the latest known remote tip, fetching a teammate's commit if needed. A branch conflict keeps both tips. A conflict or an unreadable push log blocks the command at startup. During a later check the chat sees both the command result and the problem to fix. The guest stays until the work is safe. Only a new push can publish refused work | [Reopen, change coordinator and recover locked work][guest-tests] and [amendment, locked restart and branch collision checks](../../../apps/neuve-host/tests/arrivals.test.ts) | [The controller's push record and recovery command][isolate] and [rollback](../../../apps/neuve-host/src/arrivals.ts) |
| Reading a notice or changing roles cannot authorize a refused push | Close the worker during a channel write failure or change the coordinator and make a plain push on top of a refused rewrite | The remote stays unchanged. The controller keeps its record until it confirms the push or rolls it back. A missing notice or a failed recovery branch write cannot turn a refusal into permission to publish | [Failed writes, role changes and restart][guest-tests] | [Outbox handling][isolate] and [notice delivery](../../../apps/neuve-host/src/push-outcomes.ts) |
| An unreadable or damaged record blocks one guest | Reopen a channel with an invalid or unreadable `machine.json` or `pid`, a missing `machine.json` or a running guest whose `pid` is missing or wrong | `isolate.recover.unavailable` identifies the chat. Its shell and file calls fail and log `isolate.unavailable`. The disk remains and other chats can work | [Record access and kernel error checks](../../../apps/neuve-host/guest/test_guest.py) and [recovery checks][runtime-tests] | [Guest inventory](../../../apps/neuve-host/guest/guest.py) and [`recover`][isolate] |
| Idle stop keeps the disk | Edit a file, let the guest stop and reopen the chat | The draft returns. [Retry a failed save and verify the controller's copy](../../../docs/hosted-workspace.md#replace-or-roll-back-the-controller) before retiring the guest | `isolate.push.failed`, `isolate.work.unsent` or `isolate.cut` even after a clean exit. A draft timeout also fails the [shutdown receipt](../../../apps/neuve-host/src/worker-close.ts) | [Idle save and unreadable draft checks][guest-tests], [controller replacement check][runtime-tests] and [`idle` and `close`][isolate] |
| A worker keeps the guest's place in the [agent pool](ace.md#the-engine) until it confirms exit | Start a worker with a guest still running or let a chat go idle | `isolate.stop.forced` confirms exit, frees any place held and lets recovery continue. `isolate.stop.failed` leaves the stop unconfirmed | If the worker forced a stop or still cannot confirm exit at shutdown, it logs `worker.isolates.close.failed` and writes a failed receipt | [Stop and recovery checks][runtime-tests], [`stopGuest`][isolate] and [worker shutdown][worker] |
| The guest monitor can outlive the worker | The worker exits or loses its grant before the guest stops | The monitor asks that guest to shut down. If the guest fails to connect during startup, the boot process closes the stream and waits for exit before escalating. A clean exit adds no warning | A forced or unconfirmed stop leaves a [timestamped warning](../../../docs/hosted-workspace.md#replace-or-roll-back-the-controller) outside the guest. The missing worker cannot report its own shutdown | [Worker loss and replacement checks](../../../apps/neuve-host/guest/test_guest.py) and [the guest monitor](../../../apps/neuve-host/guest/guest.py) |
| Cleanup never publishes a chat's queued push | Queue a push, amend its commit before delivery and archive the channel | If the snapshot and the controller's branches and tags miss the queued commit, the host keeps the guest and reports `isolate.kept`. A missing reflog does not hide the queued tip. If Git cannot inspect the outbox, cleanup keeps the guest until it can check again | [Amendment, unreadable folders, missing log and prior delivery][guest-tests] | [The chat's lane](../../../packages/channel/src/external-lanes.ts) and [the outbox check in teardown][isolate] |
| [Teardown](ace.md#work-lanes) keeps work a snapshot cannot hold | Stop a plan with a linked worktree in a clone or submodule, or a removed submodule whose Git repository remains | The host stops the guest and keeps its disk and mirrors | [Linked worktree and submodule checks][guest-tests] and `isolate.kept` | [`teardown` and the snapshot script][isolate] |

During [archive or deletion of a stopped channel](../../../apps/neuve-host/src/manage.ts), the controller takes a place to restart a guest. Concurrent requests for that guest [share one cleanup and its result](../../decisions/0016-shared-work.md). If cleanup cannot confirm a stop, the [guest helper](../../../apps/neuve-host/guest/guest.py) waits for that process to exit. If the helper cannot identify the guest, the controller keeps the place. A [cleanup retry](../../../docs/hosted-workspace.md#replace-or-roll-back-the-controller) returns it once the guest has stopped or is gone, or resumes waiting if the guest still runs. [Controller teardown checks][runtime-tests] cover overlapping requests and both retries.

[login]: ../../../apps/neuve-cli/src/hosted-access.ts
[login-tests]: ../../../apps/neuve-cli/tests/hosted-access.test.ts
[app-tests]: ../../../apps/app/tests/hosted.test.tsx
[gateway]: ../../../apps/neuve-host/src/gateway.ts
[gateway-tests]: ../../../apps/neuve-host/tests/hosted-gateway.test.ts
[worker]: ../../../apps/neuve-host/src/worker.ts
[build]: ../../../packages/channel/src/build.ts
[build-tests]: ../../../packages/channel/tests/build.test.ts
[isolate]: ../../../apps/neuve-host/src/isolate.ts
[guest-tests]: ../../../apps/neuve-host/tests/isolate.test.ts
[runtime-tests]: ../../../apps/neuve-host/tests/isolate-runtime.test.ts
