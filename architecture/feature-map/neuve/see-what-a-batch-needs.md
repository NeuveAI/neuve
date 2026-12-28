# See what a batch needs

A person opens the batch overview and sees what one batch holds and what waits on them: the batch digest, the lane bar, and the review units that need their decision. An agent reads the same from the review's printed result and sends the person the link.

**Parts it touches:** Web app, Command. The command opens the desk and prints the same result for an agent. Graph has no part in it.

## Sub-features

- **The Reviews list.** Switch between All and Waiting on you without fetching the page again. Both lists use the same response. *(Web app)*
- **Find.** Search the open page first, then offer destinations across the app. A unit title or owned file finds a unit even in a collapsed lane. Opening a file shows its diff. Opening a unit shows the desk. Neither action decides it. *(Web app)*
- **The branch header.** In the batch overview, review desk and lineage, the branch name takes the available width. Shorten it with an ellipsis only when needed. Preserve the header height and the size of the commit, status and controls, including while loading. Keep the full name available to screen readers and show it on hover. *(Web app)*
- **The batch digest.** What the batch changes and why it is one batch. *(Web app)*
- **The review’s conditions.** Check each condition across batches, including which units met it and how many still need your decision. Open **Attached proof** to see what the review inspected. **Unmatched proof** explains which records named a condition outside this branch’s scope or had no ID and different wording. When a run cannot list proof, Reviews and the batch overview flag the failure beside the saved **What to check** text for that run’s batches. If only some batches are affected, the overview says how many. *(Web app)*
- **The lane bar.** The batch's units counted by review lane, and how many wait on the person. *(Web app)*
- **What waits.** A human-required unit waits on the person while no person has a current decision on it and its work is neither merged nor rewritten. *(Web app)*
- **Live state.** A review still running says whether it is queued, has no worker, is held for a sign-in, or is working. A batch not yet published is counted as pending. *(Web app)*

## How a person reaches it

- Run `neuve review desk` and open the address it prints. The Reviews list is the first page, and a batch opens its overview.
- On the overview, choose **Find** or press **Command+K** or **Ctrl+K**. Type part of a title or path. Select a result to [open that unit on the desk](decide-a-review-unit.md#how-a-person-reaches-it).
- Follow the cycle's link that a review request printed. It opens that review's page: its batches, its lane counts, and, while a unit waits, "Open next", which goes to the first human-required unit that waits, else the first unit that waits.

## How an agent reaches it

- Run `neuve review show <base>..<head>` and read each unit's lane and closure.
- Tell the person which units wait on them, by title and lane, and where to decide them, as the [shipped skill's desk reference](../../../apps/neuve-cli/skills/neuve/references/desk.md) tells it. An agent does not drive the desk.

## What shows it worked

- The lane bar's counts match the units listed, and its "waiting on you" count falls when the person decides a unit.
- A unit an agent's disposition closed does not wait. A human-required unit waits until a person decides it, or until its work is merged or rewritten; then its review asks for nothing more.
- The Reviews list's tabs and its count of what waits read the same reviews.
- If two units own different lines in the same file, its path finds both. Each unit appears once. Units with the same title in one lane also show their place in it.
- The header reads "Live" while the page follows changes, and "Reconnecting" when updates have stopped.

## Gotchas

- The overview records no disposition. Decisions are made on the review desk.
- A decision recorded at an older head does not by itself decide a unit in a new cycle. It decides the new unit only when it carries, as [Review again after changes](review-again-after-changes.md) says.
- A batch a newer one replaced redirects to the newer one, and a review a later review's range replaced leaves the list.
- A squash merge leaves the reviewed head off the main branch while its branch may stay pushed. Only the main branch's own commits say it was merged, not whether the branch still exists.
- A pending batch is never counted as waiting on a person.
- "Start a review" is on the Reviews list, not on the overview, and the batch's goal is not shown. Both are [open for the owner](../../state-flows/neuve/review-desk.md#open-for-the-owner).

## Flows behind it

- [Opening the desk](../../state-flows/neuve/review-desk.md#opening-the-desk) and [Batch overview](../../state-flows/neuve/review-desk.md#batch-overview).
- [Find on the current page](../../state-flows/neuve/review-desk.md#find-on-the-current-page) for the order of results and what each opens.
- [Dispositions](../../state-flows/neuve/records.md#dispositions) for what makes a unit wait.
