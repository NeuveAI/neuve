# 0019: The agent control plane: one engine and one data model over the stores that exist

Status: accepted by the owner, 28 November 2026, with the rulings in [17.89 to 17.95](../../process/decisions.md#the-agent-control-plane), for [NEU-570](https://linear.app/neuve/issue/NEU-570). Not built. Source: the owner's words in NEU-570 (28 November 2026), decisions [5.2, 1.7, 6.3, 6.9, 6.10, 8.2, 8.12, 10.31, 10.91 to 10.94, 12.51 and 17.55 to 17.57](../../process/decisions.md), the machine budget proposal, and records [0001](0001-layers-and-responsibilities.md), [0002](0002-event-driven-processes.md), [0004](0004-persistence-and-range-immutability.md), [0013](0013-graph-search-service.md), [0016](0016-shared-work.md) and [0017](0017-runtime-contract-and-accounts.md).

**In short.** No new store and no new scheduler. Channels, plans and agents stay in Ace's channel documents, what happened stays in Records, and the machine budget's host becomes the engine. It gains counted pools for lane builds, agents and browsers, and one command, `neuve run`. Everything that starts heavy work asks the engine first, waits when the machine is full, and ends its processes with its owner.

## Context

The owner, 28 November 2026, with the Mac at a load of 88: one coordinator and many agents per channel need "a proper engine behind it", "distributed, event driven", with "at least a formalized data model", usable as a layer that "can be a cli layer too so both ace and external agents can use". And: "I do mean centralized ... a form of runtime engine to dispatch, batch, enqueue processes".

Every entity the owner named already exists in one of three stores. What is missing is the link between them and the processes they start.

| Store | Where | What it holds today | Who writes it |
| --- | --- | --- | --- |
| **Channel documents** | Each channel's pi-durable SQLite in the Ace host's storage | `ChannelInfo`, `Chat` (with `parent`, `build`, `lane`), `Plan`, `Build`, `BuildAgent` with `AgentState`, `AgentMessage` ([`protocol.ts`](../../packages/channel/src/protocol.ts) lines 143–425). Agent starts and messages are idempotent by request (`startAgent` and `messageAgent` in [`build.ts`](../../packages/channel/src/build.ts)) | The channel worker, one per channel, which the host starts when needed ([`client.ts`](../../apps/neuve-host/src/client.ts) lines 23–36) |
| **Records** | One SQLite file per repository in `.git/neuve/` (8.3, 8.6) | Append-only events: `actor.registered` with `subagentId` and `parentActor`, `session.*`, `turn.*`, `stage.*`, `run.completed` ([`events.ts`](../../packages/records-schema/src/events.ts) lines 78–164 and 1277–1318); review origins of kind `channel` or `external` ([`review-origin.ts`](../../packages/records-schema/src/review-origin.ts) lines 28–44); the durable job queue, with states `waiting`, `delayed`, `active`, `completed` and `failed` ([`baseline-schema.ts`](../../packages/records-core/src/baseline-schema.ts) lines 78–94), managed with `neuve jobs` | Every process that links Records |
| **The machine budget** | One host per machine on `~/Library/Application Support/Neuve/budget/budget.sock`, with live state in memory; `budget.sqlite` only elects the host | `Request` (owner, priority, and a `cpu` or `provider` resource) and `Grant`, a connection whose descriptor the heavy child inherits, so a grant ends with its process ([`scheduler.ts`](../../packages/harness/src/budget/scheduler.ts) lines 23–81); shared-work claims (0016) on the same socket | A Records worker hosts it when it starts ([`local.ts`](../../packages/harness/src/budget/local.ts) lines 158–232); everything else connects as a client |

Today only the review harness and Graph take budget grants, and the review desk's build and the chat runtime use its shared-work claims. Lane builds, Codex and Claude runs, test runs, Chrome and MCP servers start with a plain `Bun.spawn` and never ask. The lane build starts its Chrome detached and unreferenced ([`workspace-lane.ts`](../../apps/neuve-cli/src/workspace-lane.ts) lines 259–268), and the host starts channel workers the same way, so both can outlive what started them. On 28 November at 12:36, 46 `chrome-devtools-mcp` processes were running. 36 belonged to 16 Claude Code sessions, whose user-level plugin starts the server in every session. 4 belonged to `codex exec` runs, and 6 were orphans under launchd that nothing ends. None came from a Neuve or Ace spawn site.

## Decision

**One schema, no new store.** The control plane's types live in `packages/records-schema` (0011). Each entity has exactly one store that owns it, and every other part names it by the id it already has. The engine holds only live state and rebuilds it from its clients, as grants are re-declared to a new host today (the budget's rule for a host that dies: row MB4 of the machine budget proposal, accepted by [10.93](../../process/decisions.md#area-10-harness-m3-18-october-2026), kept at commit `d433359f`). Nothing it holds has to outlive it.

### The entities

| Entity | What it is | Type today | Owning store | Identity | States |
| --- | --- | --- | --- | --- | --- |
| **Channel** | A shared space with one project and its chats | `ChannelInfo` | Channel documents | `ChannelInfo.id` | — |
| **Coordinator** | The planning chat (17.89): the chat that drafted the plan and messages its agents; the host starts them, and a person stops them | Not a type of its own: the build's `chat` names it | Channel documents | `ChatId` | `AgentState` |
| **Agent** | A chat the host started for an approved plan | `BuildAgent` and its `Chat`. In Records, proposed: an actor whose `parentActor` is the coordinator's, once the sessions link registers Ace's chats | Channel documents hold it; Records reads it after the run, from the channel's session dump | The build's id (`buildId(chat, hash)`) with the agent's role and part, which names one `ChatId`. In Records, its fingerprint (0009) | `running`, **`queued`** (new), `waiting`, `done`, `failed`, `stopped` |
| **Job** | One piece of heavy work | A Records job when an event enqueues it; a budget `Request` when its caller is present | Records for durable jobs; the engine for live ones | Its idempotency key (0016): the operation, its version and its inputs | Records' states: `waiting`, `delayed`, `active`, `completed`, and `failed` with its cause |
| **Process** | The OS processes a running job starts | The child that inherits the grant's descriptor, in its own process group (the budget's bound at every spawn: row MB8 of the machine budget proposal, accepted by [10.93](../../process/decisions.md#area-10-harness-m3-18-october-2026), kept at commit `d433359f`) | The starter, which ends it when its scope closes (0017). The engine sees only the grant | The grant's connection | Alive while the grant is open |
| **Resource** | What a job draws on | `Request.resource`: `cpu` permits and `provider` calls. New: a `pool` with a name and a count | Engine | Its kind, and a pool's name | — |
| **Cap** | How much of a resource may run at once | The scheduler's sizes, from the machine (the budget's default size: row MB2 of the machine budget proposal, accepted by [10.93](../../process/decisions.md#area-10-harness-m3-18-october-2026), kept at commit `d433359f`) | Engine | One per resource | — |
| **Owner** | Whom a job is for | `Request.owner`, a flat string of up to 128 characters | Engine (live) | A path of existing ids (below) | Ends when its starter ends |

**One job, not two.** The word and the states are Records' own. A job is durable when an event enqueues it, as today, and live when its caller is present and waiting. A live job is `active` only while it holds a grant; a durable job stays `active` while its slot runs it (8.12). A `failed` job carries its cause, as Records keeps `last_error`: `reaped` when its owner ended, and `cancelled` when no subscriber still wants it (0016). On the wire it stays the budget's `Request` and `Grant`.

**The owner is a path of ids that already exist:** `repository:<digest>/channel:<id>/build:<chat>:<plan hash>/chat:<n>/run:<id>`, or `…/session:<id>` for a session outside Ace. It stays the flat string the wire already carries, read as a path: ending an owner ends every job whose owner starts with it. One catch: `budgetOwner` hashes any owner longer than 128 characters (`scheduler.ts` lines 16–21), and `repository:<sha256>` alone is 75 characters. So the path's segments must be short: a 16-hex repository digest and a 12-hex plan hash, with the full ids kept where they live. The alternative is to keep the full path on the host's side.

**Batching is shared work.** Callers asking with the same key get one run (0016). The engine adds three uses: a lane's queued checks merge, so the newest head wins and older ones are cancelled; a full check asks for every CPU permit, so only one runs at a time; and in Ace, one DevTools server per channel worker serves all its chats.

### How the three state lists meet

An `agent` grant covers one live agent loop with a process of its own: a Claude Code or Codex process for as long as it lives, a running micro-VM or both for the same chat. A pi agent runs inside the channel worker and holds no memory of its own, so it takes no `agent` grant until it runs in its micro-VM. Its commands still go through the engine without the agent choosing: Ace's bash tool is their starter. It runs each command through `admitProcess`, asking for one CPU permit in the interactive class, so a command draws on the interactive reserve and an agent's `ls` never waits behind background builds. Each command runs in its own process group under the chat's owner. A turn can't be the unit, because Ace keeps one Claude Code process per session ([`production.ts`](../../packages/runtime-claude/src/production.ts) lines 86–92), as Codex's app server does. An idle agent, or one waiting on a person's answer, is to stop and resume later, as [decision 17.36](../../process/decisions.md#sandboxes-and-shared-channels) already has it, so neither an idle loop nor an unanswered question holds a place.

| An agent | `AgentState` (channel documents) | Its job (engine) | Records |
| --- | --- | --- | --- |
| Asked to work, with the `agent` pool full | `queued` | `waiting` | — |
| Admitted, its loop open | `running` | `active` | — |
| Waiting on a person's answer | `waiting` | `completed`; a new job when the answer comes | — |
| Idle, its loop closed (resumable) | as today: `running` or `done` | `completed` | — |
| Its starter or owner ended | `stopped` | `failed`, cause `reaped` | — |

Records has no column of its own for Ace's agents: nothing copies a session live (see the events below).

### The events, and where each lives

- **Channel, coordinator and agent** change their channel documents, which reach clients as the channel's existing events ([`protocol.ts`](../../packages/channel/src/protocol.ts) line 734). Records reads them after the run, from the session dump the channel worker files when it retires. Live, the only link is the one the sessions design proposes ([decision 17.51](../../process/decisions.md#reviews-inside-ace)): Ace names the channel and chat in every shell it starts, so `neuve` commands and commits are attributed. Sessions outside Ace emit `session.*` and `turn.*` through their hooks, as today.
- **Durable jobs** change their Records rows and wake whoever waits through `job_notices`, as today.
- **Live jobs** are pushed by the engine to anyone watching: a job's `waiting`, `active`, `completed` and `failed`, and an owner's end. They are not written to a log. 0004 keeps live execution state out of Records, and the budget's numbers already reach telemetry as `harness.budget.*`.
- **Processes** emit nothing of their own. A process's life is its job's `active`.

### Who owns which state

- **The Ace host and its channel workers** own the swarm: channels, chats, plans, builds, agents, their states and their messages. Only the host starts an agent, and only a person approves a plan.
- **The engine** owns admission for the whole machine: owners, resources, caps, the live queue, grants and shared-work claims.
- **Records** owns what happened: the actors, reviews and their runs, and the durable job queue; and the sessions and turns of agents outside Ace, from their hooks.
- **Starters with process groups** own their processes and end them when their scope closes: a runtime, the harness, or `bun workspace`.

### Across machines

"Distributed" here means one engine per machine, each the only admission point for that machine, joined by events rather than by one central scheduler. Channel documents already move between hosts with their channel, Records is per repository, and owner paths are made of ids that don't depend on the machine. A shared channel's sandbox on the tailnet runs its own engine for its own machine. The hosted adapters behind the same admission port (the machine budget proposal's Cloudflare and container adapters, and 0016's Durable Object for claims) serve a hosted Neuve. One engine admitting work across several machines is not designed here (17.95).

### The engine

The machine budget's host gains one kind of resource, a counted **pool**, and one command, **`neuve run`**. It gets no new scheduler: pools use the heaps, classes and connection-held grants the host already has.

- **Pools:** `lane` (one running lane build: its host, workers and Graph), `agent` (one live Codex or Claude Code process, in Ace or started with `neuve run`) and `browser` (a Chrome and its DevTools server). Builds' steps, tests and typechecks take CPU permits, since CPU is what they spend. Each pool's cap is `max(1, floor(T / t))`. T is the CPU threads the engine sizes from the host's cores. t is one thread for an agent and four for a lane build. Environment variables override the caps. See [the ruling on caps from the host's resources](../../process/decisions.md#the-engines-first-slice) (17.127).
- **No deadlock** (this record's design, not an owner ruling): a holder may wait only for a resource later in the order `agent`, `lane`, `browser`, then CPU permits. This extends the budget's rule that a holder never waits for more (row MB7 of the machine budget proposal, accepted by [10.93](../../process/decisions.md#area-10-harness-m3-18-october-2026), kept at commit `d433359f`): no holder waits for its own kind. An agent may start a lane build, so `agent` comes first. Work started inside a holder's own footprint inherits its grant instead of asking, as inherited CPU work does today ([`cpu.ts`](../../packages/harness/src/budget/cpu.ts) line 8): a Claude session starting `codex exec` inherits its `agent` grant, and the agents of a lane build's own validation channels inherit the `lane` grant. A lane build started from inside a lane build is refused at once with a plain error, because waiting there could deadlock.
- **`neuve run --pool <name> -- <command>`** asks the host and waits in the queue. It starts the command with the pool marked in `NEUVE_POOLS_HELD` and passes any grant it takes at descriptor 3. It passes signals to the command and exits with the command's code. It creates no process group and never reaps by process ID, so a leftover that holds the descriptor keeps its grant under [the ruling on killed starters](../../process/decisions.md#the-agent-control-plane). Owner paths and `--permits` are not built.
- **Reaping:** the host never signals a process. Starters that create process groups end their own groups, by their connection, their stdin lifeline and their process group, and never by checking process IDs. Any process that queues work may start the host, as any process that queues work starts the worker today.

## Integration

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

Each caller adds one step to what it already does: it asks before it spawns.

1. **Ace's host and channel workers.** A person approves a plan, and the host writes the build and starts the implementer's chat, as today. The host starts each channel worker under the channel's owner, no longer detached. Before a Claude Code or Codex agent's loop opens (a pi agent takes none), the channel worker asks the `agent` pool for a grant owned by `…/channel:<id>/build:<id>/chat:<n>`. If it has to wait, the host writes `queued` into the agent's state, and the build card shows it. With the grant the loop opens and runs its turns; the grant ends when the idle agent stops. Stopping the build ends its owner, and with it every job under that owner. An agent asking for a reviewer with `agent_start` is unchanged: the reviewer waits for its grant the same way.
2. **The runtimes.** pi runs inside the channel worker and takes no `agent` grant. Ace's bash tool starts each command a pi agent runs through `admitProcess`, with one interactive CPU permit and its own process group under the chat's owner, so a swarm of pi agents is bounded without any agent choosing to be. Claude Code, started by the Agent SDK ([`production.ts`](../../packages/runtime-claude/src/production.ts) line 55), and Codex, through its app server ([`production.ts`](../../packages/runtime-codex/src/production.ts) line 17), are child processes. The runtime starts them with the grant's descriptor and ends them with the session's scope, which 0017 already requires. Today both keep their process for the whole session; closing an idle one and resuming it by its session id is new work in each runtime.
3. **The review harness and Graph.** They are on the engine already. A Records worker's two slots (10.31) run durable jobs, each heavy child takes CPU permits, and each model call takes a call from its `provider` resource. Only their owner strings change, to the path form.
4. **The dev tooling.** `bun workspace lane` asks the `lane` pool for a grant owned by `repository:<digest>/lane:<name>` before it builds, and waits in line when none is free. The launcher and Chrome start under the grant, so both end with `lane stop`. The test runner (`scripts/test-process.ts`) takes CPU permits for each shard.
5. **Agents outside Ace, through the CLI.** They start lane builds, Codex runs and full checks with `neuve run`, as the shipped `neuve` skill will tell them to. `neuve jobs`, which already lists Records' jobs, also lists the engine's live jobs with their owners. A sandboxed session reaches the socket through the setting `scripts/configure-budget-sandbox.ts` already writes.

   When `neuve run` starts Codex or Claude Code with a grant, the agent process holds it at descriptor 3 and keeps its place if the starter is killed.
   The agent's tool commands inherit the pool mark in `NEUVE_POOLS_HELD` without the grant descriptor, so a tool command that outlives its agent holds no place.

**What this retires:** the ad hoc claims 0016 lists, the detached Chrome and channel workers, the per-chat DevTools copies that stay open while their channel worker runs ([`plugin-tools.ts`](../../apps/neuve-host/src/plugin-tools.ts) lines 108–134), and every plain `Bun.spawn` of heavy work in `workspace-lane.ts` and the test runner.

## Fit with the rules

| Rule | Where this design meets it | How it is settled |
| --- | --- | --- |
| No always-on service, and a worker exits when idle (6.9, 0002) | Only a Records worker may host the engine today (`local.ts` line 158). A lane build, or a session outside Ace with no worker running, has no engine | On demand (17.90): any process that queues work may start the host, and the host stays while any grant, claim or waiter is open. This amends 10.93's "one worker hosts the budget" and settles 6.3's open point for the engine |
| A process that can't reach the host computes alone and says so (10.94), and a host on another version leaves the client at the floor (the machine budget proposal's section 4, on versions) | The owner's "it should not be just a rule for agents will forget or ignore them" | Pool work waits for a current host (17.91), which replaces both for pools. CPU work keeps its disclosed floor |
| Records never orchestrates agents, and there are six layers (0001) | The engine admits work; it doesn't orchestrate. But its code sits in the harness, its shared-work host in `records-core`, and Ace and `bun workspace` import the budget by a relative path into the harness | Put the admission port (`admit`, `capacity`, `observe`, `admitProcess`) in one small package that the harness, Ace and the CLI all link, rather than adding a seventh layer |
| Nothing is taken while a grant is held (row MB5 of the machine budget proposal, accepted by [10.93](../../process/decisions.md#area-10-harness-m3-18-october-2026), kept at commit `d433359f`) | An agent holds an `agent` grant and may start a lane build that waits for the `lane` pool | Extended, not replaced: no holder waits for its own kind, and across kinds a holder waits only further down the fixed order, with inheritance for work inside its own footprint. One hole is closed by refusal: a lane build started from inside a lane build is refused at once with a plain error, since its agents hold that lane by inheritance and waiting would deadlock. That limits processes in our own dev tool, not anyone's judgement. The order and the refusal are this record's design, not owner rulings |
| The worker's two slots (10.31), and "slot" as the word for them | The pools | Pools sit beside the two slots and don't change them; this record says "grant from a pool", never "slot", for the new kind |
| Graph: one shared instance per machine, never waited on without a bound (0013) | The `graph` work Graph already admits | Unchanged: Graph keeps its CPU grants and gains an owner path |
| pi's tasks inside a review (0014) and model routes and budgets (0008) | A second queue beside the engine? | No: pi's tasks run inside one Records job's grant, and token budgets are per call, not machine resources. Neither is a second machine queue |
| Callers never signal processes (row MB16 of the machine budget proposal, accepted by [10.93](../../process/decisions.md#area-10-harness-m3-18-october-2026), kept at commit `d433359f`) | Reaping | The host only closes connections. Starters that create process groups end their own groups. `neuve run` forwards signals only to its child |
| One run per key; no polling, leases or new locks (0016, 8.2) | Batching, and an owner's end | Met: batching is shared work, and grants are connections. T3 Code's side-effect queue uses timed leases; that part is not copied |
| A plan's branch moves only by fast-forward, one at a time (17.57) | Landing agents' work | Git's atomic ref update already serializes it. The engine adds no lock and no resource for landing |
| Heavy work starts when it needs to and leaves scheduling to the operating system (14.20) | Pools make work over a cap wait for a grant | Amends 14.20 for pooled work (17.98): it waits for its pool, then the operating system schedules it. Everything else keeps 14.20 |
| Every channel's agents run in isolates (17.55), when the host has a [working VM runtime](0018-work-lanes.md) | Each isolate is a micro-VM ([decisions 17.35 and 17.36](../../process/decisions.md#sandboxes-and-shared-channels)), whose processes the host can't see | The [channel worker](../../apps/neuve-cli/src/workspace-chat-runtime.ts) shares one place between the chat's VM and its native agent. The [isolate](../../apps/neuve-host/src/isolate.ts) asks before boot, even for an in-process agent. The last of the two to stop gives the place back. Restarting a guest to save it also takes a place |
| Event-driven; the web app projects and relays (5.2, 1.7) | The build card, `neuve jobs` and any view of the queue | Met: views project channel documents and the engine's pushes, and no logic moves into a backend |
| No coded caps on agents' work (the owner, 20 November) | Pool caps | That ruling is about rounds, counters and stops in agents' work; it keeps the machine budget. The engine orders agents' work and never judges it. It refuses in two places, both about processes: a lane build started inside a lane build, and pool work when no current engine can be reached (17.91) |
| The vocabulary | Coordinator, engine, job, process and resource are the owner's words; pool and cap are new | In the [vocabulary](../../vocabulary.md#runtime), approved by the owner (17.96) |

## The order in which callers move onto it

1. **Lane builds.** `bun workspace lane` takes a grant from the `lane` pool, and its build steps take CPU permits. It is our own tool and the largest load (seven builds at once, each with its host, workers, Graph and Chrome), with no product risk.
2. **Checks and tests.** The test runner takes CPU permits for each shard. A full check takes all of them.
3. **Detached agent runs and the CLI.** `neuve run --pool agent` for the Codex and Claude runs that lanes start, and live jobs in `neuve jobs`.
4. **DevTools.** One server per channel worker in Ace, closed when the chat ends, and the lane's Chrome reaped with the lane.
5. **Ace's host.** Channel workers and agent runtimes start under owners, with `queued` in `AgentState` and on the build card.
6. **The harness and Graph.** They keep their grants and move to owner paths.
7. **Isolates**, when they are built.

Done when tests check the cap rule against given host figures, work is never admitted above the cap, and waiting work is admitted as places free. Pool work waits when it cannot reach a current engine. One small real run with a low cap shows the engine's held and waiting counts. See [the ruling on how to prove the cap](../../process/decisions.md#the-engines-first-slice) (17.127).

## The owner's rulings (28 November 2026)

The owner accepted every recommendation: "all of your recommendations hold well, this is why I asked you to think and reason like I did." They are rows 17.89 to 17.95 of the [decisions record](../../process/decisions.md#the-agent-control-plane).

1. **The coordinator is the planning chat** (17.89). No new role or type.
2. **The engine runs while there is work**, and any process that asks may start it (17.90).
3. **Pool work waits** when no current engine can be reached; CPU work keeps its floor (17.91).
4. **Sessions outside Ace come in as lanes move to Ace channels.** No hook, and the person's own DevTools plugin stays on (17.92).
5. **A killed starter's leftovers keep their grant** and show in the job list; no sweeper (17.93).
6. **No process history in Records**; telemetry and the live list (17.94).
7. **One engine per machine** (17.95).

The terms coordinator, engine, job, process, resource, pool and cap are in the [vocabulary](../../vocabulary.md#runtime), approved by the owner the same day.

## References

Paths are under `/Volumes/LaCie Blu/code/.better-coding-agents/resources/`.

| Tool | What it models | What this design takes |
| --- | --- | --- |
| **T3 Code** | An append-only event log with a sequence number, stamped with its thread, run and node (`t3code/apps/server/src/persistence/Migrations/055_OrchestrationV2.ts` lines 20–39). Commands are idempotent through a receipt per command. Runs have a status list that includes `queued` and `waiting` (`t3code/packages/contracts/src/orchestrationV2.ts` lines 597–608), and a queue position. A subagent is a thread with a parent link. Side effects go through a queue that runs one per thread, using timed leases | The log and its projections are Records'. Idempotent commands are 0016's. `queued` beside `waiting` in an agent's state. Not the leases (8.2) |
| **OpenCode** | A subagent is a child session through `parent_id` (`opencode/packages/core/src/session/sql.ts` lines 22–30). One runner per session, cancelled when its scope closes (`opencode/packages/opencode/src/session/run-state.ts` lines 38–48). Subagent depth is capped at 1 by default (`opencode/packages/opencode/src/tool/task.ts` lines 104–116). Background jobs are kept in memory | Agents are chats with a parent, with no separate agent store. A run ends with its owner's scope |
| **Codex** | Threads, turns and items, with `turn/started` and `turn/completed` events and a status per turn. Subagents are child threads, capped by `agents.max_concurrent_threads_per_session` and `agents.max_depth` (docs: the app server's "Core primitives" at developers.openai.com/codex/app-server, the subagents page, and the config schema's `AgentsToml`). A rollout file per thread | One live Codex process is what an `agent` grant covers. Its caps are per session; the engine's are per machine |
| **Claude Code** | Subagents, at most 20 at once and 3 deep (code.claude.com/docs/en/sub-agents, read in part). Agent teams (code.claude.com/docs/en/agent-teams, "Architecture"): a lead, teammates, a shared task list whose tasks are claimed under a file lock, and a mailbox, kept in `~/.claude/teams/` and `~/.claude/tasks/`. Hooks at `SubagentStart`, `SubagentStop`, `TaskCompleted` and `TeammateIdle` | The coordinator and its agents match a team's lead and teammates; Ace's build and its messages already hold the roster and the mailbox. Its hooks are not used: sessions outside Ace come in through Ace channels (17.92) |

What all four share: an agent is a session with a parent link, work over a cap waits rather than being refused, and each tool's caps are counts within one session or process. None of them caps the machine as a whole, which is the part only the engine adds.

## Not built

The first slice includes the `lane` and `agent` pools, the on-demand engine, the lane build's ask, `neuve run` and the live list in `neuve jobs`. See [the first slice's cap, job list and browser rulings](../../process/decisions.md#the-engines-first-slice) (17.127 to 17.129).

Owner paths, `queued`, `admitProcess`, Ace's grants and the browser pool are not built. Stopping and resuming Claude Code and Codex processes that are idle or waiting on a person's answer, and watching live jobs over the socket, are also open.

## Not verified

- The Claude Code subagent limits, which come from docs read in part.
- How Ace's bash tool for pi agents can be wrapped: it is pi's own tool, and the hook point was not read.
- That agents inside a lane build's validation channels, which inherit the lane's grant, stay within the lane's measured footprint.
- The cross-machine claims: a channel's pi store moves between hosts as one snapshot ([`move.ts`](../../apps/neuve-host/src/move.ts) lines 1–5), but how engines on several machines share events was not designed or read.
