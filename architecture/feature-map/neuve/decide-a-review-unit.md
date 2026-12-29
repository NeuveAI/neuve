# Assess a review unit and record a disposition

A person reads one review unit on the review desk, with as much explanation as the review delivery stop they chose gives, and records a disposition in the decision dock: approve, agree, request changes, or comment, as the unit's review lane allows. An agent's disposition arrives with the unit, recorded by the review itself.

**Parts it touches:** Web app, Command. The command is how an agent reads the result. Graph has no part in it.

## Sub-features

- **Read the unit.** Its digest, the diff of the lines it owns, and the context margin beside it. Other units' lines fold away and are read-only. *(Web app)*
- **See what is missing.** At every stop, list disclosed unit gaps immediately under the title, before the briefing. Give each the amber Gap label and icon without another heading. Show batch-only gaps in Limitations, incomplete readings in the briefing and delivery messages only on failure.
- **Check the scope.** For a given requirement and file, Guided and the checkpoint use the same [proof rule](record-proof.md#gotchas). Guided explains why a condition’s proof falls short. It lists Missing, Out of date and Conflicting checkpoints under their items, with the reason and location. Expand the remaining count to see Thin and other checkpoints. With a partial or failed listing, checkpoints without listed proof count separately from unmet checkpoints.
- **See what was checked.** A record can be listed even when its contents are missing. Check whether the review inspected the contents in full, saw only part or could not read them. A recorder’s description alone cannot show what a screenshot or video contains. The [batch overview](see-what-a-batch-needs.md#sub-features) explains unmatched records and partial or failed listings.
- **Choose how much is explained.** The delivery dial remembers the reader's stop across batches. Guided can show a suggested review for human-required work. A person who sends a suggestion appears as the author. Preserve the suggestion's origin separately. *(Web app)*
- **Decide in the dock.** Each lane has its own actions, in the table below. *(Web app)*
- **Comment on lines.** A review comment is recorded on lines the unit owns. One set aside is kept as a draft until the page is left. *(Web app)*
- **Undo.** A person withdraws their own decision. A human-required unit waits again; on the other lanes the agent's disposition stands again. *(Web app)*
- **Move between units.** The unit rail lists the batch's units or files, each with the disposition that stands on it, and a meter of what still needs a decision. *(Web app)*
- **Mark a file viewed, and give feedback on the review.** *(Web app)*

| Review lane | What a person can record |
| --- | --- |
| Human-required | Approve, or request changes |
| Human-suggested | Request changes; agree when the agent approved, otherwise approve |
| Agentic review | Comment, or request changes |
| Static automation | Nothing: the check's result settles it |

## How a person reaches it

- From the batch overview, open a unit. Or follow the cycle's link from a review request to the review's page, and choose "Open next".
- Choose **Find** on the desk to jump to a file in the open diff or open another unit in the batch. Search by file path or unit title.
- Decide in the decision dock at the foot of the desk.

## How an agent reaches it

- An agent does not use the desk. The reviewing agent's disposition is recorded by the review, on agentic and human-suggested work.
- In `neuve review show`, read the proof state and reason alongside the unit’s judgment. Check which cited contents reached Verify and whether it refuted the claim or left it unconfirmed.
- On human-required work an agent's review is only the suggested review. An agent never records or sends a disposition in a person's name.
- An agent reads a person's requests for changes with `neuve review show`, and acts on them as the [shipped skill's lanes reference](../../../apps/neuve-cli/skills/neuve/references/lanes-and-dispositions.md) tells it.

## What shows it worked

- After a decision and a reload, the dock reads "You approved this unit" or "You requested changes", with Undo.
- A human-required unit leaves "Needs your decision" on the desk, the overview's waiting count falls, and `neuve review show` prints the unit's closure as closed.
- After Undo on human-required work, the unit waits again everywhere.
- Choosing a file in Find brings its header into view. The unit stays open and its decision stays the same.

## Gotchas

- A request for changes is sent only with words or an attached marker. With both empty, the send button stays disabled.
- A comment on lines the unit does not own is refused.
- A suggested review is not a disposition until the person sends it, and sending it records the person as the actor.
- A condition can list proof while one of its checkpoints reads Missing. Each requirement needs records of its own. Two requirements with one kind each still read Thin.
- In a new review, two batches can independently check the same requirement without tying it to a line. Each gets one checkpoint. The review lists the shared condition once.
- A Proven checkpoint grants no approval. One unit can meet a condition while another leaves it unverified. Check “Needs your decision” for human-required work that still awaits you.
- Digests, the context margin and marker pins are advisory. None approves anything.
- A file's viewed mark and the review delivery stop are kept in one browser only.
- The feedback controls show only when the person turns feedback on in Settings.
- The dock hides approval on agentic work, but the desk's server and Records would accept one. That, the optional comment on an approval, and where review delivery is kept are [open for the owner](../../state-flows/neuve/review-desk.md#open-for-the-owner).
- Comment threads between a person and an agent are not on the desk today.
- A unit with no review lane yet offers request changes and comment, and no approval.
- The shipped skill's desk reference lists different actions for agentic and human-suggested work than the dock offers. The table above follows the dock.

## Flows behind it

- [Review desk](../../state-flows/neuve/review-desk.md#review-desk) for the desk's rules.
- [Find on the current page](../../state-flows/neuve/review-desk.md#find-on-the-current-page) for how a file opens in the diff and a unit opens on the desk.
- [Dispositions](../../state-flows/neuve/records.md#dispositions) for who may record, withdraw or replace one.
- [Verify and Decide](../../state-flows/neuve/review-pipeline.md#verify-and-decide) for how a unit got its lane and its agent's disposition.
