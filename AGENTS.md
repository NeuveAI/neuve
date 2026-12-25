# Repository guidance

## Working truth

Read these before product or architecture work:

| Source                                     | What it holds                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| [Design decisions](process/decisions.md)   | The owner's decisions from 16 October 2026. They override older text                                               |
| [Architecture](architecture/README.md)     | The six layers and the architecture records that follow from the decisions                                         |
| [Product vocabulary](vocabulary.md)        | Shared terms. Use them consistently. Never change it without the owner's explicit approval, and never invent terms |
| [Foundations](foundations/)                | Product meaning that the decisions did not change                                                                  |
| [Repository constitution](CONSTITUTION.md) | Its contextual-linkage rule: every link says what it refers to and why it matters                                  |

The decisions override older text. The architecture records describe how the system is built. The vocabulary and foundations stay authoritative for product meaning. Raise any remaining conflict with the owner; leave genuinely unresolved points marked open and do not invent product meaning. Plans and handovers from before 16 October were removed; the [decisions record's opening](process/decisions.md) names the commit that keeps them.

## Communicating with the owner

Explanations for the owner follow the [show-don't-tell principle](foundations/10-show-dont-tell.md), which sets when to render a visual and keeps agent handovers, briefs and records short and plain (7.5). Use the [Explain from first principles skill](.agents/skills/explain-from-first-principles/SKILL.md) when the owner must judge a finding or a deeper change. Never communicate to a human using ids or list numbers (e.g.: A31 or 5.3). Always bring the conversation to a product or engineering term.

## Build the least, as a thin layer

These follow the owner's words of 28 November 2026 ([17.100](process/decisions.md#build-the-least-as-a-thin-layer)).

- **Research before building.** Before planning or writing code, read the literature and the resources at hand: how others solve the same problem, first principles, design patterns and data design patterns. Name what you took and from where. Maintainers read the reference sources named in [15.6 and 17.31 of the decisions record](process/decisions.md#how-lanes-run).
- **Build the least possible.** Use the primitives that already exist (Git, Records, the channel's event log) and add nothing they already do. Building and maintaining code is product first at its core.
- **Look in the layer below first.** Before writing code for a case, find what Git, the operating system, the browser or the library already does about it, and use that. Build only for cases that happen, not for ones someone can construct ([17.242](process/decisions.md#build-the-least-as-a-thin-layer)).
- **An error can be the final state.** When something Neuve depends on is missing or doesn't match, such as an unplugged drive, say what is wrong and what the person can do, then stop or offer a simple fallback. Write no code that repairs or guesses its way around it (17.242).
- **A thin layer, built well.** What you add sits thinly over those primitives and follows good design practice. Every change says what it replaces or consolidates: a good change adds few lines, a great one removes more than it adds.
- **Comments are API docs.** A comment says what a function or another important abstraction is for and what it promises, or states a constraint the code cannot show. No comment tells the story of work done: no ticket ids, decision numbers, review rounds or dates ([17.103](process/decisions.md#build-the-least-as-a-thin-layer)). Git keeps the story.

## How agents build Neuve

These rules come from [Area 7 of the design decisions](process/decisions.md#area-7-how-agents-build-neuve-16-october-2026); the numbers name its rows. They are the maintainers' own process; an outside contributor's agent follows [Contributing](CONTRIBUTING.md), which keeps the same review standard.

- **Lanes** (7.1, amended by [14.9](process/decisions.md#area-14-lane-assignment-and-agent-dispositions-redesigned-12-november-2026)): one implementer and one independent reviewer per lane, as separate sessions with disjoint file ownership. Implementers are Opus sessions; Codex may implement well-specified slices that touch no frontend code. Frontend code is implemented by Opus only, and a slice with both sides is split ([14.69](process/decisions.md#area-14-lane-assignment-and-agent-dispositions-redesigned-12-november-2026)). A separate session with fresh context reviews every change. Only an Opus session reviews and approves frontend code; an independent Codex session may review and approve the rest ([17.241](process/decisions.md#state-in-atoms-few-packages-and-the-new-designs-build-23-december-2026)). Otherwise reviewers are Opus sessions, and the reviewer of a whole range without frontend code may be a Fable session when Fable usage allows ([14.76](process/decisions.md#area-14-lane-assignment-and-agent-dispositions-redesigned-12-november-2026), suspended while usage is short by [14.77](process/decisions.md#area-14-lane-assignment-and-agent-dispositions-redesigned-12-november-2026)). Consult the owner before changing the execution model or platform. The coordinator commits.
- **Read first against a new design** ([17.65](process/decisions.md#agents-across-channels)): when a new design or requirement arrives, the planner, the implementer and every reviewer first find what it meets, before planning or writing anything. Which [decisions](process/decisions.md) conflict with it? Which product principles in [foundations](foundations/) interact or collide with it? Which [architecture records](architecture/README.md) interact or collide with it? Name each one. Where the newer design is explicit, it overrides the older ruling it contradicts, and that older ruling is amended in the decisions record. Where it isn't clear, ask the owner. Never assume, and never build a workaround that delivers something like what was asked because an older ruling seemed to forbid it. A reviewer treats such a workaround as a defect.
- **Shared work** (10.94, 12.51): when more than one caller can ask for the same work, [record 0016](architecture/decisions/0016-shared-work.md) is the only design: one run per idempotency key, and every other caller subscribes to its response. Never propose duplicate runs, polling or a new lock, and never put that choice to the owner.
- **Independent review** (7.1): follow the [adversarial review standard](process/adversarial-review-standard.md); only correctness or security defects block. A reviewer treats a claim about released behaviour that was proven only from the source tree, or checked by hand with no test, as unproven, and says so.
- **Evidence** (7.2, 11.1): proof converges. Code, tests, telemetry, logs, and Chrome DevTools MCP screenshots and video for browser work, must all point to the same result; one kind alone is not enough. None for documentation. Verify scripts are not evidence. A live check proves released behaviour only when it runs the compiled build; the proof names which build ran. Reviewers load the reviewer references of the [shipped `neuve` skill](apps/neuve-cli/skills/neuve/SKILL.md), starting with the [inner-loop reviewer's](apps/neuve-cli/skills/neuve/references/inner-loop-reviewer.md) (11.7, 14.36).
- **Tests** (7.3): only when needed, with a stated reason. A test is never approval. Good tests verify the right things at the right boundaries, including error and input handling (11.2).
- **Check** ([17.62](process/decisions.md#agents-across-channels)): full test suites run in CI on the lane's pull request, not on the host ([17.114](process/decisions.md#build-the-least-as-a-thin-layer)); `bun run check` is the static checks only ([what it runs](docs/development.md#commands)). Open the pull request as a draft early; locally, run only the test files the change touches. CI leaves out the Mac-only tests that stay local ([the list and their commands in the CI gates](docs/ci-gates.md#cases-kept-off-linux)); a lane whose change touches them runs those files locally. A change to Graph runs Graph's suite on its Graph pull request. A pass is not approval.
- **Dogfooding** (7.6, [12.54](process/decisions.md#area-12-ace-style-pi-transition-28-october-2026), amended by [14.35](process/decisions.md#area-14-lane-assignment-and-agent-dispositions-redesigned-12-november-2026)): every lane uses Neuve the way the [shipped `neuve` skill](apps/neuve-cli/skills/neuve/SKILL.md) tells its users to, and we gather telemetry and other data on those commands. In the inner loop the implementer opens with Neuve's scope retrieval and the reviewer works with Git and that same scope; no `neuve review` runs there. Once the reviewer approves, it requests one Neuve review of the lane's whole range, and an independent Opus session tries to disprove any human-required units in the owner's place ([17.239](process/decisions.md#state-in-atoms-few-packages-and-the-new-designs-build-23-december-2026)); the owner gets the desk link to look at. The coordinator never starts a review or copies its output. The [lane loop](process/neuve-in-the-loop.md) gives the steps.
- **Scope** (7.12, 7.13, 14.42, 14.43): each workstream's scope lives once, in Linear; its plan lives there too, and no plan is committed to the repository (14.43). Each workstream keeps its own Linear scope current, in a session of its own; there is no central Linear chat (14.42).
- **Approval** comes only from review, never from ticket status, passing checks or transport completion.
- **Damaged Git repositories.** A tight `add`/`commit`/`status` loop with plain Git and no Neuve code damaged scratch repositories on the Mac, with the cause not found. We don't act on it until it reaches real work. If `git fsck` reports missing trees or invalid reflog entries in a real repository, or agents start committing several times a second, keep the damaged copy and tell the owner.
- **Scratchpads** are transient: they belong to a session and are never committed (14.43). Move accepted requirements into the decisions record, an architecture record or the workstream's Linear scope (7.12).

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
| `packages/records-core`                                       | The system of records: a library over one SQLite file, with no server (decision 8.3). `neuve records` uses it                                                                                                                             |
| [`packages/review-rules`](packages/review-rules/src/index.ts) | The review rules the harness and the web app are to share: owned ranges, submitted hunks, comment anchors and lineage, the one authority for what a unit owns ([decision 10.21](process/decisions.md#area-10-harness-m3-18-october-2026)) |
| `apps/neuve-graph`                                            | Neuve Graph, a separate Git repository mounted as a submodule                                                                                                                                                                             |
| `packages/graph-client`                                       | The single validated executable boundary to Neuve Graph. Callers consume its normalized observations and never parse graph command receipts or provider JSON themselves                                                                   |

Before working in `apps/neuve-graph`, use it as the working directory and read its `AGENTS.md` and generated `.entire/agent-guide.md`. Its Go and mise configuration is authoritative there. Root TypeScript formatting and typechecking must not traverse the graph submodule.

The [command table in Developing Neuve](docs/development.md#commands) is the one home for what each root command does, including `setup:graph` after a fresh recursive clone and `install:cli`, which installs copies outside the workspace that tests never touch.

## Commits

Never add `Co-Authored-By:` trailers, or any other agent attribution footer, to commit messages in this repository or the graph submodule. This overrides any tool-default attribution guidance.
