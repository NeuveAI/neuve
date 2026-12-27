# Review interactions

The [batch overview](../../architecture/feature-map/neuve/see-what-a-batch-needs.md) shows what needs attention. The [review desk](../../architecture/feature-map/neuve/decide-a-review-unit.md) records a decision on one unit. The [design system](design-system.md) defines shared controls, tokens, accessibility and reduced motion. The [desk state flows](../../architecture/state-flows/neuve/review-desk.md) describe what the running app supports.

## Navigation

The [shared header](../../apps/neuve-web/packages/ui/src/neuve/shared/app-header.tsx) opens Reviews from the Neuve mark and logotype. Then come the branch, commit chip, batch menu for multiple batches, any newer review, live status, Find (⌘K or Ctrl+K), Settings and theme. “Live” follows the event stream. “Reconnecting” uses an amber pulsing dot, still under reduced motion. Announce arriving batches once, politely.

At 600px and below, the controls stay above the breadcrumb. Shorten the branch, hide Find’s visible label and shortcut, and give the batch menu its own line. Keep accessible names. Below 360px hide the logotype. In Ace’s Review tab the compact row leaves global navigation and shortcuts to Ace.

- **Agents in Storybook.** The [live desk lacks this control](../../architecture/feature-map/neuve/see-agents-work.md#gotchas). The design places it before Find with up to three [agent avatars](design-system.md#review-identity) side by side, “+N” for the rest and “N agents · M live”. At phone width keep the count and hide avatars. The popover groups Implementers and Reviewers, with paths, unit count, status dot and text. Count each role’s own units. Connect selects a configured agent for that role. The browser accepts no command. Disconnect warns that working context is lost and thread history stays.
- **Empty state.** The [Reviews list](../../architecture/state-flows/neuve/review-desk.md#starting-a-review-from-the-reviews-list) offers “Start a review” when the branch has unreviewed work.
- **Page transitions.** Between overview and desk keep the header still. [The old content leaves](../../apps/neuve-web/packages/ui/src/neuve/shared/view-transitions.ts) over 110ms, then a 30ms pause separates it from incoming regions staggered 45ms apart. The two screens never overlap. Reduced motion or unavailable view transitions give an instant swap.
- **Find.** [Search the current page first](../../architecture/state-flows/neuve/review-desk.md#find-on-the-current-page). A title or owned path can find units even in collapsed lanes. An open unit’s file lands in its diff. A unit opens on the desk. Neither changes a decision.
- **Errors.** A plain message leads. Technical text stays in a collapsed mono “Details” disclosure with a copy button. A short commit in `/changes/<commit>` resolves or shows not found without exposing a validation pattern.

## Batch overview

A single [decision panel](../../apps/neuve-web/packages/ui/src/neuve/batch-overview/decision-panel.tsx) below the title gives the human gate. Derive counts from the same unit list as the rail, agent scopes and lineage. One square per human-required unit, in batch order, opens its unit. Its name says title and state and its tooltip gives the title. A waiting square shows an outlined diamond on the requirement tint. A person’s verdict replaces it with a check or cross. Only a live update pops the verdict from 0.96 to 1 on `SPRING.snappy`. Reduced motion fades for 150ms.

| State | Headline | Link into the desk |
| --- | --- | --- |
| All waiting | “4 need your decision” | Dark “Start review” |
| Partly decided | “2 of 4 still need you” | Dark “Continue review” |
| All decided | Verdict icons and “2 changes requested · 2 approved”, “All 4 approved” or “All 4 changes requested” | Light “Open review desk” |
| No human-required work | “Nothing here needs your decision” | Light “Open review desk” |

When nothing waits on a person and an agent’s request for changes still stands without a human decision, the panel instead names the affected units and links to the first one. Count agents only when their identities are known. Pluralize all counts. Pending batches stay outside the waiting count.

While work waits, the briefing is open. Below it a thin solid lane bar shows proportions, a 6px stub for an empty lane and a legend with glyphs, names and ink counts. Hovering a lane or its legend dims the others. The design anchors any hover description to its own bar segment. The [live bar](../../apps/neuve-web/packages/ui/src/neuve/batch-overview/lane-bar.tsx) keeps labels and counts visible in the legend. When nothing waits, the briefing folds into “Briefing” and lane counts move to the panel foot. Counts represent units. The overview records no verdict.

**Units.** The [unit list](../../apps/neuve-web/packages/ui/src/neuve/batch-overview/unit-list.tsx) opens “Needs your decision”, opens “Decided” only when nothing waits, then folds Human-suggested, Agentic review and Static automation. Groups show lane glyph and count. A whole row opens its unit. Show the unit title, owning agent where present, standing 16px review mark, unmet checkpoint count and arrow as applicable. A person’s override takes precedence. [Checkpoint counts](context-markers.md#checkpoints) read “N unmet” only for nonzero counts. The unit holds the details. Fixed table columns ellipsize long cells with a full tooltip. At phone width titles wrap, counts sit below, the batch title is 30px, and the two outcome counts stack without a separator. Loading skeletons align with the loaded page.

**Evidence.** The [overview board](design-export/Overview.dc.html) keeps the entire row focused on opening the unit. The briefing groups ticket items by status, names their units and marks missing proof in amber. Batch gaps go in Limitations. Existing proof remains available from the unit’s [checkpoint markers](context-markers.md#checkpoints).

## Unit rail

The [rail](../../apps/neuve-web/packages/ui/src/neuve/review-desk/unit-rail.tsx) leads with a prominent Back link showing a left arrow, “Batch overview” and the batch title above the Units and Files tabs. Units groups lanes under “Needs your decision”, with the human-gate meter, and “Decided by agents and tools”. Each row shows the available owning agent or standing review. Human-suggested work uses the 16px avatar and verdict icon. Files tracks the file under the sticky header by tone and `aria-current`, with viewed marks, +/− counts and click-to-land.

- The collapse button or `[` switches the 272px rail to a 60px column of 36px buttons. Show expand, back, divider, units awaiting a decision as lane glyphs, divider and groups as glyphs with count badges. Use a tone shift for selection and tooltips for names. Remember collapse per viewer.
- Select a unit immediately and replace its lane glyph with a spinner. After 150ms without arrival, dim the previous unit to 45%. Scroll the incoming unit to its top. A file or [citation landing](context-markers.md#briefing-links) opens the target instead.

## Diff

The toolbar scrolls with the desk. It offers Stacked, Split, Wrap, resolved comments and “Show comments” or “Dismiss all”. “N/M viewed” is its only progress detail. Wrap starts on. Measured rows grow with their code and keep the margin aligned. With Wrap off, files scroll sideways independently with pinned numbers and signs. Every row extends to the widest line so tints end together.

- **Split.** Pair removals and additions, anchor margin items on the new side and fill missing cells with `--nv-expand`. Below a 980px column, Split remains reachable with Tab and arrow keys but `aria-disabled` rejects selection. Hover and focus explain “Split needs a column of 980px”. Dim the label and icon only. If Split was selected, the mounted status region reads “Split shows as stacked below 980px” in muted ink. Otherwise it stays empty.
- **Sticky file header.** [Native sticky positioning](../../apps/neuve-web/packages/ui/src/neuve/review-desk/diff-file.tsx) holds the file header until its file leaves. A `scroll-state(stuck: top)` query with an IntersectionObserver fallback adds a soft shadow, position such as “1 / 3” and compact Stacked, Split and Wrap controls. Keep the header height constant and the margin unclipped. Copy path appears on real hover or focus within.
- **Narrow headers.** Use measured space. First shorten the muted directory from the left until hidden. Then remove stuck controls, shorten “Owned ranges / Whole file” to “Owned / Whole”, hide the Viewed label, then hide +/− counts. Only then truncate the 500-weight basename and offer the full path in a tooltip. The fold chevron, Viewed box, complete accessible names and keyboard access to Copy path remain.
- **Viewed.** A chevron folds the file. Viewed marks it and folds it. [Progress](../../apps/neuve-web/packages/ui/src/neuve/review-desk/landing.ts) is local to the reader’s browser, unit, revision and file. Virtualized rows waiting for paint retain line numbers and `--nv-skel` bars.
- **Owned ranges.** Show ranges in line order with old and new gutters. A gap such as “12 unchanged lines · L9–20” uses `--nv-muted` throughout and opens in chunks. A partial expansion keeps focus on the row. Full expansion makes the first revealed gutter cell the single tab stop and focuses it, falling back to the line above. Only keyboard expansion shows the ring.
- **Other work.** Fold sibling-owned lines into one grey row with a lock, lane glyph, unit name, Show/Hide and “Open unit →”. Expanded lines stay read-only, including in Whole file. A [read-only neighbor](../../apps/neuve-web/packages/ui/src/neuve/review-desk/read-only-neighbor.tsx) is a whole hunk in another lane with its own muted context pins. Comments there belong to that unit. The open unit’s decision covers only its own ranges.

## Review delivery

The [delivery contract](../../apps/neuve-web/packages/ui/src/neuve/shared/delivery.ts) controls how much explanation accompanies the same facts. At every stop, amber Gap rows sit directly under the title without another heading. Incomplete readings belong in the briefing. Delivery messages appear on failure. [Briefing links](context-markers.md#briefing-links) connect each claim, phrase and cited addition to its source. The reader chooses the stop. Neuve never infers proficiency or preferences.

| Stop | Content |
| --- | --- |
| Facts | One cited sentence, then diff and margin. |
| Briefed | Cited claims, one per line, explaining what changed, why it matters and what remains uncertain, then diff and margin. |
| Explained | Fold the Briefed claims into one line of their links beside [Before and After](../../apps/neuve-web/packages/ui/src/neuve/review-desk/delivery/explained-prose.tsx) prose. Use 2fr and 3fr columns from a 40rem briefing width, stacked below it. A graph flow, when supplied, links boxes to symbols. Terms explain constructs in owned lines. |
| Guided | Reuse the Briefed claims word for word and keep any flow. The [scope check](#guided-scope) replaces diff, terms and margin. Code opens only on request, as a short Source excerpt or a flow box’s lines in the source sheet. A suggested review requires supporting rows. |

Length targets guide generation evaluation only. The targets are up to 30 words for Facts, 70 for Briefed, six flow boxes and three terms. The [terms card](../../apps/neuve-web/packages/ui/src/neuve/review-desk/delivery/terms-card.tsx) shows at most three constructs with line chips under `<languageName> in this unit` when the provider supplies a display name, otherwise “Terms in this unit”. Joined changes share terms in first-use order.

**Availability.** The dial appears with a delivery payload. The [desk projection](../../apps/neuve-web/apps/web/src/server/projection.ts) offers only stops with content. Unavailable radios stay in place and the keyboard skips them. If a preference is unavailable, show the deepest available stop below it, down to Facts, without changing the saved preference. [Missing Guided rows](../../apps/neuve-web/packages/ui/src/neuve/review-desk/delivery/delivery-layers.tsx) are a contract error. If a payload still offers Guided without rows, the desk reports the error and retains the diff.

### Guided scope

The [harness](../../packages/harness/src/disposition.ts) uses the strongest applicable basis in this order. The review records its basis. Keep ticket titles prominent and identifiers secondary.

| Basis in `check.basis` | Heading and title | Marks and statuses | Evidence |
| --- | --- | --- | --- |
| `done-when` | Done when · ticket title | Filled · Done, Not done, No evidence | Ticket, documents, tests, source |
| `scope` | Scope · ticket title when there is no list | Rings · Covered, Not covered, No evidence | Ticket, documents, source |
| `gathered` | Gathered scope · one line of intent without an identifier when no ticket scope is usable | Rings · Covered, Not covered, No evidence | Source and history, then graph and earlier reviews |

Gather scope from changed symbols and behaviour. The diff alone can describe the change but cannot confirm intent. Follow commit messages, touched lines and files, earlier reviews and recorded decisions, callers and dependents, then linked documents while they add intent. Stop when an independent source states intent and each retained item cites a fact. Drop unsupported items. Diff-only items stay No evidence. Return the intent, basis and items with Source, History, Graph or Doc pins. `check.ticket` carries `title` and an optional `id`.

Each row describes what the change does and cites its evidence. Put effects outside the ticket under “Blast radius” without status. The [card](../../apps/neuve-web/packages/ui/src/neuve/review-desk/delivery/criteria-card.tsx) computes “n of m not done” or “n of m not covered” from the rows, including No evidence and excluding Blast radius. When every item is met, use “everything is done” or “everything is covered”.

**Checkpoints.** Show Missing, Out of date and Conflicting under the affected item with the requirement, reason and code location. At the card’s foot, one native disclosure counts all remaining checkpoints, including Thin, for example “3 other checkpoints · 1 thin · 2 proven”. Expand to group them by scope item with unassigned checkpoints last. Hide an empty footer. Guided omits the duplicate whole-unit checkpoint list from the briefing. The suggested review line includes the unit’s unmet count when nonzero, including unassigned checkpoints. Proof state and verdict remain distinct.

**Unlinked.** For gathered scope only, the harness signals `check.unlinked` explicitly. When no ticket, document, recorded decision or earlier review connects to the change, the subtitle reads “No ticket or doc is linked to this change, so this briefing and any suggested review come from the code and its history alone.” History or Graph may still support Covered. The marks never determine this subtitle. Inside the agent’s recorded review replace “any suggested review” with “the agent’s review”. That link lands on the review line with the citation tint and focuses the mark to show provenance.

### Settings

The [Review delivery section](../../apps/neuve-web/packages/ui/src/neuve/settings/review-delivery-section.tsx) gives one line of help and a large workspace dial with names and descriptions. It becomes a two-by-two grid on phones. “Refine by language” counts overrides. Each row previews the language and has a labels-only mini dial. An outline thumb and “Follows default” indicate inheritance. A changed row offers Reset. “Add a language” is disabled in the sample. The sticky preview stacks on narrow screens. At Guided its code gives way to the check and plain suggestion card with the shared mark.

The default is Briefed. A language override wins where present. Moving the desk dial updates that override or the default it follows. The setting persists across units and batches in this browser alone, outside review history. [Workspace persistence remains open](../../architecture/state-flows/neuve/review-desk.md#open-for-the-owner). Languages are provider observations. File types are hints only. Sample languages must be labelled. No extension list, framework rule or majority-of-lines guess determines language. The [delivery rules](design-export/DeliveryRules.dc.html) leave language choice for multilingual units open.

## Decision dock

The [dock](../../apps/neuve-web/packages/ui/src/neuve/review-desk/decision-dock.tsx) stays at the foot of the desk with 24px clear above it after the last line. Its resting label describes scope, such as “Covers 1 hunk”. The lane determines the actions at every stop.

**Joined sections.** Follow the [unit and section rules](../../architecture/decisions/0007-batches-units-lanes-and-cycles.md). Each decided section keeps its own verdict, suggestion and context. Each undecided section reads “No agent decision in this run” and has no suggestion. Leave the overall agent verdict empty while any section is undecided. A unit no agent could judge goes to human-required without a suggested review.

| Lane | Actions and standing review |
| --- | --- |
| Human-required | Request changes or Approve (⌘↵). At Guided a prepared review follows the check with verdict, computed conclusion and message. Only a person’s decision closes the unit. |
| Human-suggested | Request changes or Approve. Approve reads “Agree” when the agent approved. A person’s decision overrides the agent. One card leads with the recorded agent review, reason and evidence. At Guided a quiet “Why · n of m not done” disclosure holds the check. |
| Agentic review | Comment or Request changes. The agent owns approval. At Guided, show reasons without a suggested review. |
| Static automation | Green pass or red failure only. At Guided, show reasons without a suggested review. There is no implementer to receive a comment. |
| Unassigned | Request changes or Comment. |

Absent outcomes read “No agent decision in this run” or “No check result in this run”. A comment alone records context for the next cycle. A change request needs words or an attached marker. With neither, sending is disabled. A person can attach or remove context before “Send to implementer”.

**Guided suggestions on human-required work.** For a suggested change request offer Approve, Edit request and **Request changes ⌘↵**. For a suggested approval offer Request changes and **Approve ⌘↵**. The primary action sends the suggestion as the person. The suggestion alone records nothing. Edit request tags the composer “from the suggested review”. Keep the origin distinct from the actor. The confirmation can say “Approved · suggested by the harness, sent by you” or “Approved · against the suggested review”, with equivalent wording for changes requested.

**After deciding.** Confirm “You approved this unit” or “You requested changes”. Agree records and displays the person’s approval in the dock and history. Undo withdraws that person’s decision and restores the previous suggestion or agent review where applicable. A recorded comment cannot be withdrawn. “Next unit →” follows undecided human-required work in rail order, wrapping once. Only when none remains show “Back to batch”. At 600px and below put confirmation above the controls.

## Delivery dial

The [dial](../../apps/neuve-web/packages/ui/src/neuve/shared/delivery-dial.tsx) uses a native radio group. Arrows move between available stops, focus shows a full ring and the group announces the stop and position, for example “Review delivery, Briefed, 2 of 4”. Hover darkens the label without moving the thumb. Compact and mini stops match the widest label with 12px side padding. Below `sm` padding drops to 8px to fit a 311px column, and compact and popover stops lose their ticks. Coarse pointers get 44px targets.

**Title.** A single [trigger](../../apps/neuve-web/packages/ui/src/neuve/review-desk/delivery/delivery-title-dial.tsx) follows the last line of the unit title. Four ascending ticks fill through the active stop and stay hollow beyond it. The accessible name and tooltip give the stop, for example “Review delivery: Briefed”. No separate label, readout or press compression. Open a shadcn popover in page order beside the title with an 8px gap and 8px clearance. If it cannot fit, open in flow below the title and move only what follows, keeping the briefing visible.

**Dock.** When the title trigger leaves the scroll column, the resting dock shows the same trigger at every stop, including Guided. The composer and confirmation have neither trigger nor scope label. The dock dial opens above the trigger. As the title leaves or returns, close the disappearing dial. If it held focus, transfer focus to the visible trigger without opening a tooltip. The same applies if choosing Guided brings the title back.

**Dismissal.** The trigger toggles the dial. Outside press, focus leaving or Escape closes it. Escape dismisses the top layer first and restores trigger focus quietly. Choosing a stop leaves the dial open while the trigger remains visible. A press on a trigger can dismiss an open marker card and open the dial in one step.

| Placement | Trigger | Dial |
| --- | --- | --- |
| Title | Hover `--nv-raised`. Open `--nv-raised-2` with `--nv-ink` ticks, `--nv-ink-2` hollow edges and inset 1px `--nv-line`. | `--nv-surface` |
| Dock | Rest `--nv-dock-muted`. Hover and focus `--nv-dock-hover` with `--nv-dock-fg`. Open `--nv-dock-line` with `--nv-dock-fg` ticks and inset 1px `--nv-dock-muted`. | `--nv-dock` and dock shadow. Thumb `--nv-dock-hover` with inset 1px `--nv-dock-line`. Stops `--nv-dock-muted`, hover and selected `--nv-dock-fg`. Both trigger and stops use `--nv-focus-inverse`. |

### Delivery transitions

The [motion tokens](../../apps/neuve-web/packages/ui/src/lib/motion.ts) drive both the desk and settings preview. Use one stop index. On selection the thumb tracks `SPRING.snappy` with fixed labels. Tick fills grow from the base left to right and empty right to left. At `SHARE.chainThreshold` (85% travel, 127.5ms) start the next tick. Retarget in place on rapid changes. Reduced motion snaps the thumb and crossfades tick fills over 150ms without travel or stagger.

The [generated CSS](../../apps/neuve-web/packages/ui/src/styles/motion.css) and [canvas tokens](design-export/tokens.css) expose the same proportions as `--nv-share-chain-threshold`, `--nv-share-morph-start-opacity`, `--nv-share-content-start`, `--nv-share-fill-start` and `--nv-share-dock-bar-pace`.

The [layer sequence](../../apps/neuve-web/packages/ui/src/neuve/review-desk/delivery/delivery-choreography.ts) preserves the reader’s topmost visible diff line. Keep shared content in place, including the flow between Explained and Guided.

1. Fade departing blocks in reverse order over `TIMING.hint` (140ms, emphasized accelerate), 27.5ms apart, half `TIMING.deliveryChildStagger`. A leaving fade never restarts and is capped by `TIMING.deliveryExit` (200ms).
2. At `SHARE.morphStartOpacity` (30% opacity of the last leaving block, 13ms before its end), move the stack once using transform-only FLIP over `TIMING.card` (220ms, standard). Departing blocks finish in place. Never animate height directly.
3. At `SHARE.contentStart` (75% of travel), bring blocks in reading order 27.5ms apart, fading over 140ms and rising 2px over 220ms with standard deceleration. With no height movement, start immediately. A Source excerpt drops 4px over `TIMING.deliveryExcerpt` (220ms).
4. Retarget an interrupted sequence from its current size. An early reversal fades back at once. Reduced motion snaps the size once and fades all blocks together in place over 150ms.

### Dock motion

The [dock cell](../../apps/neuve-web/packages/ui/src/neuve/review-desk/delivery/delivery-dock-dial.tsx) sits under the body’s left edge with 14px corners and 14px tucked underneath. The notch is the only separator. Centre the 32px trigger optically with 10px before it and 3px plus half the notch (7px) after it. Of 59px total width, 45px shows. Hidden, the cell shifts right 45px under the body and its trigger leaves the tab order and accessibility tree. One drop shadow follows the silhouette in every state (`--nv-dock-ring` and `--nv-dock-drop`).

| Phase | Timing |
| --- | --- |
| Title leaves view | Slide the cell out over 220ms on `EASE.standard`. Hold the body still. |
| Bars appear | At 220ms grow each bar from its base on `SPRING.snappy`. `SHARE.dockBarPace` (0.85) applies only to entry and exit. Bars start 108.375ms apart at 85% travel. Each filled bar’s fill rises and fades in at `SHARE.fillStart` (90%, 119ms after its bar). |
| Centre the dock | With n filled bars (1–4), start at `220 + max(4 × 108.375, n × 108.375 + 119)` ms. Move the whole dock right 22.5px over 220ms on standard easing. Briefed finishes at 873.5ms. |
| Title returns | Reverse, last fill first. `TIMING.dockExit` (120ms) is half `TIMING.dockRise` (240ms). Bars shrink 59.5ms after their fills, 54.1875ms apart, over 102ms with standard acceleration. At 222.06ms the glyph fades over 102ms with emphasized acceleration. |
| Hide and centre | At 324.06ms slide the cell back. At 484.06ms centre the dock. Both take `TIMING.cardExit` (160ms) with `EASE.standard`. |

The glyph itself never travels between triggers or scales as a whole. A quick reversal turns back immediately without replaying delays. Reduced motion changes everything in one step.

## Revisions and lineage

A [new work notice](../../apps/neuve-web/packages/ui/src/neuve/batch-overview/new-work-notice.tsx) above the title needs a branch head known to descend from the reviewed head. Equal, unrelated, reset or unknown heads produce none. Show “New work on main since this review”, both short heads and, where starting is available, “Start a review”. During the run show “Reviewing main”. The [live start flow](../../architecture/state-flows/neuve/review-desk.md#starting-a-review-from-the-reviews-list) starts on Reviews.

During review, the dark [commit notice](../../apps/neuve-web/packages/ui/src/neuve/cycle/new-commit-notice.tsx) distinguishes a Git ref observation from a confirmed new commit. “Later” parks a corner pill. “What changed” or the pill opens lineage. Inner-loop commits belong to thread activity within the same cycle.

The [lineage component](../../apps/neuve-web/packages/ui/src/neuve/cycle/lineage-screen.tsx) uses a divided list with lane glyph, title, standing 16px review mark and chevron. Keep marks inert inside rows. Announce each verdict and “You” only once. A row without a verdict shows plain muted mono status such as “Assessment pending”. Carried rows use muted text at full opacity. [Live lineage and agent threads](../../architecture/state-flows/neuve/review-desk.md#open-for-the-owner) do not yet supply these populated states.
