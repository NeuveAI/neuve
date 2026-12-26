# Developing Neuve

How to work in this repository: where the truth lives, how to set the repository up, what every root command does, and how the coding workspace opens. The [README](../README.md) is the short version for people trying Neuve; this page is for people changing it. [Contributing](../CONTRIBUTING.md) says how changes are proposed and reviewed.

The [product vocabulary](../vocabulary.md) defines Neuve's terms. Neuve has six layers: harness, system of records, graph, CLI, MCP and web app. The [architecture overview](../architecture/README.md) says what each owns, how work flows between them, and the records behind each choice.

## Where decisions live

The [working-truth table in `AGENTS.md`](../AGENTS.md#working-truth) says which document holds the truth on what: the owner's design decisions override older text; the architecture records follow from them, and the vocabulary and foundations stay authoritative for product meaning. The [research synthesis](../research/00-synthesis.md) holds the background and evidence behind the decisions. The first scope ends at the full test in [decision 1.10](../process/decisions.md#area-1-product-loop-and-roles-16-october-2026): the owner opens a real batch in the review desk.

## Set up the repository

Agents start with [`AGENTS.md`](../AGENTS.md). Follow the [repository constitution](../CONSTITUTION.md) for contextual links.

You need Git, [Bun](https://bun.sh) 1.4.4 and [Go](https://go.dev) 1.27 (an older Go downloads 1.27 for Neuve Graph on its first build). Clone with submodules, install, and set up the Neuve Graph fork:

```sh
git clone --recurse-submodules https://github.com/NeuveAI/neuve.git
cd neuve
bun install --frozen-lockfile
bun run setup:graph
bun run build:graph
```

`setup:graph` configures the Graph fork's upstream remote for external validation; building and querying don't need it. Neuve Graph is a [separate repository](https://github.com/NeuveAI/neuve-graph) mounted at `apps/neuve-graph`; before working in it, read its own `AGENTS.md`.

## Commands

| Command | What it does |
| --- | --- |
| `neuve auth list [--check] [--json]` | Shows each account's saved sign-in state and limits. `--check` checks them without spending usage |
| `neuve auth add claude <name>` / `neuve auth add chatgpt <name>` | Creates a separate private sign-in folder and prints the command to sign in |
| `neuve auth status <account> [--check] [--json]` | Shows one account's saved sign-in state, or checks it now with `--check` |
| `neuve auth login <account> [--print]` | Checks the sign-in, then uses its own sign-in command. `--print` or a non-terminal input only prints that command |
| `neuve auth remove <account> [--force]` | Stops new and running use, signs out, then removes the account's folder and record. `--force` permits removal when Claude Code is missing, leaving any Keychain sign-in in place |
| `bun run check` | Static checks only, and no test: builds Graph, runs `check:lookups`, then runs `typecheck`, `lint` and `check:ace` (the Ace web app's production build) in sequence, in check mode (`NEUVE_MODE=check`), and fails if any phase fails. Tests run in pull-request CI (decisions [17.62](../process/decisions.md#agents-across-channels) and [17.114](../process/decisions.md#build-the-least-as-a-thin-layer)). Requires Go and a clean Graph submodule initialized at the commit's pointer; fails with a fix when either is missing or the source differs. Every phase runs even after a failure. Typechecks run together. Check mode never writes the installed copy or a live store (decision 12.24). When every phase passed on a clean tree, it records a receipt for that commit in `<git common directory>/neuve-check/`, which `install:cli` requires. The receipt covers these static checks and says nothing about tests |
| `bun run check:graph` | Requires Go and a clean Graph submodule at HEAD's pointer, then builds the gitignored workspace engine through `build:graph`; fails with the fix when a prerequisite is missing or the source differs |
| `bun run check:lookups` | Builds the CLI binary into a temporary folder and reads its module graph. Checks first-party code for lookups beside its source (`import.meta.url`, `import.meta.dir`, `import.meta.require`, `createRequire`, `require.resolve` and the like). These can point into Bun's embedded filesystem or back to the build machine. Fails unless `scripts/check-source-lookups.ts` lists each lookup with how it behaves in the compiled build. A listed lookup that is no longer found fails too |
| `bun run check:installed` | Not part of `bun run check`. Reads only: one line saying whether the copy `bun run install:cli` built from source is behind this checkout by git history, and, on an integration branch, the commands that would install it (`bun run install:cli --dry-run`, then `bun run install:cli`) |
| `bun run typecheck` | Generates checked Ace declarations, then typechecks the root tooling and TypeScript workspaces without traversing the graph submodule. Ace retains its original compiler policy; Neuve consumers retain their stricter policy |
| `bun run lint` | Lints the review desk, and Ace's app and interface library only for the [state rule](../design/neuve-web/design-system.md#state). What Ace still has is counted in each package's `eslint-suppressions.json`: a new use fails, and so does a listed use that is gone, until `bun run lint --prune-suppressions` in that package takes it off the list |
| `bun run build:ace-types` | Checks and emits Records schema declarations first, then the actual directory, channel and host declarations with their pinned native TypeScript compiler. API Extractor rolls the channel wire protocol into one declaration using the actual SDK types, without importing unused provider SDKs into frontend consumers. Output staging uses the configured external build directory; ignored package `.types` directories supply package type exports. Run this before a direct consumer workspace typecheck after a fresh install |
| `bun ace [command]` | Runs Ace's complete original CLI against the managed workspace's public runtime receipt, including its actual home, port, mode, captured worker and external lanes. Before the first workspace launch it constructs the same managed configuration from the default profile. Explicit `ACE_HOME` without a managed receipt retains native independent operation. `bun ace review ...` forwards to the same Neuve review command and Records admission as `neuve review` |
| `bun run format` | Runs Prettier over `scripts`, `tests` and the root `package.json`, `tsconfig.json` and `tsconfig.base.json`, then the `format` script of `@neuve/cli`, `graph-client`, `records-schema`, `records-core`, `harness`, `review-rules`, `runtime`, `runtime-claude`, `runtime-codex` and `website`. It formats neither `apps/neuve-web` nor Ace's packages |
| `bun run format:check` | Checks formatting |
| `bun run build` | Builds the CLI at `apps/neuve-cli/dist/neuve` |
| `bun run build:graph` | Builds the Graph engine at `apps/neuve-graph/entire-graph` |
| `bun run setup:graph` | Configures and verifies, idempotently, the fetch-only upstream remote that external validation checks. Run it after a fresh recursive clone; normal builds and queries do not need it |
| `bun run install:cli` | The only command that writes the shared installed copy: a fresh CLI build to `~/.local/bin/neuve`, and the built `apps/neuve-graph/entire-graph`, semantic workers and review desk to `~/.local/lib/neuve/`, recorded in `~/.local/lib/neuve/install.json` with the Records versions and the commit they came from. The installed command never points into the workspace. `--dry-run` runs every guard and prints the plan, writing nothing. It installs only from a clean `main` whose history contains the installed copy's commit, after the static checks of `bun run check` passed on that exact commit, and never in check mode or from tests. That guard does not show the commit was tested; tests run in CI. It also refuses to replace a copy with a higher Records schema or writer version. `--prefix <path>` (or `NEUVE_INSTALL_PREFIX`) makes a private scratch install, which skips the branch, history and receipt guards. Every install holds `<prefix>/lib/neuve/install-lock.sqlite` and replaces only what it installed, or the older symlink into the workspace. Stores never wait for this: a build opening an older store migrates it after a backup in `<store>/backups/`, and an older build uses a newer store in compatibility mode. Only a migration that declares older writers unsafe makes a worker refuse, naming the writer it needs, in `<store>/version-skew.json`, which hooks and `neuve jobs` report. The [release record](../architecture/decisions/0010-release-and-distribution.md) describes the full distribution this precedes. Neuve's own lanes no longer run this copy: they run the released one in `~/.neuve`, upgraded with `neuve upgrade` ([which Neuve runs](../process/neuve-in-the-loop.md#which-neuve-runs)) |
| Pull-request CI ([`ci.yml`](../.github/workflows/ci.yml)) | `portable` is the required check. It requires portable tests, integration, typechecks, formatting and any selected release-archive tests. The CLI, the Ace host and the browser tests use two file shards each and the harness eight, each on its own Linux runner; another group runs the remaining tests and typechecks. Each Linux group has a 25-minute limit. Graph is public and runs on fork PRs too; each native platform builds the pinned engine once and shares it with its shards. The [release checks](ci-gates.md#release-archives) run on Apple silicon and Linux x64 and arm64 for changes to release dependencies, main pushes with code and manual CI. Bun divides other release files across runners; distribution and systemd-installer cases are divided separately using recorded duration estimates because those files dominate installer coverage. The [complete CI gate list](ci-gates.md) names the retained platform exclusions and the Mac-only tests. Release publishing only builds.                                                                                                                                                                                                                                                                                                                                                                                                    |
| Release workflow ([`release.yml`](../.github/workflows/release.yml)) | The one release path is **Actions → Release → Run workflow** in GitHub. Choose `bump` as `patch` (default), `minor` or `major`, or set `version` to an explicit `X.Y.Z` or `X.Y.Z-pre.N`. Set `ref` to the source branch, tag or commit (default `main`). Publishing requires the workflow to run from `main` and the source commit to be an ancestor of `origin/main`. Dry runs may build other sources. It finds the highest semver among published non-draft version releases and requires a higher version with an unused tag. A patch bump promotes a prerelease to its stable version, so `0.3.0-pre.1` becomes `0.3.0`; minor and major bumps also promote when already at that version boundary. Notes list non-merge commits since that release, newest first, excluding `Release X.Y.Z` commits. It builds Apple silicon and Linux x64 and arm64 from the prepared commit. It checks all six archives and their versions, verifies each Neuve source and Graph revision, stamps the installer and verifies `SHA256SUMS`. It runs no tests; tests and integration belong in pull-request CI. With `dry_run` selected, it saves the files and notes as workflow artifacts without creating a tag or release. Otherwise it creates an annotated `vX.Y.Z` tag and publishes the Neuve and Ace archives, `install.sh` and `SHA256SUMS` with provenance attestations and the collected notes. Stable releases become latest; prereleases do not. Runs queue one at a time without cancelling earlier runs, up to GitHub's limit of 100 pending runs. The `main tags` ruleset must allow the GitHub Actions integration (id `15368`) to bypass tag creation. The [installer](../scripts/install.sh) verifies `SHA256SUMS` before installing. CI can't run an isolated chat, so before running the workflow, on an Apple silicon Mac with Apple's container, install the release-built archive into a scratch home with `--with ace`, run one isolated chat that commits, and check the workspace log shows `isolate.push` with an `after` and no `refused`, then `isolate.arrived` |
| `bun run test:release` | Runs the release tests: the detached release build, the native archive, the installer and its private download; no other root command runs them. The [native CI jobs](ci-gates.md#release-archives) share Linux builds and run platform-specific cases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `bun run --cwd apps/website build` | Builds the neuve.ai site into `apps/website/dist`, with the repository's [`scripts/install.sh`](../scripts/install.sh) copied in as `install.sh`, the file `curl -fsSL https://neuve.ai/install.sh \| sh` downloads |
| `bun run --cwd apps/website deploy:gcp headers <backend-bucket>` | Builds the site and prints the `gcloud` command that sets the security headers, including the page's Content-Security-Policy, on the Google load balancer's backend bucket. Run it, then deploy |
| `bun run --cwd apps/website deploy:gcp <bucket> --backend-bucket <name> [--dry-run]` | Builds the site and uploads it to its Cloud Storage bucket with `gcloud`, signed in as whoever runs it. It stops first if the backend bucket's headers differ from the ones this build needs. Nothing is deleted from the bucket. `--dry-run` prints the steps and uploads nothing. The [deploy script](../apps/website/scripts/deploy-gcp.ts) lists the headers and cache times |
| `bun run dev` | Starts the web app from source. Records is a library, not a service, so nothing else starts; it never builds and never uses the installed command. See [the web README](../apps/neuve-web/README.md) |
| `bun workspace [--profile <pi-transition\|local\|profile.json>] [--repo <path>] [--loopback]` | Builds and opens Ace's coding home through a loopback web listener. For reviews, `bun workspace` caches a production build per project and source content. A compiled `neuve workspace` serves the review desk built beside the binary. In both cases, one loopback BFF per project announces its address. Native configured team discovery and tailnet listeners remain active by default; `--loopback` keeps the host off them. Storage defaults by where the checkout is: the LaCie layout for the LaCie clone and its worktrees, a local layout elsewhere. The [workspace launcher](../apps/neuve-cli/src/workspace-cli.ts) defines the optional storage, project, port and user overrides. Pass `--source <checkout>` to run a checkout from a compiled `neuve`. A release installed [with Ace](#install-aces-coding-app) can open a project without the Neuve checkout |
| `neuve review export-dump --run <run-id> --root <dir> [--redaction restricted\|portable] [--repo <path>]` | Files the latest recorded close's session dump into an existing dataset folder outside Records. The [review CLI](../apps/neuve-cli/src/review-cli.ts) reads Records without a worker, network, or credentials. It refuses a failed, malformed, mismatched, or pruned capture and exits 3 when an admitted attempt has not closed. Refiling verifies and reuses the same snapshot |

Bun stays pinned to 1.4.4, the version the checks run on; older versions can hang Vite's port probe. No read depends on a closed database keeping its WAL sidecars, which Bun's `node:sqlite` removes at close on 1.4.4 and once the database's statements are garbage collected before that. [One module](../packages/records-core/src/read-only.ts) holds the read-only opens of a database that may be in WAL mode, and the [Mac-only tests](ci-gates.md#cases-kept-off-linux) run each read path against such a file, because only Apple's SQLite refuses it; Linux's reads it and writes the sidecars beside it. Review covers new code that opens one.

Desktop and Electrobun keep their original Bun 1.3.14 declarations; root, host and Neuve retain Bun 1.4.4 declarations. Desktop's compiler resolves the `bun` platform import through its actual installed declarations, keeping its authored FFI types consistent under Bun's isolated dependency layout. TypeScript's [module resolution paths](https://www.typescriptlang.org/tsconfig/paths.html) document this compiler setting and its unchanged emitted imports. The [desktop source record](../apps/desktop/UPSTREAM.md) identifies the exact seam.

Run graph-native checks from `apps/neuve-graph` with its Go or mise tasks. The installed CLI uses the Graph engine copied beside it. A workspace build at `apps/neuve-cli/dist/neuve` and a run from source both use the sibling `apps/neuve-graph/entire-graph`. Set `NEUVE_GRAPH_BINARY` only to test another executable deliberately.

`neuve query` sends a natural-language question unchanged through `packages/graph-client` to Neuve Graph for retrieval, with an optional relationship plan. The [command boundary](../apps/neuve-cli/src/boundary.ts) defines its options.

## Rehearse a release

Wait for the selected commit's Mac and Linux checks. Run **Release** with that commit in `ref` and `dry_run` selected. Download the combined release artifact and run `sha256sum --check SHA256SUMS` on Linux. Expect three Neuve archives, three matching Ace archives and a stamped `install.sh`. Compare the version in the script with the archives' `lib/neuve/release.json`, the prepared commit and its Graph gitlink.

On clean x64 and arm64 Linux hosts, install each pair with the stamped script's `--archive`, `--checksums`, `--with ace` and `--ace-archive` options. Also stage the same assets under the latest and versioned download paths used by the [website installer](../apps/website/src/build/installer.ts). Point `NEUVE_GITHUB_DOWNLOADS` at that loopback server and check the same version and assets in another fresh home without GitHub credentials.

Run the [signed-in Linux check](#signed-in-linux-check) on both architectures before claiming support.

**WSL is unverified.** Before claiming coverage, repeat the install in a WSL distribution with glibc 2.34 or later. Check the installed version, the desk and the optional Ace workspace there. If a systemd user manager is available, check the timer as described in [Linux setup](../apps/neuve-cli/SETUP.md#linux-release-checks).

### Signed-in Linux check

The [live check](../tests/release/linux-live.ts) spends model usage for one Ace turn and one Neuve review. Run it only with authorization, outside CI, on each native Linux host with the verified release pair first on `PATH`. Use a dedicated test user with an existing [Neuve ChatGPT sign-in and OpenAI review route](../apps/neuve-cli/SETUP.md#review-settings). Check `neuve auth status openai` locally. The check never signs in or changes the review route. Without [Kata and KVM](../apps/neuve-cli/SETUP.md#isolates), chats run with the user's host permissions.

From the prepared release checkout with the pinned Bun and dependencies installed, run the following command. Bun drives the check. The installed binary runs the workspace, chat and review.

```sh
bun --no-env-file tests/release/linux-live.ts --live "$(git rev-parse HEAD)" > "$HOME/linux-live-$(uname -m).json"
```

Keep the JSON only on exit zero. The check creates a disposable clone, starts Ace on loopback, asks for a fresh value and waits for the matching final reply. It requires a completed review of the exact change, a complete publication with units, model usage and matching worker and run logs. It removes the workspace and repository on exit. Completion says nothing about approval.

Record the JSON with the release rehearsal for that architecture. Compare the version, CLI checksum, source commit and Graph revision with the verified pair. Keep the model, chat entries, reviewed range, run, unit and call counts and log checks together. Separately capture the installed browser session and review desk with Chrome DevTools screenshots and video on that build. Exclude credentials, sign-in links, account details, raw command output, session dumps and unfiltered logs. A missing run or capture remains an evidence gap.

## Install Ace's coding app

Add `--with ace` to the release installer to use `neuve workspace` from a project without a Neuve checkout or Bun on PATH. The installer accepts `NEUVE_WITH=ace` as well.

```sh
curl -fsSL https://neuve.ai/install.sh | sh -s -- --with ace
neuve workspace --repo /path/to/project
```

Run the first command again to add Ace to an existing install at the same version. `neuve upgrade` updates both parts, and `sh install.sh --uninstall` removes both. The coding app opens on loopback. `neuve ace --help` lists the Ace subcommands.

For an offline install or upgrade, pass `--archive`, `--ace-archive`, and `--checksums` with the two archives for the same release and target and their shared `SHA256SUMS`.

## CLI failure output

`neuve` and `ace` exit with `0` on success, `1` on a refusal or failure, `2` on misuse, and `130` when interrupted. The JSON `class` is `usage`, `refused`, `failed`, or `interrupted`. A refusal means the command declined because of a condition the caller can change. A failure means the command tried and could not finish.

Misuse is invalid regardless of machine state, such as bad syntax, an unknown command or option, or a missing or malformed argument. Conditions that depend on machine state, such as a folder outside Git, an unresolved ref, or an unavailable engine, exit `1`.

Failures go to stderr. The human format prints the message, then says when to run each recovery command. With `--json` before any `--`, stderr gets one JSON line with `status: "error"`, `class`, a stable snake_case `reason`, `message`, and optional `next`. Each recovery has a shell-ready `command`, its full `argv`, and a short `when`. The list holds up to two recoveries. Commands that print their own results keep their output. The individual command defines whether it accepts `--json`. Use `bun --silent ace` to omit Bun's script banner when running the checkout's Ace command. Use the [shared failure module](../packages/runtime/src/failure.ts) to report a CLI failure.

`neuve run` reports its own failures in this JSON format with `--json` before `--` and passes through the child’s exit code unchanged.

An escaped error from a direct `neuve hook` invocation exits `1`. The installed agent hook wrapper discards output and exits `0`. `neuve relations prepare` exits `1` when Graph is unavailable. Exit `3` answers "no worker is running" for `neuve worker status` or "the capture is still pending" for `neuve review export-dump`, and both commands keep this code from before the `0`/`1`/`2`/`130` rule because scripts and the shipped `neuve` skill already read it. Exit `75` (`EX_TEMPFAIL`) from `neuve auth lease` indicates a temporary failure, with a document carrying `class: "failed"` and `reason: "lease_temporary_failure"` under `--json`. This is the only documented exception to the rule that a failure's class determines its exit code. `neuve auth lease` keeps exit `75` because the harness's OpenAI sign-in retries token commands that return it and the hosted refresher contract relies on it.

## Run tests

Run the tests of the areas your change touches; pull-request CI runs the full suites.

| What | Command |
| --- | --- |
| One package | `bun run --cwd <package folder> test` |
| One file of a package whose `test` script runs `scripts/test-budget.ts` | From the package folder: `bun ../../scripts/test-budget.ts tests/<name>.test.ts`, with one more `../` for each folder the package sits deeper |
| One file of a package whose `test` script is plain `bun test` | From the package folder: `bun test tests/<name>.test.ts` |
| One file of the root `tests/` | `bun scripts/test-budget.ts tests/<name>.test.ts` |

Run a package's tests from its folder, so its `bunfig.toml` preloads apply. In a package whose `test` script runs the [test launcher](../scripts/test-budget.ts), each test process gets its own budget directory and a 30 s limit unless the test or its caller chooses one, and a plain `bun test` there refuses and names the command. A package whose `test` script is plain `bun test` gets neither from the launcher. A package running `bun test --parallel` calls Bun directly with its own `--timeout`, since the launcher cannot watch a parallel run. The harness's `test` script splits into 4 isolated shard processes (`NEUVE_TEST_SHARDS=1` runs it as one). Tests never build into or replace the installed command.

## Open the workspace

To run agents on a shared server, follow the [hosted workspace guide](hosted-workspace.md). With `--hosted` the launcher prints only `"neuve-host":"ready"` and the team's HTTPS origin in `web`. The [hosted turn](../architecture/state-flows/ace/hosted-workspace.md#a-hosted-turn) uses team models. The local sign-in, review and discovery instructions below apply to personal hosts.

A release installs Ace's coding app only when asked, with `--with ace` ([decision 17.138](../process/decisions.md#area-17-the-owners-rulings-on-returning-23-november-2026) and [Install Ace's coding app](#install-aces-coding-app)). The maintainers build Neuve from a checkout with `bun workspace`. To read and decide reviews, run `neuve review desk`, as the [README's quick start](../README.md#quick-start) shows.

From the checkout, with dependencies installed:

```sh
bun workspace
```

This builds and opens Ace's actual coding app with its own interface and styling. The native host keeps channels across projects; the current directory selects the initial project. Neuve's review UI opens separately when a review action needs it, with the exact Records cycle and a return link to Ace. Coding sessions follow mutable work, not a fixed commit. No commit hash, clean checkout or specific branch is required to open the workspace. Individual review requests still identify their committed base and head.

Ask `@neuve` to review code, a branch or a PR. Coding agents use the native `neuve_review` tool to start the existing Neuve stages and report their Records request, exact range, cycle link, job, run and status. The default target is the connected project checkout's current branch, compared with its locally resolvable default base. Supply an explicit comparison such as "against origin/main" when needed. A chat lane is reviewed only when explicitly requested; requesting review never creates a lane. Reviews require committed, clean source and a nonempty comparison. `neuve_review_status` reads the exact admission. Pending work, completed runs and complete packets never establish approval; the review desk holds recorded findings and dispositions. If Neuve cannot admit or read a review, the agent reports the failure.

The [workspace launcher](../apps/neuve-cli/src/workspace-cli.ts) chooses its [storage profile](../scripts/pi-storage.ts) from where the Neuve source checkout is, never from what is mounted ([decision 12.7](../process/decisions.md#area-12-ace-style-pi-transition-28-october-2026), as amended). From the LaCie canonical clone or one of its worktrees it uses the pi-transition profile, which keeps state, captures, worktrees, caches, temporary files and builds on LaCie; projects and their Git common directories must be on that volume, and an unavailable or misplaced volume is refused without a storage fallback. From any other checkout it uses the local profile, with no volume pin, under `~/Library/Application Support/Neuve/workspace/` on macOS and `~/.local/state/neuve/workspace/` elsewhere; projects may be anywhere. `bun run typecheck` chooses the same way. Use `--profile <pi-transition|local|profile.json>` for an explicit layout, `NEUVE_WORKSPACE_PROFILE` for the type builds, or `--repo <path>` for another initial project. A release installed with Ace runs `neuve workspace` without a checkout. A copy built with `install:cli` takes `--source <checkout>`; without it, it uses an explicit profile's canonical clone, or the LaCie clone when no profile is given.

The personal launcher prints a JSON readiness record with `"neuve-host":"ready"`, `url`, `tokenFile`, `web`, `repository`, and `pid`. Open the `web` URL. The coding web app defaults to loopback port 4141 so its saved drafts and layout keep the same browser origin across restarts. Use `--web-port <n>` to choose another port, or `--web-port 0` for a free port in an isolated or additional profile. The host uses a free loopback port unless `--port <n>` fixes it. With Tailscale running, the default also joins discovery, directory and lobby watching and opens tailnet listeners. A dynamic host port selects a separate free HTTPS port; `ACE_WEB_PORT` can set it explicitly. Use `--loopback` to opt out of tailnet sharing. A busy web port is refused; the launcher never stops its existing listener. Ctrl-C stops the processes the launcher owns.

The [review settings](../packages/harness/src/settings.ts) supply the coding provider, model and reasoning effort. On macOS these settings live at `~/Library/Application Support/Neuve/settings.json`. `review.route` names `anthropic`, `openai` or `claude`; the [CLI guide's review settings](../apps/neuve-cli/SETUP.md#review-settings) say what each route needs. `openai` selects [GPT-6.1 Sol through the ChatGPT subscription route](../packages/harness/src/route.ts), with a default effort of `medium`. An absent route still selects Anthropic, as it does for independent review. `telemetry.enabled` turns spans and metrics on or off: without it or an OTLP endpoint, compiled builds default to off and a checkout run by Bun (dev mode) defaults to run-log timings only; an existing `telemetry.otlp` endpoint still enables export. Off keeps Records, receipts, review progress and complete session dumps, and prevents OTLP export even with an endpoint. Storage profiles do not move sign-in files or change those settings. The [native provider](../packages/harness/src/pi/providers/agent-route-provider.ts) delegates sign-in and refresh to [Neuve's credential owner](../packages/harness/src/openai-auth.ts).

The [model routing guide](model-routing.md) covers compatible servers, Automatic and usage. With a checkout workspace, replace `neuve ace` in its examples with `bun ace`. In a second workspace, apply the environment printed by `bun workspace lane` first so the commands reach the same host and keychain as the browser.

The installed `neuve` remains separate. `bun run dev` continues to start only the web app.

The [pi implementation map](../architecture/decisions/0014-ace-style-pi-harness.md#implementation-entrypoints) links the runtime and capture contract. The transition scope in the maintainers' Linear (NEU-50) holds acceptance and current status. The owner counted the port's regression validation as passed on 23 November 2026 ([decisions record](../process/decisions.md#area-17-the-owners-rulings-on-returning-23-november-2026)).

## Exercise the local micro-VM runtime

With the [optional VM runtime configured](../apps/neuve-cli/SETUP.md#isolates), run the [registration check](../apps/neuve-cli/tests/ace-isolation.test.ts) and [live isolate test](../apps/neuve-host/tests/isolate-runtime.test.ts) from the root. The test builds the guest image if missing, checks distinct kernels, separate clones and read-only mounts, pushes a commit, resumes a draft after a cold boot and reads it back from the host snapshot after teardown. The two disposable chats use no model account. By default these tests start no VM.

```sh
NEUVE_TEST_MICROVM=1 NEUVE_MODE=check bun scripts/test-budget.ts apps/neuve-cli/tests/ace-isolation.test.ts apps/neuve-host/tests/isolate-runtime.test.ts
```

To check [storage placement and cleanup](../apps/neuve-host/tests/vm-storage.test.ts), set `NEUVE_TEST_VM_FOLDER` to a writable test directory outside the checkout on the target disk. On a Mac use APFS. The tests boot disposable guests, check the budget and verify recovery after cleanup. [The worktree test](../apps/neuve-host/tests/chat-lanes.test.ts) saves different drafts of the same file in a host worktree and its sandbox, purges both and checks each restored copy. Their temporary files and the [interactive workspace](#validate-ace-in-a-second-workspace) are separate.

```sh
NEUVE_MODE=check bun scripts/test-budget.ts --isolate --timeout 900000 apps/neuve-host/tests/vm-storage.test.ts apps/neuve-host/tests/chat-lanes.test.ts
```

A Linux VM needs nested KVM to host Kata. Check the [two boot IDs](../apps/neuve-cli/SETUP.md#isolates) there first. The [x64 CI job](../.github/workflows/isolates.yml) uses Kata's stock QEMU configuration. On an arm64 Linux VM inside Apple Virtualization, QEMU could not set the host CPU's PMU property and the guest was slow to start through UEFI. The disposable test host used `cpu_features = ""`, direct kernel boot (`firmware = ""`) and `reconnect_timeout_ms = 120000` in Kata's QEMU configuration.

If even a simple command takes seconds on [nested Apple silicon](https://github.com/openai/tart/issues/1340), check the QEMU guest memory mapping in `/proc/<pid>/smaps` on the Linux host. A nonzero `ShmemPmdMapped` shows that Linux mapped shared guest memory in large pages. If it stays at zero with guest RAM backed by `/dev/shm`, check both the [tmpfs huge page policy](https://docs.kernel.org/admin-guide/mm/transhuge.html#tmpfs-mounts) and [QEMU's `memory-backend-file` alignment](https://www.qemu.org/docs/master/system/invocation.html). The disposable host used `huge=within_size` and `align=2M` together. Ace leaves host tuning to the administrator.

### Check the plan and review across guests

This check uses a model account. Use an installed Linux build with Ace, a disposable Git project and a bare local `origin` so all pushes stay on the test machine. Start `neuve workspace --loopback --repo "$PWD"` after [checking the guest kernel](../apps/neuve-cli/SETUP.md#isolates). In a new channel, ask for a small change with a failing example and a test command. Leave an untracked file in the planning chat and approve the test plan.

Have the planning agent, implementer and reviewer each report `cat /proc/sys/kernel/random/boot_id`, `git rev-parse HEAD` and `git status --short`. Compare the boots with the host and the [work lane handoff](../architecture/decisions/0018-work-lanes.md). Each agent should have its own kernel and only the planner should see the draft. Check that the implementer commits, lands the change and starts a fresh reviewer. The reviewer should inspect the landed commit and run the test independently. After a correction, fetch the plan branch again before reviewing it.

On the workspace host, `neuve jobs --json` lists the places in use. A native agent and its VM share one place. In a separate test account, run `export NEUVE_AGENT_POOL=1` in the workspace and CLI shells before the engine starts. Keep the first chat busy and ask a second to run a command. Check that the second waits before boot and then runs when the first stops. The [production runtime test](../apps/neuve-cli/tests/workspace-chat-runtime-production.test.ts) checks both orders of arrival.

In a project that has just run `neuve setup`, check that the implementer's first `neuve_query` returns the approved plan and opens a cycle. After the commit, [record the test output](../apps/neuve-cli/skills/neuve/references/proof.md) against the condition the query returned. Check that the reviewer can list that proof for the same range.

Match the review's head to the commit in the bare remote. Check `neuve ace logs --channel <name> --json` for guest starts and stops and `neuve ace logs --grep build.agent.landed --json` for landings. Archive the channel, check that its guests are gone and reopen it to read the planning draft. The [Linux release check](#signed-in-linux-check) tests a separate chat and review. It does not exercise this handoff.

## Validate Ace in a second workspace

From a work lane with its dependencies installed, run:

```sh
bun workspace lane
```

The command compiles `neuve` from the lane. The second workspace's host and its channel workers run from that binary, which also comes first on the record's `PATH`. The command also builds the review desk beside that binary, which serves it as a release does. Ace's browser app is built from the lane's source.

The command opens a signed-in tab in the caller's dedicated development browser and returns once the tab has loaded and cleared the sign-in fragment. Its JSON record gives the addresses, ports, process IDs, build log, and environment for `neuve` and `bun ace`. Apply the record's `environment` when running those commands from the lane.

Each run uses a separate scratch folder under `/Volumes/LaCie Blu/neuve-validation/` and has its own Ace settings folder and keychain service. Ace opens a local clone at the lane's HEAD so the build has its own Records store. Mount LaCie before starting.

Stop the build from the same lane before finishing or removing the lane:

```sh
bun workspace lane stop
```

Stop shuts down the build and its Records workers, removes the containers attributable to that workspace’s chats (running or stopped), closes the build's tab, clears its keychain entries, and removes its scratch. It leaves other workspaces’ containers, unrelated containers, shared images, and Apple’s container service alone. The dedicated development browser stays running. Archiving the channel also stops builds for its recorded lanes.

Container removal is best-effort: a missing CLI, unavailable service, or removal failure does not prevent workspace disposal, and stop never starts Apple’s container service. Before removing scratch, stop warns on standard error with any containers confirmed to remain or not confirmed removed, the reason, and a quoted manual removal command. A chat recorded locally is only a possible container until the service confirms it exists. Incomplete cleanup during channel archive is also recorded in the host log. Process shutdown, keychain cleanup, and scratch removal retain their hard failure safeguards.

This is disposal of a disposable validation workspace, not ordinary chat shutdown. The [work-lanes teardown rules](../architecture/decisions/0018-work-lanes.md) still preserve ordinary channels’ work and snapshots; idle chat shutdown still only stops its container so it can resume.

## Linear planning integration

The planning scope in the maintainers' Linear (NEU-59) holds acceptance and current status. The [optional integration boundary](../architecture/decisions/0014-ace-style-pi-harness.md#optional-linear-scope) defines trusted local configuration, credential ownership and cycle attribution. The former reduced workspace's Linear dialog is not the Ace interface.

Coding agents read Linear through the planning tools and the Linear plugin; a review takes its scope from scope discovery when its cycle starts. Records keeps the cycle's dated excerpt and existing freshness behavior. Reading a changed issue cannot silently replace a running cycle's scope. Issue completion never supplies a review disposition.

The native planning boundary reports an absent configured connection explicitly. Independent review keeps its existing scope discovery, permissions, and failure behavior. Configure authentication through the external bridge's operator workflow; the workspace does not request OAuth consent.
