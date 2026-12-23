# Host a team workspace

Connect to the team's network and open its HTTPS link in a browser. No installation is required. In local Ace with no project open, use **Welcome to Neuve → Open your hosted team**. Otherwise paste the link under **Settings → Team → Open your hosted team**. Both paths open the same workspace in your browser. You can skip the peer directory.

Sign in with GitHub or your company account. Open a channel or start one. Use **Chat** for people and mention `@neuve` for an agent. The team supplies the project and model. Personal subscriptions and local files stay on your machine.

After sending a task you can close the browser or turn off your computer. Reopen the channel link to see progress or answer a request. [What works in the hosted workspace](../architecture/feature-map/ace/hosted-workspace.md#gotchas) covers plans, reviews and local tools.

## Invite a teammate

1. **Admit the person.** In the hosted workspace, the team owner opens the account menu and chooses **Invite teammate**. Enter the GitHub username, choose **Find**, check the profile and confirm **Add** for that username. For an operator-managed team, ask the operator to add the account.
2. **Send the link.** Choose **Copy link** in the invite dialog or **Copy channel link** in the channel header. Send it to the teammate on the team's network. A link grants no access. Membership covers the project and all its hosted channels.
3. **Allow agent work if needed.** The creator of each channel controls **Agent access** there. With it off, teammates can still read and chat. Turning it off leaves active turns running.

**Remove from team** closes the person's sessions and blocks sign-in. Work already running continues. The [access flow](../architecture/state-flows/ace/hosted-workspace.md#sign-in-and-membership) shows which changes require a fresh session.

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

For operator-managed membership, atomically replace the settings file in the same directory with an updated `members` value. Removed members lose their sessions. Updating an init container's inputs requires rerunning it. Restart the service to change the provider, client credentials, origin or membership mode. Membership lists are separate. Check the admitted accounts before switching modes. Sessions live in memory for up to eight hours. A restart requires sign-in again.

### Team model and Git

If the team model is unavailable, you can still open existing channels and send messages in Chat. Restore the managed settings, then choose **Check again** on the dashboard to start a new channel or ask an agent. No restart is needed.

[Test an endpoint](model-routing.md#connect-a-server) with tools and usage. Set `policy.allowedModels` to the permitted endpoint references and `policy.defaultModel` to one of them. [Install the tested configuration as a managed policy](model-routing.md#manage-a-deployment) for the service user. Linux reads the private pointer from `/state/.config/neuve/routing/policy.json`. Use a gateway the controller can reach independently of anyone's laptop.

Clone the trusted project, including its submodules, to `/state/project` and set a Git author on that checkout. Sign-in grants no Git access. Provision any required repository access separately on the controller. Check branch permissions before enabling pushes.

Before starting the controller, run the matching CLI as the service user with the retained home mounted at `/state`. [Set up the repository](../apps/neuve-cli/SETUP.md#set-up-a-repository) and install Git capture hooks so the operator can review the work. The guest uses the controller's Records.

```sh
neuve setup --repo /state/project --agents none --no-skills </dev/null
neuve setup hooks --repo /state/project --agents none </dev/null
```

### Review and publication

The hosted agent can read scope and record or list proof for its own lane. Hand the committed base and head to the trusted operator. The operator [configures a review route](model-routing.md#review-a-change) and requests final review on the controller alongside Records. A managed endpoint used for reviews needs an immutable revision and a separate check for structured output. Chat alone does not establish that the endpoint can review.

Landing a plan can push its branch if the controller has Git access. If the push fails, the local landing stays on the controller. After restoring access, the implementer calls `agent_land` again. The operator handles pull requests and publication after review. A push grants no approval.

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
- Terminate TLS at the team's gateway. Preserve the public Host and Origin, forward WebSocket upgrades at `/ws`, allow long connections and keep the backend private. Keep query strings, cookies and authorization headers out of logs. Probe `/` with the public Host. An unauthenticated GET to `/ws` must return 401.
- Verify with two accounts. Share a channel, ask the agent to run a test, disconnect and reopen the same link. Turn Agent access off and check that the teammate can chat but cannot start an agent in that channel. Remove the test account from membership and confirm its open session closes.

### Manage sandbox storage

Only the controller operator can open these controls. Read `host.port` in `/state/.local/state/neuve/workspace/state/neuve-hosted/` on the running service. Forward that loopback port privately to the **same** port on your own loopback interface. In a private browser window, open `http://127.0.0.1:<port>/#token=<owner-token>` with the contents of the adjacent `host.token`. Keep the port and token out of public routing, shell history, screenshots and logs. Close the private window and tunnel when finished. Team sign-in never grants this access.

Open **Settings → General → Sandboxes**.

- **Run agents in sandboxes** pauses new agent work when off. Conversations remain available. Hosted commands always require an isolated guest.
- **Storage folder** browses the controller's folders. Mount a persistent volume writable by the service user outside the project, lanes and private host state. Choose it before creating channels. Each channel keeps its original location, including after a controller restart. Mount all those volumes at their original paths on the replacement controller. Reconnect a missing volume before resuming.
- **Storage budget (GiB)** covers allocated guest disk space across those locations. The host checks before a cold start and after creating a disk. Running guests can keep writing. Use filesystem quotas for a hard limit and reserve space for Git, saved work and the controller. Clear the field to remove the budget.
- **Manage…** lists this workspace's sandboxes by folder. Select stopped guests. **Prune** skips drafts and commits that need saving. **Purge…** confirms first and saves recoverable Git work for the next start. Both remove caches and ignored files. Busy, changed or unsafe guests stay in place. Refresh before retrying.

The [storage flows](../architecture/state-flows/ace/sandboxes.md) show how the host checks identities and handles an unavailable disk. The [personal workspace settings](../apps/neuve-cli/SETUP.md#manage-sandboxes) cover Apple and Kata.

### Replace or roll back the controller

Use the same revision for the [guest and controller](../apps/neuve-host/guest/Containerfile) and the CLI release. The service build rejects a dirty or mismatched release. Keep both image digests with the backup.

- Set `terminationGracePeriodSeconds: 180` on the pod. This gives the [worker shutdown](../apps/neuve-cli/src/workspace-runtime.ts) up to 130 seconds and leaves time for the rest of the [termination sequence](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination-flow).
- Ask the team to finish work. Check all channels for running and queued turns and resolve pending approvals. Block new connections at the workspace route and close remaining browser connections. Check again for active work before stopping the pod.
- Wait for a clean exit and back up the stopped volume, including Git refs, work lanes, Records, channel logs and guest disks. Check the backup before using it. Never start a second controller against this state. [ReadWriteOnce permits multiple pods on the same node](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#access-modes).
- A guest disk made for a different login user needs its original controller. Save each such guest's work with the old build and verify that the host has the commits and drafts before retiring the guest. If a save fails, keep the disk and stop the upgrade.
- Start the new controller with the same project. Restrict access to the operator while checking history, a saved draft and a resumed run. Reopen the route only when those checks pass.
- To roll back, drain and stop the replacement using the same steps. Preserve its volume separately. Restore the original image with its matching volume and repeat the checks with the route restricted.
- **A backup can restore access you revoked.** Before reopening a restored workspace, compare [membership and Agent access](#invite-a-teammate) with the team and channel owners’ current decisions. Reapply any revocations made since the backup. Keep the route restricted if you cannot verify access.
