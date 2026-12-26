# 0019: The agent control plane: one engine and one data model over the stores that exist

## Status

Accepted. The lane and agent pools are implemented. The browser pool and cross-machine coordination remain outside the implemented scope.

## Context

A chat can start several processes. The shell that started them can exit while a guest still runs. Scheduling each caller independently overcommits the machine and losing the starter can conceal live work.

Keep ownership in the stores that already represent it.

| Store | Where | What it holds today | Who writes it |
| --- | --- | --- | --- |
| **Channel documents** | Each channel's pi-durable SQLite in the Ace host's storage | `ChannelInfo`, `Chat` (with `parent`, `build`, `lane`), `Plan`, `Build`, `BuildAgent` with `AgentState`, `AgentMessage` ([`protocol.ts`](../../packages/channel/src/protocol.ts) lines 143–425). Agent starts and messages are idempotent by request (`startAgent` and `messageAgent` in [`build.ts`](../../packages/channel/src/build.ts)) | The channel worker, one per channel, which the host starts when needed ([`client.ts`](../../apps/neuve-host/src/client.ts) lines 23–36) |
| **Records** | One SQLite file per repository in `.git/neuve/` | Append-only events: `actor.registered` with `subagentId` and `parentActor`, `session.*`, `turn.*`, `stage.*`, `run.completed` ([`events.ts`](../../packages/records-schema/src/events.ts) lines 78–164 and 1277–1318); review origins of kind `channel` or `external` ([`review-origin.ts`](../../packages/records-schema/src/review-origin.ts) lines 28–44); the durable job queue, with states `waiting`, `delayed`, `active`, `completed` and `failed` ([`baseline-schema.ts`](../../packages/records-core/src/baseline-schema.ts) lines 78–94), managed with `neuve jobs` | Every process that links Records |
| **The machine budget** | One host per machine on `~/Library/Application Support/Neuve/budget/budget.sock`, with live state in memory; `budget.sqlite` only elects the host | `Request` (owner, priority, and a `cpu` or `provider` resource) and `Grant`, a connection whose descriptor the heavy child inherits, so a grant ends with its process ([`scheduler.ts`](../../packages/harness/src/budget/scheduler.ts) lines 23–81); shared-work claims (0016) on the same socket | A Records worker hosts it when it starts ([`local.ts`](../../packages/harness/src/budget/local.ts) lines 158–232); everything else connects as a client |

Use one admission interface in the harness, Ace and the CLI. Keep differences in hosted admission behind that interface. The engine is the machine's only admission point and stays alive while grants, claims or waiters remain.

## Decision

The control plane uses the [shared schemas](0011-zod-schemas.md). Channel documents own chats and plans, Records owns durable review work, and the engine owns live grants.

### The entities

| Entity | What it is | Type today | Owning store | Identity | States |
| --- | --- | --- | --- | --- | --- |
| **Channel** | A shared space with one project and its chats | `ChannelInfo` | Channel documents | `ChannelInfo.id` | — |
| **Coordinator** | The planning chat: the chat that drafted the plan and messages its agents; the host starts them, and a person stops them | Not a type of its own: the build's `chat` names it | Channel documents | `ChatId` | `AgentState` |
| **Agent** | A chat the host started for an approved plan | `BuildAgent` and its `Chat`. In Records, proposed: an actor whose `parentActor` is the coordinator's, once the sessions link registers Ace's chats | Channel documents hold it; Records reads it after the run, from the channel's session dump | The build's id (`buildId(chat, hash)`) with the agent's role and part, which names one `ChatId`. In Records, its fingerprint (0009) | `running`, **`queued`** (new), `waiting`, `done`, `failed`, `stopped` |
| **Job** | One piece of heavy work | A Records job when an event enqueues it; a budget `Request` when its caller is present | Records for durable jobs; the engine for live ones | Its idempotency key (0016): the operation, its version and its inputs | Records' states: `waiting`, `delayed`, `active`, `completed`, and `failed` with its cause |
| **Process** | The OS processes a running job starts | The child that inherits the grant's descriptor, in its own process group (the budget's bound at every spawn: row MB8 of the machine budget proposal) | The starter, which ends it when its scope closes (0017). The engine sees only the grant | The grant's connection | Alive while the grant is open |
| **Resource** | What a job draws on | `Request.resource`: `cpu` permits and `provider` calls. New: a `pool` with a name and a count | Engine | Its kind, and a pool's name | — |
| **Cap** | How much of a resource may run at once | The scheduler's sizes, from the machine (the budget's default size: row MB2 of the machine budget proposal) | Engine | One per resource | — |
| **Owner** | Whom a job is for | `Request.owner`, a flat string of up to 128 characters | Engine (live) | A path of existing ids (below) | Ends when its starter ends |

**One job, not two.** The word and the states are Records' own. A job is durable when an event enqueues it, as today, and live when its caller is present and waiting. A live job is `active` only while it holds a grant; a durable job stays `active` while its slot runs it. A `failed` job carries its cause, as Records keeps `last_error`: `reaped` when its owner ended, and `cancelled` when no subscriber still wants it (0016). On the wire it stays the budget's `Request` and `Grant`.

**The owner is a path of ids that already exist:** `repository:<digest>/channel:<id>/build:<chat>:<plan hash>/chat:<n>/run:<id>`, or `…/session:<id>` for a session outside Ace. It stays the flat string the wire already carries, read as a path: ending an owner ends every job whose owner starts with it. One catch: `budgetOwner` hashes any owner longer than 128 characters (`scheduler.ts` lines 16–21), and `repository:<sha256>` alone is 75 characters. So the path's segments must be short: a 16-hex repository digest and a 12-hex plan hash, with the full ids kept where they live. The alternative is to keep the full path on the host's side.

**Batching is shared work.** Callers asking with the same key get one run (0016). The engine adds three uses: a lane's queued checks merge, so the newest head wins and older ones are cancelled; a full check asks for every CPU permit, so only one runs at a time; and in Ace, one DevTools server per channel worker serves all its chats.

### How the three state lists meet

An `agent` grant covers one chat’s runtime process, running microVM or both. Count them together until both stop. Boot needs admission even to save work. A pi agent in the channel worker needs no agent slot unless it has a guest. Ace’s bash tool asks for an interactive CPU permit per command and starts the command in its own group under the chat’s owner. The OS schedules admitted work. Background jobs keep a share at lower CPU priority without throttling I/O.

Count concurrent processes, never reasoning turns or review rounds. Stop and resume idle agents and those waiting on a person so a wait does not occupy a place.

| An agent | `AgentState` (channel documents) | Its job (engine) | Records |
| --- | --- | --- | --- |
| Asked to work, with the `agent` pool full | `queued` | `waiting` | — |
| Admitted, its loop open | `running` | `active` | — |
| Waiting on a person's answer | `waiting` | `completed`; a new job when the answer comes | — |
| Idle, its loop closed (resumable) | as today: `running` or `done` | `completed` | — |
| Its starter or owner ended | `stopped` | `failed`, cause `reaped` | — |

Records has no column of its own for Ace's agents: nothing copies a session live (see the events below).

### The events, and where each lives

- **Channel, coordinator and agent** change their channel documents, which reach clients as the channel's existing events ([`protocol.ts`](../../packages/channel/src/protocol.ts) line 734). Records reads them after the run, from the session dump the channel worker files when it retires. Live, the only link is the one the sessions design proposes: Ace names the channel and chat in every shell it starts, so `neuve` commands and commits are attributed. Sessions outside Ace emit `session.*` and `turn.*` through their hooks, as today.
- **Durable jobs** change their Records rows and wake whoever waits through `job_notices`, as today.
- **Live jobs** are pushed by the engine to anyone watching: a job's `waiting`, `active`, `completed` and `failed`, and an owner's end. They are not written to a log. 0004 keeps live execution state out of Records, and the budget's numbers already reach telemetry as `harness.budget.*`.
- **Processes** emit nothing of their own. A process's life is its job's `active`.

### Who owns which state

- **The Ace host and its channel workers** own the swarm: channels, chats, plans, builds, agents, their states and their messages. Only the host starts an agent, and only a person approves a plan.
- **The engine** owns admission for the whole machine: owners, resources, caps, the live queue, grants and shared-work claims.
- **Records** owns what happened: the actors, reviews and their runs, and the durable job queue; and the sessions and turns of agents outside Ace, from their hooks.
- **Starters with process groups** own their processes and end them when their scope closes: a runtime, the harness, or `bun workspace`.

### Across machines

"Distributed" here means one engine per machine, each the only admission point for that machine, joined by events rather than by one central scheduler. Channel documents already move between hosts with their channel, Records is per repository, and owner paths are made of ids that don't depend on the machine. A shared channel's sandbox on the tailnet runs its own engine for its own machine. The hosted adapters behind the same admission port (the machine budget proposal's Cloudflare and container adapters, and 0016's Durable Object for claims) serve a hosted Neuve. One engine admitting work across several machines is not designed here.

### The engine

Use the machine budget's existing queues, classes and connection-held grants. A review's internal tasks need no separate machine queue.

- **Pools.** A `lane` covers one lane build including its host, workers and Graph. An `agent` covers one chat’s runtime or guest. A `browser` pool would apply only where simultaneous browser processes are needed. Build steps, tests and typechecks take CPU permits. Given the engine’s thread count T, cap each pool at `max(1, floor(T / t))`, with t equal to one for an agent and four for a lane. Environment variables may override the caps.
- **Acquisition order.** A holder may wait only for a resource later in the order `agent`, `lane`, `browser`, then CPU permits. This extends the budget's rule that a holder never waits for more: no holder waits for its own kind. An agent may start a lane build, so `agent` comes first. Work started inside a holder's own footprint inherits its grant instead of asking, as inherited CPU work does today ([`cpu.ts`](../../packages/harness/src/budget/cpu.ts) line 8): a Claude session starting `codex exec` inherits its `agent` grant, and the agents of a lane build's own validation channels inherit the `lane` grant. A lane build started from inside a lane build is refused at once with a plain error, because waiting there could deadlock.
- **`neuve run --pool <name> -- <command>`** asks the host and waits in the queue. It starts the command with the pool marked in `NEUVE_POOLS_HELD` and passes any grant it takes at descriptor 3. It passes signals to the command and exits with the command's code. It creates no process group and never reaps by process ID, so a leftover that holds the descriptor keeps its grant. Owner paths and `--permits` are not built.
- **Reaping:** the host never signals a process. Starters that create process groups end their own groups, by their connection, their stdin lifeline and their process group, and never by checking process IDs. Any process that queues work may start the host, as any process that queues work starts the worker today.

### Integration

```
                    ┌───────────────────────── one machine ─────────────────────────┐
 person ─ Ace app ──┼▶ Ace host ─▶ channel worker (one per channel, under its owner) │
                    │   channel documents: plan, build, agents, messages            │
                    │   runtimes: pi (in process), Claude Code and Codex (children) │
                    │        │ admitProcess {owner …/chat:n, pool agent}            │
                    │        ▼                                                      │
 bun workspace lane ┼▶  ENGINE: the budget host on budget.sock                     ◀┼─ neuve run / neuve jobs
 test runner        │   owners · pools · CPU permits · provider calls · caps ·      │  (Claude Code and Codex
                    │   live queue · grants · shared-work claims                    │   outside Ace)
 Records worker ────┼▶  (hosted by whichever process started it)                    │
 (review harness,   │        │ grant at fd 3 → the child process                    │
  Graph, jobs)      │        ▼                                                      │
                    │   processes: lane builds, agent loops, checks, Chrome and     │
                    │   DevTools, Graph; later, isolates                            │
                    │                                                               │
                    │   Records (.git/neuve, one per repository): actors, sessions, │
                    │   turns, reviews, runs, durable jobs                          │
                    └───────────────────────────────────────────────────────────────┘
```

Each caller asks for admission before spawning work. Claude Code and Codex sessions outside Ace come under engine control by moving their lanes to Ace channels. Capture hooks record activity. They never decide which shell commands require admission. Personal DevTools settings stay unchanged.

A build waiting for admission shows `queued`. Reviewers use the same path as implementers. A runtime keeps the grant descriptor for the lifetime of the loop. Tool commands inherit the pool mark without the descriptor. A lane build takes the lane grant before building. Subprocesses that already share the footprint inherit the grant.

The [Ace flow](../state-flows/ace/ace.md) distinguishes live admission from the remaining targets.

## Consequences

A pool request waits when the engine is unavailable. CPU work retains its floor. A starter's surviving processes keep their grant and remain visible in the live job list. Records does not store a second process history.
