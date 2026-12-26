# Contextual marker identity

A [contextual marker](../../vocabulary.md#review-units-and-context) connects a claim to a source fragment. Pins, previews, cards, source sheets and briefing citations use the same kind icon. A marker can inform several units without deciding any of them.

## Kinds

The [kind table](../../apps/neuve-web/packages/ui/src/neuve/shared/marker-kind.tsx) sets priority from top to bottom. A 12px Lucide icon with stroke 2.2 identifies the kind. Lane glyphs identify responsibility separately. Magenta (`req`) asks for a decision, amber (`sug`) indicates failed or missing evidence and neutral informs. A filled edge indicates retrieved context. A 1px dashed `--nv-line-strong` edge identifies unapproved same-batch context or an unsaved draft.

| Pin | Family | Card meaning | Icon | Data tone |
| --- | --- | --- | --- | --- |
| Conflict | Magenta | Conflicting sources | `arrow-right-left` | `conflict` |
| Decision | Magenta | Recorded decision signal | `flag` | `decision` |
| Failed | Amber | Failed or invalidated check | `flask-conical-off` | `failed` |
| Gap | Amber | Reported assessment gap | `circle-dashed` | `gap` |
| Unavailable | Amber | Linked evidence missing or a check unusable for another reason | `circle-dashed-x` | `unavailable` |
| Author | Comment | Review comment | Author’s avatar | `comment` |
| Draft | Unsaved | Parked draft | `pencil-line` in a dashed bubble | UI only |
| Same batch | Transient | Same batch · unreviewed | `layers` | `batch` |
| Signal | Neutral | Recorded contextual signal | `activity` | `signal` |
| Test | Neutral | Test or usable recorded native check | `flask-conical` | `test` |
| Source | Neutral | Captured source | `code` | `source` |
| Graph | Neutral | Graph · blast radius | `git-fork` | `graph` |
| History | Neutral | Unit history, including regression | `history` | `history` |
| Doc | Neutral | Document or ticket | `file-text` | `doc` |
| Checkpoint | Neutral in lists and citations | Proof for an obligation | `target` | `checkpoint` |

Comments and drafts are margin items outside retrieved context. They share pin grouping and rank between Unavailable and Same batch. [Citation names](../../apps/neuve-web/packages/ui/src/neuve/citation-name.ts) use the same labels on the server and desk. A citation of unknown kind stays neutral and names only its target.

## Rules

1. **One reference pin per line.** Anchor the pin at the first line of the measured row, flush left in the 300px margin. Rows start at 24px high. Pins are 22px high, up to 220px wide, with 6px corners, padding `0 8px 0 6px`, a 5px gap, Geist Mono 11px and a 16px count badge. The hit area extends 4px around the pin and across the opposite margin strip for touch.
2. **Kind first.** A single marker can show a muted target basename after its kind when the cited path differs from the reviewed file. The target truncates first and takes the pin’s ink on hover. The accessible name includes the kind, line, count, number of linked units and any visible rated count.
3. **Shared line.** The highest-priority kind leads with the total count. A pinned list keeps the other pins usable. Choosing an item opens its card and Back returns to the list.
4. **Collapsed lines.** One outlined “N hidden” pin on the gap row opens the gap.
5. **Shared units.** A reference pin shows one 4px dot per other unit, up to three, in the current text colour at 75% on a fill and 100% on an outline. Hover or open shifts linked rail rows in tone over 160ms. A unit shows a link glyph and a lane group one dot per linked unit.
6. **Hover and focus.** Real pointer hover or keyboard focus-visible shows the peek and lights the exact lines with `--nv-lit` over 140ms. The pin darkens one step on hover and gains a 2px focus ring with 2px offset on keyboard focus. A layer opened with the pointer never forces a keyboard ring.
7. **Engaged range.** The open list or card holds the tint with a 2px `--nv-engaged-ring` around code cells alone and a stronger `--diffs-overlay-range-strong` tint on number cells. Closing it clears both. An open kind pin uses ink fill. A read-only neighbor uses neutral outlined pins at rest.
8. **Isolation.** An open card or composer dims the other pins to 35% over 160ms and makes them inert. Briefing links still light their lines. One press on a phrase, chip, delivery trigger or dock action closes the card and performs that control’s action. Find opens above it. The file being commented on remains interactive. Elsewhere an outside press just dismisses the card. Touch and pen require a tap, so scrolling leaves it open.

### Checkpoints

[Checkpoint pins](../../apps/neuve-web/packages/ui/src/neuve/review-desk/checkpoint-parts.tsx) group separately beside the line’s reference pin. Each anchored range gets a marker. A checkpoint with no matching line appears as a row. One shared pin and card lead with the first proof state present in this order.

| Proof state | Icon | Family |
| --- | --- | --- |
| Missing | `circle-dashed` | Amber |
| Out of date | `clock-alert` | Amber |
| Conflicting | `arrow-right-left` | Magenta |
| Thin | `contrast` | Amber |
| Proven | `circle-check` | Neutral |

Only the first three count as unmet. The proof records behind a checkpoint remain separate from the review verdict. Where a test applies, Proven requires a current test run. When none applies, the checkpoint card must explain why. [Guided scope](review-interactions.md#guided-scope) shows unmet checkpoints under their items and groups the rest in one disclosure.

## Briefing links

The [generator](../../architecture/decisions/0005-harness-pipeline.md#review-delivery) supplies each describing phrase as its own segment with a target. The server passes through the target. The desk keeps a phrase intact and reads [one claim per line](../../apps/neuve-web/packages/ui/src/neuve/review-desk/briefing-claims.ts) without rewriting claims or adding bold lead-ins. The [batch digest](../../apps/neuve-web/packages/ui/src/neuve/shared/briefing-paragraphs.ts) preserves line breaks and [bold text](../../apps/neuve-web/packages/ui/src/neuve/shared/digest-emphasis.ts). Blank lines separate paragraphs when phrases are present. Closing punctuation at the start of the text after a chip stays on the chip’s line. Without phrases, each text segment begins a paragraph and keeps its punctuation before the chip.

A phrase is underlined ink. Its underline darkens on hover and keyboard focus shows a ring. The icon-only chip follows its claim. Tooltip and accessible name say kind and target, such as “Source, lines 29–36”. A phrase and its chip point to the same lines. Hover or focus on either lights them like a pin.

| Control | Activation |
| --- | --- |
| Phrase | Land on the named hunk or file. A marker phrase also opens its card. A recorded review link lands on that review. |
| Citation chip | Land and open the marker card. Open the source sheet directly when the diff lacks the source. |
| Marker pin | Land and open the card or list. Skip scrolling when the lines are visible. |
| Comment pin | Open the comment thread. Hover lights the lines without a landing. |

A [landing](../../apps/neuve-web/packages/ui/src/neuve/review-desk/landing.ts) opens the folded file or gap, scrolls below the sticky header and holds `--nv-land` for 275ms before fading over 825ms. Reduced motion scrolls instantly and holds the tint until the next action. The engaged state is the same from every entry point.

## Disclosure layers

The [floating layers](../../apps/neuve-web/packages/ui/src/neuve/review-desk/floating.tsx) follow the pin on scroll, resize, content changes and anchor movement. Align to its start, 6px below, flip above as needed and shift to stay 8px inside the viewport. Cap height to the available space and scroll vertically inside. The margin never scrolls horizontally. A pin that scrolls away hides its card. Opening context leaves code in place.

| Layer | Contents |
| --- | --- |
| L0 pin | Kind icon and label, or author avatar. |
| L1 peek | A light card with one short row per item. A saved comment previews its author and text inside the margin. |
| L2 context card | A 24px kind tile, one ellipsized label including status, close, title and mono metadata. Show the excerpt and one line explaining its relevance. “Before you decide” gives one concrete check and one action. The quiet footer offers “Open source →”. A context reference leads with file, folder, relation and reason, keeping the code in the sheet. |
| L3 source sheet | A 32px kind tile, label and status chips, title, mono subtitle, actions, two to four facts with status colour where relevant, and the highlighted source. The footer has “Cited by” chips and “Go to its unit” where applicable. |

**Excerpts.** Graph shows a mono read-by tree with `├` and `└` branches, file on the right, and untraced edges labelled “not traced” in red. A truncated path reveals wrapped `path:line` on hover or keyboard focus, anchored to its row inside the visible card and viewport, including while scrolling. Conflicts put two sources side by side with “vs”. Code and tests use wrapped highlighted Geist Mono. Documents and history quote the relevant passage.

**Sources.** The [source sheet](../../apps/neuve-web/packages/ui/src/neuve/review-desk/source-sheet.tsx) can open code in VS Code, Cursor or Zed, copy a path, open a ticket in Linear or show the commit and incident. Blocks include numbered highlighted code, highlighted requirements, observed or no-evidence rows, file changes with +/− counts, readers and proof records. Missing evidence and unresolved graph coverage use amber. Status words carry meaning and decorative icons stay hidden from screen readers. Back or Escape restores the opener without scrolling, falling back to the card trigger if needed. A card underneath reappears in place.

**Reference feedback.** With feedback enabled, “Give feedback” opens the [unit feedback layer](../../apps/neuve-web/packages/ui/src/neuve/review-desk/feedback/feedback-controls.tsx). Rate relevance as Necessary, Useful, Irrelevant or Misleading, optionally between two grades. Four optional yes/no answers cover whether the note explains why it appears, ties to the lines, offers an actionable check and is accurate including its stance. Ask about actionability only when a check is present. A fifth rates length as Too short, Right or Too long. Unanswered fields stay blank. Show the harness’s grade on its option. Keep the grade, its visibility and the reader’s answers distinct. Feedback never changes the review.

## Comments and threads

“Comment on this unit” records an [unanchored unit comment](../../apps/neuve-web/apps/web/src/server/review-commands.ts) and shows it at unit level. A comment on a marker the unit owns uses that marker’s lines.

The gutter’s “+” handle accepts click, drag, Shift-click, Shift+↑/↓ and touch. The “Comment · L20–23” chip at the selection’s end, Enter or C opens the composer on the first line. Escape with text or an outside press parks a draft as a pin until the reader leaves. A saved pin uses its author’s [20px avatar](design-system.md#review-identity). Only the owning unit receives the comment. “N resolved” reveals hidden resolved comments and “Hide resolved” folds them away.

| Pin state | Person | Agent |
| --- | --- | --- |
| Rest | Bubble | Antenna square |
| Hover | 1.5px `--nv-line-strong` around bubble | 1.4-unit `--nv-line-strong` ring outside the dashed edge |
| Focus | 2px focus ring | 1.8-unit focus ring |
| Open | 2px ink ring | 1.8-unit ink ring |
| Resolved | 1px `--nv-line-strong` and muted check | Dashed edge alone and muted check |

The agent’s ring leaves the antenna opening clear. On hover, focus and open, the ball rises 1.6 units and the rod stretches by `scaleY(1.32)` from y=6.4 on `SPRING.snappy`. Rings enter over 140ms and leave over 100ms. Reduced motion makes both changes instant.

The [thread component](../../apps/neuve-web/packages/ui/src/neuve/review-desk/thread-card.tsx) models queued → sent → picked up → working → replied, plus “needs your input” (Allow once or Deny) and failed (Retry). Only the final reply counts as a message. Working folds narration and tool calls into steps, without read receipts. The steps toggle leaves permission controls and the first step unobstructed. The [live desk’s limits](../../architecture/state-flows/neuve/review-desk.md#open-for-the-owner) distinguish recorded comments from this agent conversation.
