# CI coverage gates

The [PR workflow](../.github/workflows/ci.yml) checks out the public pinned Graph source over HTTPS on every run, including fork PRs. It uses no deploy key. Each native platform builds the engine once with the release flags `CGO_ENABLED=1` and `-trimpath`. The build job has 30 minutes, including the Linux archive build when selected. The portable checks use the Linux x64 engine. Test shards restore execute permission and run the engine before testing; a missing or broken engine fails the job.

The required check remains `portable`. It needs all Linux groups, `release-scope` and `release-archive`. It fails unless the Linux groups and scope job succeeded, and archives succeeded when selected or were skipped when `changed=false`. A failed scope diff fails its job. An empty portable plan selection fails its shard. Main pushes are never cancelled by a newer run.

## Graph cases

Every test that needs the Graph engine runs on every PR, forks included, against the pinned engine. The [Graph test prerequisite](../scripts/graph-test-prerequisite.ts) lets a local package run skip such a test when the engine is missing, and turns a missing engine into a failure in check mode.

## Cases kept off Linux

The [CI plan](../scripts/ci-plan.ts) holds these off its Linux runners:

- Root: `the generated protocol preserves SDK and native types`, which reads the Mac native SDK.
- Records: names beginning `a process that can only read an older store`, which use macOS `chflags uchg` to make the store immutable to its owner.
- Web: names beginning `the web app and the CLI freeze the same run key`, whose fixture still writes settings under the macOS `Library/Application Support` path.
- CLI: names beginning `the worker this build starts loads neither the project's`, which exercise this checkout's source worker environment. A current macOS-only requirement has not been established.
- Ace host: names beginning `a closed channel backs up and restores with its WAL gone`, which needs Apple's SQLite to drop the WAL at close.

Linux runners cannot show the rest of these either. Only Apple's SQLite, which Bun loads on macOS, refuses a read-only open of a WAL file whose WAL is gone, so the closed-source tests show a read that depends on the WAL only on a Mac. The storage tests check the macOS storage layout, and the root trio includes the native SDK test above. A change that touches what these tests cover runs them on a Mac, from the repository root:

```sh
NEUVE_MODE=check bun scripts/test-budget.ts tests/pi-storage.test.ts tests/preparation-macos.test.ts tests/ace-compiler-boundary.test.ts
NEUVE_MODE=check bun scripts/test-budget.ts packages/harness/tests/pi/capture/own-connection.test.ts packages/harness/tests/run-folder-close.test.ts packages/harness/tests/pi/capture/closed-source.test.ts packages/harness/tests/pi/capture/lifecycle.test.ts packages/harness/tests/pi/capture/recorded-inventory.test.ts packages/harness/tests/pi/providers/native-worker-capture.test.ts packages/channel/tests/paused-administration.test.ts apps/neuve-cli/tests/sidecarless-wal-readers.test.ts
(cd apps/neuve-host && NEUVE_MODE=check bun ../../scripts/test-budget.ts --isolate tests/native-source-lifecycle.test.ts)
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

Apple silicon, Linux x64 and Linux arm64 each run five shards when a PR changes any of these release dependencies. The Linux jobs use the same Ubuntu 22.04 images as the [release workflow](../.github/workflows/release.yml), so each archive runs on its target architecture.

- `scripts/install.sh`, `scripts/release/**` or `tests/release/**`.
- The CLI and desk builders in `apps/neuve-cli/scripts`, `apps/neuve-cli/src/workspace*` and `apps/neuve-cli/src/apple-container.ts`.
- `apps/neuve-cli/src/release*`, `install-manifest.ts`, `worker-cli.ts`, `upgrade-cli.ts` or `installation.ts` in that source folder.
- `packages/records-core/src/systemd.ts` or `launchd.ts`.
- The `apps/neuve-graph` gitlink, root `package.json`, `bun.lock` or `.github/**`, including workflows and the shared Graph checkout action.

Main pushes and `workflow_dispatch` always run release archives as a backstop. Each job has a 50-minute limit, with 30 minutes for the small files and 40 minutes for the two large installer files. The large-file budget covers 1.7 times the slowest normal shard runtime with a 25% margin, and the job allows time for the other steps so the suite can report a timeout first. Graph is compiled before these jobs.

Each platform divides the distribution and systemd installer cases across its five runners. Bun divides the other files by shard. The Linux shards share one pair of Neuve and Ace archives per architecture. The [archive tests](../tests/release/archive.test.ts) check the glibc requirements and start the installed desk and Ace on loopback without Bun or Go on the command path. The [native systemd tests](../tests/release/systemd-native.test.ts) require a real user manager on both Linux targets. A missing manager fails the run.

All launchd handoff and rollback cases run on Actions.

The [recorded installer durations](../tests/release/installer-case-timings.json) are each case's measured time on these runners; the [collector](../scripts/release/collect-case-timings.ts) refreshes them from downloaded job logs and prints each runner's measured work. The case divider assigns each registration to the least loaded of the five runners using those estimates, with ten seconds for a new case.
