# 0009: Identity without auth

## Status

Accepted.

## Context

Local records need attribution before a person has connected an external identity.

## Decision

Git controls repository access. Records needs no separate login. The [hosted workspace decision](../../docs/hosted-workspace.md) adds a sign-in boundary at the team's HTTPS listener. The service verifies the person, checks membership and attributes incoming requests to the session. A link, a device tag and a display name confer no access. Each channel still controls who can ask its agents to work.

Commits link to agent sessions through `post-commit` and `post-rewrite` records. The hook finds the session from the process ancestry first. When it cannot read the process table, as inside an agent's sandbox, it uses the agent session ID the harness sets in its shells, recorded as a declared link with its source. Otherwise the commit has no known author; the hook never guesses. In users' repositories an opt-in `Neuve-Session` trailer is also available. It is never used in this repository, which forbids agent attribution trailers.

Agents run in their own sessions in external harnesses and give Neuve a fingerprint. Records gives each agent an alias based on its fingerprint and attributes their work to it. It captures any valid telemetry and identifying metadata: harness, model, session ID, commits, turns and token usage. This follows entire-cli's pattern: sessions are tied to commits and the agent's own session ID is used. Neuve takes parts of entire-cli that fit its own principles, without fitting its product into Entire's.

### Attribution

Ace uses channel and chat identity. External sessions use hooks. Crediting a chat or the configured Git user never rewrites the commit's author or committer. The default, ownership and coverage of the attribution setting, authorship of unattended changes and who merges remain open.

### Credential handling

The vault target substitutes a value only for the intended service and repository. Mask matching values in logs. Outgoing-content findings are labels. They never trigger provider lookups or veto a push. Dataset export still requires certification. Render agent-authored images from Neuve and GitHub image hosts, with other sources as links.

## Consequences

- Keep provider credentials and browser sessions outside Records and outside agents' guests. The [hosted workspace guide](../../docs/hosted-workspace.md) describes the operator's role in granting and revoking access.
- A hosted message can carry the [display name saved when it was sent](../../packages/channel/src/room.ts). The channel checks the author's account for [edits and deletions](../../packages/channel/src/messages.ts).
- Actor identity is for attribution, not access control. Actor kind (agent or human) still enforces review-workflow rules, such as an agent never approving a human-required unit. Those are rules about who decides in a lane, not security checks.
