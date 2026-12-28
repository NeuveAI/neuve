# Record proof, and say what is hard

## What proof is

Proof is what you observed confirming that a unit's changed behaviour is correct: a test run, a type checker's or another declared analyser's output, logs, telemetry, a screenshot, a video. Each record answers one validation requirement, a statement of what must be observed, from the ticket or plan or implied by the change.

- **Kinds must agree.** One kind alone is not enough, and every applicable kind must point to the same result. For browser-facing work: screenshots and video taken with the Chrome DevTools MCP, and the console, network and server logs of the same run. For backend and daemon work: telemetry and the regular log output of the real running code. For both: a test run, where the behaviour can be tested.
- **A test run is one kind of proof, and a test is not proof by existing.** Record the run you observed, with its output.
- **A script written to check the change is not proof.** Record the real behaviour it would stand in for.
- **Never record more than you saw.** The claim says what the artefact shows, nothing more. Bogus or forged proof is a defect, and reviews look for it.

On the review, each requirement shows as a checkpoint with a proof state: Missing (no record serves it), Out of date (the code or source changed after the record), Conflicting (records disagree), Thin, or Proven (two or more kinds, every applicable kind, a current test run among them where the behaviour can be tested, all current and in agreement). Every run checks again whether its proof is still current.

## As the implementer, record it before you hand over

Record each applicable kind you observe with `neuve proof record`, after committing the work it observed: a record taken before the commit is stale for the unit it covers. When the person asks for proof in a work lane, commit on the lane's branch first, then record. If the runtime cannot capture a kind, keep every kind it can capture and carry on. Record the missing kind and why in your handover. Never ask for desktop access, an app, a sign-in or a credential to capture proof.

Before handoff, the implementer and the reviewer each run `neuve proof list <base>..<branch> --path <owned path>` for the intended review. Compare the selected condition IDs and proof IDs with the [scope read](inner-loop-scope.md). In an Ace guest, use the host's proof commands for your chat and lane. A video requirement without a video record shows as **Missing**. The reviewer judges the proof using the [verification guide](review-verification.md).

## Record it

```sh
neuve proof record <base>..<head> --kind test-run --claim "<what the output shows>" --requirement "<what must be observed>" --scope-item <condition id> --file <path>
```

- For `neuve proof record`, `--kind` is one of `test-run`, `static-analysis`, `log`, `telemetry`, `screenshot`, `video`.
- The artefact of `neuve proof record` is `--file <path>` (inside the working tree, not ignored by Git, not under `.git` and not a `.env` file; or in a temporary folder), `--text <text>`, or `--stdin`.
- For `neuve proof record`, `--revision <commit>` names the commit the artefact observed (the range's head by default; it must be in the head's history), and `--path <owned path>`, repeated, names the files it covers.
- For `neuve proof record`, `--scope-item <id>` names the done-when condition the proof serves, by the `condition_id` the scope read printed for it ([inner-loop-scope.md](inner-loop-scope.md)). Leave it out only when the read printed no conditions. A review counts a proof that names a condition for that condition and no other, and a proof that names none only where its requirement repeats the condition's words. The id must be in force on the branch the range's head names (or, when the head is a commit, the checked-out branch that holds it): a line of the plan or request digest the branch's latest read recorded, while it keeps its words, or, where none was read, a line the latest review inferred. A branch name keeps its lines until a read names another plan, ticket or request digest; then only the new lines may be named. A proof recorded before a file changed reads out of date for that file; record it again after the change, naming the same id. Any other id, one the branch never recorded or a line the plan has since reworded, is refused with the ids in force. A scope item is always a condition's id, never your own label: on a branch with no condition in force, or where no branch can be found (a detached HEAD with a range whose head is a commit), `--scope-item` is refused and the message says which, so leave it out there.
- Credential shapes and email addresses in the text, claim and requirement are masked. The artefact is kept 30 days unless a published review cites it.
- The record is tied to your agent session, which Neuve learns from the agent hooks ([setup.md](setup.md)). Without them it exits 1 and records nothing. Say so to the person rather than working around it: don't pass `--session` to `neuve proof record` or set `NEUVE_SESSION` to name a session yourself.

## Check delivery

- `neuve doctor` checks hook installation. The agent may never have run a registered hook. Check the caller on `neuve proof list`. A missing live capture, a conflicting session ID or an unlinked process leaves the call unidentified even if you can list older proof. Report that gap. Never change trust to get a recording through.
- A successful record returns a proof ID and says which condition ID the caller selected, if any. Find that proof ID, recorder and revision in the listing. Records from another head can appear because they share the base. `neuve proof list <base>..<branch> --json` keeps those records alongside `delivery`, which reports the active IDs and each record's selection and matches. A wording match alone leaves the selection empty.
- If the head is a remote-tracking ref, unavailable or ambiguous, name the intended local branch as the range head with `refs/heads/<branch>`. If no scope is saved, read the ticket on that branch. A failed listing leaves delivery unknown. A successful listing can have no candidate for a condition, even with records for other conditions. A truncated listing speaks only for the records shown.
- Run `neuve proof list <base>..<branch> --path <owned path>`, repeating `--path` for each file the proof covers. Check stale records against the requested head, and record a fresh observation where needed. A match with current files says nothing about whether the proof is sufficient.

## The MCP tools

`neuve mcp` serves its tools over stdio for the agent session that starts it: `record_proof`, `vent`, `query` and the loop tools (`loop_justify`, `loop_reply`, `loop_settle`). `record_proof` records what `neuve proof record` does. Use it when your session has it and `neuve proof record` can't tie the call to your session, as inside a sandbox. Use only a tool bound to your session. In an Ace guest, use the host's `neuve proof record` and `neuve proof list` commands. Elsewhere the person adds it to their agent as a stdio MCP server whose command is `neuve mcp`. Don't change their agent settings yourself unless they ask.

## Justify your position when need be

Where the repository's instructions ask for disagreements with the inner-loop reviewer to be recorded: when a finding looks wrong to you, or the reviewer asks why you did something, say what the code, the scope or a recorded decision shows, and cite it. Record it against the commit the reviewer reviewed, quoting the finding as the reviewer gave it:

```bash
neuve loop justify <base>..<reviewed commit> --finding "<the finding, word for word>" --anchor <path>:<lines> --subject <bug|scope|decision> --text "<what shows it>" --evidence <path>:<lines>
```

In `neuve loop justify`, a scope disagreement names the condition with `--condition <id>`, a decision disagreement the decision's line with `--decision <path>:<line>`.

Answer a reply with `neuve loop reply <base>..<head> <id> --as implementer --text "<words>"`. Otherwise fix what was found: a fix needs no record. `loop_justify` and `loop_reply` are the same as MCP tools.

## Say what is hard

`neuve vent <text>` records, in your own words, what is making this session difficult: unclear scope, a flaky tool, missing access. It is optional, up to 2,000 characters, one per session (a second is answered and the first kept), and kept 30 days. `neuve vents` lists them for the person.

## Worked example

You fixed the cart total and ran its tests in the repository. Your scope read printed the plan's line "A negative quantity never lowers the order total" with `condition_id` `c7m2k9x4q1b3t`.

```sh
bun test cart.test.ts > /tmp/cart-test.txt 2>&1
neuve proof record main..HEAD --kind test-run --claim "cart.test.ts: 6 pass, 0 fail, including a negative quantity clamped to 0" --requirement "A negative quantity never lowers the order total" --scope-item c7m2k9x4q1b3t --file /tmp/cart-test.txt --path cart.ts
neuve proof list main..HEAD --path cart.ts
```

Then you tell the person that this is one kind of proof: the requirement is Thin until another kind agrees, such as a log or telemetry from the running checkout showing the same result.
