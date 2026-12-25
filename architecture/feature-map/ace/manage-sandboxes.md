# Manage worktrees and sandboxes

See which chats use space on each drive. Choose where new work goes, limit sandbox storage and reclaim space from Settings or the main chat.

## Sub-features

- **Folders.** Choose where to clone projects, keep work lanes, store sandboxes or serve a team directory. Opening a project and choosing a clone destination use the same picker.
- **Worktrees.** See the project, branch, channel and last recorded chat for a Git worktree. Open **Paths** to see its location. Earlier channels keep their original lanes folder.
- **Sandboxes.** On a personal workspace, choose whether agents in new channels run in microVMs or with your permissions on this host. A hosted workspace always isolates agents. Switching off pauses new agent starts there. Teammates can still talk. If Agent access changes while paused, an approved plan waits until the operator turns sandboxes back on.
- **Storage budget.** See how much space running and stopped sandboxes use across folders. Set a limit for starting sandboxes, or leave it empty for no limit.
- **Prune and purge.** Select idle worktrees and stopped sandboxes, individually or by folder. Prune skips work that needs saving. Purge asks for confirmation and saves drafts in Git before removing the selected items.

## How a person reaches it

- In **Settings → General**, use **Choose…** beside **Projects folder**, **Lanes folder** or **Sandbox folder**. The system dialog lets you choose a folder on a mounted drive, including when you host a team on this machine. If the host has no dialog, choose from its folders in the command palette. Cancel keeps the current folder.
- From another device on your tailnet, the command palette lets you open a project, choose a clone destination or change project and lane folders on your own host. It opens no window on that machine. Manage sandboxes and team directory storage on the host itself.
- Choose folders outside Git checkouts for worktrees, sandboxes and the team directory. If Git cannot start, Neuve keeps the previous location. Check Git on the host and try again.
- In **General → Storage**, set **Run agents in sandboxes** and **Sandbox budget (GiB)**. The budget counts only sandboxes. Open **Manage storage…** to see both kinds of storage by folder. Select what to **Prune** or **Purge…**. Nothing starts selected.
- When creating a team directory on **This Mac**, choose its storage folder before pressing **Create**. To move it later, use **Settings → Team → Directory storage folder** on the serving machine. Its listings and shares move together. If the drive goes missing, reconnect it to resume live updates or use **Stop serving** to disconnect the directory. Disconnecting leaves the files on that drive and ends access through its shares. If the drive is connected but Neuve cannot verify the folder, restore its permissions before stopping the directory.
- A [hosted workspace operator](../../../docs/hosted-workspace.md#manage-sandbox-storage) opens General on the controller. Teammates have no access to the controller's folders or storage controls.

## How an agent reaches it

In an attended main chat on your own host, with teammate agent access off, ask “Which worktrees and sandboxes are using space on my external drive?” The main agent can inspect both lists, explain why an item is protected and propose changes. Ask “Set the sandbox budget to 40 GiB” or “Prune the clean worktrees for this project.” Review the host's description of the change and choose **Allow** or **Deny**. Each change needs its own answer. The approval cards show your decisions alongside the agent's reply.

Use a private project for storage questions. Anyone who can read the chat can also read storage details in its history, including paths and branch names from other projects.

The [chat permission flow](../../state-flows/ace/sandboxes.md#managing-storage-in-chat) keeps these actions out of background runs, plan agents, other chats and team sessions. Use the operator connection for a hosted server.

## What shows it worked

- Reopen settings. The chosen folder and budget are still there. A long path shows the folder name at the end.
- A new channel uses the new choice. An earlier one returns to its own sandbox, even on a different drive.
- After cleanup the list shows what remains and explains why an item was kept. When you return to [the chat’s work lane](work-in-a-thread.md), the worktree and sandbox each recover their own edits if the branch hasn’t moved. When a sandboxed plan merges, Neuve keeps the branch if a host worktree or either draft remains.

## Gotchas

- Worktrees you supplied and folders another channel uses as its project are read-only here, even if that channel is hidden. Neuve recognizes an older fork by its worktree in that channel’s own lanes folder. If an old worktree sits inside the channel folder, move it out with Git before deleting the channel.
- Locks, open terminals, workers and running validation workspaces can prevent cleanup. Close the work and use **Refresh**. A selection that becomes unavailable must be made again.
- A new channel avoids branch names reserved by saved drafts. An existing checkout ignores another checkout’s draft and any sandbox draft. When a plan returns from a sandbox to a new host worktree, it recovers the edits saved for that folder and commit.
- Cleanup names any nested Git repository it finds, even a dependency under an ignored folder. Move that repository outside the worktree and retry. Commit staged changes the snapshot would lose, or save a copy before unstaging them. If you renamed the worktree’s branch, change it back to the name shown.
- If Git could be hiding a local edit, cleanup names the file and its index flag. Check the file and clear the flag before retrying. An absent file with `skip-worktree` is safe to omit only when [Git’s active sparse rules](https://git-scm.com/docs/git-sparse-checkout) exclude it. If Git cannot check the selection, first run `git update-index --no-skip-worktree -- <file>` in that worktree on each file you intentionally deleted. Then repair the sparse rules or update Git. `git sparse-checkout disable` restores every remaining skipped file, including ones you deleted. If you have edited a file outside the selected folders, include its folder in the checkout before retrying.
- A sparse worktree can receive a sandbox draft when the runtime disappears. Neuve leaves hidden local edits alone and tells the chat where to find any draft it couldn’t fully restore. Widening a sparse checkout preserves saved deletions.
- A plan may get a new branch after its pull request closes. Cleanup, reopening the chat and switching lanes follow that branch, even if someone reuses the original name. After merge, a new lane can reuse the old name. A worktree another chat took over stays with that chat. If you switched branches yourself, return to the recorded branch before cleanup.
- If a worktree is missing, reconnect its drive or move the folder back to the path shown. A chat can recreate a clean checkout even if the parent folder was deleted. Git may still hold staged work from a missing checkout. Only if you deleted the folder and no longer need that work, run the [Git worktree removal command](https://git-scm.com/docs/git-worktree) shown by the chat from the project, then retry.
- Archive reports the location of a worktree it keeps. If removal fails during channel deletion, the host keeps the channel and tells you which folder to check. If you already removed the project, deleting the channel leaves its external worktree files in place.
- If Git removes only part of a worktree, check the remaining folder for files you need. The cleanup message shows where Git saved the draft. The chat waits while the folder has no Git worktree or its own unrestored draft still matches its current commit. Once you clear the folder, the draft can return if the branch is still at the saved commit.
- If you turned sandboxes on and the runtime becomes unavailable, restore it or turn sandboxes off before creating a personal channel or fork. The [setup guide](../../../apps/neuve-cli/SETUP.md#manage-storage) explains when existing personal channels move to host worktrees.
- Choosing a new folder leaves earlier sandboxes in place. You can disconnect an earlier drive after removing its last sandbox. To start another sandbox in a channel pinned to that drive, reconnect it. If you erase a drive, choose a different folder on it for new sandboxes. Neuve keeps the old location reserved for channels that still use it.
- While a disk is being prepared, **Manage storage…** marks the sandbox **Starting**. Only stopped sandboxes can be selected for cleanup. If the host cannot prepare the folder or copy the disk, the chat tells the owner what to check without showing the folder path.
- If cleanup stops after removing the guest, **Manage storage…** still counts the remaining files. Retry cleanup or return to the chat to finish freeing the space.
- If another tool removes a container, **Manage storage…** shows any files left in your chosen folder. They still count toward the budget. Neuve starts the next sandbox separately. Move the kept files somewhere safe before deleting their channel. If the check fails, check the drive and its permissions, then try again.
- The host checks the budget before starting or resuming a sandbox. When the budget is full, stopped sandboxes wait too. The chat receives the reason. A running sandbox can grow beyond the limit. A new sandbox that exceeded the budget has to pass the check before its first command, even if the engine failed to remove it. If a sandbox cannot be verified, the total is unknown and a budget blocks new starts. Shared images, host projects and the team directory have their own storage.
- When work moves from a sandbox to the host, you can finish it there and delete the channel. Neuve checks for existing files and links before adding a draft file. When a draft can’t be fully saved in the host folder, the chat gets its location in Git. It can recover a verified draft from the host’s mirror even if Git removed the old copy in the project. A draft that changes a submodule link stays available even if you make more edits before merging. If a folder never moved or a final send failed, work inside a submodule can still be in the sandbox. Restore the runtime to check it before deleting the channel. If no branch contains the sent commit, a draft left only in the mirror cannot replace the sandbox’s working copy.
- If a drive is gone for good, choose an available sandbox folder for new channels. Archiving keeps the missing sandbox. Deleting its channel saves the last work sent to the host and leaves files on the missing drive. If the host received work it could not save in the project, it keeps the channel. Recover that work in the project before trying again. Reconnect the drive before deleting if you need edits the sandbox never sent. If the last copy on the host includes a submodule, the channel stays until the drive returns so the host can check for edits inside it.
- Closing the list lets cleanup continue. Reopen it in the same settings session to see what finished while it was closed.
- A sandbox sends edits outside the folders selected in a sparse checkout. While Git changes its selection, the host receives additions and edits. The next stable save can include deletions. If the index is missing, restore a backup or use [Git’s mixed reset](https://git-scm.com/docs/git-reset) to rebuild it from `HEAD` while keeping the files on disk. A reset cannot recover staged work that existed only in the missing index. If a cleanup snapshot would miss a modified file, Neuve keeps the sandbox. Include that folder in the checkout or commit the edit inside the sandbox, then retry cleanup.
- A sandbox stays in place if it holds the only copy of a queued Git push. Resolve the push before retrying cleanup. Restoring a saved commit never pushes it.
- If the engine refuses deletion, you can continue in the same sandbox and retry cleanup. If the host can’t confirm what happened, Git keeps the latest saved draft.
- On a Mac, choose an APFS volume or a mounted APFS disk image for sparse disks. With Kata on Linux, the selected folder holds work lanes and caches. Docker manages images and container layers.
- Both cleanup actions discard caches and ignored files. Save anything you want to keep in Git first. A running sandbox or one whose work cannot be saved stays in place.

## Flows behind it

[Choosing folders](../../state-flows/ace/sandboxes.md#choosing-a-folder) covers browsing and moving the team directory. [Worktree cleanup](../../state-flows/ace/sandboxes.md#mapping-and-reclaiming-worktrees), [starting a guest](../../state-flows/ace/sandboxes.md#starting-a-guest) and [reclaiming space](../../state-flows/ace/sandboxes.md#reclaiming-space) explain placement, the budget and recovery.
