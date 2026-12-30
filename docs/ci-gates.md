# CI coverage gates

The [PR workflow](../.github/workflows/ci.yml) checks out the public pinned Graph source over HTTPS on every run, including fork PRs. It uses no deploy key. The portable Linux jobs and Mac release jobs share pinned Graph builds. The Linux release builders compile Graph natively with cgo and `-trimpath` and share the resulting archives with their test jobs.

The required check remains `portable`. It checks the scope result and requires all selected portable groups, Mac archives, Linux builds and Linux archive jobs to succeed. Manual CI runs the release jobs alone. Documentation-only changes skip builds and tests. Main pushes are never cancelled by a newer run.

## Validation changes

Agents need a direct instruction from the owner to change compiler settings, lint rules, suppressions, test launchers, validation scripts, local CI actions, browser limits, release test selection, workflow files, this procedure or repository instructions. Fix the code when a check fails. Never add a suppression or narrow coverage to pass a check.

For an authorized change, set `OWNER_INSTRUCTION` to the relevant instruction when checking the working tree. Stage new files before checking. Record that instruction in an `Owner-Instruction:` Git trailer on each commit that changes validation. Run `bun run check:validation origin/main HEAD` to check the branch. The [validation check](../scripts/check-validation.sh) lists the paths and package scripts it covers.

The check rejects dependency patches in `patches/` directories, Bun patch configuration and `patch-package` in manifests and lockfiles. Use the library’s public API or a small adapter in Neuve.

The check rejects line-leading TypeScript ignore and nocheck directives and ESLint disable comments in tracked TypeScript and JavaScript files, except the generated route tree. Only test files can use `@ts-expect-error` to assert that a type is rejected.

Pull requests use the base branch's script once present. The check requires a written instruction on non-merge commits. It cannot authenticate the writer. Reviewers verify authorization and inspect changes to the workflow itself.

## Graph cases

Every test that needs the Graph engine runs on every PR, forks included, against the pinned engine. The [Graph test prerequisite](../scripts/graph-test-prerequisite.ts) lets a local package run skip such a test when the engine is missing, and turns a missing engine into a failure in check mode.

## Browser tests

A package's `test:browser` script is its own part of the [CI plan](../scripts/ci-plan.ts). The `browser-1`, `browser-2` and `browser-3` groups split the review desk's browser test files, each on a runner of its own, which keeps the `packages` group inside its time limit. The `portable` check requires all three groups on pull requests and main pushes with code changes. The Ace host's test files are split between `host-1` and `host-2`.

The web app's [browser tests](../apps/neuve-web/apps/web/browser/open-pages.test.ts) build the desk, serve it as Ace does over a scratch repository and drive the runner's preinstalled Chrome over the DevTools protocol. Its [story tests](../apps/neuve-web/apps/web/browser/stories.ts) build Storybook with React's `act` kept, then play every story that has a play function in Chrome at the story's own viewport. The files `stories-1.test.ts` and `stories-2.test.ts` each play half of those stories. A story whose play fails, throws, never finishes within a minute or names a viewport it does not define fails the run.

CI skips Ace's browser tests. When you change Ace's interface, run the browser test files that cover your change. For example, from `apps/app`, run `bun ../../scripts/test-budget.ts --timeout 120000 browser/grip.test.ts`. These tests build the app as a release does and serve it from a scratch host with made-up channels and a scripted model, so they need no account. Several tabs stay open on it throughout. The [layer tests](../apps/app/browser/layers.test.ts) check what Escape, a press outside, a long press and a small window do to its menus, dialogs, tooltips and toasts, and where focus goes afterwards. The [cost tests](../apps/app/browser/counts.test.ts) count the work of the interactions a person repeats most: React parts run, nodes changed, layouts and nodes on the page. The host's messages reach the page in one bunch for each round of requests and the lowest of the later repeats counts, so that fast and busy machines agree. A count over its number in the [limits file](../apps/app/browser/limits.ts) fails; a change that means to cost more or less updates that file, with its reason. Each run prints its counts as `[counts]` lines.

A missing Chrome fails the review desk's browser tests in CI and fails either suite when run locally in check mode. In a regular local run, tests that need Chrome skip if it is missing. Set `CHROME_BIN` to choose another Chrome. Run the review desk's browser tests locally with `bun run test:browser` from `apps/neuve-web/apps/web`. Set `STORIES` to a comma-separated list of story ids to play only those.

The [Linux chat isolation workflow](../.github/workflows/isolates.yml) runs the [live guest checks](../apps/neuve-host/tests/isolate-runtime.test.ts) on x64 with KVM, without a model account.

- Both jobs exercise the [sandboxed worktree](../apps/neuve-host/tests/chat-lanes.test.ts) with separate drafts on the host and in the guest. The personal host job uses the [pinned Kata setup](../.github/actions/kata/action.yml) on a disposable runner. Both jobs run the [storage cases](../apps/neuve-host/tests/vm-storage.test.ts) on real guests, including replaced Git links, submodule drafts and recovery after restart. The [local command](development.md#exercise-the-local-micro-vm-runtime) exercises the same lifecycle on Mac and Linux.
- The hosted job runs the [guest tests](../apps/neuve-host/guest/test_guest.py), boots two guests under a non-root controller and checks a saved draft in a replacement controller on the same volume. [Two-account sign-in and a live agent turn](hosted-workspace.md#linux-service) need a configured deployment.

## Cases kept off Linux

The [CI plan](../scripts/ci-plan.ts) holds these off its Linux runners:

- Root: `the generated protocol preserves SDK and native types`, which reads the Mac native SDK.
- Records: names beginning `a process that can only read an older store`, which use macOS `chflags uchg` to make the store immutable to its owner.
- Web: names beginning `the web app and the CLI freeze the same run key`, whose fixture still writes settings under the macOS `Library/Application Support` path.
- CLI: names beginning `the worker this build starts loads neither the project's`, which exercise this checkout's source worker environment. A current macOS-only requirement has not been established.
- Ace host: names beginning `a closed channel backs up and restores with its WAL gone`, which needs Apple's SQLite to drop the WAL at close.

Linux runners cannot show the rest of these either. Only Apple's SQLite, which Bun loads on macOS, refuses a read-only open of a WAL file whose WAL is gone, so the closed-source tests show a read that depends on the WAL only on a Mac. The storage tests check the macOS storage layout, and the root trio includes the native SDK test above. The [personal picker tests](../apps/neuve-host/tests/projects-shared.test.ts) and [hosted operator tests](../apps/neuve-host/tests/hosted-gateway.test.ts) intercept the Mac dialog command under the console user. The [storage tests](../apps/neuve-host/tests/vm-storage.test.ts) cover cleanup of an interrupted Apple disk copy. A change that touches what these tests cover runs them on a Mac, from the repository root:

```sh
NEUVE_MODE=check bun scripts/test-budget.ts tests/pi-storage.test.ts tests/preparation-macos.test.ts tests/ace-compiler-boundary.test.ts
NEUVE_MODE=check bun scripts/test-budget.ts packages/harness/tests/pi/capture/own-connection.test.ts packages/harness/tests/run-folder-close.test.ts packages/harness/tests/pi/capture/closed-source.test.ts packages/harness/tests/pi/capture/lifecycle.test.ts packages/harness/tests/pi/capture/recorded-inventory.test.ts packages/harness/tests/pi/providers/native-worker-capture.test.ts packages/channel/tests/paused-administration.test.ts apps/neuve-cli/tests/sidecarless-wal-readers.test.ts
(cd apps/neuve-host && NEUVE_MODE=check bun ../../scripts/test-budget.ts --isolate tests/native-source-lifecycle.test.ts)
(cd apps/neuve-host && NEUVE_MODE=check bun ../../scripts/test-budget.ts --isolate tests/projects-shared.test.ts tests/hosted-gateway.test.ts tests/vm-storage.test.ts)
(cd packages/records-core && NEUVE_MODE=check bun ../../scripts/test-budget.ts tests/gate.test.ts tests/retention.test.ts)
(cd apps/neuve-web/apps/web && NEUVE_MODE=check bun ../../../../scripts/test-budget.ts src/server/review-request.test.ts)
(cd apps/neuve-cli && NEUVE_MODE=check bun ../../scripts/test-budget.ts tests/review-worker.test.ts --test-name-pattern "^the worker this build starts loads neither")
```

Linux runners also skip these, by their own environment gates:

- `macOS starts a real preparation child at nice 19, with no background class` requires macOS scheduling behavior.
- `spawnEnvironment > the CLI, launched with it, prepares through paths with spaces and apostrophes and refuses another identity as JSON` needs a real disk identity from macOS DiskManagement. The other storage cases use stand-in identities when the host cannot identify a mount.
- `the offer reads its answer from /dev/tty, as the installer gives it` requires `/usr/bin/expect`, which the Linux runner does not provide.
- Shared-worker cases `a stopped older worker with a full backlog retains attempt one`, `drop notice survives a refused publication`, and `worker ${outcome} delivers with its own socket saturated` for `completed`, `failed` and `exhausted` require the Mac socket-backlog behavior.

## Release archives

The [release scope in CI](../.github/workflows/ci.yml) covers the installer, release scripts and tests, CLI, workspace host, browser app, review desk, packages, website installer, storage profile, pinned Graph source, root package manifest, lockfile and workflow changes. Main pushes with code and manual runs also select these jobs.

Apple silicon runs five shards including launchd handoff and rollback. Ubuntu 22.04 x64 and arm64 each build a Neuve and Ace pair plus an upgrade pair with the same Graph engine. Five shards per architecture verify checksums and use `NEUVE_RELEASE_ARCHIVE` and `NEUVE_UPGRADE_ARCHIVE`. Bun divides the small files and the two large installer suites divide their cases separately.

Each Linux architecture runs the following checks independently so a failure in one cannot skip the others. The [clean installation case](../tests/release/linux-install.sh) checks library dependencies and runs the binaries on glibc 2.34 with distribution Git and no user manager. The [workspace case](../apps/neuve-host/tests/linux-release.test.ts) stages a public download, starts Ace on loopback and commits from a terminal in an assigned Git worktree. It opens the review, restarts Ace and checks that the worktree and review link survive. A private session bus isolates the credential checks. The [archive test](../tests/release/archive.test.ts) starts the standalone review desk before adding Ace. Both run without Bun or Go on PATH. The installer registers, upgrades and removes a real user timer and checks the `--no-agent` opt-out. The [worker test](../tests/release/linux-worker.sh) queues a job without starting a worker and verifies that the installed systemd service completes it. The clean installation runs the same check with a manual worker start. The [systemd cases](../tests/release/systemd-native.test.ts) require a reachable user manager and `NEUVE_RELEASE_SYSTEMD=1`. They check the real sweep, job completion and idle exit. Missing artifacts and empty or skipped native suites fail the job.

On x64 the [installed workspace test](../apps/neuve-host/tests/linux-release.test.ts) also creates a Kata chat on a selected volume. On both architectures the same test starts a host worktree in chat and checks it through cleanup and restart. A loopback model sends write and read calls through the installed worker. Prune keeps a draft, Purge saves it, and the next guest reads it before channel deletion. This covers the installed tool path without using a model account. The [focused tests](../tests/release/linux-live.test.ts) cover the disposable repository, opt-in and completion checks without calling a model. Run the [signed-in Linux check](development.md#signed-in-linux-check) outside CI on x64 and arm64 for the real turn, published review and worker evidence. Keep model credentials out of CI. WSL remains unverified.

The [recorded installer durations](../tests/release/installer-case-timings.json) are each case's measured time on these runners; the [collector](../scripts/release/collect-case-timings.ts) refreshes them from downloaded job logs and prints each runner's measured work. The case divider assigns each registration to the least loaded of the five runners using those estimates, with ten seconds for a new case.
