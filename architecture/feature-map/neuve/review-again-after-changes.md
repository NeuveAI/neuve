# Review again after changes

After requests for changes, an implementer commits fixes and a new review of the branch runs in a new review cycle. Reclustering makes the new cycle's review units, and a person's decision on work that did not change carries to the new unit, so a person is not asked again about the same lines unless the new review gives a reason.

**Parts it touches:** Command, Web app. Graph has no part in it beyond the new review itself.

## Sub-features

- **A new cycle for new commits.** A review request closes the branch's open cycle to reads, and the next read or request opens the next one.
- **Carried decisions.** A person's decision carries to a new unit made of the same unchanged sections, and shows as that person's, marked as carried.
- **Changed work waits again.** A unit with a changed section, or one only partly decided before, carries nothing.
- **Older reviews step aside.** A review that a later review's range replaced leaves the Reviews list, and its batches redirect to the newer ones. *(Web app)*

## How a person reaches it

- On the Reviews list, "Start a review" is offered again once the branch has moved past the newest finished review. A failed review offers "Try again".
- Decide the new cycle's units on the batch overview and review desk as before.

## How an agent reaches it

- Read the person's requests for changes with `neuve review show`, fix what holds up, and commit when the person asked for that.
- Request the new review with `neuve review <base>..<head>` only when the person asks or the repository's instructions say to. One review per finished round, not one per correction.
- Present a carried decision as the person's, never as an agent's approval.

## What shows it worked

- The new request prints the cycle it opened or joined, a different one from the earlier review's.
- Units over unchanged work open already decided, marked on the desk as from an earlier review. `neuve review show` prints such a disposition as made by a person and carried from an earlier review.
- Units over changed work read "Needs your decision" again.

## Gotchas

- A person's earlier approval of unchanged work is not carried when the new review's agent requests changes on the unit, or when the new review places it in a higher review lane. The desk says so, and that a person decides it again.
- A regrouped unit carries a decision only when every one of its sections was last approved, or all its sections share one decision.
- Only the author withdraws a carried decision. Undo on the desk reopens the unit everywhere.
- A plan or ticket that changed during a cycle is scope for the next cycle, not this one.
- The vocabulary's lineage view is not built. Its page always loads empty.
- Nothing stores or shows that a review cycle has ended. That is [open for the owner](../../state-flows/neuve/records.md#open-for-the-owner).

## Flows behind it

- [Dispositions](../../state-flows/neuve/records.md#dispositions) for what carries.
- [The review cycle, as reads see it](../../state-flows/neuve/neuve-command.md#the-review-cycle-as-reads-see-it).
- [Starting a review from the Reviews list](../../state-flows/neuve/review-desk.md#starting-a-review-from-the-reviews-list) for when a new review is offered.
