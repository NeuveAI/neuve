# Repository guidance

## Working truth

Read the [feature map](architecture/feature-map/README.md) for product outcomes, [state flows](architecture/state-flows/README.md) for transitions and checks, and [technical decisions](architecture/README.md) for architecture. Use the [shared vocabulary](vocabulary.md) consistently. Never invent terms or change that file without the owner's explicit approval.

Update the owning document when a requirement changes. Raise unresolved conflicts with the owner and leave them open. The [repository constitution](CONSTITUTION.md) governs contextual links, source inclusion and communication. Use the [explanation skill](.agents/skills/explain-from-first-principles/SKILL.md) when the owner must judge a finding or deeper change. Name the product or engineering concept instead of asking the reader to decode an identifier.

## Build the least, as a thin layer

- **Research before building.** Before planning or writing code, read the literature and the resources at hand: how others solve the same problem, first principles, design patterns and data design patterns. Name what you took and from where. Check the local Claude Code, Codex, T3 Code and opencode sources under the code volume’s oss-resources and .better-coding-agents/resources. Cite the applicable file and line when recommending a design.
- **Build the least possible.** Use the primitives that already exist (Git, Records, the channel's event log) and add nothing they already do. Look first at what Git, the operating system, the browser or the library already does, and build only for cases that happen. Building and maintaining code is product first at its core.
- **An error can be the final state.** When something Neuve depends on is missing or doesn't match, such as an unplugged drive, say what is wrong and what the person can do, then stop or offer a simple fallback. Add no code that repairs or guesses its way around it unless a decision asks for it.
- **A thin layer, built well.** What you add sits thinly over those primitives and follows good design practice. Every change says what it replaces or consolidates: a good change adds few lines, a great one removes more than it adds.
- **Comments are API docs.** A comment says what a function or another important abstraction is for and what it promises, or states a constraint the code cannot show. No comment tells the story of work done: no ticket ids, decision numbers, review rounds or dates. Git keeps the story.
- **Dependencies.** Reuse the stack first. Justify a new dependency, check the publisher, official source, install scripts and transitive additions, and pin an exact release at least ten days old. Use only official library guidance.

Record durable platform, infrastructure and code choices as technical ADRs with status, context, decision and consequences. Keep session notes, review rounds and handovers out of the repository.

## Validation changes

Only a direct instruction from the owner authorizes an agent to edit validation, including rules, checks, configuration, CI, suppressions and this policy. Follow the [validation change procedure](docs/ci-gates.md#validation-changes). Never weaken a check, exclude a file or discard a failing test to get a pass.

## How agents build Neuve

Outside contributors follow [Contributing](CONTRIBUTING.md) for the same review standard.

- **Lanes**: one implementer and one independent reviewer per lane, as separate sessions with disjoint file ownership. Implementers are Opus sessions; Codex may implement well-specified slices that touch no frontend code. Frontend code is implemented by Opus only, and a slice with both sides is split. A separate session with fresh context reviews every change. Only an Opus session reviews and approves frontend code; an independent Codex session may review and approve the rest. Other reviews use Opus. Whole-range Fable review of non-frontend work remains suspended while usage is short. Consult the owner before changing the execution model or platform. The coordinator commits.
- **Read first.** Check a new requirement against the existing behaviour and design before implementing or reviewing it. Surface a proposed loss, disabling or narrowing of behaviour, its reason and its effect on people and control flow to the owner before landing.
- **Shared work**: when more than one caller can ask for the same work, [record 0016](architecture/decisions/0016-shared-work.md) is the only design: one run per idempotency key, and every other caller subscribes to its response. Never propose duplicate runs, polling or a new lock, and never put that choice to the owner.
- **Independent review.** Start from the scope and definition of done. Read the [review standard](CONTRIBUTING.md#how-review-works) and [inner-loop reviewer reference](apps/neuve-cli/skills/neuve/references/inner-loop-reviewer.md). Allow about 30 minutes per review. Each side of a mixed change needs the corresponding independent approval.
- **Evidence**: proof converges. Code, tests, telemetry, logs, and Chrome DevTools MCP screenshots and video for browser work, must all point to the same result; one kind alone is not enough. None for documentation. Verify scripts are not evidence. A live check proves released behaviour only when it runs the compiled build; the proof names which build ran. Reviewers load the reviewer references of the [shipped `neuve` skill](apps/neuve-cli/skills/neuve/SKILL.md), starting with the [inner-loop reviewer's](apps/neuve-cli/skills/neuve/references/inner-loop-reviewer.md).
- **Tests.** Exercise behaviour at its boundary, including failure and input handling. State why each new test is needed. A defect found by hand ships with a regression case that fails without the fix. For browser interactions also exercise Chrome and compare performance counts on equivalent work.
- **Check**: full test suites run in CI on the lane's pull request, not on the host; `bun run check` is the static checks only ([what it runs](docs/development.md#commands)). Open the pull request as a draft early; locally, run only the test files the change touches. CI leaves out the Mac-only tests that stay local ([the list and their commands in the CI gates](docs/ci-gates.md#cases-kept-off-linux)); a lane whose change touches them runs those files locally. A change to Graph runs Graph's suite on its Graph pull request. A pass is not approval.
- **Scope and review.** Use the released [Neuve skill](apps/neuve-cli/skills/neuve/SKILL.md) and its [scope retrieval](apps/neuve-cli/skills/neuve/references/inner-loop-scope.md). Keep local telemetry on these commands. The independent reviewer uses Git and the same scope. Record disputed findings, replies and settlements through Neuve, never the inner-loop verdict.
- **Final review.** Only the approving reviewer requests one Neuve review of the entire range after independent approval. Name the implementer's branch if several share the tip. They weigh the findings, report any run failure verbatim with sensitive values removed and send back real defects. A new fix cycle needs fresh independent review. An independent Opus session checks human-required units, comments on the pull request and never writes a human disposition. Give the owner the desk link. The coordinator commits and never starts a review or copies its output.
- **Scope**: each workstream's scope lives once, in Linear; its plan lives there too, and no plan is committed to the repository. Each workstream keeps its own Linear scope current, in a session of its own; there is no central Linear chat.
- **Approval.** Merge only after required checks and independent approvals. A ticket status, successful run or Neuve finding alone does not determine approval.
- **Damaged Git repositories.** If `git fsck` reports missing trees or invalid reflog entries in a real repository, or agents start committing several times a second, keep the damaged copy and tell the owner.
- **Cleanup.** Remove processes, channels, worktrees, clones and scratch created for the lane when finished. Retain named evidence. Keep logs and captures private.

For UI work, use Interface Craft and preserve the existing design. Make focused corrections; no broad redesign is requested.

## Execution environment

Neuve is the `neuve` command and its skill, not an app. Read Ace's request context for the running build and the chat's role, folder, branch, work lane and shell. Ace offers its desktop tools only while its desktop app runs on the host. Never ask the person to open an app.

Use the [second-workspace commands](docs/development.md#validate-ace-in-a-second-workspace) to start and stop the lane's Ace build. Drive it with Ace's browser tools and leave the owner's workspace on port 4141 running.

## Workspace

The root is the Bun workspace and orchestration boundary. The adopted `@ace/*` packages below link to their upstream records or notices.

| Path | Holds |
| --- | --- |
| [`apps/app`](apps/app/UPSTREAM.md) | Ace's coding app in the browser |
| [`apps/neuve-host`](apps/neuve-host/UPSTREAM.md) | Ace's host and channel workers |
| [`packages/channel`](packages/channel/UPSTREAM.md) | Ace's channel context, tools, threads, plans and work lanes, made and found by the [work lanes record](architecture/decisions/0018-work-lanes.md) |
| [`packages/ui`](packages/ui/NOTICE.md) | Ace's shared UI components |
| [`packages/split-tabs`](packages/split-tabs/NOTICE) | Ace's split-tab layout |
| [`apps/desktop`](apps/desktop/UPSTREAM.md) | Ace's desktop app source, kept unbuilt on this host |
| `packages/harness` | Neuve's review pipeline, including the connections that forward Ace context to Claude Code and Codex |
| `packages/runtime*` | Neuve's runtime contract, also used by Ace's host, channel and app |

| Path                                                          | Holds                                                                                                                                                                                                                                     |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/neuve-cli`                                              | The public `neuve` command                                                                                                                                                                                                                |
| `apps/neuve-web`                                              | The web app (batch overview and review desk) and its BFF                                                                                                                                                                                  |
| `packages/records-schema`                                     | The zod schemas for records, projections and submitted source                                                                                                                                                                             |
| `packages/records-core`                                       | The system of records: a library over one SQLite file, with no server. `neuve records` uses it                                                                                                                             |
| [`packages/review-rules`](packages/review-rules/src/index.ts) | The review rules the harness and the web app are to share: owned ranges, submitted hunks, comment anchors and lineage, the one authority for what a unit owns |
| `apps/neuve-graph`                                            | Neuve Graph, a separate Git repository mounted as a submodule                                                                                                                                                                             |
| `packages/graph-client`                                       | The single validated executable boundary to Neuve Graph. Callers consume its normalized observations and never parse graph command receipts or provider JSON themselves                                                                   |

Before working in `apps/neuve-graph`, use it as the working directory and read its `AGENTS.md` and generated `.entire/agent-guide.md`. Its Go and mise configuration is authoritative there. Root TypeScript formatting and typechecking must not traverse the graph submodule.

The [command table in Developing Neuve](docs/development.md#commands) is the one home for what each root command does, including `setup:graph` after a fresh recursive clone and `install:cli`, which installs copies outside the workspace that tests never touch.

## Commits

Never add `Co-Authored-By:` trailers, or any other agent attribution footer, to commit messages in this repository or the graph submodule. This overrides any tool-default attribution guidance.
