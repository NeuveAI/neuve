# Install Neuve in a repository

Most people install a release with the [README's one-line install](../../README.md#quick-start), which puts `neuve` in `~/.neuve`, and go straight to [setup](#set-up-a-repository). To work from a Neuve checkout instead, build the current Graph source, then install copies of the public CLI, that Graph engine and the review desk from your Neuve checkout into a folder of your own, and put its `bin` on your `PATH`:

```sh
bun run build:graph
bun run install:cli --prefix ~/.neuve-src
export PATH="$HOME/.neuve-src/bin:$PATH"
```

Keep a from-source copy out of `~/.neuve`, where the one-line installer puts release builds; it refuses a folder that holds a from-source install. Without `--prefix`, `install:cli` writes the machine's shared copy in `~/.local`, which every hook and terminal on the machine runs. That install is guarded: it takes only a clean integration branch such as `main`, after `bun run check` passed on that exact commit. That command runs static checks only, so the guard does not show the commit was tested; tests run in CI. A copy in your own prefix skips those guards. The maintainers' own machines run the released copy in `~/.neuve` and bring it up to date with `neuve upgrade`.

Graph's `mise.toml` selects its Go toolchain. `mise run build` is the equivalent configured build when mise is installed. The [root command table](../../docs/development.md#commands) says where `install:cli` puts the copies and what it refuses to replace; rebuilding or testing the workspace does not change them. If its manifest `<prefix>/lib/neuve/install.json` is corrupt or incomplete, remove it, `<prefix>/bin/neuve` and `<prefix>/lib/neuve/entire-graph`, then install again.

## Upgrading a running workspace

Finish work in Ace terminals before running `neuve upgrade`. With Ace installed, a version change restarts the running workspace at the same address. Open terminals close. The workspace resumes its channels, and a channel running without a workspace restarts on its own. Stopped workspaces stay stopped.

The installer reports when the files are in place. Wait for the workspace to report ready again. If it was started with a release that predates automatic restarts, stop it and start it once with the same command. If startup reports an error, resolve it before starting the workspace again.

## Linux release checks

The candidate builds target x64 and arm64. The installer checks for glibc 2.34 or later. Native release verification is pending. Use Git and a full clone. For a partial clone use Git with `--no-lazy-fetch` and make sure the required objects are already local. Check the result with `neuve doctor`. The binaries run without Bun or Go. Semantic inference separately needs Python, the workers' libraries and matching model snapshots. A successful setup alone does not verify inference.

Install with `--with ace` and start `neuve workspace --loopback --repo "$PWD"`. Leave it running and run `neuve ace open` in another terminal to sign in to that workspace in your browser. The printed `web` address alone works once the browser is signed in.

If there is no graphical opener or the browser doesn't open, run `neuve ace open link` in a private terminal. Paste the entire link into a browser on the same machine. It grants owner access. Keep it out of logs, chat and screenshots. The command refuses redirected input or output and `--json`.

For a separate micro-VM per chat, [configure Kata Containers](#isolates) before creating the channel. Without Kata, commands and edits use host worktrees with your Linux user permissions by default. Only give trusted people access.

Use `neuve auth list` to check accounts. Run `neuve ace models` while the workspace is running to include its signed-in accounts. On a headless server the standalone command can fail if it cannot read the desktop keyring. Reading or saving keys there requires libsecret and an unlocked Secret Service on the session bus.

With a reachable systemd user manager the installer registers `dev.neuve.worker.timer`. Check it with `systemctl --user status dev.neuve.worker.timer`. Use `--no-agent` to skip registration. Without a user manager you can still start work on demand. Run `neuve worker start` in the repository to pick up pending jobs. The worker exits when idle.

## Set up a repository

Run setup in an existing Git repository:

```sh
neuve setup --repo /absolute/path/to/repository
```

Repositories set up before the copy install keep their Graph link to the workspace build until `neuve setup --graph-binary <prefix>/lib/neuve/entire-graph` is re-run in them, with the prefix you installed into (`~/.neuve-src` above, `~/.local` for the shared copy).

Run setup before a review. In a repository where setup hasn't run, `neuve review` and `neuve review desk` stop and print the `neuve setup` command to run. Setup resolves the Git root, records the built executables it found and checks, through the validated Graph-client boundary, that the Graph engine can work on the repository: its identity and capabilities, the repository's Git metadata and the engine's preparation plan for `HEAD`. In a repository whose objects live in another repository (cloned with `--shared` or `--reference`), the client doesn't read the Git metadata yet, so setup checks the engine's identity and capabilities alone; reviews read their own clone and work there. It indexes nothing: a review builds and stores what it reads itself.

Setup prints one line per step, each marked done, skipped, needs you or failed, and ends with what is left for you as exact commands, then the next one (a review). At a colour terminal the marks are symbols in colour; without a terminal (a script, an agent's shell), with `NO_COLOR`, `TERM=dumb` or in CI, the same lines are plain text whose mark is a word (`ok`, `skipped`, `to do`, `failed`), and nothing is asked. `--json` prints only setup's record on standard output (the installation, the revision, whether local work differs from `HEAD`, and the engine check), with the lines on standard error and no question asked.

Setup keeps its state beside the Records store, in `<git common directory>/neuve/setup/`, so the repository's working tree and `git status` are the same before and after it. Every worktree of the repository shares it, as they share the store.

| Path under `<git common directory>/neuve/setup/` | Purpose                                                                                                    |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `config.json`                                    | The installation (schema 4): the repository that ran setup, and the CLI and Graph engine it found, by path |
| `initial-index.json`                             | The engine check: its status, the revision and the engine's identity                                       |

Setup links nothing: the Graph engine refuses a repository whose Git directory holds a link to another volume. A recorded engine that is gone (after an install elsewhere) gives way to the engine beside the CLI the next time setup runs. A Graph refresh (`neuve query --refresh-cache`) checks the revision out in a temporary view outside the Git folder and on the repository's disk: `<temporary folder>/neuve-<uid>/graph-views/`, else `/private/tmp/neuve-<uid>/graph-views/`, else `.neuve-<uid>/graph-views/` at the top of the repository's disk, each a private folder of yours, removed when empty. Only when none can be made does it go in the store's `graph/views/`, under the same checks, where Graph refuses a repository that commits a link leaving its disk; `neuve query` then says so and what to change.

Setup also settles how reviews sign in, kept as `review.route` in your Neuve settings (`~/Library/Application Support/Neuve/settings.json` on macOS):

- `neuve setup --route openai` chooses ChatGPT; then sign in with `neuve auth login openai`.
- `neuve setup --route anthropic` chooses an Anthropic API key; then set `ANTHROPIC_API_KEY` in the shell you run Neuve from. It must be an API key: a Claude subscription token doesn't work.
- `neuve setup --route claude` chooses your Claude subscription, through Claude Code. Install Claude Code and sign in with its own `claude auth login` first; setup then checks that sign-in, as `neuve auth status claude --check` does, without spending usage. Both need Claude Code installed.
- Without `--route`, setup asks on a terminal when no route is set yet ("How should reviews sign in?", with the three choices; Enter decides later, and anything else is asked again). With no terminal (a script or an agent) it asks nothing, writes nothing and gives the command that chooses. A route already set is changed only with `--route`.

Setup changes only `review.route`: every other setting stays as it was. It refuses a settings file it can't read rather than overwrite it. When the settings path is a link (settings kept in a dotfiles folder), it writes the file the link leads to and keeps the link; a link that doesn't lead to a file of yours is refused. It never signs in for you. `neuve doctor` shows the route and whether its sign-in is there, without reading the credential. For the Claude route it only checks that Claude Code is installed, because checking the sign-in opens Claude Code, which can use the network.

`neuve review` and `neuve review desk` refuse a repository until setup has run there. Records live in `<git common directory>/neuve/` too; `neuve records --help` describes them. Graph's engine copy and the snapshots `neuve query` builds live in the machine's shared Graph cache, `<budget folder>/graph/cache/`, the one reviews use. `--graph-binary` and `--cli-binary` explicitly select built executables.

An earlier setup wrote `config.json`, `initial-index.json` and the links `bin/neuve` and `bin/neuve-graph` to `neuve/` in the working tree and added `/neuve/` to the local Git exclude file. Neuve's own record there still counts, so such a repository stays set up. The next `neuve setup` removes that folder only when every part is provably Neuve's: real folders, its own record naming those links and this repository, links where it names them, an index it wrote, and nothing Git tracks. Otherwise it leaves the folder as it is and says so in one line; a project's own `neuve/` folder never stops setup. The exclude line stays; it is harmless. Files from the removed review stack (`neuve/backend.env`, `neuve/acp-initialize.json`, `neuve/ledger.sqlite`, `neuve/cache/graph/`) are not read, and you may delete them.

## Isolates

For a [hosted workspace on Kubernetes](../../docs/hosted-workspace.md#linux-service), use the packaged controller and guest with KVM. The service needs no Docker socket. It refuses to run hosted commands if isolation is unavailable. The optional runtime and fallback below apply only to personal workspaces.

On Linux x64 and arm64, Ace can run each chat in a separate Linux micro-VM with its own clone. Each running chat requests 8 GiB of memory and up to two CPUs. The VM stops when the turn ends and its calls finish. The next turn can resume the same clone.

A VM and its agent share one place in the [agent pool](../../architecture/decisions/0019-agent-control-plane.md#the-engine). When the pool is full the guest waits before booting. Run `neuve jobs` on the workspace host to see running and waiting jobs. The default cap is based on CPU threads. If memory is tight, export `NEUVE_AGENT_POOL` with a smaller positive integer in every shell that starts Neuve or Ace. The first command to start the engine sets the cap for its lifetime.

Setup and upgrade check for the optional runtime. They do not install privileged software, restart Docker or grant access to its socket. [Docker daemon access carries root privileges](https://docs.docker.com/engine/install/linux-postinstall/), so only use a trusted local Engine.

- Check that the Linux host has `/dev/kvm`. Inside a VM this requires nested virtualization.
- Have the administrator install [Kata Containers and register the QEMU shim as `kata` with Docker Engine](https://github.com/kata-containers/kata-containers/blob/main/docs/installation.md#use-kata-containers-with-docker). Ace uses Docker 26 or later at `unix:///var/run/docker.sock`, regardless of the current Docker context. Install Docker Buildx for the first image build. Ace uses the default local builder and creates guests without copying Docker's client proxy settings.
- From the account running Ace, compare the two boot IDs below. They must differ. The second command downloads the guest base image if needed and removes the test VM when it exits.

```sh
cat /proc/sys/kernel/random/boot_id
docker --host=unix:///var/run/docker.sock run --rm --runtime=kata oven/bun:1.4.4 cat /proc/sys/kernel/random/boot_id
```

Run `neuve doctor` to check registration, then restart the workspace and create a new channel. An isolated chat whose VM fails to boot or shares the host's kernel runs no command. Check the workspace log for `isolate.unavailable` and correct the runtime before retrying.

On a Mac with Apple silicon and macOS 26 or later, setup and `neuve setup upgrade` offer, once per machine, to install Apple's `container` with Homebrew and start it (`container system start --enable-kernel-install`), or only to start it when it is installed. Without Homebrew, setup names its signed package at <https://github.com/apple/container/releases>. By default, when the container answers as `neuve workspace` starts (started first when it is installed but stopped), each chat's commands and file edits run in its own isolate, a micro-VM with its own clone of the chat's folder. `neuve doctor` lists the step while it waits for an answer.

### Manage storage

Open **Settings → General → Storage** on the host. **Run agents in sandboxes** controls new personal channels and forks. By default they use sandboxes when the runtime is available and host worktrees with your permissions otherwise. If you turn the switch on and the workspace later restarts without the runtime, new channels and forks run in host worktrees with your permissions, and Ace warns you. To use sandboxes again, restore the runtime and restart the workspace. Leave the switch on.

Changing the switch leaves existing channels where they are. If a personal workspace starts without a runtime, previously sandboxed channels move to host worktrees when their workers start. If you had turned the switch on, an open Ace window warns you. Only work already sent to the host can move. A [hosted workspace](../../docs/hosted-workspace.md#manage-sandbox-storage) always requires isolation. Turning the switch off there pauses new agent starts while team chat continues.

Use **Choose…** beside **Sandbox folder** to select a mounted drive or a folder on it. For Apple guests on a drive without sparse files, select a mounted APFS disk image. A host without a system dialog lists its folders in the command palette. Choose a writable local folder outside the project, work lanes and workspace state. Neuve creates a private subfolder. Keep earlier volumes mounted for existing channels. If you erase a drive, choose a different folder on it for new sandboxes. Neuve keeps the old location reserved for channels that still use it.

| Runtime | What the selected folder holds | What remains elsewhere |
| --- | --- | --- |
| Apple container | Each new guest's sparse disk on a volume that supports sparse files, such as APFS | The service creates the initial disk in its own storage and retains images and metadata |
| Docker with Kata | Each new guest's writable work lanes and cache | Docker retains images and the writable container layer |
| Hosted KVM | The guest directory including its writable disk | The controller retains its credentials, project and read-only exports |

Set **Sandbox budget (GiB)** for the workspace or clear it for no limit. No new or stopped sandbox starts when the budget is full or usage cannot be checked. Running sandboxes can exceed it. Host worktrees have a separate usage total.

**Lanes folder** sets where new channels keep Git worktrees. If a drive disconnects, reconnect it and retry. Neuve uses [Git’s worktree lock](https://git-scm.com/docs/git-worktree) to protect the offline checkout. Open **Manage storage…** to see both worktrees and sandboxes by location and chat. Expand **Paths** to distinguish checkouts. Select idle worktrees or stopped sandboxes. **Prune** skips work that needs saving. **Purge…** confirms first and includes drafts once Git saves them. Branches stay. Removing a sandbox discards everything on its disk that Git did not save. Removing a worktree discards caches and ignored files. Cleanup keeps a worktree with a nested repository or submodule history, even if Git reports no changes. For a downloaded dependency, use the package manager to clear the download once you have saved any local work. Deleting a channel leaves these external worktrees in Git and reports their paths. Keep submodule folders and their Git history together. [Worktree recovery](../../architecture/state-flows/ace/sandboxes.md#mapping-and-reclaiming-worktrees) and [guest cleanup](../../architecture/state-flows/ace/sandboxes.md#reclaiming-space) explain what returns when a chat resumes.

In a local main chat with teammate agent access off, ask “Show storage by drive” or “Prune the clean worktrees in this folder.” The main agent can also help set or clear the sandbox budget, change where new work goes and switch sandboxes on or off. Each change requires **Allow** on the host's approval card. A refusal leaves that change unapplied. Use a private project for storage questions. Anyone who can read the chat can also read storage details in its history, including paths and branch names from other projects.

From another device on your tailnet, use **Open folder…** or **Choose…** to select project and lane folders from the host in the command palette. Manage sandbox and team directory storage on the host itself.

For a team directory served on your own machine, use **Settings → Team** to choose its folder at creation or move it later. Listings and project shares move with the directory. When you reconnect a missing drive, live updates resume automatically. If it is gone for good, confirm **Stop serving** to disconnect the directory. Its files stay on the drive and its shares stop working. After restoring the directory's file from a backup at the same path, restart the workspace. A remote directory's storage is managed on its server.

## Channel permissions

Open the lock in the Ace channel header. The owner can save **Permissions** only while the channel is idle. Everyone who can run agents in that channel shares the setting, including agents working on approved plans. Other channels keep their own settings. When Full access is on, use **Agent access** in the header to confirm what teammates can use. If the rules or execution location change, reopen the dialog to check them.

| Mode | When no shell rule matches |
| --- | --- |
| Default | Routine work runs within the runtime's usual limits. Ace asks before higher-impact commands. |
| Ask before running unmatched commands | An attended chat asks for this command. An unattended chat skips it and can continue. |
| Full access | Commands and file changes can proceed without a workspace prompt. Check the location shown before confirming. |

When Ace cannot read the program name, wrapper options, Git options or settings, or the script passed to `eval` or a shell's `-c`, an attended chat asks a person and an unattended chat skips the command. Neither Allow nor Full access runs it automatically. Ace still refuses `rm -r` with an unresolved variable or substitution in the target or a relative path after `cd`. It also refuses shells nested too deeply and top-level commands it cannot parse.

### With no rules

Leave the lists empty for everyday work. In **Default**, Ace lets agents inspect files, edit, build, test and commit within the runtime's existing permissions. It never uses a built-in default to give Codex extra access.

An implementer whose approved plan calls for a push can run `git push -u origin <branch>` from its assigned work lane, subject to the same runtime limits. If the runtime blocks network access, an unattended push still needs an explicit grant. An implementer instructed to use `agent_land` should use that tool instead.

For ordinary branch changes, use `git switch <branch>`. Ace asks about `git checkout <name>` because Git can interpret the name as a file and discard edits. Creating a branch with `git checkout -b <branch>` can proceed.

Ace asks before direct commands such as `sudo`, `curl`, `rsync`, `rm -r`, `git rm -f`, `git reset --hard`, `git worktree remove`, other Git pushes and `npm publish`. It also asks about common commands that write outside their working folder or the assigned work lane, such as `touch ../file`. Choosing a different working folder for a command keeps the original lane protected.

On GitHub, routine reads such as `gh pr view` can proceed. Merging a pull request, deleting a repository or changing a release needs an answer. For `gh api`, Ace asks about explicit request methods, input files and fields because the [GitHub CLI can turn a read into a write](https://cli.github.com/manual/gh_api).

In an attended chat you can allow or deny that call. Without a person, the agent skips it and can keep working. A runtime may separately require permission to leave its sandbox.

When Codex runs a command in a different folder in the VM, Ace checks that folder before starting the command. You may see a second request showing the actual folder. If Ace cannot verify the request, run from the work lane and include any change of folder in the command.

### Custom rules

Give each shell pattern its own line. For example, put `git status *` and `bun test *` in **Allow**, `git push *` in **Ask** and `git push origin main` in **Deny**. The first two can run automatically. A push to a feature branch asks, and the exact push to `origin main` is blocked even in Full access. In Default, other commands still use the built-in policy.

- `*` matches any text. A trailing ` *` also matches no arguments. Matching is case-sensitive. An exact Allow rule for `echo red blue` won't approve `echo "red blue"` because the quotes turn two arguments into one. Each list accepts up to 100 patterns of up to 512 characters.
- A built-in block or Deny rule on any part Ace can read still blocks the whole command. Ask wins over Allow. An Allow covers one command at a time, so each command in a chain must match on its own. A redirect, assignment or variable expansion gets no automatic grant from an Allow rule. Ace checks Ask and Deny inside common wrappers such as `timeout`, `nice` and `xargs`, and in literal `eval` commands.
- Ace can’t read commands like `"$EDITOR" f`, `eval "$(fnm env)"` or `bash -c "cd $DIR && bun test"`. The same applies to a Git subcommand held in a variable or an unknown wrapper or Git option. If only the folder comes from a variable, quote the path, as in `"$HOME/.bun/bin/bun" test`. Use literal arguments for `git push` so Ace can check the remote update.
- The harness checks for direct destructive commands such as recursive removal of the project, work lane or home folder, disk erasure and deleting remote branches. Only an approved plan’s coordinator can force-push without a person’s answer. A rule can restrict that chat further.
- On the host, these rules are not a security boundary. Full access runs with your files, credentials and network. A matching Allow can let Codex run that command outside its work lane. Use the [isolate setup](#isolates) for a VM boundary. When a channel leaves its VM, Ace drops Full access and Allow grants on the host. Ask and Deny still apply.
- Rules check the command an agent runs. Deny `curl *` won’t stop `bash fetch.sh` from calling curl. Ace cannot see inside scripts read from a file or pipe (`cat s.sh | sh`, `sh < s.sh`), including program names held in variables there.
- Ace can miss commands in `trap`, shell aliases, interpreters such as `python3 -c`, other shells such as `csh -c` and `tcsh -c`, and wrappers such as `xcrun git` and `su -c`.
- The push check misses other commands that update a remote, such as `git send-pack`. Ace doesn't read saved Git aliases or remote push settings. `--git-dir`, `GIT_DIR`, `HOME` and `XDG_CONFIG_HOME` can change which settings Git reads. Saving `core.hooksPath` or `core.sshCommand` with `git config` can make Git run other programs.
- For recursive `rm`, write the target directly. Ace recognizes a plain home prefix (`~/` or `$HOME/`) and refuses variables and command substitutions in other targets. If the command also changes folders, use an absolute path or name the subfolder from the original directory without changing folders.
- Ace checks the folder before the first shell pattern. A pattern in the home folder or the work lane root is blocked even in Full access. Name hidden folders explicitly, since a pattern starting with a dot can match `..` or `.git`. Both `build/*` and `build/.cache/*` can proceed under the channel rules. The check can miss input piped to `xargs`, options held in variables, indirect paths or deletion through another tool.
- Shell rules apply during tasks and work on approved plans. Plan mode keeps its separate read-only session. These settings never answer a question, approve a plan or decide a human-required review. Desktop tools have their own switch.

## Review settings

Your own [review settings](../../packages/harness/src/settings.ts) choose the built-in route for reviews. They live outside every repository, at `~/Library/Application Support/Neuve/settings.json` on macOS and `~/.config/neuve/settings.json` elsewhere. The built-in default is Anthropic.

To review with a server, [test its capabilities and pin its deployment](../../docs/model-routing.md#review-a-change) before passing `--route endpoint:<name>`. Automatic can choose for new reviews when enabled for that purpose. A stored review keeps its chosen model on resume.

Run `neuve settings <key>` to read a setting. Add a value to set it. Values take JSON or plain text. Reads hide telemetry header values.
The CLI reads numbers, `true`, and `false` as JSON. To keep them as text, use quotes as in `neuve settings telemetry.otlp.headers.x-api-key '"123456"'`.

```sh
neuve settings review.effort high
neuve settings search.hybrid.prepare true
```

Set `search.hybrid.prepare` after you have a complete `search.hybrid` block.

```json
{
  "version": 1,
  "review": { "route": "openai", "effort": "medium" }
}
```

| `review.route` | Model | What it needs |
| --- | --- | --- |
| `anthropic` (the default) | Claude Opus 5.5 through the Anthropic API | `ANTHROPIC_API_KEY` in the environment of the worker that runs the review |
| `openai` | GPT-6.1 Sol on your ChatGPT plan | `neuve auth login openai` once; `neuve auth status` shows the sign-in |
| `claude` | Claude Opus 5.5 on your Claude subscription, through Claude Code | Claude Code installed and `claude auth login` once; `neuve auth status claude --check` checks the sign-in |

`claude` runs reviews through your installed Claude Code and its own sign-in. Neuve never reads that sign-in. `neuve review <base>..<head> --route claude` does the same for one review. `neuve auth add claude <name>` adds a second Claude sign-in in its own folder and prints the command to sign in; review on it with `--route <name>`. An added account can't take the name of a route or a built-in account (`anthropic`, `openai`, `claude`, `chatgpt`).

If you installed Neuve before `claude` was a route, update it first (`neuve upgrade`, or the one-line install again if your `neuve` has no `upgrade`, or `install:cli` again for a checkout copy): an older `neuve` refuses a settings file that names `claude`.

`review.effort` is `low`, `medium` (the default) or `high`. A review queued where its route's credential is missing waits, and `neuve review` says so; start a worker from a shell that has the credential with `neuve worker start --repo <path>`.

## Open the review desk

```sh
neuve review desk [--repo <path>] [--port <n>]
```

This opens the batch overview and the review desk for the repository you're in, or for the one `--repo` names. It prints the desk's address, such as `http://127.0.0.1:4141/`. The desk stays open until you press Ctrl-C. If port 4141 is taken, it picks a free port and says so. `--port 0` always picks a free port. The desk listens on this computer only.

Each repository has one desk. If its desk is already open, `neuve review desk` prints that desk's address. While the desk is open, `neuve review` prints a link to the review. Otherwise it says to run `neuve review desk`.

Choose **Find** or press **Command+K** on Mac or **Ctrl+K** elsewhere. On a batch overview, type part of a unit title or file path to find the units that own those changes. On the desk, you can also jump to a file in the open diff. The current page's matches come before links to other pages. Use the arrow keys and **Enter** to open a result or **Escape** to cancel.

The desk is installed with the CLI, in `<prefix>/lib/neuve/desk/`, and runs inside `neuve`, so it needs no Bun. If that folder is missing, incomplete or from another version, the command stops and names the command that installs it again. To run `neuve` from a Neuve checkout without installing it, set `NEUVE_DESK_DIR` to a built desk folder, such as the `lib/neuve/desk` folder of an install.

## Check what's missing

`neuve doctor [--repo <path>] [--json]` checks, without changing anything or using the network, what a first review needs: the CLI and the files its install recorded, `PATH`, the Graph engine, the Xcode command-line tools on a Mac, Git, the repository's setup, the review route's credential, the repository's worker, the review desk, and whether the installed Neuve skill is older than this `neuve`. It prints in setup's look: each check is done or needs you, and one that needs you is followed by its fix. `--json` keeps each check's `ok`, `missing` or `warning`. It names credentials, never their values. It exits 1 when something required is missing. `neuve setup` ends with the same credential check and the next command to run.

## Capture commits and agent sessions

`neuve setup hooks --repo <path>` enables capture for one repository. It installs `post-commit` and `post-rewrite` hooks in the repository's hooks directory, chaining any hook already there (kept as `<name>.pre-neuve`). It writes `<git common directory>/neuve/capture.json`. It also adds Claude Code and Codex hooks to your user configuration (`~/.claude/settings.json`, `~/.codex/hooks.json`), backing up any file it changes as `<file>.neuve-backup-<time>`. Agent hooks are per user, but they do nothing in repositories without `capture.json`. Run with `--dry-run` to see the changes first, and rerun it to update them.

Hooks run a small hook entry: the installed `neuve hook`, or, when setup runs from a checkout, a bundled snapshot of that entry in `~/Library/Application Support/Neuve/hook/neuve-hook.js`, so source being edited cannot break them. Rerun setup to refresh it. Each hook command discards its output and always exits 0, so it never adds to an agent's context or blocks a prompt or a commit. Failures are logged to `<git common directory>/neuve/hooks.log`. Hooks only write events to `<git common directory>/neuve/spool/` and wake the worker, which ingests them into Records. Prompts never enter recorded events. At each turn's end and at session end, hooks record the transcript's path and size; the worker then copies the transcript segment since the previous turn end into the store as a raw capture (it holds the prompts and tool output as the agent wrote them) and records the turn's model, token counts, model calls and tool calls. Raw captures are pruned after 30 days and the token figures are kept ([retention ruling 8.10](../../process/decisions.md#area-8-records-rebuild-m2-17-october-2026)); `neuve records stats` shows them. A commit is linked to the agent session that made it through process ancestry. When ancestry is unavailable, as in a sandbox, the harness's own session variable (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`) links it as `declared` when it names a live session recorded in this repository ([declared-link ruling 8.13](../../process/decisions.md#area-8-records-rebuild-m2-17-october-2026)). `NEUVE_SESSION=<harness>:<session id>` names the session explicitly. An unlinked commit is attributed to its committer. `neuve agents` lists actors with their aliases, models, turns and commits. `neuve agents current` shows which session a call belongs to.

Pruning leaves a tombstone, so records that reference a capture stay intact. The worker prunes at most once a day, so a capture goes within a day after its 30 days. `neuve records prune --dry-run` shows what a prune now would remove, by class and age; `neuve records prune` enqueues one and wakes the worker.

`--session-trailer` adds a `Neuve-Session` commit trailer to linked commits in your repository. It is off by default and refused in the Neuve repository ([commit-link ruling 8.1](../../process/decisions.md#area-8-records-rebuild-m2-17-october-2026)).

## Let agents vent

An agent may say, once per session, what is making that session difficult ([venting ruling 8.8](../../process/decisions.md#area-8-records-rebuild-m2-17-october-2026)). A vent never changes the task or a review. `neuve vent "<text>"` records one from a shell command; `neuve vents [--since 7d] [--agent <alias>] [--run <id>] [--json]` lists them, with control characters and terminal escape sequences removed from what agents wrote. A vent is tied to its agent session the way commits are: through process ancestry, the session ID the harness declared, or `--session <harness>:<session id>` (or `NEUVE_SESSION`). With no session to tie it to, nothing is recorded and the command says why. A second vent in the same session is answered normally, and the first is kept. A harness that runs several agents under one session passes each review cycle's session ID as `--reconciliation-id <id>` (the MCP tool's `reconciliationId`), as the [vent-attribution ruling 8.16](../../process/decisions.md#area-8-records-rebuild-m2-17-october-2026) sets out. Vent text is pruned after 30 days ([vent-retention ruling 8.17](../../process/decisions.md#area-8-records-rebuild-m2-17-october-2026)), and `neuve vents` then shows it as pruned.

`neuve mcp` serves the same `vent` tool, and `record_proof` for proof records, over MCP on stdio. The harness starts it as a subprocess for each session and it exits when the session closes its input: no port and no daemon. Setup does not install it; add it yourself, once per user:

```sh
# Claude Code (user scope, every repository)
claude mcp add --scope user neuve -- neuve mcp
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.neuve]
command = "neuve"
args = ["mcp"]
```

The server works in the repository of its working directory, normally the one the harness was started in; pass `--repo <path>` to fix one. Each call is tied to the session whose agent process started the server, so the session's hooks (`neuve setup hooks`) must be installed for the repository. A server started outside a captured session answers each call that nothing was recorded.

Queries use the Graph engine setup recorded while it runs, else the one beside the CLI. An explicit `NEUVE_GRAPH_BINARY` overrides both; provider cache environment variables don't change where the cache is.

## Other commands

`neuve --help` lists every command, and `neuve <command> --help` gives its options.

| Command | What it does |
| --- | --- |
| `neuve upgrade [--version vX.Y.Z]` | Installs the latest release, or the given tag, through its checksum-checked install script. [Prepare for the Ace restart](#upgrading-a-running-workspace) if you use workspace terminals |
| `neuve skills list\|install\|uninstall` | Installs the Neuve skill, which teaches Claude Code and Codex to use Neuve, for your user or in the repository (`--scope user\|repo`) |
| `neuve proof record\|list <base>..<head>` | Records observed proof for a range (test runs, type checks, logs, telemetry, screenshots, video) and lists it |
| `neuve worker start\|status\|stop` | Starts, inspects or stops the repository's background worker |
| `neuve jobs [list\|inspect\|drop]` | Lists and inspects the worker's jobs, or drops a waiting one |
| `neuve relations prepare <base>..<head>` | Stores the Graph relations of a range's two sides before its review |
| `neuve review show [<base>..<head>]` | Prints a run's receipt: its batches, units and findings |

## Dogfood the Neuve monorepo

Run dependency installation at the monorepo root; the root `bun.lock` governs the combined workspace.

```sh
bun install
bun run install:cli
neuve setup --repo /absolute/path/to/neuve
```

Running setup from a nested source directory resolves the same monorepo, so its record lives in the root's `<git common directory>/neuve/setup/`.

Start the web app from the root with `bun run dev`. The [web README](../neuve-web/README.md) describes it. It runs from source, never the installed copies.
