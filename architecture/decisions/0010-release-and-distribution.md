# 0010: Release and distribution

Status: accepted, 16 October 2026. Source: decisions [6.5](../../process/decisions.md).

## Context

`bun run test` rebuilt and re-signed the CLI binary that `~/.local/bin/neuve` symlinks to. Every test run replaced the command that other sessions were using. Local launch scripts had also drifted from the code.

## Decision

- The [release workflow](../../.github/workflows/release.yml) builds one native pair per target from the same commit and pinned Graph source. Apple silicon, Linux x64 and Linux arm64 must all be present before checksumming. The installer verifies the selected archives before replacement.
- Neuve includes the CLI, Graph, the skill, the review desk and the semantic workers. Model snapshots are separate. `--with ace` adds the matching browser app and enables the workspace and Ace commands. An upgrade keeps this choice. The installer can register the [background worker schedule](0002-event-driven-processes.md) for the current user.
- Running Ace processes [watch their own installation](../../apps/neuve-cli/src/workspace-upgrade.ts) for the installer to release its lock. A different, complete version triggers normal shutdown and native process replacement. The workspace [resumes the channels it stopped](../../apps/neuve-host/src/shutdown.ts). A worker without a host replaces itself. A failed shutdown stops the restart. No process starts a stopped workspace.
- Development and tests run from source. They never build into, or overwrite, the installed binary.
- One local-development command starts the stack from one config. It checks ports and orphaned processes first and never rebuilds on start. Old launch scripts are deleted rather than patched.
- End-to-end tests exercise the release build, because the final distribution is what users get.
