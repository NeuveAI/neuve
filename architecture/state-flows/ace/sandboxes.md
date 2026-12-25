# Folders, worktrees and sandboxes

The [feature map](../../feature-map/ace/manage-sandboxes.md) gives the entry points. The authenticated operator of each host chooses its own storage. A team member's session cannot browse or clean the host, even when that person manages membership.

## Choosing a folder

Once the host confirms who can manage storage, **Choose…** works while the host measures the disks. If the saved folder is still unknown, the picker starts at home. The button shows that the request is in progress and keeps keyboard focus. A late reading cannot replace a folder the host has since saved. The [sandbox settings tests](../../../apps/app/tests/sandbox-settings.test.tsx) cover slow and failed readings.

```mermaid
flowchart TD
    A["Owner chooses a folder"] -->|On the host with a system picker| B["System folder dialog on the host"]
    A -->|No picker or owner on another device| C["Select from host folders in the command palette"]
    C -->|Parent or child| C
    B -->|Cancel| D["Keep the current choice"]
    C -->|Cancel| D
    B -->|Selected path| E["Validate the destination"]
    C -->|Choose current folder| E
    E -->|Project or work lanes| F["Open, clone or save the default"]
    E -->|Sandbox parent| G["Save a private store for future channels"]
    E -->|Local team directory| H["Create a database or verify a copy"]
    H -->|Valid database| I["Switch the workspace entry"]
    E -->|Rejected| J["Keep the old location and show why"]
    H -->|Copy failed| J
    I -->|Drive missing| K["Reconnect or confirm Stop serving"]
    K -->|Original drive returns| M["Reopen the directory and resume live updates"]
    K -->|Still missing and confirmed| L["Disconnect and leave the files on the drive"]
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Pick | The current folder or home | The system’s selection, cancellation or notice that no dialog is available | A selected folder for validation | Personal and hosted workspaces use the same system picker when available. Only the requesting window can apply the choice. Cancel preserves the old value. The [shared command palette](../../../packages/ui/src/components/command-palette/command-palette.tsx) lists host folders if there is no picker or the owner connects from another device |
| Choose | A folder and its intended use | A checked location | The project action, setting or directory service | A clone keeps the repository name. A folder choice in Settings saves immediately. The row waits for the host to reply before accepting another change. A later reset cancels any outstanding picker answer. A failed save keeps the draft for retry. If Git cannot start, the host keeps the existing worktree, sandbox or team directory location |
| Serve or move | A local host's choice and, on a move, its current directory | A private SQLite database containing the current listings and shares | One workspace entry, replaced after verification | The host releases a selected drive between requests. A missing drive leaves the entry in place. The original file can reopen on return. A failed copy keeps the original authoritative |
| Stop while disconnected | An explicit confirmation that the selected database is missing | The host stops serving and removes only its link | The choice to serve a new directory | A drive that returned, a replaced file or a mismatched confirmation interrupts the stop |

| Behaviour | How to reach it | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- | --- |
| Folder choices require no path entry | Use **Choose…**, select a folder, then cancel a second request | The first selection remains | [Picker tests](../../../apps/app/tests/folder-chooser.test.tsx) cover cancellation and retry after a refused save. The [gateway tests](../../../apps/neuve-host/tests/app-gateway.test.ts) exclude files and unwanted project opens | [The shared picker adapter](../../../apps/app/src/folder-chooser.tsx) uses [the desktop bridge](../../../apps/app/src/desktop.ts) or [a local dialog and headless listings](../../../apps/neuve-host/src/projects.ts) |
| The serving host can move its team directory without revoking access | Choose **Directory storage folder** in Team, then select **Use default** | The same teammate can read the shared channel after both moves | [Team controls](../../../apps/app/tests/team-directory.test.tsx) catch an unintended stop. [Dispatch checks](../../../apps/neuve-host/tests/dispatch.test.ts) exercise access, a stale confirmation, an unrelated file and a missing drive | [Directory placement](../../../apps/neuve-host/src/directory-server.ts) uses the [verified SQLite snapshot](../../../apps/neuve-host/src/sqlite-snapshot.ts) |
| Live updates resume after reconnecting the directory drive | Join a shared project while the drive is missing, then reconnect it | The teammate appears without restarting either host | The [live connection test](../../../apps/neuve-host/tests/directory-lobby.test.ts) waits for the teammate’s presence on a new socket | The [directory server](../../../apps/neuve-host/src/directory-server.ts) closes a failed connection so the [existing client](../../../apps/neuve-host/src/lobby.ts) rejoins and resends pending changes |
| The owner can open a project from another device | Use **Open folder…** over the tailnet | The owner's browser lists host folders without opening a window on the host. Sandbox settings stay hidden | [Gateway tests](../../../apps/neuve-host/tests/dispatch.test.ts) exercise the owner, a peer and another user. [Settings tests](../../../apps/app/tests/sandbox-settings.test.tsx) check that no storage request is sent | The [gateway](../../../apps/neuve-host/src/gateway.ts) verifies the owner and reports whether the connection can manage sandboxes |
| Only the local operator can manage hosted storage | Choose a folder through the operator connection, then try through the team connection as owner or member | The operator can choose. The host refuses team requests before opening a dialog | [Hosted gateway tests](../../../apps/neuve-host/tests/hosted-gateway.test.ts) exercise both listeners | [Hosted access](../../../apps/neuve-host/src/hosted-access.ts) and [owner checks](../../../apps/neuve-host/src/gateway-extensions.ts) |

## Mapping and reclaiming worktrees

**General → Storage → Manage storage…** shows worktrees and sandboxes together. Each kind has its own total, load state and errors. The host measures Git checkouts only when requested. A failed read clears the affected selection. A selection that becomes ineligible stays cleared after refresh. A mixed cleanup sends the worktree and sandbox requests in sequence because they can belong to the same channel.

```mermaid
flowchart TD
    Open["Open storage or ask the main agent"] --> List["List Git worktrees once per project"]
    List --> Map["Match the original lanes folder, supplied worktree and recorded chat"]
    Map -->|No safe match, lock or active use| Keep["Show the reason and keep the checkout"]
    Map -->|Idle and managed| Pick["Select individual worktrees or a folder"]
    Pick -->|Prune or confirmed purge| Claim["Claim the dormant channel and check the same registration"]
    Claim -->|Busy, moved or replaced| Keep
    Claim -->|Clean| Remove["Git removes the checkout and keeps the branch"]
    Claim -->|Draft on prune or unsafe Git state| Keep
    Claim -->|Draft on purge| Save["Save the work on its current commit"]
    Save -->|Verified| Remove
    Save -->|Unable to preserve work| Keep
    Remove -->|Folder gone| Return["On return, create the worktree from the branch"]
    Remove -->|Leftover folder or this checkout’s draft at this commit| Block["Keep the draft and refuse chat work in that folder"]
    Block -->|Remaining files moved to safety and folder cleared| Return
    Fallback["A plan leaves its sandbox after teardown"] -->|No checkout or registration| Return
    Return -->|Matching folder and commit| Restore["Restore the draft as uncommitted files"]
    Return -->|Different folder or newer commit| Retain["Keep the saved work separate"]
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Identify | Git registrations and the channel's original folder | A path, branch and last recorded chat per worktree | A selection tied to that checkout and commit | A supplied checkout or another channel’s project stays read-only, even for a hidden channel or after the sandbox runtime disappears. Its guest’s commits and draft wait at their Git refs. A starting checkout from an older fork belongs to Neuve only at its recorded name in that channel’s own lanes folder. A plan with only a branch has no host checkout to count |
| Measure | Current and earlier locations | Allocated bytes or an unknown size | Per-folder totals outside the sandbox budget | A missing drive leaves the channel's location intact |
| Recheck | A chosen worktree and the channel claim | The same idle checkout or a reason to keep it | The existing lane removal operation | A live worker, terminal, validation workspace, Git lock, nested repository or another channel using the folder as its project prevents removal. The host logs an unreadable validation record and checks the private profile for its source checkout. Only a named checkout is held. After trying to stop the workspace, archive reports any occupied worktree and deletion keeps its channel. The host checks for pending writes in the private Git directory, including loose refs and reftable. It keeps files whose index flags can hide edits. Only active sparse rules can explain a missing file marked `skip-worktree`. Purge also checks the snapshot against staged files, additions marked with `git add -N` and edits outside the sparse checkout. Channel deletion leaves external folders untouched when the project is missing |
| Resume | A recorded chat and its branch | The host remembers an older named checkout before removing it, even when clean. A sandboxed plan keeps only its branch. | The host matches the checkout and parent commit before restoring a draft | A clean chat can recreate its missing folder and parent. A lock requires a separate retry. A detached tip, private refs and a rebase autostash have individual save commands. A moved folder with staged changes must return to the recorded path. A live checkout ignores another checkout’s draft and any guest draft. After Git forgets the old registration, the host can restore an older branch-only host draft or the plan’s matching sandbox draft. A newer tip keeps its contents and leaves the snapshot in Git |
| Finish a plan | A merged plan and its recorded assignment | A removed checkout or a reason to keep it | Only the matching branch and assignment can be retired | A validation workspace naming this checkout prevents removal. Before clearing or replacing a missing checkout, [the shared check](../../../packages/channel/src/external-lanes.ts) matches [Git’s worktree registration](https://git-scm.com/docs/gitrepository-layout) and compares its saved index with HEAD. A staged change, unreadable index, pending Git operation, moved or transferred checkout or saved draft keeps the branch and assignment. Plan cleanup also keeps them when the parent folder is unavailable |

| Behaviour | How to reach it | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- | --- |
| Earlier work stays discoverable | Choose a new lanes folder with an accent in its name, create a channel and open **Paths** | Both locations appear under Worktrees. A moved checkout with staged work stays protected | [Host mapping tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) exercise supplied, changed, locked and replaced checkouts | [Git’s worktree list](../../../packages/channel/src/git.ts) and [the read-only chat projection](../../../apps/neuve-host/src/worktree-storage.ts) identify each item |
| A supplied worktree survives archive | Supply an existing worktree, fork the channel, then delete the fork and archive the source | The fork's checkout is gone. The original stays in Git with its files | [Fork and archive tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) exercise a supplied branch matching the channel's prefix | [The channel catalog](../../../apps/neuve-host/src/catalog.ts) records when the host made the starting worktree |
| Archive or delete a fork made before the host recorded ownership | Open the worktree list, then archive the fork or delete it | Neuve removes its checkout, keeps its branch and saves any draft. Reopening its chat restores the draft on that commit | [Host cases](../../../apps/neuve-host/tests/chat-lanes.test.ts) exercise clean and edited forks. [Chat recovery](../../../packages/channel/tests/chat-lanes.test.ts) opens an older assignment | [The catalog](../../../apps/neuve-host/src/catalog.ts) uses the channel’s own folder and the starting name only when the ownership field is missing |
| A draft cannot capture all the work | Purge a lane containing another checkout’s Git directory or a newly ignored staged file | The host names the nested repository or asks to save the staged changes. A downloaded dependency can be cleared with its package manager after saving local changes | [Host cleanup tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) verify external checkouts still have their commits, a committed fixture can include example worktrees, an ignored bare clone retains its local branches after a plan merges, and new registrations, ignored objects and untracked storage beside a working index stay on disk | [Lane removal](../../../apps/neuve-host/src/manage.ts) inspects the folder and compares the candidate snapshot with the index |
| A worktree contains a submodule | Archive, clean up or delete the channel, with local files before setup or after the submodule folder was moved | The worktree and Git history stay. Deleting the channel reports each external checkout. An internal checkout or unrelated blocker still keeps the channel | [Host cases](../../../apps/neuve-host/tests/chat-lanes.test.ts) preserve local commits and edits. The [gateway](../../../apps/neuve-host/tests/host.test.ts) reports multiple paths. [Chat recovery](../../../packages/channel/tests/chat-lanes.test.ts) keeps missing registrations with submodule history | [Worktree checks](../../../apps/neuve-host/src/worktree-storage.ts) inspect the index, folder contents and Git’s registration without running Git in nested repositories. [Removal](../../../apps/neuve-host/src/manage.ts) separates retained paths from blockers |
| The runtime disappears | A sandbox sent a draft for a sparse worktree or one with hidden local edits | A sparse worktree can receive the draft. Hidden edits keep the sent work in Git and the chat sees its location | [Recovery tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) inspect the host files and sent refs | [Host recovery](../../../apps/neuve-host/src/manage.ts) compares the saved tree with the draft |
| A checkout disappears during a merge | Send a message after deleting the folder | Chat gives the path and drive recovery steps. After a confirmed deletion, save every private ref and any edits set aside during the merge. Save detached commits on a branch. Check any lock and verify all backups before removing the registration from the project. The next message restores the branch | [Chat tests](../../../packages/channel/tests/chat-lanes.test.ts) preserve an unrelated project edit and recover a commit, a file and an autostash | [The missing checkout check](../../../packages/channel/src/external-lanes.ts) uses [Git’s worktree refs](https://git-scm.com/docs/git-worktree#_refs) to reach the commit without the folder |
| A clean checkout is busy in Git | Start a bisect without checking out a commit, pause a rebase or lock the index | If the runtime disappears, the checkout stays unchanged and the chat points to the sent draft. Cleanup waits. After the operation ends, deletion saves the draft in Git | [Worktree tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) cover both cleanup actions, archive, deletion and retry | [The registration check](../../../packages/channel/src/external-lanes.ts) applies to both live and missing checkouts |
| A plan retries and merges | Close the first pull request, then land more work and merge | Cleanup and return use the plan’s recorded branch for the matching lane, chat and folder. Switching a lane to another chat keeps the original plan assignment. A manual rename stays protected | [Plan tests](../../../packages/channel/tests/build.test.ts) and [chat return tests](../../../packages/channel/tests/chat-lanes.test.ts) recover both the staged and later edits after a manual move. They also cover branch and name reuse, handovers, saved drafts, hidden edits, a nested repository and a supplied folder | [Plan cleanup](../../../packages/channel/src/build.ts) uses the [same host checks as storage](../../../apps/neuve-host/src/worktree-storage.ts) |
| The checkout widens | Save a deletion, then reopen with its folder omitted and include it later | The deleted file stays absent and its sibling returns | [Worktree tests](../../../packages/channel/tests/chat-lanes.test.ts) and [sandbox tests](../../../apps/neuve-host/tests/isolate.test.ts) check both paths | [Draft recovery](../../../packages/channel/src/external-lanes.ts) uses [Git’s index flags](https://git-scm.com/docs/git-update-index) to distinguish deletions from omissions. [Host tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) reopen ten thousand deletions. The file names travel through standard input so they fit regardless of the command line limit |
| The project is gone | Delete an archived channel after removing its project | A channel with no remaining lanes can still be deleted | [Channel tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) verify removal after archive | [Lane removal](../../../apps/neuve-host/src/manage.ts) first checks that the folder is empty or absent |
| Git cannot check a sparse selection | Request cleanup with missing rules or a Git version that lacks `check-rules` | The worktree and channel stay. Clear `skip-worktree` on intended deletions and run `git sparse-checkout disable` to restore the other files. Save deletions before setting new rules | [The missing rules case](../../../apps/neuve-host/tests/chat-lanes.test.ts) checks both refusals, restores an omitted file, preserves deletions inside and outside the selection in the saved draft and retries deletion of the channel | [The worktree check](../../../apps/neuve-host/src/worktree-storage.ts) distinguishes unavailable rules from a file hidden by an index flag |
| Git hides local edits | Request Prune or Purge after editing or deleting a tracked file marked `skip-worktree` or `assume-unchanged` | Cleanup names the file and flag. Archive reports the retained folder and delete keeps the channel | [Cleanup tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) verify that both edits and deletions survive, including when a sparse checkout has been disabled | [Git’s index flags](https://git-scm.com/docs/git-ls-files) identify files that [lane removal](../../../apps/neuve-host/src/manage.ts) must check even when status is clean |
| Git removes only part of a worktree | Purge a checkout with a draft and a read-only cache | The message identifies the saved draft and the remaining folder | [Host tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) read the draft with and without a surviving registration. [Chat tests](../../../packages/channel/tests/chat-lanes.test.ts) check refusal and recovery | [Cleanup](../../../apps/neuve-host/src/manage.ts) checks the checkout against the snapshot. [Lane checks](../../../packages/channel/src/external-lanes.ts) check the Git marker and look for a matching draft on reopening or switching lanes |
| A plan resumes on the host | Save a sandbox draft at shutdown or from its last send, then reopen the plan without its sandbox | The matching worktree gets the edits. Another folder or a newer commit leaves the draft in Git | [Guest teardown tests](../../../apps/neuve-host/tests/isolate.test.ts) exercise both save paths and both mismatches | [Lane restoration](../../../packages/channel/src/external-lanes.ts) checks the saved folder and parent commit |
| A new fork leaves an earlier draft alone | Delete a fork with edits, delete its branch and fork again | The next fork uses a fresh prefix, answers before and after restart and leaves the saved draft in Git | [Host checks](../../../apps/neuve-host/tests/chat-lanes.test.ts) exercise two forks. [Lane checks](../../../packages/channel/tests/chat-lanes.test.ts) cover older checkouts and guest drafts | [The catalog](../../../apps/neuve-host/src/catalog.ts) reserves prefixes held by branches and snapshots |
| An older fork inside a channel survives a change of lanes folder | Archive the channel and try to delete it | Deletion waits until the inner folder is empty. Moving the worktree out with Git keeps the draft and allows deletion | [The older fork test](../../../apps/neuve-host/tests/chat-lanes.test.ts) checks both attempts and reads the draft after the move | [Channel deletion](../../../apps/neuve-host/src/manage.ts) asks the filesystem to remove only an empty lanes folder before removing the channel |
| A protected selection stays cleared | Refresh as a selected item becomes busy, then idle | Cleaning requires a new selection | [Storage tests](../../../apps/app/tests/sandbox-settings.test.tsx) exercise partial reads and confirmation | [The shared list](../../../apps/app/src/sandbox-settings.tsx) presents both kinds of storage |
| Drafts survive a purge | Edit the same file differently in a named worktree and its sandbox. Close the worker, purge both and return to the chat. | Each checkout has its own uncommitted version | [The worker test](../../../apps/neuve-host/tests/chat-lanes.test.ts) checks both saved versions and their recovery | [Host cleanup](../../../apps/neuve-host/src/manage.ts) and [lane restoration](../../../packages/channel/src/external-lanes.ts) keep the host draft separate from [the guest snapshot](../../../apps/neuve-host/src/isolate.ts) |

## Managing storage in chat

```mermaid
sequenceDiagram
    actor Owner
    participant Chat as Main chat
    participant Host
    Owner->>Chat: Ask about storage in an attended local turn
    Chat->>Host: Inspect worktrees and sandboxes
    Host-->>Chat: Locations, usage, current identities and problems
    Owner->>Chat: Request a change
    Chat->>Host: Propose the action and selected items
    Host-->>Owner: Describe the exact change on an approval card
    alt Owner allows this request in the same turn
        Owner->>Chat: Allow
        Chat->>Host: Use the Settings operation
        Host-->>Chat: Applied change, removed count or reasons for keeping items
    else Denied, dismissed or stopped
        Chat-->>Owner: Leave the selection unchanged
    end
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Admit | A request stamped by the local gateway | The owner's accepted turn in the main chat on the local worker | Permission to inspect | A remote client, background run, team agent, child chat or shared agent session cannot grant access |
| Propose | A specific budget, switch, folder or selection | The host's description of the change | One approval card for that action | A stale or busy selection needs another inspection. A folder choice can use the native picker after approval |
| Decide | The local owner's answer | A recorded decision bound to the current turn | An ordinary host request only when allowed | Closing the request, denying it or cancelling the picker makes no change |
| Apply | The Settings operation | The actual result from the host | Updated settings and a chat response | Cleanup checks each item's identity again and reports retained work |

| Behaviour | How to reach it | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- | --- |
| Inspection grants no write | Ask about storage, deny a proposed budget, then approve a fresh request | Settings changes only after the second answer | [Chat integration tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) check the owner and reject an unverified answer | [The gateway](../../../apps/neuve-host/src/gateway.ts) verifies the caller. [The channel tool](../../../packages/channel/src/storage-tool.ts) checks the turn and [approval state](../../../packages/channel/src/approvals.ts) |
| A cloud channel keeps its usual messages | Send a message and answer an approval in a cloud channel | The service accepts both requests without private worker fields | [Chat integration tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) check both messages against the service’s request schema | [The channel connection](../../../apps/neuve-host/src/client.ts) keeps the local owner’s approval authority on the private connection to the worker |
| The approval card records each decision | Request a folder and budget in the same message | Each change has its own card. The chat shows the host decisions and the agent's answer | [Routing tests](../../../packages/channel/tests/routing.test.ts) check that storage calls stay out of automatic captions and recaps | [The channel](../../../packages/channel/src/channel.ts) skips summaries for a turn with storage calls because tool status alone cannot tell whether a change was approved |
| The main agent reaches the same operations as the owner | Ask to prune one worktree | The chosen checkout disappears and the branch stays | [The runtime handoff](../../../packages/harness/tests/chat-runtime/runtime-tools.test.ts) checks tool availability with native agents | [The host adapter](../../../apps/neuve-host/src/storage.ts) uses [the Settings dispatch](../../../apps/neuve-host/src/gateway-extensions.ts) |

## Starting a guest

```mermaid
flowchart TD
    A["Create or fork a channel"] -->|Host choice and runtime availability| B{"Where will this channel work?"}
    B -->|Personal, off or automatic without a runtime| C["Host work lanes"]
    B -->|Personal, explicitly on without a runtime| L["Refuse creation until the runtime returns or the operator switches off"]
    B -->|Hosted, paused| D["Refuse a new agent start"]
    Plan["Approved plan waiting for Agent access"] -->|Sharing ends while paused| N["Keep the pending brief"]
    N -->|Operator resumes sandboxes| O["Wake the worker if needed and send the brief once"]
    B -->|Sandbox| E["Record the store with the channel"]
    E -->|Chat requests work| F{"Guest connected and running?"}
    F -->|Yes| G["Continue the run"]
    F -->|New or stopped| H["Check the disk and any budget"]
    F -->|Running without a connection| R["Check usage including this guest"]
    R -->|Over budget or unverifiable| D
    R -->|Admitted| G
    H -->|Missing storage, unknown usage with a limit, or full| D
    H -->|Space available| I["Resume or create a guest"]
    I -->|New guest| K["Place its disk and measure again"]
    K -->|Over budget or unverifiable| J["Remove only that empty guest"]
    K -->|Admitted| G
    K -->|Joined an earlier scan| M["Read current usage including this guest"]
    M -->|Within budget| G
    M -->|Over budget or unverifiable| J
    I -->|Resume| G
    J -->|Still running on retry| R
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Configure | A switch, parent folder or positive GiB amount | A saved choice and a byte limit, or no limit | Current preferences to the host and workers | Without a choice, personal channels follow runtime availability. Explicitly enabling an unavailable runtime fails |
| Place | The workspace kind and current choices | A channel with its own execution mode and optional store | The chosen location on resume | Hosted execution requires isolation. When a personal workspace starts without a runtime, [existing sandboxed channels move to host worktrees](../../../apps/neuve-host/src/manage.ts) as their workers start. Only work already sent to the host can move |
| Measure | Engine inventory and channel records, including earlier stores | Per-chat usage and a total, or unknown usage | A start decision and the owner's storage view | Sparse disks count allocated blocks. Kata adds the writable layer to its private work and cache data |
| Reconcile | A shared reading taken while guests start or disappear | A fresh reading if the new guest is missing | A budget check including that guest | Confirmed removals and disappearing cache files can be skipped. An unreadable guest leaves the total unknown. Its name alone cannot authorize cleanup |
| Disconnect | A former storage folder is missing | The host checks guest records and clone lists | A usable budget if neither points to work on that drive | The current folder must still be available. Each earlier channel needs its own drive to start again |
| Prepare | A new Apple guest and a selected volume | The initial disk copied into its private folder | A verified disk for the guest to use | During the copy, the initial disk counts once. The guest shows as starting even while the engine has stopped it. A folder or copy failure gives the chat a storage explanation. Only the host log receives the diagnostic with the path |
| Start | A stopped or new guest with an agent grant | A resumed or verified new guest | Its clone to the chat | A full or unverifiable budget blocks new starts and resumes. The chat receives the reason without the host path. The host tries to remove an over-budget guest before cloning. If removal fails, an empty clone list lets cleanup retry. A missing list keeps the guest. If it is still running on retry, the host rechecks usage including that guest before connecting. Running work continues |

| Behaviour | How to reach it | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- | --- |
| Only new channels follow a change of folder or personal mode | Toggle the switch, fork and reopen the earlier channel | The earlier channel retains its location. The fork follows the new choice | [Storage tests](../../../apps/neuve-host/tests/vm-storage.test.ts) compare the two records across configuration changes | [catalog.draft](../../../apps/neuve-host/src/catalog.ts) and [sandbox preferences](../../../apps/neuve-host/src/preferences.ts) |
| A saved choice to use sandboxes survives a missing runtime | Turn the switch on and restart a personal workspace without the runtime | New channels and forks are refused. Restoring the runtime or switching off allows creation | [Storage tests](../../../apps/neuve-host/tests/vm-storage.test.ts) exercise the refusal and the switch back to host worktrees | The [channel catalog](../../../apps/neuve-host/src/catalog.ts) checks the saved choice before creation |
| A hosted pause preserves team chat and isolation | Turn off sandboxes, send a team message and stop sharing a channel with an approved plan | The message arrives. The plan waits for the operator to resume sandboxes, then sends one brief. The switch answers once saved. Shutdown waits for worker connections already starting | [Hosted gateway tests](../../../apps/neuve-host/tests/hosted-gateway.test.ts) exercise an open worker and a retired one. [Build tests](../../../packages/channel/tests/build.test.ts) check concurrent resumes | [Hosted admission](../../../apps/neuve-host/src/hosted-access.ts) checks direct requests. [Build dispatch](../../../packages/channel/src/build.ts) checks pending work |
| A push fails after a turn ends during a hosted pause | Resume sandboxes after the worker finishes saving the guest | The outcome remains unacknowledged during the pause. The worker retries delivery once unless the chat or plan stopped | [Push notice tests](../../../apps/neuve-host/tests/push-notes.test.ts) exercise concurrent resumes. [Build tests](../../../packages/channel/tests/build.test.ts) stop an idle plan before resume | [Push notices](../../../apps/neuve-host/src/push-notes.ts) use the saved outcome and the chat’s existing request key |
| A limit applies to stopped and running guests together | Lower the budget during a run, then let that guest idle and resume | The live call continues. A resume tells the chat the budget is full and logs `vm.budget.refused`. Clearing the budget restores access | [Real guest test](../../../apps/neuve-host/tests/vm-storage.test.ts) checks boot identity and draft contents | [checkVmStorage](../../../apps/neuve-host/src/vm-storage.ts) and [guest startup](../../../apps/neuve-host/src/isolate.ts) |
| Data survives a controller replacement | Restart the service with its state and selected storage attached | The draft returns from the selected disk. Trusted exports still come from the controller | [Hosted guest tests](../../../apps/neuve-host/tests/isolate-runtime.test.ts) and [launcher tests](../../../apps/neuve-host/guest/test_guest.py) exercise both paths | [Guest launcher](../../../apps/neuve-host/guest/guest.py) and [disk placement](../../../apps/neuve-host/src/vm-disks.ts) |

## Reclaiming space

Closing the list clears the selection. A cleanup already sent to the host continues and prevents another cleanup until it finishes. If the result arrives while the list is closed, the next open shows the counts, any reasons for keeping items and any error. Closing the list after seeing the result clears it. [Storage settings tests](../../../apps/app/tests/sandbox-settings.test.tsx) cover both orders of closing and receiving a result.

```mermaid
stateDiagram-v2
    [*] --> Starting
    Starting --> Running: disk ready and budget checked
    Starting --> Removed: reject an empty new guest
    Starting --> Interrupted: worker exits before a clone attaches
    Running --> Stopped: guest idles
    Stopped --> Running: admitted start
    Stopped --> FilesKept: engine loses the container
    FilesKept --> Starting: leave existing files aside
    FilesKept --> Interrupted: replacement start cut short
    Stopped --> Selected: host picks this guest
    Selected --> Stopped: cancel
    Selected --> Checking: prune or confirm purge
    Checking --> Kept: busy, changed, unavailable or unsafe
    Checking --> Kept: prune needs a snapshot
    Checking --> Saved: purge saves all pending work
    Checking --> Removing: clean guest
    Saved --> Removing: work preserved
    Removing --> Interrupted: engine gone but files remain
    Removing --> Stopped: guest confirmed present, restore earlier refs
    Removing --> Interrupted: reply lost, keep new snapshots until verified
    Removing --> Removed: managed files gone
    Interrupted --> Checking: retry under the channel owner
    Checking --> Removing: verified partial copy or saved files
    Kept --> Stopped: still present and stopped
    Kept --> Running: already resumed
    Removed --> Running: next admitted start restores saved work
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Select | A current inventory grouped by folder | The selected guest identities | A prune request or a separate purge confirmation | Only stopped guests can be selected. A changed identity invalidates the choice |
| Recheck | A selected identity and action | The owning worker or the dormant channel's existing claim | A stopped guest to the snapshot checks | A busy channel, changed disk or unrelated machine stays untouched |
| Save | The chat's clone list and Git work | Clean state, verified snapshot refs or a reason to keep the guest | Permission to remove only safe guests | Prune leaves the chat’s commit intact when it skips a draft. Both actions keep guests with a unique queued push, a failed check or staged or local edits missing from the snapshot |
| Stop | A hosted guest being removed after a budget refusal or cleanup | A confirmed exit or a warning | The worker releases its place only on confirmed exit | A forced stop leaves a warning. The [controller's stop records](../../../docs/hosted-workspace.md#replace-or-roll-back-the-controller) stay with the controller even when the disk lives elsewhere |
| Reclaim | A verified guest and its managed paths | Removed count and reasons for any skips | The host clears the guest’s clone list, mirror refs and push refusals. The chat keeps its project refs for Diff, forks and plan dependencies. Saved commits return without being pushed | A kept guest retains its push decisions. Caches and ignored files are outside Git recovery |
| Retry | A private folder left by a failed start or removal | The channel owner checks the engine and the state of the clone | A fresh start or the remaining cleanup | A partial copy cannot replace a live disk. A recorded clone, changed ownership or an unexpected link protects the guest from automatic removal |
| Keep | Private files without a matching container or verified cleanup | Their location and size in the owner's view | A separate folder for the next guest | A failed delete or resumed guest cancels permission to remove its files. Cleanup cannot select these files. With the runtime and drive available, deletion checks only that channel and keeps it if the check fails or files remain |
| Delete after moving to the host | The host restored a draft, or the chat sent only commits already on a branch | [The transfer](../../../apps/neuve-host/src/manage.ts) compares the tree the host can save with the sent tree before retiring either draft ref. A sparse destination or a host ignore rule can hide part of a successful restore. An existing file or link in the way blocks a new draft file. [The next shell call](../../../apps/neuve-host/src/isolate.ts) tells the chat where to find retained edits. A clean checkout has no edits to report. [Teardown](../../../apps/neuve-host/src/isolate.ts) preserves an earlier draft, fetching its exact commit from the local mirror if [Git removed it from the project](https://git-scm.com/docs/git-gc) | The finished work stays on its branch. If the lane cannot reproduce the full draft, the host first gives the exact commit a separate snapshot ref. The chat can find that copy without automatically restoring it over later edits | A newer unverified draft keeps the channel. [The channel record](../../../apps/neuve-host/src/catalog.ts) distinguishes a move that retires both copies from an older move that left one in the mirror. Only a host lane moved by that older code qualifies for recovery from the mirror alone without checking its submodules. A failed send or an unmoved checkout can leave a submodule edit inside the sandbox even when its link is unchanged |
| Delete a channel with a missing drive | The host confirms channel deletion | [The teardown](../../../apps/neuve-host/src/isolate.ts) checks the host’s mirror against saved commits and drafts in the project. An unchanged working tree counts only when the project holds its parent. At the commit ref the host checks the exact [teardown snapshot](../../../apps/neuve-host/src/isolate.ts) so that an empty user commit still counts as work. Only a complete save releases the clone lists | Deletion reports the sandbox location left untouched and no longer blocks other channels on a healthy drive | Archiving waits for the drive. A substituted folder or failed check keeps the channel. Files never sent to the host remain on the missing drive |
| Replace | The engine confirms a guest is missing | The host clears that guest's old clone list before starting a replacement | A separate list when a clone actually attaches | An interrupted replacement without clones can be retried. The earlier files stay available for recovery |

| Behaviour | How to reach it | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- | --- |
| Cleanup respects selection and confirmation | Select a folder and cancel a purge, then prune | No purge runs. Only selected stopped guests reach the host | [Sandbox settings tests](../../../apps/app/tests/sandbox-settings.test.tsx) check the outgoing request. [Storage tests](../../../apps/neuve-host/tests/vm-storage.test.ts) reject missing confirmation and stale choices | [Manage](../../../apps/app/src/sandbox-settings.tsx) and [request validation](../../../apps/neuve-host/src/parse.ts) |
| An edit is outside the sparse checkout | Try to remove a guest with an edited file outside its selected folders | A send reads edits outside the selected folders and preserves omissions. When the index is missing or changing, the host receives additions and edits. Deletions and cleanup wait for a stable index. A fallback send leaves the project’s checkout hook alone. If the index is missing, restoring a backup or running `git reset --mixed HEAD` restores the selection. Cleanup keeps the sandbox if its separate snapshot would miss a modified file. Include the folder before retrying | [Teardown tests](../../../apps/neuve-host/tests/isolate.test.ts) exercise both forms of Git’s index | [Guest saves](../../../apps/neuve-host/src/isolate.ts) use [Git’s sparse staging option](https://git-scm.com/docs/git-add) on a copy of the live index. [Git’s overlay mode](https://git-scm.com/docs/git-restore) keeps uncertain deletions out of a send. Teardown checks its fresh index separately |
| A finished plan or a channel that moved to the host leaves a sandbox | Stop a commit or merge the work with a leftover index lock or a bisect in the sandbox | The host saves the final files, including ignored additions marked in Git and staged changes outside a sparse selection. A staged submodule outside the selection is compared with its actual checkout. Git can normalize line endings under a new rule when the staged file still matches the disk. Pending additions must still be files Git can see. A deleted file outside the sparse selection stays deleted, and a replacement symlink is saved without following it. When a file replaces an omitted directory, Git compares the draft with the expanded index. The snapshot preserves staged modes and symlinks. A different staged version, including a submodule commit hidden from status, keeps the sandbox | [Teardown tests](../../../apps/neuve-host/tests/isolate.test.ts) cover ordinary and sparse checkouts and a channel that moved | [Final teardown](../../../apps/neuve-host/src/isolate.ts) checks commit reachability and compares the sparse index before removing the disk |
| A file, symlink or folder replaces a repository link | Save the replacement, purge, reopen the chat, edit another file and end the session | Both edits survive. Git can add files in a restored folder. A cleared `.gitmodules` entry is restored after the submodule opens. If Git has staged removal of a repository still on disk, cleanup keeps the sandbox. An empty folder or ignored files alone keep the link. A send during a `.gitmodules` conflict uses the committed registration. Prune and Purge leave a listed folder if its repository is missing and it contains files Git would add | [Submodule tests](../../../apps/neuve-host/tests/isolate.test.ts) exercise a real merge conflict, both cleanup actions and new edits after restore | [The clone and snapshot scripts](../../../apps/neuve-host/src/isolate.ts) use Git’s ignore rules and the saved tree |
| A stopped sandbox has unfinished Git work | Pause a bisect, interrupt a ref update or leave an index write unfinished | Prune and Purge keep the sandbox for pending work, including additions hidden by index flags. The message names the operation or lock. Empty locks and an index lock with the same work allow cleanup. On exit, the snapshot saves a hook’s formatted edit and force-added files still on disk. It leaves out private Git refs and files deleted after Git prepared a replacement index. The host logs the omitted ref names. A pending remote fetch or a tag on a file or tree can be left behind when the chat ends | [Guest tests](../../../apps/neuve-host/tests/isolate.test.ts) exercise a bisect, pending updates to HEAD and branch refs, file and tree tags, packed notes, replacements and ignored additions in either index | [The snapshot](../../../apps/neuve-host/src/isolate.ts) checks [Git’s worktree state](../../../packages/channel/src/git.ts) before saving files |
| Work survives cleanup | Prune a stopped guest with a draft, then confirm purge and return to the chat | Prune reports the guest kept. Purge records `isolate.snapshot` before `isolate.torn.down`. The draft returns | [Teardown checks](../../../apps/neuve-host/tests/isolate.test.ts) and [the live storage test](../../../apps/neuve-host/tests/vm-storage.test.ts) catch loss or a stale clone | [cleanupVms](../../../apps/neuve-host/src/manage.ts) reuses [teardown](../../../apps/neuve-host/src/isolate.ts) |
| A plan continues after cleanup | A part has landed and its sandbox stops. Prune or purge it, then start a dependent part or finish its last other prerequisite | Both new and waiting starts can use the landing. The agent resumes at its commit if its branch is still behind it. The next teardown of the agent or channel clears its refs | [Plan tests](../../../packages/channel/tests/build.test.ts) exercise both starts and Diff. [Guest tests](../../../apps/neuve-host/tests/isolate.test.ts) check return, archive and deletion | [The planner](../../../packages/channel/src/build.ts) checks ancestry against [the chat’s project ref](../../../apps/neuve-host/src/isolate.ts). A recorded landing alone cannot prove that the agent’s latest commit landed |
| A linked checkout outlives its repository | Archive then delete a channel with no sandbox work to save | The channel closes. The host logs any refs it cannot clear | [The linked checkout test](../../../apps/neuve-host/tests/chat-lanes.test.ts) checks that the files remain | [Final cleanup](../../../apps/neuve-host/src/isolate.ts) runs only after every chat’s work is safe |
| An unrelated disk survives | Replace a bind source or change a guest's storage label | The host refuses the mismatch, and unrelated files remain | [Storage checks](../../../apps/neuve-host/tests/vm-storage.test.ts) and [disposable workspace checks](../../../apps/neuve-host/tests/isolate-disposal.test.ts) inspect the retained files | [Runtime identity checks](../../../apps/neuve-host/src/isolate-runtime.ts) and [managed guest files](../../../apps/neuve-host/src/vm-disks.ts) |
| A completed move differs from an interrupted send | Finish the draft on the host and merge, then delete the channel | The branch keeps the finished file. A draft hidden by the destination stays in Git. A newer draft in the mirror that cannot be verified keeps its channel. A failed send can leave edits only on the guest. Restore the runtime before deleting the channel if you need those edits. After a squash merge and branch removal, a draft found only in the mirror keeps the sandbox until the runtime can save its latest files | [Host recovery tests](../../../apps/neuve-host/tests/chat-lanes.test.ts) cover old and new moves, Git garbage collection, an unreadable folder, later edits to a moved draft, unmoved submodules and an interrupted send. [Guest recovery tests](../../../apps/neuve-host/tests/isolate.test.ts) retrieve the nested edit when the runtime returns | [Draft retirement](../../../apps/neuve-host/src/manage.ts) uses [Git’s expected old value](https://git-scm.com/docs/git-update-ref) in each repository |
| Losing a drive need not block the rest of the workspace | Switch the sandbox folder, disconnect the earlier drive and delete its channel | The host keeps the channel while a commit or draft exists only in its mirror. A submodule can hold edits even when its recorded commit is unchanged, so the host waits for that drive even if the runtime is also missing. Once the work is safe, retrying releases the budget for other sandboxes | [Storage tests](../../../apps/neuve-host/tests/vm-storage.test.ts) cover failed transfers, recovery on a later commit and a folder replaced by a link | [The host](../../../apps/neuve-host/src/vm-storage.ts) distinguishes absence from a failed scan |
| Cleanup stops after saving a draft | Refuse a second save, refuse guest deletion or lose the reply after deletion | A confirmed refusal restores previous refs so the guest can keep working. If deletion is uncertain, Git keeps the latest draft. A returning clone recognizes its own save, accepts further edits and leaves a discarded draft behind | [Guest teardown tests](../../../apps/neuve-host/tests/isolate.test.ts) read the drafts after retrying each failure | [Teardown](../../../apps/neuve-host/src/isolate.ts) records the current and prior draft in the clone’s restoration marker and checks Git before rolling back its writes |
| The host can finish interrupted cleanup | Retry a failed removal after the engine has already forgotten the guest | The storage view counts the remaining files. The retry frees the folder for the next start | [Recovery tests](../../../apps/neuve-host/tests/vm-storage.test.ts) cover a failed copy, a replaced folder and a read-only cache | [The inventory](../../../apps/neuve-host/src/vm-storage.ts) checks private storage and [the channel owner](../../../apps/neuve-host/src/isolate.ts) finishes the removal |

## Open for the owner

None.
