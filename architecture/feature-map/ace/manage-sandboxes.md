# Choose folders and manage sandboxes

The host chooses where new work runs and how much space sandboxes can use. A person can choose any folder without typing its path.

## Sub-features

- **Folders.** Choose where to clone projects, keep work lanes, store sandboxes or serve a team directory. Opening a project and choosing a clone destination use the same picker.
- **Sandboxes.** On a personal workspace, choose whether agents in new channels run in microVMs or with your permissions on this host. A hosted workspace always isolates agents. Switching off pauses new agent starts there. Teammates can still talk. If Agent access changes while paused, an approved plan waits until the operator turns sandboxes back on.
- **Storage budget.** See how much space running and stopped sandboxes use across folders. Set a limit for starting sandboxes, or leave it empty for no limit.
- **Prune and purge.** Select stopped sandboxes individually or by folder. Prune keeps any that need a snapshot. Purge asks for confirmation and saves the work before removing the sandbox.

## How a person reaches it

- In **Settings → General**, use **Choose…** beside **Projects folder**, **Lanes folder** or **Storage folder**. The system dialog lets you choose a folder on a mounted drive, including when you host a team on this machine. If the host has no dialog, choose from its folders in the command palette. Cancel keeps the current folder.
- From another device on your tailnet, the command palette lets you open a project, choose a clone destination or change project and lane folders on your own host. It opens no window on that machine. Manage sandboxes and team directory storage on the host itself.
- Choose folders outside Git checkouts for worktrees, sandboxes and the team directory. If Git cannot start, Neuve keeps the previous location. Check Git on the host and try again.
- In **General → Sandboxes**, set **Run agents in sandboxes** and **Storage budget (GiB)**. Next to **Storage used**, open **Manage…** to select stopped sandboxes and choose **Prune** or **Purge…**.
- When creating a team directory on **This Mac**, choose its storage folder before pressing **Create**. To move it later, use **Settings → Team → Directory storage folder** on the serving machine. Its listings and shares move together. If the drive goes missing, reconnect it to resume live updates or use **Stop serving** to disconnect the directory. Disconnecting leaves the files on that drive and ends access through its shares. If the drive is connected but Neuve cannot verify the folder, restore its permissions before stopping the directory.
- A [hosted workspace operator](../../../docs/hosted-workspace.md#manage-sandbox-storage) opens General on the controller. Teammates have no access to the controller's folders or storage controls.

## How an agent reaches it

A chat uses the location its channel was given. When the storage budget prevents a start, the agent receives the reason. Only the host can change settings or reclaim space.

## What shows it worked

- Reopen settings. The chosen folder and budget are still there. A long path shows the folder name at the end.
- A new channel uses the new choice. An earlier one returns to its own sandbox, even on a different drive.
- After cleanup the list shows what remains. A kept sandbox has a reason. Returning to a purged chat restores saved work through [the chat's work lane](work-in-a-thread.md).

## Gotchas

- If you turned sandboxes on and the runtime becomes unavailable, restore it or turn sandboxes off before creating a personal channel or fork. The [setup guide](../../../apps/neuve-cli/SETUP.md#manage-sandboxes) explains when existing personal channels move to host worktrees.
- Choosing a new folder leaves earlier sandboxes in place. You can disconnect an earlier drive after removing its last sandbox. To start another sandbox in a channel pinned to that drive, reconnect it. If you erase a drive, choose a different folder on it for new sandboxes. Neuve keeps the old location reserved for channels that still use it.
- While a disk is being prepared, **Manage…** marks the sandbox **Starting**. Only stopped sandboxes can be selected for cleanup. If the host cannot prepare the folder or copy the disk, the chat tells the owner what to check without showing the folder path.
- If cleanup stops after removing the guest, **Manage…** still counts the remaining files. Retry cleanup or return to the chat to finish freeing the space.
- If another tool removes a container, **Manage…** shows any files left in your chosen folder. They still count toward the budget. Neuve starts the next sandbox separately. Move the kept files somewhere safe before deleting their channel. If the check fails, check the drive and its permissions, then try again.
- The host checks the budget before starting or resuming a sandbox. When the budget is full, stopped sandboxes wait too. The chat receives the reason. A running sandbox can grow beyond the limit. A new sandbox that exceeded the budget has to pass the check before its first command, even if the engine failed to remove it. If a sandbox cannot be verified, the total is unknown and a budget blocks new starts. Shared images, host projects and the team directory have their own storage.
- When work moves from a sandbox to the host, you can finish it there and delete the channel. Neuve checks for existing files and links before adding a draft file. When a draft can’t be fully saved in the host folder, the chat gets its location in Git. It can recover a verified draft from the host’s mirror even if Git removed the old copy in the project. A draft that changes a submodule link stays available even if you make more edits before merging. If a folder never moved or a final send failed, work inside a submodule can still be in the sandbox. Restore the runtime to check it before deleting the channel. If no branch contains the sent commit, a draft left only in the mirror cannot replace the sandbox’s working copy.
- If a drive is gone for good, choose an available sandbox folder for new channels. Archiving keeps the missing sandbox. Deleting its channel saves the last work sent to the host and leaves files on the missing drive. If the host received work it could not save in the project, it keeps the channel. Recover that work in the project before trying again. Reconnect the drive before deleting if you need edits the sandbox never sent. If the last copy on the host includes a submodule, the channel stays until the drive returns so the host can check for edits inside it.
- Closing the list lets cleanup continue. Reopen it in the same settings session to see what finished while it was closed.
- Removing a finished agent’s sandbox keeps its changes visible in Diff. Other parts of the plan can still start once their prerequisites land.
- A sandbox sends edits outside the folders selected in a sparse checkout. While Git changes its selection, the host receives additions and edits. The next stable save can include deletions. If the index is missing, restore a backup or use [Git’s mixed reset](https://git-scm.com/docs/git-reset) to rebuild it from `HEAD` while keeping the files on disk. A reset cannot recover staged work that existed only in the missing index. If a cleanup snapshot would miss a modified file, Neuve keeps the sandbox. Include that folder in the checkout or commit the edit inside the sandbox, then retry cleanup.
- Prune and Purge keep a sandbox when an unfinished Git operation, a pending lock or an ignore rule could hide work. Finish or cancel the operation. For a leftover lock, reopen the chat and ask the agent to check it. Once Git is idle, save pending work to the project before removing the lock. Save work held only by a tag, a private ref, a Git note or a replacement ref before removing it.
- Empty locks and a replacement index with no extra work allow cleanup. When an agent or channel ends, the snapshot keeps files on disk and staged changes outside a sparse selection. Unpublished commits on branches and tags keep the sandbox. A fetched tag on a file or tree and a pending remote fetch do not. A bisect, Git notes, replacement refs and other private refs are left out, as on a normal channel archive. The host logs the omitted ref names. If a commit hook formatted a file, the final snapshot saves the version on disk. Files added with `git add -f` or `git add -N` in either index are saved if still on disk. A stopped commit’s pending index does not reinstate a deleted file. Staged executable bits, symlinks and submodule commits still count when Git is set to ignore them. Other ignored files are left out.
- If you remove a copied repository’s inner `.git`, include the folder in your sparse checkout so Git can save its files. Empty folders and ignored files alone leave a submodule link intact. When a registered submodule has no repository, ordinary sends and the final snapshot preserve the link and omit loose files in that folder. Prune and Purge keep the sandbox if any of those files are outside the ignore rules. Move them out of the folder or restore its repository, then retry. When the submodule repository is gone, Git can save an ordinary folder, file or symlink in its place. If the link was removed from the index and Git would ignore the replacement file or symlink, the sandbox stays. It also stays if the old repository still holds work in `.git/modules` or if you staged the removal and left its checkout in place.
- If you commit the removal but leave the submodule checkout in place, Prune and Purge still keep the sandbox. To continue working after cleanup, restore the submodule link and its registration in a commit, then retry. To end the chat, you can leave the folder in place. Neuve saves the nested draft in Git, verifies that the parent snapshot points to it and logs its repository and ref for recovery. If verification fails, the sandbox stays.
- A sandbox stays in place if it holds the only copy of a queued Git push. Resolve the push before retrying cleanup. Restoring a saved commit never pushes it.
- If the engine refuses deletion, you can continue in the same sandbox and retry cleanup. If the host can’t confirm what happened, Git keeps the latest saved draft.
- On a Mac, choose an APFS volume or a mounted APFS disk image for sparse disks. With Kata on Linux, the selected folder holds work lanes and caches. Docker manages images and container layers.
- Both cleanup actions discard caches and ignored files. Save anything you want to keep in Git first. A running sandbox or one whose work cannot be saved stays in place.

## Flows behind it

[Choosing folders](../../state-flows/ace/sandboxes.md#choosing-a-folder) covers browsing and moving the team directory. [Starting a guest](../../state-flows/ace/sandboxes.md#starting-a-guest) and [reclaiming space](../../state-flows/ace/sandboxes.md#reclaiming-space) explain placement, the budget and recovery.
