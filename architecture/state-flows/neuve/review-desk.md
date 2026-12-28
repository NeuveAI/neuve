# Review desk and batch overview

The batch overview shows a person what a batch holds and what waits on them. The review desk is where they read one review unit and decide it. Both are pages of one web app that reads [Records](records.md) and records the person's decisions there. The [batch and unit record](../../decisions/0007-batches-units-lanes-and-cycles.md) says what a batch, a unit and a lane are, and the [vocabulary](../../../vocabulary.md) names the parts of each page.

**Parts it touches:** Web app throughout. Command, which serves the desk and shares one review request with it.

Reach every behaviour here by running `neuve review desk` in a repository that is set up, then opening the address it prints. The Reviews list is the first page. A batch opens its overview and a unit opens the desk.

Many behaviours of the desk's own controls are exercised only by Storybook stories, which CI plays in Chrome on every code change. Rows with no test of their own read "None today".

## Flow

```mermaid
flowchart TD
    A["neuve review desk"] -- "the address" --> B["Reviews list"]
    B -- "a batch" --> C["Batch overview"]
    B -- "Start a review" --> S["A review request"]
    S -- "the batch, when it is published" --> B
    C -- "a unit" --> D["Review desk"]
    D -- "approve, request changes, comment" --> E["The desk's server"]
    E -- "the person Git names, and the decision" --> R["Records"]
    R -- "a change mark over the live stream" --> B
    R -- "a change mark over the live stream" --> C
    R -- "a change mark over the live stream" --> D
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Open the desk | The repository and an installed desk | One local server per repository, on port 4141 or a free port | The address | A second call prints the open desk's address. A reinstall restarts the desk on the new version |
| Reviews list | Published reviews and people's dispositions, from Records | Reviews waiting on the person, and "Start a review" | A batch or a unit to open | A review that a later review's range replaced is left out. A range that has landed or gone is marked so |
| Batch overview | One batch | The lane bar, the batch digest, the person's decisions and the units that need them | A unit to open | A batch a newer one replaced redirects to the newer one. It records no disposition |
| Review desk | One unit, its diff from Git, its comments and dispositions | The unit rail, the contextual briefing, the diff with the unit's owned lines, the context margin, the decision dock | A command to the desk's server | Lines other units own are folded and read-only |
| Record | A command from the desk's own page | An event in Records under the person Git names | A change mark to every open page | A post from another site is refused. Records refuses what its rules forbid, and the dock shows the reason |

## Opening the desk

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| One desk per repository. A second call prints the open desk's address | "It is already open for this repository." | [`review-desk.test.ts`]: "an installed desk serves any set-up repository without Bun, one desk per repository" | `claimDesk` and `liveDesk` in [`review-desk-claim.ts`] |
| When port 4141 is in use and no port was named, the desk takes a free one and says so | "Port 4141 is in use. The desk uses port … instead." | [`review-desk.test.ts`], the same test | `runReviewDesk` in [`review-desk.ts`] |
| A desk whose files do not match what was installed is refused | The reason and its fix, exit 1 | [`review-desk.test.ts`]: "an installed desk serves any set-up repository without Bun, one desk per repository" | `readDesk` and `diagnoseDesk` in [`review-desk-config.ts`] |
| A review cycle's desk link opens its first human-required unit that waits, else its first unit that waits, else its first unit | `/cycles/<cycle>/desk` redirects to that unit. `/cycles/<cycle>` lists that one review | [`cycle-routes.test.ts`]: "opens the unit the cycle's desk entry chooses, keeping returnTo"; "is the home list scoped to the cycle, not a redirect to its first batch" | `cycleEntry` in [`reviews.server.ts`] |
| The desk's server takes commands only from its own page | A post from another site gets 403 | [`csrf.test.ts`]: "a cross-site post to a desk command is refused"; "a same-origin post passes the boundary" | `csrfMiddleware` in [`start.ts`] |
| A page reloads only for a change that can concern what it shows, and says when updates have stopped | The header reads "Live" or "Reconnecting" | [`live-events.test.ts`]: "the page reloads only for a change that can concern what it shows"; "a read that fails ends the streams too, so the page shows it is reconnecting" | `pageConcerned` in [`live-events.ts`] decides which page a change concerns; `eventStream` in [`live-events.server.ts`] ends the stream when reads fail |

## Find on the current page

Choose **Find**, press **Command+K** on Mac or press **Ctrl+K** elsewhere. In Ace's Review tab, Ace owns the shortcut.

On Reviews, Find searches the published batches on the current page by batch or review title. On an overview, it starts with every lane in the batch. On the desk, files in the open diff precede the batch's units. When Guided replaces the diff with a check, the units come first. Batches in the same review follow the units. Links to other pages such as Settings come last. Even if a batch is missing, Find offers a way back to Reviews.

[`findQueryAtom`](../../../apps/neuve-web/packages/ui/src/neuve/shared/find.tsx) holds the query while Find is open. An empty string lists everything on offer. Closing Find sets it to `null`. The page supplies the groups on each render.

Typing highlights the first match. If a new review arrives above the highlighted result, the highlight follows that result. If it disappears, Find highlights the first remaining match. With no matches, Enter in the field does nothing. If you tab to Close, new matches leave focus there.

Only plain Enter in the field opens a result. The desk's shortcut for sending a decision has no effect in Find. Escape returns focus to the previous control, even a line number in the diff. It leaves an unfinished request for changes intact. If the control has gone away, focus returns to the Find button.

With a source sheet open, Escape closes only Find and returns focus to the sheet. Choosing the unit already on screen does the same. Choosing a file closes the sheet and moves focus to the file header in the diff. If you were writing a line comment, choose the Draft pin on that line to resume writing.

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Searching: Open Find and focus the field
    Searching --> Searching: Edit the query, move the selection or receive fresh page data
    Searching --> NoMatches: Nothing matches
    NoMatches --> Searching: The query or page data changes and a match appears
    NoMatches --> Closed: Escape or Close returns focus
    Searching --> Closed: Dismiss Find or choose the current unit to return focus
    Searching --> Closed: Choose a file to reveal it in this diff
    Searching --> Closed: Follow a unit or page link
```

| Stage | Receives | Produces | Passes on | What changes the path |
| --- | --- | --- | --- | --- |
| Project | The batch's units and Git's file names | Each listed unit's title, lane and distinct owned paths | The overview and desk | A rename uses the path shown in the diff. Separate units can own lines in the same file |
| Match | The current page and the query | Each result once, with title matches first in each group | The arrow keys move the selection | A unit's title and any one of its paths can match the words together |
| Open | A click or Enter | A file in the open diff or a link | The diff or the router | Escape closes Find without leaving the page or acting on the review |

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| A path finds every unit that owns changes there, once per unit | A renamed file has the same path on the overview and desk, even with a different unit open | [The real Git rename case](../../../apps/neuve-web/apps/web/src/server/desk-diff-files.test.ts) and [the shared file across lanes](../../../apps/neuve-web/apps/web/src/server/lane-facts.test.ts) | `unitFiles` and `listedUnit` in [`projection.ts`] |
| The current page comes first, even after a live update | A path can find several units. A unit that disappears can no longer be selected | [The matching tests](../../../apps/neuve-web/packages/ui/test/shared/find-matches.test.ts) check order and duplicates. [The Find stories](../../../apps/neuve-web/packages/ui/src/neuve/shared/find.stories.tsx) change the page data with Find open | [The header](../../../apps/neuve-web/packages/ui/src/neuve/shared/app-header.tsx) adds global links after the page's groups. [`findMatches`](../../../apps/neuve-web/packages/ui/src/neuve/shared/find-matches.ts) derives results from those groups and the current query |
| A unit opens on the desk. A file opens in the current diff | The file scrolls into view at the same address. Escape returns focus without deciding anything | [The built desk in Chrome](../../../apps/neuve-web/apps/web/browser/open-pages.test.ts) opens the highlighted review after a new one arrives, checks the file's position and keeps an unfinished request for changes | [Find](../../../apps/neuve-web/packages/ui/src/neuve/shared/find.tsx) opens a [page link](../../../apps/neuve-web/packages/ui/src/neuve/shared/nav-link.tsx) or sends a file to `landOnAtom` in [`landing.ts`] |

## Starting a review from the Reviews list

```mermaid
stateDiagram-v2
    [*] --> Ready: the branch has work not yet reviewed
    [*] --> Refused: nothing to review, or no branch
    Ready --> Queued: Start a review, and a worker is running
    Ready --> NoWorker: Start a review, and no worker is running
    Queued --> Working: the worker takes the job
    NoWorker --> Working: a worker starts
    Queued --> Held: the worker lacks the sign-in
    Held --> Working: a worker that has it takes the job
    Working --> [*]: the batch is published and the list shows it
    Working --> Ready: the review failed, and is offered again
```

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| The range offered is the branch's work past its base: on the main branch, what is not yet on the remote | The preview names the branch and its base | [`start-review.test.ts`]: "a feature branch previews its head against its base's merge base"; "on main, the work not yet on origin/main is previewed (10.103)" | `baseOf` and `branchPreview` in [`start-review.server.ts`] |
| A detached head, or a branch with nothing ahead, is refused with the reason | "HEAD is detached. Check out a branch to review it." | [`start-review.test.ts`]: "a branch with nothing ahead, and main with nothing unpushed, are refused"; "a detached head, and main with no remote-tracking copy, are refused" | `branchPreview` in [`start-review.server.ts`] |
| The desk and the command freeze the same request for one range and settings, so neither repeats the other's review | One run for both | [`review-request.test.ts`]: "the web app and the CLI freeze the same run key for one range and settings" | `requestFromWeb` in [`review-request.server.ts`] |
| A failed review is offered again. New work is offered only once the branch has moved past the newest finished review | "Start a review", or "Try again" | [`next-start.test.ts`]: "a failed newest review is offered again, even when no review finished"; "new work is offered only once the branch moved past the newest finished review" | `nextStart` in [`next-start.ts`]; `reviewStart` in [`start-review.server.ts`] supplies the failure |
| A branch that moved after it was shown is refused | "… moved since it was shown. Check it again." | **None today** | `startReview` in [`start-review.server.ts`] |
| A running review says whether it is queued, has no worker, is held for a sign-in, or is working | "Queued. The worker picks it up next." and its siblings | [`held-line.test.ts`]: "a Claude route's held line quotes the worker's sentence, with its command as code"; "a direct route's held line keeps the credential wording". [`stage-states.test.ts`] covers the stage list. **None today** for the queued and no-worker lines, or for which of the four is chosen | `newestJob` in [`start-review.server.ts`]; `PhaseLine` in [`running-review.tsx`] |

## Batch overview

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| The lane bar counts the batch's units by lane, and what waits on the person | "Review units by review lane", with "waiting on you" | [`home.test.ts`]: "a batch counts its lanes and what waits, and its desk opens on the first human-required unit that waits" | `LaneBar` in [`lane-bar.tsx`]; [`projection.ts`] |
| Only units no person has a current decision on wait on the person | The count falls when they decide | [`overview-decisions.test.ts`]: "only units no person has a current decision on wait on the person" | `personDecision` in [`projection.ts`] |
| Each condition shows the units’ judgments across batches and how many still need a person. The [proof checks](review-pipeline.md#verify-and-decide) leave those decisions open | “Attached proof” separates the recorder’s claim, the contents inspected and any rejection. Unit IDs keep full and partial checks distinct even when titles match. “Unmatched proof” gives a reason per record. Reviews and the batch overview flag a partial or failed listing alongside the saved “What to check” text only for batches from that run | [Conditions across batches](../../../apps/neuve-web/apps/web/src/server/review-conditions.test.ts) | `reviewConditionsOf` in [`projection.ts`], `Conditions` in [`batch-hero.tsx`] and the [proof records](../../../apps/neuve-web/packages/ui/src/neuve/review-desk/proof-records.tsx) |
| A decision recorded at an older head does not decide the unit in a new cycle | The unit waits again | [`overview-decisions.test.ts`]: "a decision recorded at an older head does not decide the unit in the new cycle" | [`projection.ts`] |
| On the other lanes the overview shows the review that stands: the agent's, unless a person's overrides it | The unit's row | [`overview-decisions.test.ts`]: "the other lanes show the review that stands: the agent's, unless a person's overrides it" | `personDecision` in [`projection.ts`] |
| A batch still to publish is counted as pending, never as waiting on a person | "… not reviewed" or "Reviewing … more" | [`desk-new-shape.test.ts`]: "a batch still to publish is counted as pending, never as waiting on a person, until it arrives" | `PendingMeta` in [`batch-hero.tsx`] |
| Records decides what waits. An agent's disposition closes human-suggested work and never human-required work | The Reviews list | [`reviews-standing.test.ts`]: "Records' closure decides what waits: an agent's disposition closes human-suggested work, never human-required" | [`reviews.server.ts`] |
| A review whose work is merged, squash-merged or rewritten while a unit of it waits asks for nothing more: no unit of it waits, and its row shows no marks. So only the newest review of a rebased branch counts. A branch closed unmerged but still pushed keeps its units waiting | The Reviews list | [`reviews-standing.test.ts`]: "a unit waits only while its review's work is live: merged, squash-merged, rebased or missing work waits no more" | `asks` in [`reviews.server.ts`]; `rangeEnds` in [`range-done.server.ts`] |
| All, "Waiting on you" and what waits above them read one set of reviews: every review run since the last clear, past the newest 200 too | The tab counts and the headline agree | [`reviews-standing.test.ts`]: "past the newest 200 reviews, All, Waiting on you and what waits read every review after the clear, and a review's own address counts what of it waits" | `reviewsRead` in [`reviews.server.ts`] |

## Review desk

```mermaid
stateDiagram-v2
    [*] --> Rest
    Rest --> Composing: Request changes, or Comment
    Composing --> Rest: cancel
    Rest --> Approved: Approve
    Rest --> ChangesRequested: at the guided stop, the suggested request sent as yours
    Rest --> Agreed: Agree, on human-suggested work the agent approved
    Composing --> ChangesRequested: sent with words or an attached marker
    Composing --> Commented: Comment sent
    Approved --> Rest: Undo
    Agreed --> Rest: Undo
    ChangesRequested --> Rest: Undo
    Commented --> [*]: a comment cannot be withdrawn
```

| Behaviour | Shows it working | Shows it broken | Rests on |
| --- | --- | --- | --- |
| The decision dock offers each lane its own actions: approve or request changes on human-required work; approve, shown as agree when the agent approved, or request changes on human-suggested work; comment or request changes on agentic work; and only the check's result on static-automation work | The dock's buttons | **None today** | `DecisionDock` and `DockLaneDecision` in [`decision-dock.tsx`] |
| A request for changes is sent only with words or an attached marker | The send does nothing while both are empty | [`request-sendable.test.ts`]: "a blank request with the live desk's empty marker is not sendable and is not sent"; "an attached comment marker on a human-required unit still sends without text" | `requestSendableAtom` in [`atoms.ts`]; `recordDisposition` in [`human-commands.ts`] |
| After a reload the dock shows the person's current decision, with Undo | "You approved this unit" or "You requested changes" | [`recorded-decision.test.ts`]: "the reader's current disposition reopens the dock decided, with its receipt for Undo" | `recordedDecision` in [`recorded-decision.ts`] |
| Undo withdraws the person's own decision and the unit waits again everywhere | The unit returns to "Needs your decision" | [`desk-new-shape.test.ts`]: "a carried decision is the person's on the unit page, and its Undo reopens the unit everywhere" | `withdrawDecision` in [`review-commands.ts`] |
| The diff draws the lines the unit owns. Other units' lines fold into one row per stretch and are read-only | A folded row opens in place; another unit's lines name their unit | [`diff-model.test.ts`]: "other units' runs fold into one gap row per stretch"; "the whole file draws every line with other units' runs read-only" | `rangedView` in [`diff-model.ts`] |
| A comment is recorded on its lines, and refused on lines the unit does not own | The comment shows on its lines | [`desk-line-comments.test.ts`]: "a line comment on a new-shape unit is recorded on its lines"; "an old-shape unit's line comments are recorded inside its lines and refused outside them" | `sendLineComment` in [`review-commands.ts`]; `anchorWithinOwned` in [`comment-anchor.ts`] |
| A checkpoint shows one marker for each line range Records anchors it to, or one marker with no line when it is anchored to the unit as a whole | A pin beside the lines | [`checkpoints.test.ts`]: "Records' lines are the diff's, one marker per line"; "a checkpoint anchored to the unit as a whole has one marker and no line" | `checkpointsOf` in [`projection.ts`] |
| A partial or failed listing leaves proof unknown only for checkpoints with no listed records | The margin, Guided and the checkpoint count distinguish unknown proof from unmet checkpoints | [Proof on the unit](../../../apps/neuve-web/apps/web/src/server/row-proof.test.ts) | `checkpointProof` in [`projection.ts`] |
| The margin opens in layers: a peek, a card, then the source | The card reads "Before you decide" | **None today** | [`context-margin.tsx`] |
| Every card in the unit rail shows the disposition that stands on its unit | The rail's chips and the human-gate meter agree | [`carried-decisions.test.ts`]: "every rail card carries the disposition the meter counts, whichever unit is open" | `UnitRail` in [`unit-rail.tsx`] |
| The rail switches between units and files, and collapses | "Units" and "Files" | **None today** | `UnitRail` in [`unit-rail.tsx`] |
| The review delivery stops a unit offers are the ones it has content for. A stop not offered cannot be picked | Disabled choices on the dial | [`delivery-stops.test.ts`]: "a unit with only Facts offers Facts alone"; [`delivery-dial.test.ts`]: "stops not offered are disabled radios; offered ones are not" | `deliveryStopsOf` in [`projection.ts`] |
| On human-required work at the guided stop, the dock offers the suggested review and the person sends it as their own | "… suggested by the harness, sent by you" | **None today** for sending it. [`section-verdicts.test.ts`]: "a section the desk marks undecided gets no suggestion, even when one is written for it" covers what is suggested | `DockSuggestedRest` in [`decision-dock.tsx`] |
| A comment set aside is kept as a draft until the page is left | A "Draft" pin | [The Chrome test](../../../apps/neuve-web/apps/web/browser/open-pages.test.ts) chooses a file in Find, types a letter and reopens the draft with its original text | `parkedDraftsAtom` in [`atoms.ts`] |
| End and Home reach the exact end and top of the desk, and a landing on a line far away jumps to it. The desk stays there while lines are drawn and change the page's height. It lets go at the next key, press, wheel or touch, and when the page scrolls with no change in its content, as the browser's find and keyboard focus do | The last line, the first line or the chosen line stays in view | [The Chrome test](../../../apps/neuve-web/apps/web/browser/open-pages.test.ts): "End and Home reach the exact end and top of a change with long wrapped files"; "a briefing's phrase lands on its far line, and Shift+End there keeps the selection" | `holdEdges` in [`review-desk-screen.tsx`]; `scrollToLine` in [`diff-surface.tsx`]; `scrollToElement` in [`Virtualizer.ts`] |
| A file marked viewed folds, and the mark is kept in the browser only | "Viewed" | **None today** for the fold and for where the mark is kept. [`landing.test.ts`]: "marks and unmarks" covers switching the mark on and off | `viewedFilesAtom` and `nextViewedFiles` in [`landing.ts`] |
| The feedback controls show only when the person turns feedback on in Settings. The server takes feedback either way. The browser cannot send the harness's own grade | The feedback controls | **None today** for the setting. [`feedback-grade.test.ts`]: "the browser cannot send the harness's grade: the command's schema refuses it" | `feedbackSettingAtom` in [`feedback/atoms.ts`]; `sendFeedback` in [`feedback.ts`] |

**Trap.** The desk's server does more than relay. It chooses the base a review starts from, which reviews a later one replaced, and whether a range has landed. A change to those rules changes what "waiting on you" lists with no change to Records.

## Open for the owner

| Point | One source says | The code does |
| --- | --- | --- |
| Whether a person can approve agentic or static-automation work | The vocabulary's entry for the decision dock: a person can't approve agentic work | Only the dock hides the button. `sendDecision` in [`review-commands.ts`] and `checkWorkflowRules` in [`rules.ts`] accept the approval |
| A comment with an approval | The same entry: a comment on an approval is optional | The dock offers none, and the desk's server drops any text sent with an approval (`recordDecision` in [`desk.server.ts`]). Records takes a note on an approval and refuses only comment records on one (`recordDisposition` in [`human-commands.ts`]) |
| The stage names a running review shows | The [pipeline record](../../decisions/0005-harness-pipeline.md): Precompute, Frame, Map, Plan, Assess, Lane review, Verify, Decide, Publish | `REVIEW_STAGES` in [`review-start.ts`] has Find and Link, and no Plan, Assess, Lane review or Decide |
| Where "Start a review" is | The vocabulary's entry for the batch overview: it starts a review | The button is on the Reviews list: [`index.tsx`] |
| What the lane bar shows | The vocabulary: counts, not dispositions | It also shows how many units wait on the person, which comes from dispositions: `LaneBar` in [`lane-bar.tsx`] |
| Where review delivery is set | The vocabulary: per workspace, refined by repository language | One browser's storage: [`delivery.ts`] |
| One rule for owned lines | The repository guidance names the review rules package as the one authority for what a unit owns | `ownsSelection` in [`diff-model.ts`] checks a selection with its own rule. Records checks again with the shared one |

**Not found in the code**, though the vocabulary or a record names it: the batch's goal on the overview, a state for a review cycle that has ended, comment threads between a person and an agent on the live desk, and anything on the lineage page, which always loads empty.

[`review-desk.ts`]: ../../../apps/neuve-cli/src/review-desk.ts
[`review-desk-claim.ts`]: ../../../apps/neuve-cli/src/review-desk-claim.ts
[`review-desk-config.ts`]: ../../../apps/neuve-cli/src/review-desk-config.ts
[`review-desk.test.ts`]: ../../../apps/neuve-cli/tests/review-desk.test.ts
[`start.ts`]: ../../../apps/neuve-web/apps/web/src/start.ts
[`index.tsx`]: ../../../apps/neuve-web/apps/web/src/routes/index.tsx
[`projection.ts`]: ../../../apps/neuve-web/apps/web/src/server/projection.ts
[`live-events.server.ts`]: ../../../apps/neuve-web/apps/web/src/server/live-events.server.ts
[`start-review.server.ts`]: ../../../apps/neuve-web/apps/web/src/server/start-review.server.ts
[`review-request.server.ts`]: ../../../apps/neuve-web/apps/web/src/server/review-request.server.ts
[`reviews.server.ts`]: ../../../apps/neuve-web/apps/web/src/server/reviews.server.ts
[`range-done.server.ts`]: ../../../apps/neuve-web/apps/web/src/server/range-done.server.ts
[`review-commands.ts`]: ../../../apps/neuve-web/apps/web/src/server/review-commands.ts
[`feedback.ts`]: ../../../apps/neuve-web/apps/web/src/server/feedback.ts
[`recorded-decision.ts`]: ../../../apps/neuve-web/apps/web/src/components/recorded-decision.ts
[`decision-dock.tsx`]: ../../../apps/neuve-web/packages/ui/src/neuve/review-desk/decision-dock.tsx
[`atoms.ts`]: ../../../apps/neuve-web/packages/ui/src/neuve/review-desk/atoms.ts
[`review-desk-screen.tsx`]: ../../../apps/neuve-web/packages/ui/src/neuve/review-desk/review-desk-screen.tsx
[`diff-surface.tsx`]: ../../../apps/neuve-web/packages/ui/src/neuve/review-desk/diff-surface.tsx
[`Virtualizer.ts`]: ../../../packages/diffs/src/components/Virtualizer.ts
[`diff-model.ts`]: ../../../apps/neuve-web/packages/ui/src/neuve/review-desk/diff-model.ts
[`context-margin.tsx`]: ../../../apps/neuve-web/packages/ui/src/neuve/review-desk/context-margin.tsx
[`unit-rail.tsx`]: ../../../apps/neuve-web/packages/ui/src/neuve/review-desk/unit-rail.tsx
[`landing.ts`]: ../../../apps/neuve-web/packages/ui/src/neuve/review-desk/landing.ts
[`lane-bar.tsx`]: ../../../apps/neuve-web/packages/ui/src/neuve/batch-overview/lane-bar.tsx
[`batch-hero.tsx`]: ../../../apps/neuve-web/packages/ui/src/neuve/batch-overview/batch-hero.tsx
[`review-start.ts`]: ../../../apps/neuve-web/packages/ui/src/neuve/states/review-start.ts
[`running-review.tsx`]: ../../../apps/neuve-web/packages/ui/src/neuve/states/running-review.tsx
[`delivery.ts`]: ../../../apps/neuve-web/packages/ui/src/neuve/shared/delivery.ts
[`comment-anchor.ts`]: ../../../packages/review-rules/src/comment-anchor.ts
[`human-commands.ts`]: ../../../packages/records-core/src/human-commands.ts
[`rules.ts`]: ../../../packages/records-core/src/rules.ts
[`cycle-routes.test.ts`]: ../../../apps/neuve-web/apps/web/src/components/cycle-routes.test.ts
[`next-start.test.ts`]: ../../../apps/neuve-web/apps/web/src/components/next-start.test.ts
[`recorded-decision.test.ts`]: ../../../apps/neuve-web/apps/web/src/components/recorded-decision.test.ts
[`csrf.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/csrf.test.ts
[`live-events.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/live-events.test.ts
[`start-review.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/start-review.test.ts
[`review-request.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/review-request.test.ts
[`home.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/home.test.ts
[`overview-decisions.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/overview-decisions.test.ts
[`desk-new-shape.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/desk-new-shape.test.ts
[`reviews-standing.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/reviews-standing.test.ts
[`desk-line-comments.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/desk-line-comments.test.ts
[`checkpoints.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/checkpoints.test.ts
[`carried-decisions.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/carried-decisions.test.ts
[`delivery-stops.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/delivery-stops.test.ts
[`section-verdicts.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/section-verdicts.test.ts
[`feedback-grade.test.ts`]: ../../../apps/neuve-web/apps/web/src/server/feedback-grade.test.ts
[`stage-states.test.ts`]: ../../../apps/neuve-web/packages/ui/test/states/stage-states.test.ts
[`request-sendable.test.ts`]: ../../../apps/neuve-web/packages/ui/test/review-desk/request-sendable.test.ts
[`diff-model.test.ts`]: ../../../apps/neuve-web/packages/ui/test/review-desk/diff-model.test.ts
[`delivery-dial.test.ts`]: ../../../apps/neuve-web/packages/ui/test/shared/delivery-dial.test.ts
[`landing.test.ts`]: ../../../apps/neuve-web/packages/ui/test/review-desk/landing.test.ts
[`live-events.ts`]: ../../../apps/neuve-web/apps/web/src/server/live-events.ts
[`next-start.ts`]: ../../../apps/neuve-web/apps/web/src/components/next-start.ts
[`desk.server.ts`]: ../../../apps/neuve-web/apps/web/src/server/desk.server.ts
[`feedback/atoms.ts`]: ../../../apps/neuve-web/packages/ui/src/neuve/review-desk/feedback/atoms.ts
[`held-line.test.ts`]: ../../../apps/neuve-web/packages/ui/test/states/held-line.test.ts
