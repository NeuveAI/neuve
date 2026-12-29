# The `neuve` command

The `neuve` command is how a person or an agent sets Neuve up, reads scope, records proof, requests a review and reads its receipt. The [shipped skill](../../../apps/neuve-cli/skills/neuve/SKILL.md) tells agents how to use it and the [release record](../../decisions/0010-release-and-distribution.md) says how it is installed. This part states what each command promises and what shows it working or broken. What a review does after it is requested is the [review pipeline](review-pipeline.md); what the worker and its jobs do is [Records](records.md).

**Parts it touches:** Command throughout. Graph in scope reads, setup, health and the preparation commands. Web app where the command serves the desk, prints its address and checks it is installed.

Reach every behaviour here by running the command named in its row. Every command ends with an exit code, and a failure is one message on the error stream, or one JSON object there when `--json` was given.

## Flow of a review request

```mermaid
flowchart TD
    A["neuve review base..head"] --> B{"Setup ran in this repository?"}
    B -- no --> X["Refused: says to run neuve setup. Exit 1"]
    B -- yes --> D["Records: the review request, joined to the range's job"]
    D -- "the review cycle, opened or joined" --> C{"Same Git range, scope and settings already reviewed?"}
    C -- yes --> Y["Says nothing is recomputed. Exit 0"]
    C -- no --> E{"This shell has the route's sign-in?"}
    E -- yes --> F["Worker woken or started"]
    E -- no --> G["Job waits for a worker that has it"]
    F --> H{"--detach?"}
    G --> H
    H -- yes --> Z["Exit 0 after the opening lines"]
    H -- no --> I["Follows the run log, then prints the receipt"]
    I --> J["Exit 0 when the job completed, 1 when it failed"]
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Read the request | A range written `<base>..<head>`, and optionally a branch, a route, hybrid search, detach | The resolved commits and the frozen settings | The request to Records | Anything but one range is a usage error, exit 2. The harness's own stub settings are refused outside development |
| Check setup | The repository | Nothing | The repository's store | No setup: refused before anything is written |
| Record it | The range, the branch's review cycle | The review request, the cycle's binding to the range unless the cycle is already bound to it, and one job | The job to the worker | The request is recorded every time. A completed review of the same Git range, scope and settings is reused. A newer build's job for the same request is left to that build |
| Wake a worker | The route and this shell's sign-in | A woken worker, a started worker, or neither | The run id to the follower | Without the sign-in the job waits and the command says which sign-in is missing |
| Follow | The run's log and its job | Run-log lines, then the receipt | The exit code | `--detach` skips this. A worker that lacks the sign-in is reported once while following |

## The review cycle, as reads see it

Git identifies the base and head commits. Records compares the contents of the named files. Renaming or reordering files keeps the review when the recorded list stays the same. A change to the order of conditions gets a new review because Frame selects by position. A tracked file keeps its Git object ID and the same content digest a working file would get. An older record with only the object ID can need one fresh review when compared with a new read.

If Neuve reads a file but cannot save a copy, Records retains its digest and reports the gap. A change to the text or a successful copy on the next read gets a fresh review.

Proof that names a condition belongs to its recorded ID. Branches with distinct IDs get separate reviews, even when an earlier review inferred the same words on both.

Binding the Git range fixes which earlier conditions the queued review receives. A worker finishing another review later can inform new requests and proof on the branch. It cannot change a queued request. A review’s own answer also leaves its original request unchanged. A later read that carries that answer can still join the same job.

If several branches end at the head and none is checked out, Neuve rejoins a single bound review or asks for `--branch`. When no branch ends at the head, an unnamed request uses the range without a branch’s plan. Name a branch that contains the head to review its scope.

When a branch keeps an earlier checklist and supplies a new assignment, the review depends on both. A later read can add a checklist without saving a new file. In that case the recorded wording, headings, exclusions and omission counts identify the list along with the IDs.

```mermaid
stateDiagram-v2
    [*] --> Open: first neuve query on a branch
    Open --> Open: a later query on the branch, at any revision
    Open --> ClosedByRequest: a review request binds this cycle to its range
    Open --> ClosedIdle: seven days with no event of this cycle
    ClosedByRequest --> Open: the next query opens a new cycle
    ClosedIdle --> Open: the next query opens a new cycle
```

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| The first query on a branch opens a cycle and later queries join it, from any worktree and at any revision | Records holds one opened cycle for the branch and every recorded query carries its id. The answer carries `cycle_id` only when it has scope or gaps | [`cli.test.ts`]: "opens and joins a cycle in JSON and NDJSON with telemetry off"; "joins the named branch from a second worktree" | `openOrJoinCycle` in [`cycles.ts`]; `openQueryCycle` in [`query-cycle.ts`] |
| Two first queries racing on one branch share one cycle | Both answers carry the same `cycle_id` | [`request-read-cycle.test.ts`]: "racing first reads at different revisions share one cycle" | `openOrJoinCycle` in [`cycles.ts`] |
| A review binds its cycle to a Git range. The next read opens a new cycle. A request for the same range joins the cycle with matching scope and leaves a new read open. Changed scope gets a separate review | Compare the cycle and job in the two requests | [`request-read-cycle.test.ts`] covers changed lists, later reads, assignments, renames and retries | `branchReadCycle` in [`cycles.ts`] and `selectReviewCycle` in [`request.ts`] |
| Seven idle days close the cycle to reads. Any event of the cycle restarts the seven days, a recorded query included | A new `cycle_id` after the gap | [`request-read-cycle.test.ts`]: "a recorded query resets the seven-day idle window" | `lastRunActivity` in [`cycles.ts`] |
| Only the opening query keeps the local scope files it names. A join returns them | The joining query's answer cites the same files | [`cli.test.ts`]: "holds named scope at the opening read and returns it on a join" | `openOrJoinCycle` in [`cycles.ts`] |
| A query recorded in Records that cannot join a cycle still answers and says why on the error stream. With no store it says nothing | "Query did not join a review cycle" with the reason, once | [`cli.test.ts`]: "warns once for detached HEAD without an explicit branch"; "warns once when Records refuses the cycle opening" | `warnQueryCycle` in [`query-cycle.ts`] |

**Trap.** A query that finds no scope and no gap opens or joins its cycle and prints no `cycle_id`. The id is in the answer only when the answer has scope or gaps. See [open for the owner](#open-for-the-owner).

## Setup and health

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| `neuve setup` records this copy and its Graph engine for the repository and checks the engine can work there. It writes nothing in the working tree | One line per step marked ok, skipped, to do or failed, then what is left for the person. `git status` stays clean | [`setup-next-steps.test.ts`]: "setup keeps its record in the store, leaves git status clean, covers worktrees and ends with the next steps". Runs only where the built Graph engine is present | `runSetup` and `SETUP_HELP` in [`setup.ts`]; `setupLayout` in [`installation.ts`] |
| Setup chooses the review route and names its sign-in. A refused route writes nothing | The "to do" line names the sign-in command | [`setup-next-steps.test.ts`]: "setup --route writes the route and names its sign-in; a refused route writes nothing". Runs only where the built Graph engine is present | `chooseRoute` in [`setup.ts`] |
| A setup step that must ask waits when there is no terminal, and writes nothing | The step is reported as waiting | [`setup-steps.test.ts`]: "a step that asks waits without a terminal, writes nothing, and is asked at one" | `runSteps` in [`setup-steps.ts`] |
| `neuve setup upgrade` runs the steps a new version adds and undoes those it drops, in every repository set up on the machine. It installs nothing | One report per repository | [`setup-steps.test.ts`]: "an older record gains the step a new version adds and loses the ones it drops, once"; "the upgrade visits each repository set up here, drops those whose folder is gone, keeps one on a volume not mounted, and sets none up" | `SETUP_UPGRADE_HELP` in [`setup.ts`] |
| `neuve setup hooks` turns capture on: Git hooks, agent hooks, and a backup of every user file it changes. It keeps hooks and settings that are not its own | A second run changes nothing | [`capture.test.ts`]: "setup hooks keeps foreign hooks and settings, backs files up, and is idempotent" | `SETUP_HOOKS_HELP` in [`setup-hooks.ts`] |
| A hook prints nothing and always exits 0, so it can neither add to an agent's context nor block a commit | Failures go to the store's hook log | [`capture.test.ts`]: "setup hooks keeps foreign hooks and settings, backs files up, and is idempotent" pins the installed agent hook command, which discards output and ends in `exit 0`. **None today** runs a failing hook or checks a Git hook's exit | [`hook-main.ts`]; `runHook` in [`hook-cli.ts`] |
| `neuve skills install` writes only inside its own skill folders, with a receipt naming each file. Uninstall removes what the receipt names and nothing else | `neuve skills list` says where the skill is and whether it is older than the command | [`skills-cli.test.ts`]: "an install writes exactly the skill's files and a receipt, and a rerun changes nothing"; "a neuve folder Neuve didn't write is refused and left as it is"; "uninstall removes only the files its receipt names" | `SKILLS_HELP` in [`skills-cli.ts`] |
| The skill names every command and flag the help does | The skill's usage entries | [`skill-drift.test.ts`]: "each command has a usage entry, and each flag is in it" | [`skill-drift.test.ts`] |
| `neuve doctor` only reads. It names each missing thing with its fix and exits 1 when anything is missing | Lines marked ok, to do or failed, each with "Fix:" | [`doctor.test.ts`]: "doctor names missing setup and sign-in with their fixes, exits 1 and writes nothing"; "a key in the environment is named, never printed" | The module comment and `exitCode` in [`doctor.ts`] |
| `neuve upgrade` installs a release only through its checksum-checked script. A copy built from source is refused | The installer's own output, exit 0 | [`upgrade-cli.test.ts`]: "accepts the named script and refuses changed, missing or ambiguous bytes"; "refuses a source invocation" | `UPGRADE_HELP` and `verifyChecksum` in [`upgrade-cli.ts`] |
| With Ace installed, a new complete release restarts running workspaces and channel workers once the installer releases the prefix. A rollback to the running version leaves them alone | Terminals close. The workspace reports ready at the same addresses and resumes its channels. A worker without a host restarts itself. A shutdown failure stops the restart | [The installer test](../../../tests/release/installer.test.ts) checks the lock. [The Linux release test](../../../apps/neuve-host/tests/linux-release.test.ts) checks the live workspace and channel | [The release watcher](../../../apps/neuve-cli/src/workspace-upgrade.ts) requests a restart. [The host](../../../apps/neuve-host/src/shutdown.ts) resumes its workers and [the standalone worker](../../../apps/neuve-host/src/worker.ts) checks host ownership |
| An older build's worker refuses a newer store, leaves a marker, and hooks hold off starting it again for ten minutes | `neuve jobs` and `neuve worker status` print the marker's line first | [`version-skew.test.ts`]: "an older build's worker refuses with the fix and a marker that jobs and hooks act on"; "a hook holds off the worker only while the marker's time is valid and recent" | [`version-skew.ts`] |

## Sign-in and settings

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| `neuve auth status` names the account and its expiry and never prints a token | The status lines | [`auth-cli.test.ts`]: "auth status names the account and expiry, never a token" | `runAuthCli` in [`auth-cli.ts`] |
| `neuve auth login anthropic` is refused with the name of the key the Anthropic route uses. OpenAI signs in through the browser, and a named account through its own command | A usage error, exit 2 | [`auth-cli.test.ts`]: "auth refuses providers it has no sign-in for" | `expectOpenAi` in [`auth-cli.ts`] |
| `neuve auth lease` never prints an access token to a terminal | "Refusing to print an access token to a terminal." | [`auth-cli.test.ts`]: "auth lease writes a named account's bare token and refuses a terminal" | `runAuthCli` in [`auth-cli.ts`] |
| A named account's sign-in runs the agent program only at a terminal. Otherwise the command is printed | The exact login command, exit 0 | [`auth-cli-accounts.test.ts`]: "login --print prints its hint and signed-in accounts exit successfully"; "add claude creates an empty 0700 folder and prints the exact login command" | `runAccountCommand` in [`auth-cli.ts`] |
| `neuve settings` reads or sets one key. A refused value leaves the file as it was, and a missing key prints nothing and exits 1 | The value, or nothing | [`settings-file.test.ts`]: "settings reads raw strings and JSON, and a missing key exits quietly"; "settings prints allowed values and leaves a refused edit untouched" | `runSettings` in [`cli.ts`]; `writeSetting` in [`settings-file.ts`] |
| Telemetry header values and a base address that holds a credential are never printed | `<redacted>` in their place | [`settings-file.test.ts`]: "settings hides OTLP header values in every read and on refused or successful writes" | `readSetting` in [`settings-file.ts`] |

## Scope reads

`neuve query --revision <commit> --question <text>` is the scope retrieval an implementer opens with. What it retrieves is in [Graph and search](graph-and-search.md).

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| The answer is one JSON object, or one event per line with `--stream`, holding retrieval, relationships, the cycle's scope with citations, and its gaps | `scope`, `scope_gaps` and `cycle_id` in the answer | [`cli.test.ts`]: "holds named scope at the opening read and returns it on a join"; "opens and joins a cycle in JSON and NDJSON with telemetry off" covers the two shapes without scope | `collectPublicQueryResult` and `runQueryGraph` in [`graph-query.ts`] |
| Scope that could not be read is a stated gap, and citations survive outside a cycle | A `scope_gaps` entry | [`cli.test.ts`]: "discloses unavailable scope and preserves citations outside a cycle" | `runQueryGraph` in [`graph-query.ts`] |
| Scope text past the answer's allowance is cited without its text | `text_omitted` on the source | [`cli.test.ts`], the same test | `runQueryGraph` in [`graph-query.ts`] |
| A branch name that is no local branch is refused before Graph is asked | A refusal naming `--branch`, exit 1. A name Git rejects as a branch name is a usage error, exit 2 | [`cli.test.ts`]: "rejects an unknown branch before invoking Graph" | `readQueryBranch` in [`query-cycle.ts`] |

## Proof and vents

Both tie a call to the agent session that made it. Standalone sessions rely on agent hooks. Ace binds the call to its channel and chat.

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| The capture check verifies installation. The caller must still link to a live session | An unidentified Codex thread sees whether its declared ID has a live capture here. A different session of the same harness under the same process cannot claim the proof | [`cli.test.ts`] checks missing capture, a conflicting thread ID and a nested caller before and after its hook runs. Refusals leave an empty listing | [Caller resolution](../../../packages/records-core/src/caller.ts) and `describeCaller` in [`proofs.ts`] |
| The implementer and reviewer check delivery on the named branch and range | The listing pairs each proof ID with the selected and matching condition IDs. Missing scope, no candidate, unmatched and stale records stay distinct. A failed listing reports the reason | [`cli.test.ts`] checks alternative Git ref spellings, remote-tracking refs, ambiguous and detached heads, two branches at one commit with identical conditions, and a later change | [Proof listing](../../../apps/neuve-cli/src/proof-cli.ts) uses the [review's row matcher](../../../packages/harness/src/proof-state.ts) |
| The Ace host fixes the chat and lane. A reviewer can also see its implementers' records | Only visible records appear in the report | [`workspace-native-review.test.ts`] checks the MCP caller and listings across chats with shared commits | [Host command binding](../../../apps/neuve-host/src/isolate-neuve.ts) and [proof listing](../../../apps/neuve-cli/src/proof-cli.ts) |
| Recording the same observation twice keeps the first record and leaves its expiry unchanged | "Proof recorded" with its id, then "You already recorded this proof" | [`proofs.test.ts`] checks retries before and after pruning, then a different observation with identical bytes | `storeProof` and `describeRecord` in [`proofs.ts`] |
| Proof counts for a unit only while it is current: it observed a commit in the head's history, and none of the unit's files changed after that commit | `neuve proof list` counts current and stale records for a path | [`proofs.test.ts`]: "a record is current for a unit only if none of its owned files changed after its commit" | `currencyChecker` in [`proofs.ts`] |
| A call outside a captured agent session records nothing and exits 1 | "Not recorded: this call ran outside a captured agent session." | [`cli.test.ts`]: "refuses invalid proof and vent inputs without a captured session" | `describeRecord` in [`proofs.ts`] |
| Proof recorded from a working tree with uncommitted changes is stored and marked, not refused | The record says it came from a dirty tree | [`proofs.test.ts`]: "the log keeps a proof only when its artefact bytes are stored as it says; each projects one row, which rebuild reproduces" appends one such record | `describeWorktree` in [`proofs.ts`] |
| One vent per session. A second is answered and the first is kept. Its text is pruned after 30 days | `neuve vents` lists them, a pruned one as pruned | [`vents.test.ts`]: "one vent per actor and session: a second keeps the first, stores nothing, and the log refuses a bypass"; "a vent's text is pruned after 30 days and reads as pruned; the event keeps its attribution" | `VENT_HELP` in [`vent-cli.ts`] |

## Review requests and receipts

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| A request without setup is refused and the same range is admitted after setup | "Neuve isn't set up in" the repository, then the opening line with the job and run | [`cli-failure.test.ts`]: "review refuses without setup and admits the same range after setup" | `runRequest` in [`review-cli.ts`]; `setupRequired` in [`setup-status.ts`] |
| The route is frozen into the request before anything is stored, or the request is refused | The opening line | [`review-account-route.test.ts`]: "--route ${choice} freezes or refuses before storage" | `runRequest` in [`review-cli.ts`] |
| A review waiting on sign-in names the route and sign-in. The follower explains holds. `neuve jobs` and `neuve review show` also report a busy slot, a drop or an unknown reason | "Waiting: the running worker … lacks …" | [`held-review-wording.test.ts`]: "${provider} held wording in review follow and jobs" | `follow` in [`review-cli.ts`] |
| With no worker running, this build's worker is started and takes the review. Only this build's waiting reviews are re-armed when the host starts | "Spawned a worker" with its log | [`review-worker.test.ts`]: "with no worker running, this build's worker is started and takes the review"; "on host start, only this build's waiting reviews on the volume are re-armed". The first runs only where a socket can be bound | `keepWorkerFor` and `rearmWaitingReviews` in [`review-worker.ts`] |
| The request ends with the review desk's address for the cycle, or the command that opens the desk | "Review desk:" and the cycle's address | [`review-desk.test.ts`]: "an installed desk serves any set-up repository without Bun, one desk per repository" | `deskLinkLine` in [`review-desk-claim.ts`] |
| `neuve review show` prints a run's receipt, packet and stage outputs. A run still going shows its log so far. No run exits 1 with what to run | The receipt | [`cli.test.ts`]: "review show distinguishes malformed, missing and queued runs" | `REVIEW_HELP` in [`review-cli.ts`] |
| Text a review prints to a terminal passes a guard that strips control sequences. Its JSON does not | Clean text prints unchanged | [`review-show-new-shape.test.ts`]: "review show's whole text output is guarded, its JSON is not, and clean text prints unchanged" | `terminalGuard` in [`review-cli.ts`] |
| `neuve review desk` serves one desk per repository on this machine. A second call prints the open desk's address | "Review desk:" and an address | [`review-desk.test.ts`]: "an installed desk serves any set-up repository without Bun, one desk per repository" | `REVIEW_DESK_HELP` in [`review-desk.ts`] |
| `neuve review export-dump` files a run's latest session-dump snapshot outside the store, and exits 3 while a snapshot is pending | The filed snapshot as JSON | [`export-dump-cli.test.ts`]: "a run's latest snapshot is filed once, as its close recorded it, never an older one"; "an attempt admitted after the last close exits 3 and files nothing" | `exportDump` in [`review-cli.ts`] |

## Worker, jobs and pools

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| `neuve worker status` says which process holds the repository's worker and what each slot runs. No worker exits 3 | "Worker pid … holds …", or "No worker is running" | [`setup-next-steps.test.ts`]: "setup, doctor and a refresh work while the repository's worker runs, and an upgrade restarts it" checks the "Worker pid" line, only where the built Graph engine is present. **None today** for the exit 3 with no worker | `WORKER_HELP` in [`worker-cli.ts`] |
| A worker on a damaged store exits with the store's cause on the error stream | A nonzero exit | [`startup-lifecycle.test.ts`]: "worker run on corrupt Records exits nonzero with its database cause on stderr" | [`worker-cli.ts`] |
| `neuve jobs` lists the repository's jobs and the machine's live pool grants, and reads an older or absent engine without starting one | The list, or "No jobs." | [`jobs-cli.test.ts`]: "jobs lists live grants with or without Records and reads older or absent engines without starting one" | `runJobsCli` and `JOBS_HELP` in [`worker-cli.ts`] |
| `neuve run --pool` starts a command once the engine grants a place, and returns the command's own exit code | Waiting messages on the error stream, then the command's output | [`run-cli.test.ts`]: "run gives the child a pool marker and live descriptor and returns its exact exit code"; "a second run waits at cap one and SIGTERM reaches the first child before its grant is released" | `runPoolCli` in [`run-cli.ts`] |
| `neuve relations prepare` stores the Graph relations of both sides of a range and prints one line per side. Exit 0 only when both are stored | read, already-stored, joined or failed per side | [`relations-prepare.test.ts`]: "exit 0 when both sides are stored and 1 when a side failed" | `RELATIONS_HELP` in [`relations-cli.ts`] |
| `neuve hybrid prepare` prepares what a review with hybrid search reads, and exits 0 only when nothing failed or was put off | "Tree … chunks" and "Range … hunk(s) searched now" | **None today** | `HELP` in [`hybrid-cli.ts`] |
| `neuve agents` lists the agents Records knows, with their sessions, turns and commits | A table, or "No actors recorded." | [`capture.test.ts`]: "hook events are accepted by Records and list the session, its subagent and the linked commit" checks the agents it lists. **None today** for the printed table | `AGENTS_HELP` in [`agents-cli.ts`] |
| `neuve mcp` serves three tools to the session that starts it: vent, record proof and query | The tools answer over standard input and output | [`workspace-native-review.test.ts`]: "CLI review and vent and MCP proof and query record their owning Ace chats". **None today** for the vent tool or for listing the tools | `NeuveTools` in [`mcp.ts`] |
| The `neuve records` commands read, check, migrate and prune the store | Each prints what its help says | [`version-skew.test.ts`]: "migrate from a checkout warns and marks the store when the installed copy falls behind". **None today** in the command's own tests for `fsck`, `rebuild`, `stats`, `prune`, `ingest` and `feedback` | `RECORDS_HELP` in [`records-cli.ts`] |

## Open for the owner

| Point | One source says | Another says |
| --- | --- | --- |
| When idleness ends a cycle | The cycle belongs to a branch. Seven days without a run ends it. Reading an unmasked scope copy restarts its own seven-day clock. | `lastRunActivity` in [`cycles.ts`] uses the last event, including a query. It applies the copy's `SCOPE_COPY_IDLE_MS` to closing the cycle. |
| Whether a query always reports its cycle | The skill's scope reference reads as if every query joins or opens a cycle | `runQueryGraph` in [`graph-query.ts`] prints `cycle_id` only when the answer has scope or gaps |
| When setup exits 0 | The skill's setup reference: when the Graph engine's check passes | `runSetup` in [`setup.ts`] also exits 1 when the route is refused or its capture repair fails |
| What the top-level help lists | `HELP` in [`cli.ts`] | `WORKER_HELP` in [`worker-cli.ts`] also has `worker recover`; `REVIEW_HELP` in [`review-cli.ts`] also has `--hybrid-search`, which the skill uses, and names `--branch` on the review line, which the top-level help gives only among its general options |
| The `neuve capacity` command | The [vocabulary's entry for capacity](../../../vocabulary.md): `neuve capacity` shows the threads each job holds | No such command exists. `neuve jobs` lists pool grants and `neuve run --pool` takes one |

[`cli.ts`]: ../../../apps/neuve-cli/src/cli.ts
[`query-cycle.ts`]: ../../../apps/neuve-cli/src/query-cycle.ts
[`graph-query.ts`]: ../../../apps/neuve-cli/src/graph-query.ts
[`review-cli.ts`]: ../../../apps/neuve-cli/src/review-cli.ts
[`review-worker.ts`]: ../../../apps/neuve-cli/src/review-worker.ts
[`review-desk.ts`]: ../../../apps/neuve-cli/src/review-desk.ts
[`review-desk-claim.ts`]: ../../../apps/neuve-cli/src/review-desk-claim.ts
[`setup.ts`]: ../../../apps/neuve-cli/src/setup.ts
[`setup-steps.ts`]: ../../../apps/neuve-cli/src/setup-steps.ts
[`setup-status.ts`]: ../../../apps/neuve-cli/src/setup-status.ts
[`setup-hooks.ts`]: ../../../apps/neuve-cli/src/capture/setup-hooks.ts
[`installation.ts`]: ../../../apps/neuve-cli/src/installation.ts
[`hook-main.ts`]: ../../../apps/neuve-cli/src/hook-main.ts
[`hook-cli.ts`]: ../../../apps/neuve-cli/src/capture/hook-cli.ts
[`skills-cli.ts`]: ../../../apps/neuve-cli/src/skills-cli.ts
[`doctor.ts`]: ../../../apps/neuve-cli/src/doctor.ts
[`upgrade-cli.ts`]: ../../../apps/neuve-cli/src/upgrade-cli.ts
[`version-skew.ts`]: ../../../apps/neuve-cli/src/version-skew.ts
[`auth-cli.ts`]: ../../../apps/neuve-cli/src/auth-cli.ts
[`settings-file.ts`]: ../../../apps/neuve-cli/src/settings-file.ts
[`vent-cli.ts`]: ../../../apps/neuve-cli/src/vent-cli.ts
[`worker-cli.ts`]: ../../../apps/neuve-cli/src/worker-cli.ts
[`run-cli.ts`]: ../../../apps/neuve-cli/src/run-cli.ts
[`relations-cli.ts`]: ../../../apps/neuve-cli/src/relations-cli.ts
[`hybrid-cli.ts`]: ../../../apps/neuve-cli/src/hybrid-cli.ts
[`agents-cli.ts`]: ../../../apps/neuve-cli/src/capture/agents-cli.ts
[`mcp.ts`]: ../../../apps/neuve-cli/src/mcp.ts
[`records-cli.ts`]: ../../../apps/neuve-cli/src/records-cli.ts
[`cycles.ts`]: ../../../packages/records-core/src/cycles.ts
[`request.ts`]: ../../../packages/harness/src/request.ts
[`proofs.ts`]: ../../../packages/records-core/src/proofs.ts
[`cli.test.ts`]: ../../../apps/neuve-cli/tests/cli.test.ts
[`cli-failure.test.ts`]: ../../../apps/neuve-cli/tests/cli-failure.test.ts
[`setup-next-steps.test.ts`]: ../../../apps/neuve-cli/tests/setup-next-steps.test.ts
[`setup-steps.test.ts`]: ../../../apps/neuve-cli/tests/setup-steps.test.ts
[`capture.test.ts`]: ../../../apps/neuve-cli/tests/capture.test.ts
[`skills-cli.test.ts`]: ../../../apps/neuve-cli/tests/skills-cli.test.ts
[`skill-drift.test.ts`]: ../../../apps/neuve-cli/tests/skill-drift.test.ts
[`doctor.test.ts`]: ../../../apps/neuve-cli/tests/doctor.test.ts
[`upgrade-cli.test.ts`]: ../../../apps/neuve-cli/tests/upgrade-cli.test.ts
[`version-skew.test.ts`]: ../../../apps/neuve-cli/tests/version-skew.test.ts
[`auth-cli.test.ts`]: ../../../apps/neuve-cli/tests/auth-cli.test.ts
[`auth-cli-accounts.test.ts`]: ../../../apps/neuve-cli/tests/auth-cli-accounts.test.ts
[`settings-file.test.ts`]: ../../../apps/neuve-cli/tests/settings-file.test.ts
[`review-account-route.test.ts`]: ../../../apps/neuve-cli/tests/review-account-route.test.ts
[`held-review-wording.test.ts`]: ../../../apps/neuve-cli/tests/held-review-wording.test.ts
[`review-worker.test.ts`]: ../../../apps/neuve-cli/tests/review-worker.test.ts
[`review-show-new-shape.test.ts`]: ../../../apps/neuve-cli/tests/review-show-new-shape.test.ts
[`review-desk.test.ts`]: ../../../apps/neuve-cli/tests/review-desk.test.ts
[`export-dump-cli.test.ts`]: ../../../apps/neuve-cli/tests/export-dump-cli.test.ts
[`startup-lifecycle.test.ts`]: ../../../apps/neuve-cli/tests/startup-lifecycle.test.ts
[`jobs-cli.test.ts`]: ../../../apps/neuve-cli/tests/jobs-cli.test.ts
[`run-cli.test.ts`]: ../../../apps/neuve-cli/tests/run-cli.test.ts
[`relations-prepare.test.ts`]: ../../../apps/neuve-cli/tests/relations-prepare.test.ts
[`workspace-native-review.test.ts`]: ../../../apps/neuve-cli/tests/workspace-native-review.test.ts
[`request-read-cycle.test.ts`]: ../../../packages/harness/tests/request-read-cycle.test.ts
[`proofs.test.ts`]: ../../../packages/records-core/tests/proofs.test.ts
[`vents.test.ts`]: ../../../packages/records-core/tests/vents.test.ts
