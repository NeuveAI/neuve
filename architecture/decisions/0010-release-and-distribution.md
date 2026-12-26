# 0010: Release and distribution

## Status

Accepted.

## Context

`bun run test` rebuilt and re-signed the CLI binary that `~/.local/bin/neuve` symlinks to. Every test run replaced the command that other sessions were using. Local launch scripts had also drifted from the code.

## Decision

- The [release workflow](../../.github/workflows/release.yml) builds one native pair per target from the same commit and pinned Graph source. Apple silicon, Linux x64 and Linux arm64 must all be present before checksumming. The installer verifies the selected archives before replacement.
- Neuve includes the CLI, Graph, the skill, the review desk and the semantic workers. Model snapshots are separate. `--with ace` adds the matching browser app and enables the workspace and Ace commands. An upgrade keeps this choice. The installer can register the [background worker schedule](0002-event-driven-processes.md) for the current user.
- Development and tests run from source. They never build into, or overwrite, the installed binary.
- One local-development command starts the stack from one config. It checks ports and orphaned processes first and never rebuilds on start. Old launch scripts are deleted rather than patched.
- End-to-end tests exercise the release build, because the final distribution is what users get.

### Distribution boundary

Keep the browser app optional and support the desktop source separately. Contributors can install a build from source. Maintainers use the official release channel and `neuve upgrade`. Setup and upgrade retarget managed hooks, preserving unrelated hooks. Report startup success only when the elected worker is running.

Preserve licensing, notices and upstream credits. Changes to visibility and external launch actions require explicit agreement. Keep private evaluation corpora, source captures, raw model runs and evidence out of the public tree and benchmark scores out of public copy.

## Consequences

Tests can run alongside an installed release. A change to source reaches users only through an explicit install or upgrade.
