# Run heavy work within the machine's capacity

Lane builds and agents each take a place before they start, wait when the machine is full, and give the place back when they end. A review runs as a job of the repository's worker, and its heavy steps wait on the same engine. A person or an agent can see what holds a place and what waits, so a machine running many lanes stays usable.

**Crosses both products.** Ace's agents and lane builds take their places from the same engine. The feature lives with Neuve because a person sees and steers it with the `neuve` command; [Plan work and have agents build it](../ace/plan-and-build.md) links here.

**Parts it touches:** Command, Graph. The web app has no part in it.

## Sub-features

- **The engine.** One engine per machine admits whole processes into two pools, lane builds and agents, in arrival order. Each pool's size comes from the machine's threads. The Graph commands that a review or commit-time preparation starts take a CPU grant from the engine; a scope read's do not.
- **The worker and its jobs.** One worker per repository takes the repository's jobs, a review among them, one job per slot. *(Command)*
- **See what holds and what waits.** The repository's jobs and the machine's pool grants in one list. *(Command)*
- **Run a command in a pool.** A command starts once the engine grants it a place. *(Command)*
- **Queued agents.** A plan's agent that waits for a place reads queued in Ace and starts when a place frees. *(Command, which runs Ace's chat runtime)*

## How a person reaches it

- Run `neuve jobs` to list jobs and pool grants, and `neuve jobs inspect <id>` for one job and its last error.
- Run `neuve worker status` to see the repository's worker and what each slot runs. `neuve worker start` and `neuve worker stop` wake and stop it.
- Run `neuve run --pool <lane|agent> -- <command>` to start a command when a place is free.

## How an agent reaches it

- The same commands: an agent wraps a heavy command in `neuve run --pool`. A plan's agent that the host starts takes its place in the agents pool without asking.
- An agent started inside a lane build or another agent uses that grant.

## What shows it worked

- `neuve jobs` lists each grant, its holder and what waits behind it.
- A second command at a full pool prints that it is waiting, then starts when the first ends, and returns the command's own exit code.
- After a holder ends, however it ended, the next waiter starts.

## Gotchas

- `neuve worker status` exits 3 when no worker is running. That is normal while a job waits for a sign-in.
- A job has no lease and no timed lock. A job a dead worker left active goes back to waiting when the next worker starts.
- A stopped worker puts its active job back to waiting, and the attempt is not counted.
- A lane build inside a lane build is refused.
- Pool work never runs outside a current engine. An older engine is reported once and waited out.
- There are two pools. The vocabulary's entry for a pool also names browsers, which is not built.
- The vocabulary names a `neuve capacity` command that does not exist. `neuve jobs` shows the grants. This is [open for the owner](../../state-flows/neuve/neuve-command.md#open-for-the-owner).

## Flows behind it

- [The engine](../../state-flows/ace/ace.md#the-engine).
- [The worker](../../state-flows/neuve/records.md#the-worker) and [a job](../../state-flows/neuve/records.md#a-job).
- [Worker, jobs and pools](../../state-flows/neuve/neuve-command.md#worker-jobs-and-pools).
