# Record proof of a change

An implementer records what it observed at a commit: a test run, an analyser's output, a log, telemetry, a screenshot or a video. A later review counts each record against a validation requirement of the review unit that owns the changed files, for as long as the record is current.

**Parts it touches:** Command, Web app. Graph has no part in it.

## Sub-features

- **Record an observation.** One record holds the kind, the claim, the requirement it answers, the artefact, the commit it observed and the agent session that made it. *(Command)*
- **Name the condition it serves.** With `--scope-item <id>`, a record names by id a done-when condition in force on the branch its range is on (a line of the plan or request digest, while it keeps its words, or the latest review's inference where none was read; a branch name keeps its lines until a read names another plan, ticket or request digest), and a review counts it for that condition alone, current only while no file the condition is attached to has changed since. *(Command)*
- **List what is recorded.** A guest chat can list its own proof. A plan reviewer can also list proof from that plan’s implementers. Sharing a commit grants no access to another chat, plan or channel. Final review reads at most 1,000 matching records, newest first. It reports when older records were omitted or the listing failed. Only a complete listing can show that no records matched.
- **Proof state on the review.** Each validation requirement shows as a checkpoint that reads Missing, Out of date, Conflicting, Thin or Proven. If the listing is incomplete, a checkpoint with no listed proof stays unknown. Current proof can read Thin if agreement remains unverified. Rejecting a claim alone cannot establish a conflict.

## How a person reaches it

- Run `neuve proof list <base>..<head>` to read what was recorded, with `--path` to see whether each record is current for those files.
- On the review desk, read the unit's checkpoints and their proof state.
- A person using an external session can ask its agent to record an observation. A proof record belongs to that session.

## How an agent reaches it

- Commit the work, then run `neuve proof record <base>..<head> --kind <kind> --claim <text> --requirement <text>` with the artefact as a file, text or standard input, as the [shipped skill's proof reference](../../../apps/neuve-cli/skills/neuve/references/proof.md) tells it.
- In a guest, use the host's proof tool. The host fixes the project, lane, branch, revision, channel and chat for the request.
- Before handoff, both implementer and reviewer [check delivery](../../../apps/neuve-cli/skills/neuve/references/proof.md#check-delivery) on the intended branch and range. Compare the caller, proof ID, selected condition ID and matching IDs against the scope read.

## What shows it worked

- The command answers "Proof recorded" with the record's id. The same record sent again answers "You already recorded this proof".
- `neuve proof list <base>..<branch> --path <owned path>` shows whether the selected ID matches a saved condition and whether the record is current for the files checked. A wording match without an ID is shown separately.
- The review evaluates what that proof establishes. A successful handoff alone cannot settle a checkpoint.

## Gotchas

- A registered hook can be present without having run in this session. A direct command that cannot identify the session exits 1 without writing proof. Check the caller before assuming installation failed. A conflicting session ID or an uncaptured nested harness leaves proof unlinked. When both agents are captured, the nearest owner identifies the caller. In Ace use the host's tool.
- A range listing can include records from another head sharing its base. The delivery report distinguishes unavailable branch, absent scope, no candidate, stale records and unmatched IDs. Even at the same commit a different branch has its own conditions. A remote-tracking ref leaves the raw records visible. Name the intended local branch to match conditions.
- A record is current only while it observed a commit in the head's history and none of the unit's files changed after that commit. Recording before committing leaves it stale.
- A passing command covers only the behaviour it observed. Check the build, inputs and result. One kind of evidence reads Thin. Proven requires at least two agreeing kinds, all applicable kinds and a current test run wherever the behaviour can be tested. If one requirement cites proof for several stated conditions, each must meet this rule with its own records. For browser work include screenshots and video alongside logs and telemetry. A screenshot or video the review cannot inspect stays linked but cannot count toward Proven. A proof state never grants approval.
- Proof recorded from a working tree with uncommitted changes is stored and marked, not refused.
- Credential shapes and email addresses in the text are masked.
- Records keeps uncited proof for 30 days. When records share an artefact, the latest distinct recording sets its expiry. A retry leaves that date unchanged. Update each CLI that records proof. An older CLI can put expired bytes back on a retry.
- A published citation keeps the available artefact even if Verify could not read it or the reviewer rejected the claim. This includes citations beyond the eight evidence links a Guided row shows. A candidate or staged batch alone still expires. After expiry you can see the record and prune date.
- Recording the same bytes again as new proof starts a new window. An earlier citation cannot keep that new capture. When upgrading an older store, Records preserves available citations because the old store did not track when bytes returned relative to a publication.
- If cleanup cannot read a review to check its citations, it keeps proof and warns. Restore access to the review and retry cleanup.

## Flows behind it

- [Proof and vents](../../state-flows/neuve/neuve-command.md#proof-and-vents) for the recording rules.
- [Verify and Decide](../../state-flows/neuve/review-pipeline.md#verify-and-decide) for how a review counts proof when it places a unit in a review lane.
