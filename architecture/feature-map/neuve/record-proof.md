# Record proof of a change

An implementer records what it observed at a commit: a test run, an analyser's output, a log, telemetry, a screenshot or a video. A later review counts each record against a validation requirement of the review unit that owns the changed files, for as long as the record is current.

**Parts it touches:** Command, Web app. Graph has no part in it.

## Sub-features

- **Record an observation.** One record holds the kind, the claim, the requirement it answers, the artefact, the commit it observed and the agent session that made it. *(Command)*
- **Name the condition it serves.** With `--scope-item <id>`, a record names by id a done-when condition in force on the branch its range is on (a line of the plan or request digest, while it keeps its words, or the latest review's inference where none was read; a branch name keeps its lines until a read names another plan, ticket or request digest), and a review counts it for that condition alone, current only while no file the condition is attached to has changed since. *(Command)*
- **List what is recorded.** The records of a range, and whether each is still current for given files. *(Command)*
- **Proof state on the review.** Each validation requirement shows as a checkpoint that reads Missing, Out of date, Conflicting, Thin or Proven.

## How a person reaches it

- Run `neuve proof list <base>..<head>` to read what was recorded, with `--path` to see whether each record is current for those files.
- On the review desk, read the unit's checkpoints and their proof state.
- A person does not record proof by hand: a record belongs to a captured agent session.

## How an agent reaches it

- Commit the work, then run `neuve proof record <base>..<head> --kind <kind> --claim <text> --requirement <text>` with the artefact as a file, text or standard input, as the [shipped skill's proof reference](../../../apps/neuve-cli/skills/neuve/references/proof.md) tells it.
- Where the command cannot tie the call to the session, as inside a sandbox, the proof tool that `neuve mcp` serves. Ace offers it to the chats whose runtime runs its own tools.
- Run `neuve proof list` before handing the work over.

## What shows it worked

- The command answers "Proof recorded" with the record's id. The same record sent again answers "You already recorded this proof".
- `neuve proof list` shows the record as current for the files it covers.
- On the next review, the requirement's checkpoint leaves Missing.

## Gotchas

- A call outside a captured agent session records nothing and exits 1. It needs the agent hooks that setup installs.
- A record is current only while it observed a commit in the head's history and none of the unit's files changed after that commit. Recording before committing leaves it stale.
- One kind alone reads Thin. Proven needs two or more kinds that agree, every kind that applies, and a current test run among them where the behaviour can be tested.
- Proof recorded from a working tree with uncommitted changes is stored and marked, not refused.
- Credential shapes and email addresses in the text are masked. The artefact is kept 30 days unless a published review cites it.

## Flows behind it

- [Proof and vents](../../state-flows/neuve/neuve-command.md#proof-and-vents) for the recording rules.
- [Verify and Decide](../../state-flows/neuve/review-pipeline.md#verify-and-decide) for how a review counts proof when it places a unit in a review lane.
