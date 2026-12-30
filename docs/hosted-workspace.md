# Host a team workspace

Connect to the team's network and open its HTTPS link in a browser. No installation is required. In local Ace, paste the link under **Settings → Team → Open your hosted team**. If **Welcome to Neuve** is on screen, you can use **Open your hosted team** there too. Both paths open the same workspace in your browser. You can skip the peer directory.

Sign in with GitHub or your company account. If the account isn't a member, ask the team owner or workspace operator to add it. Open a channel or start one. Use **Chat** for people and mention `@neuve` for an agent. The team supplies the project and model. Personal subscriptions and local files stay on your machine.

After sending a task you can close the browser or turn off your computer. Reopen the channel link to see progress or answer a request. [What works in the hosted workspace](../architecture/feature-map/ace/hosted-workspace.md#gotchas) covers plans, reviews and local tools.

On a shared browser, sign out before handing it over. Ace clears local message drafts when it returns to sign-in after sign-out, session expiry, removal from the team or a controller restart. Posted messages and the agent's saved files stay on the server. Teammates can see comments you save on a plan before you send them to the agent.

## Invite a teammate

1. **Admit the person.** In the hosted workspace, the team owner opens the account menu and chooses **Invite teammate**. Enter the GitHub username, choose **Find**, check the profile and confirm **Add** for that username. For an operator-managed team, ask the operator to add the account.
2. **Send the link.** Use the copy button beside **Team link** in the invite dialog, or **Copy channel link** in the channel header. Send it to the teammate on the team's network. A link grants no access. Membership covers the project and all its hosted channels.
3. **Allow agent work if needed.** The channel creator controls **Agent access**. With it off, teammates can still read and chat. Turning it off leaves active turns running and can [start a plan the channel owner approved](#start-an-approved-plan).

**Remove from team** closes the person's sessions and blocks sign-in. Work already running continues. The [access flow](../architecture/state-flows/ace/hosted-workspace.md#sign-in-and-membership) shows which changes require a fresh session.

## Start an approved plan

With **Agent access** on, a person can approve a plan, but the card reads **Not started**. The reason describes the setting at approval time.

- When you turn **Agent access** off, only you as channel owner can still ask agents to work. A current plan you approved can start automatically.
- A plan a teammate approved still waits. As channel owner, read the approved version and choose **Start work** on its card or in the **Plan** tab. The teammate's approval stays on the plan.

Turning access on during a build pauses new tool calls by the plan's agents. A call in progress can finish. Turning access off clears the pause and lets pending work continue. The [channel's shell rules](../apps/neuve-cli/SETUP.md#channel-permissions) still apply.

## Set up one deployment

Use one controller, one trusted Git checkout and one HTTPS origin per team project. Every member has access to that project and its hosted channels. Use a fresh service account and home directory. Keep personal sign-ins, kubeconfig files, service account tokens, container sockets and unrelated volumes out of the pod.

### Sign-in

Register a dedicated client with one provider. Set its callback to `https://team.example.org/auth/callback` and replace the example origin throughout. Have your secret manager render this file at `/run/neuve/hosted.json` in a private, memory-backed directory. Use a regular file owned by the service user, mode `0600`, with no symlinks in the path. Do not commit the rendered file.

```json
{
  "origin": "https://team.example.org",
  "bind": "0.0.0.0",
  "port": 8000,
  "guestRuntime": "kvm",
  "clientId": "replace-from-secret-store",
  "clientSecret": "replace-from-secret-store",
  "owner": 123456
}
```

- **GitHub.** [Register a GitHub OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app) for this origin. Neuve asks for [no scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) and reads the signed-in user's public profile. Set `owner` to the [numeric GitHub account ID](https://docs.github.com/en/rest/users/users#get-a-user) of the person managing the team. Ace checks public profiles and saves membership by account ID in the controller's private `neuve-hosted/github-members.json`. Back up this file with the project. It belongs to this owner, origin and project path. For operator-managed membership, replace `owner` with `"members": [123456, 789012]` containing every admitted account. This also works for users who cannot be found through public lookup.
- **OpenID Connect.** Register a confidential web client with discovery, a signing key set, authorization code flow, PKCE S256 and `client_secret_basic`. Replace `owner` with the two fields below. Use the exact issuer and the subject issued to this client. [OpenID Connect identifies a person by this pair](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability). Choose a recognizable display name for each person. An email address can change.

```json
{
  "issuer": "https://identity.example.org/realms/studio",
  "members": { "opaque-subject-from-this-client": "Casey Lee" }
}
```

For operator-managed membership, atomically replace the settings file in the same directory with an updated `members` value. Members who remain on a valid list stay connected. Removed members lose their sessions. An unreadable or invalid replacement ends all sessions. Updating an init container's inputs requires rerunning it. Restart the service to change the provider, client credentials, origin or membership mode. Membership lists are separate. Check the admitted accounts before switching modes. Sessions live in memory for up to eight hours. A restart requires sign-in again.

### Team model and Git

If the team model is unavailable, you can still open existing channels and send messages in Chat. Restore the managed settings, then choose **Check again** on the dashboard to start a new channel or ask an agent. No restart is needed.

[Test an endpoint](model-routing.md#connect-a-server) with tools and usage. Set `policy.allowedModels` to the permitted endpoint references and `policy.defaultModel` to one of them. [Install the tested configuration as a managed policy](model-routing.md#manage-a-deployment) for the service user. Linux reads the private pointer from `/state/.config/neuve/routing/policy.json`. Use a gateway the controller can reach independently of anyone's laptop.

Clone the trusted project, including its submodules, to `/state/project` and set a Git author on that checkout. Sign-in grants no Git access. Provision any required repository access separately on the controller. Check branch permissions before enabling pushes.

Before starting the controller, run the matching CLI as the service user with the retained home mounted at `/state`. [Set up the repository](../apps/neuve-cli/SETUP.md#set-up-a-repository) and install Git capture hooks so the operator can review the work. The controller handles the guest's scope and proof commands alongside Records.

```sh
neuve setup --repo /state/project --agents none --no-skills </dev/null
neuve setup hooks --repo /state/project --agents none </dev/null
```

### Review and publication

Check the controller's push result. A successful `git push` inside the guest only confirms delivery to its outbox. If the remote refuses a push, check access on the controller. Hosted agents see the branch and recovery step without the remote's error output.

- **Chat lane.** Check the named branch on the project's remote. After a refusal, resolve the cause and compare any recovered work before asking the chat to run `git push` again.
  - **Interrupted push with a lock.** Wait for Git to finish. The host leaves the lock in place. If recovery fails or the worker stops before recording the refusal, the next worker checks the push again. If the operator confirms that `.git/neuve-outbox/refs/heads/<lane branch>.lock` in the guest is stale, they can remove that lock alone. Once it clears, follow the steps below for a refused push.
  - **Refused push.** If Git rejected the push, check the branch rules with the host operator. If the notice confirms the commit is on the local `neuve-recovered-<commit>` branch, it remains there even if you amend the lane later. Ask the chat to compare it with the current lane. Merge the work you need and any newer remote changes into the original lane. Check the result before pushing from that lane. Only the chat holding the lane can retry a push.
  - **Could not save the commit.** Keep the guest and its outbox. The [controller keeps the push record with the clone](../apps/neuve-host/src/isolate.ts). If the push is unconfirmed, check the remote branch first. It may already contain the commit. Wait for any Git writer to finish. If the named recovery branch holds unrelated work, ask the operator to rename it to an unused name. Run `git status` in the lane to let recovery try again. Confirm the recovery branch contains the intended commit before comparing it with the lane.
  - **Nothing ran** applies to the blocked command. An earlier push may have reached the remote. After recovery, retry the blocked command only if needed. If the chat returned a command result alongside **could not save** or **The push is still queued**, the command already ran. Check its result before repeating any work.
  - **Controller cannot record the push.** If the controller says it could not check or send a queued push, restore write access to its Git mirror. When the mirror is writable, the next check can publish an ordinary push if the chat holds the lane. If a record survived the failed write, the host checks the commit against its local tracking branch. Check the remote before repeating the push. Replacing history requires a fresh push.
  - **Could not read the push outbox.** Keep the guest and inspect `.git/neuve-outbox`. Check the lane’s log under `logs` and restore the original readable file if necessary. After repair, the next check can send a queued ordinary push. If the command already ran, check the remote before repeating any work.
  - **Push could not be confirmed.** The remote can accept a push and lose the reply. A worker can also stop while waiting for Git, or Git can append a push to an incomplete log entry. Check the remote branch first. If the host could not save the commit locally, follow **Could not save the commit** above even if the remote already has it. If the commit is missing and you still want to publish it, compare the recovered commit with the current lane and merge newer remote work before pushing again. After a handoff, ask the chat holding the lane to do that. This notice also covers an interrupted force push. A fresh force push by the coordinator can replace a teammate's work. Use it only if that is intentional.
  - **Force push refused.** The host cannot reuse a refused force request after a restart or a change of coordinator. A plain push on top of that rewrite cannot replace the remote history. Check the remote branch first. If you still intend to replace its history, ask the approved plan's coordinator to force-push again while holding the lane.
- **Plan branch.** The landing stays on the controller. Match the approved plan, branch and commit in the push notice to the work log. When access returns, compare the branch in the notice with the branch of the latest approved plan. If they match, ask the planning chat to have the implementer call `agent_land` again. A revision delivered to a running implementer keeps that branch even if its title changes. If a later plan started on another branch, `agent_message` would reach the wrong implementer. Have the operator verify the original branch and commit on the controller, compare the remote and retry a normal push of that branch only if it is still intended. If the lane diverged from the plan branch before landing, follow the [merge and retry steps](../architecture/state-flows/ace/hosted-workspace.md#the-chats-guest).

Hosted agents can read scope and record or list proof for their own lanes. The plan's reviewer checks the landed work and reruns the checks. On approval, the reviewer gives the operator the branch, exact `<base>..<head>` and proof.

The operator [configures a review route](model-routing.md#review-a-change) and requests final review on the controller alongside Records. A managed endpoint used for reviews needs an immutable revision and a separate check for structured output. The operator handles pull requests and publication after review. A push grants no approval.

### Linux service

Build both stages from the same revision. From the repository root, put the [matching Linux release](development.md#rehearse-a-release) archives `neuve-linux-x64.tar.gz`, `neuve-ace-linux-x64.tar.gz` and their trusted `SHA256SUMS` in an otherwise empty directory named by `release`.

```sh
test -z "$(git status --porcelain)" || exit 1
cp scripts/install.sh "$release/"
docker build --build-arg NEUVE_REVISION="$(git rev-parse HEAD)" \
  -f apps/neuve-host/guest/Containerfile -t neuve-controller .
docker build --network none --build-arg CONTROLLER=neuve-controller \
  -f apps/neuve-host/guest/service.Containerfile -t neuve-service "$release"
```

The [service image](../apps/neuve-host/guest/service.Containerfile) runs as user and group 33. [Tini](https://github.com/krallin/tini) forwards shutdown signals and reaps exited children. Its command is equivalent to

```sh
neuve workspace --repo /state/project --hosted /run/neuve/hosted.json \
  --profile local --user service --port 0
```

- Mount a retained, writable private home at `/state`, private settings at `/run/neuve` and a writable `/tmp`. Keep the image read-only, drop capabilities and disable privilege escalation. Allow the service user access to the KVM device through a [device plugin](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/). The guest has its own disk and kernel and no network interface. Each active guest uses up to 8 GiB. The image sets the agent pool to two. Leave room for the controller, Git and the operating system.
- Compare usage across the whole `/state` volume with its storage allocation. Also monitor free bytes and inodes on the underlying filesystem, which may be shared. Guest disks, Git objects, snapshots and logs share it. There is no per-chat limit on Git data. Keep room for in-flight saves and a backup. If space runs low, pause new work before a save fails.
- Keep the workspace HTTPS address private to the team's network. On Tailscale, allow only the intended tailnet users or devices to reach the gateway. Terminate TLS there. Preserve the public Host and Origin, forward WebSocket upgrades at `/ws`, allow long connections and keep the backend private. Keep query strings, cookies and authorization headers out of logs. Probe `/` with the public Host. An unauthenticated GET to `/ws` must return 401.
- Verify with two accounts. Share a channel, ask the agent to run a test, disconnect and reopen the same link. Turn Agent access off and check that the teammate can chat but cannot start an agent in that channel. Remove the test account from membership and confirm its open session closes.

### Manage sandbox storage

Only the controller operator can open these controls. Read `host.port` in `/state/.local/state/neuve/workspace/state/neuve-hosted/` on the running service. Forward that loopback port privately to the **same** port on your own loopback interface. In a private browser window, open `http://127.0.0.1:<port>/#token=<owner-token>` with the contents of the adjacent `host.token`. Keep the port and token out of public routing, shell history, screenshots and logs. Close the private window and tunnel when finished. Team sign-in never grants this access.

Open **Settings → General → Storage**.

- **Run agents in sandboxes** pauses new agent work when off. Conversations remain available. Hosted commands always require an isolated guest.
- **Sandbox folder** opens the system picker on the controller, including when you host the team on your own machine. If the controller has no picker, **Choose…** lists its folders in the command palette. Mount a persistent volume writable by the service user outside the project, lanes and private host state. Choose it before creating channels. Each channel keeps its original location, including after a controller restart. Mount all those volumes at their original paths on the replacement controller. Reconnect a missing volume before resuming.
- **Sandbox budget (GiB)** covers allocated guest disk space across those locations. The host checks before a cold start and after creating a disk. Running guests can keep writing. Use filesystem quotas for a hard limit and reserve space for Git, saved work and the controller. Clear the field to remove the budget.
- **Manage storage…** groups worktrees and sandbox disks by location. Branches without host checkouts use no worktree space. Select idle host worktrees or stopped guests. **Prune** skips drafts and commits that need saving. **Purge…** confirms first and saves recoverable Git work for the next start. Both remove caches and ignored files, and everything a sandbox keeps outside the project. Busy, changed or unsafe guests stay in place. Refresh before retrying.

Team chats cannot inspect or change controller storage. Use the operator connection. The [storage flows](../architecture/state-flows/ace/sandboxes.md) show how the host checks identities and handles an unavailable disk. The [personal workspace settings](../apps/neuve-cli/SETUP.md#manage-storage) cover Apple and Kata.

### Replace or roll back the controller

Use the same revision for the [guest and controller](../apps/neuve-host/guest/Containerfile) and the CLI release. The service build rejects a dirty or mismatched release. Keep both image digests with the backup.

- Set `terminationGracePeriodSeconds: 180` on the pod. This gives the [worker shutdown](../apps/neuve-cli/src/workspace-runtime.ts) up to 130 seconds and leaves time for the rest of the [termination sequence](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination-flow).
- Ask the team to finish work and copy any message drafts they need. Check all channels for running and queued turns and resolve pending approvals. Block new connections at the workspace route and close remaining browser connections. Check again for active work before stopping the pod.
- Wait for the controller to exit. Check `neuve-hosted/logs/channel-*.jsonl` and the [shutdown receipt](../apps/neuve-host/src/worker-close.ts) in `neuve-hosted/channels/<channel>/worker-close.json` before the next worker clears it. Look for `isolate.push.failed`, `isolate.work.unsent` or `isolate.cut` even after a clean exit.
- Check for `isolate.stop.forced` even at startup or while idle. It confirms the guest exited. For `isolate.stop.failed`, verify the guest has stopped before proceeding. At shutdown, the worker logs `worker.isolates.close.failed` and sets `ok` to false if it forced a stop, a draft timed out or a stop remains unconfirmed.
- If a worker disappears during startup, work or shutdown, check `neuve-hosted/isolates/<name>.monitor.jsonl` for the same stop events. The [guest launcher](../apps/neuve-host/guest/guest.py) records warnings outside the guest, even when the worker cannot write a receipt. A clean stop adds no line. A missing warning alone cannot confirm a clean stop.
  - Match the UTC time `t` and guest name `isolate` to the incident. Check `caller` and `pid` to identify the reporting process. A `launcher` or `monitor` entry includes the original `worker`. The boot process reports `boot` if the initial connection fails and it has to force a stop or cannot confirm exit. Like a direct `stop` or `remove`, it has no worker field. From `neuve-hosted/isolates`, set `name` to the guest name and compare `disk` with `stat -c '%d:%i' "guests/$name/disk.qcow2"` on the same mount. Older lines survive cleanup and may refer to another disk. Keep the affected disk and verify its drafts before resuming.
- If the controller archives or deletes a stopped channel, check the result for retained work and `neuve-hosted/logs/host.jsonl` for a forced or failed stop. This cleanup writes no new worker receipt.
  - If the controller restarted a guest and cannot confirm its exit, it keeps the guest’s place in the agent pool. Concurrent cleanup requests for that guest share one result. If `isolate.stop.wait.failed` appears, keep the disk, restore access to the guest metadata and retry cleanup. The controller resumes waiting if it cannot confirm the stop. It returns the place when it confirms the guest stopped or is gone.
  - If `isolate.kept` names a queued push, keep the disk and mirror. If the host could not read the outbox, restore read and search access before retrying cleanup. A chat may have amended its commit after pushing it to the outbox. Check the original and amended commits before [retrying publication](#review-and-publication). Cleanup never pushes to the remote.
- Back up the stopped volume, including Git refs, work lanes, Records, channel logs and guest disks. Check the backup before using it. Never start a second controller against this state. [ReadWriteOnce permits multiple pods on the same node](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#access-modes).
- After a failed save, a timeout or either stop warning, pause the upgrade and keep the guest disk. Reopen the chat on the original controller with the route restricted. A disk made for a different login user also needs that controller.
- If `isolate.work.unsent` reports `Permission denied`, make sure the guest user can read the path and enter its parent directories. This affects tracked files too. Ask the agent to read the draft and let the turn finish to retry the save.
- Before retiring the guest, verify its commits and drafts on the controller. The next turn can [retry an unfinished fast-forward from the guest's outbox](../architecture/state-flows/ace/hosted-workspace.md#the-chats-guest). Check the remote branch and [resolve any push refusal](#review-and-publication). If you restarted the original controller for recovery, drain it, stop it and back up the volume again.
- Start the new controller with the same project. Restrict access to the operator while checking [guest recovery](../architecture/state-flows/ace/hosted-workspace.md#the-chats-guest), history, a saved draft and a resumed run. Check the new logs too. `isolate.recover.failed` blocks the channel. If `isolate.recover.unavailable` names a chat, keep its guest disk and check whether it is still running. Reopen the route only when those checks pass.
- To roll back, drain and stop the replacement using the same steps. Preserve its volume separately. Restore the original image with its matching volume and repeat the checks with the route restricted.
- **A backup can restore access you revoked.** Before reopening a restored workspace, compare [membership and Agent access](#invite-a-teammate) with the team and channel owners’ current decisions. Reapply any revocations made since the backup. Keep the route restricted if you cannot verify access.
