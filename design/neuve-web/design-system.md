# Review design system

The [Design System file in Figma](https://www.figma.com/design/Ye2zTyk0LbcwufrAKv3HAS/Design-System) holds the approved design. Paths in the component tables start at the [review UI package](../../apps/neuve-web/packages/ui/src/).

## Working in the file

Tell the owner when rules for sizing, overrides, component descriptions or commit wording change.

Only owner-approved design changes reach Figma. Edits use the Figma integration after reading the file, with the `figma:figma-use` skill loaded before `use_figma`. The library stays private and unpublished. Other Figma files are outside this scope. Changing these privacy or file scope rules requires separate owner approval. The implementation is authoritative for shape and motion.

The [brand guide](../brand/README.md) defines the Neuve mark, logotype, colour and spacing. The [header lockup](../../apps/neuve-web/packages/ui/src/neuve/shared/brand-mark.tsx) pairs the 22px mark with Neuve in 17px Geist 600. Gold marks focus, selection and landing in the product.

## Pages and layers

Review designs use the Foundations, Components, Patterns, Screens, Motion and rules, and Changelog pages. The Components page holds atoms first, then icons and components by area. The [Brand and launch page](https://www.figma.com/design/Ye2zTyk0LbcwufrAKv3HAS/Design-System?node-id=413-2) supplies the brand exports.

| Layer | What lives there | Examples | Rule |
|---|---|---|---|
| **Foundations** | Four variable collections (Colour with Light and Dark modes, Spacing and radius, Type, Motion), text and effect styles, and specimen sheets | `ink`, `raised-2`, `req`, `agt-tint`, `line-strong`, `focus`, `shadow-thumb` | Code syntax uses the CSS names except for [individual shadow parts](#what-figma-cant-match). Bind to the [tokens](#tokens-and-accessibility) and document any literal in the component description. |
| **Atoms** | Smallest parts with an identity, in “Atoms · area” | Avatars, marker-kind and verdict icons, delivery ticks, status marks, focus ring, divider | One component per part with size and state variants. |
| **Components** | Combinations of atoms | Review mark, delivery dial (compact, large, mini with touch sizes), marker and comment pins, citation chip, evidence and criterion rows, segmented control, dock button | Compose only atoms. Use variants for state and size. |
| **Patterns** | Reusable blocks | Review, basis, flow and terms cards, decision dock, rail row, margin column, settings language row and preview | Compose only components. Lane and basis are variants or properties. Data such as diff code goes in slots. |
| **Screens** | One screen per delivery stop and surface, grouped by Desk, Overview, Revision, Settings, States and Reviews | Four desk stops, settings and Reviews at 1440px and phone width, batch overview, lineage, error and empty states | Instances only. Overrides change text and data alone. Dark switches the Colour mode. Other states use component variants and Storybook. |
| **Rules** | Guidance and flows on Motion and rules | Identity, placement and state, dial motion and stops, comments, desk flows, copy | Use instances and name the layer sections each rule governs. |

## Naming

Names follow `<Area> / <Component> / <Variant> / <State>`, with size last where it varies. A slash separates segments and `·` joins words within a segment. Figma represents the last segments as variant properties, such as `State=Rest, Other units=true`. Theme is a mode. Behaviour belongs in the description, content in properties and history in Changelog.

Area identifies the part’s code. A part keeps its name across layers. If the same family has two component sets, the layer distinguishes them, as in `States / Skeleton · Atom` and `States / Skeleton · Component`. The data and stories in `review-comments/` have no area.

| Area | Code | Examples |
|---|---|---|
| Identity | `neuve/shared/person-avatar.tsx`, `neuve/agents/agent-avatar.tsx`, `neuve/shared/review-mark.tsx` | `Identity / Avatar / Agent · Reviewer / 20`, `Identity / Review mark / Agent / Approved` |
| Agents | `neuve/agents/agents-control.tsx` | `Agents / Control / Open`, `Agents / Row / Connecting` |
| Desk | `neuve/review-desk/*` apart from the margin and delivery files | `Desk / Dock / Human-required / Rest`, `Desk / Diff row / Add`, `Desk / Rail row / Reviewed` |
| Margin | `neuve/review-desk/{context-margin,thread-card,source-sheet,floating,history-source,reference-parts}.tsx`, `neuve/shared/marker-kind.tsx` | `Margin / Pin / Source / Hover`, `Margin / Comment pin / Agent / Open` |
| Delivery | `neuve/shared/delivery-dial.tsx`, `neuve/review-desk/delivery/*` | `Delivery / Dial / Compact / Briefed`, `Delivery / Basis card / Gathered`, `Delivery / Flow node / Fails` |
| Overview | `neuve/batch-overview/*` | `Overview / Lane bar / Pointing · Agentic review` |
| Revision | `neuve/cycle/*` | `Revision / New-commit notice`, `Revision / Lineage row / Approved` |
| Settings | `neuve/settings/*` | `Settings / Language row / Refined / Selected` |
| States | `neuve/states/*` | `States / Skeleton / Desk`, `States / Empty / No units` |
| Reviews | `neuve/reviews/*` | `Reviews / Row / Phone`, `Reviews / Gate square / Waiting · Human-suggested` |
| Shared | Other `neuve/shared/*` files and `components/pagination.tsx` | `Shared / Top bar / Review desk`, `Shared / Disclosure / Open`, `Shared / Lane glyph / Human-required` |

## Code twins

Each atom, component and pattern description names its code file and Storybook story or explains why it has no code twin. The table lists up to three stories per family. The count for `Desk / Rail lane row` includes the Figma-only `Lane=Human-suggested, State=Expanded` variant because Figma cannot rotate an icon inside an instance.

| Layer | Component | Variants | Code twin | Story | Status |
|---|---|---|---|---|---|
| Atoms | Identity / Avatar | 9 | `neuve/shared/person-avatar.tsx`, `neuve/agents/agent-avatar.tsx` | `shared-review-identity--avatars` | twin |
| Atoms | Delivery / Ticks | 2 | `neuve/shared/delivery-dial.tsx` | `shared-delivery-dial--ticks`, `shared-delivery-dial--all-sizes` | twin |
| Atoms | Delivery / Criterion mark | 4 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided` | twin |
| Atoms | Delivery / Scope mark | 3 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided-scope` | twin |
| Atoms | Delivery / Line chip | 2 | `neuve/review-desk/delivery/flow-card.tsx` | `screens-review-desk-delivery--explained` | twin |
| Atoms | Delivery / Flow node | 3 | `neuve/review-desk/delivery/flow-card.tsx` | `screens-review-desk-delivery--explained` | twin |
| Atoms | Delivery / Flow edge | 1 | `neuve/review-desk/delivery/flow-card.tsx` | `screens-review-desk-delivery--explained` | twin |
| Atoms | Delivery / Term chip | 1 | `neuve/review-desk/delivery/terms-card.tsx`, `neuve/review-desk/delivery/explained-prose.tsx` | `screens-review-desk-delivery--explained`, `screens-review-desk-redesigned-review--explained-per-section` | twin |
| Atoms | States / Skeleton · Atom | 1 | `components/skeleton.tsx` | `primitives-skeleton--breathing` | twin |
| Atoms | Shared / Lane glyph | 5 | `neuve/shared/lane-glyph.tsx` | `shared--lane-glyphs` | twin |
| Atoms | Shared / Brand | 2 | `neuve/shared/logo.tsx`, `neuve/shared/brand-mark.tsx` | `shared--brand` | twin |
| Atoms | Shared / Icon card | 1 | none | `foundations-icons--imported` | no code twin: a sheet card for the Lucide icon inventory |
| Components | Identity / Review mark | 16 | `neuve/shared/review-mark.tsx` | `shared-review-identity--review-marks`, `screens-review-desk-delivery--guided`, `screens-review-desk-delivery--guided-suggests-approve` … | twin |
| Components | Identity / Provenance tooltip | 1 | `neuve/shared/review-mark.tsx` | `shared-review-identity--provenance-on-focus` | twin |
| Components | Agents / Control | 2 | `neuve/agents/agents-control.tsx` | `agents-agents-control--rest`, `agents-agents-control--open` | twin |
| Components | Agents / More avatar | 1 | `neuve/agents/agents-control.tsx` | `agents-agents-control--rest` | twin |
| Components | Agents / Row | 3 | `neuve/agents/agents-control.tsx` | `agents-agents-control--open`, `agents-agents-control--connecting` | twin |
| Components | Agents / Popover | 1 | `neuve/agents/agents-control.tsx` | `agents-agents-control--open` | twin |
| Components | Desk / Phrase link | 4 | `neuve/review-desk/briefing.tsx` | `screens-review-desk-briefing-links--phrase-links`, `screens-review-desk-briefing-links--phrase-hover-lights`, `screens-review-desk-briefing-links--phrase-keyboard` | twin |
| Components | Desk / Rail tabs | 2 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail`, `review-desk-chrome--rail-files-tab` | twin |
| Components | Desk / Wrap toggle | 2 | `neuve/review-desk/diff-file.tsx` | `screens-review-desk--layout-and-wrap-toggles`, `screens-review-desk--wrap-off` | twin |
| Components | Desk / Resolved toggle | 2 | `neuve/review-desk/review-desk-screen.tsx` | `review-desk-overlay-annotations--resolved-hidden`, `review-desk-overlay-annotations--resolved-shown` | twin |
| Components | Desk / Overlay toggle | 3 | `neuve/review-desk/review-desk-screen.tsx` | `screens-review-desk--context-card-open`, `screens-review-desk--show-comments-previews`, `screens-review-desk--rest` | twin |
| Components | Desk / Diff toolbar | 2 | `neuve/review-desk/review-desk-screen.tsx` | `screens-review-desk--rest`, `screens-review-desk--split-wrap-off` | twin |
| Components | Desk / Diff row | 33 | `neuve/review-desk/diff-file.tsx`, `lib/diffs.ts` | `screens-review-desk--rest`, `screens-review-desk-briefing-links--engaged-list-pinned`, `screens-review-desk-briefing-links--engaged-card-same-from-chip` … | twin |
| Components | Desk / Hunk header | 1 | `neuve/review-desk/diff-file.tsx` | `review-desk-diff-file--sticky-headers` | twin |
| Components | Desk / Split row | 6 | `neuve/review-desk/diff-file.tsx` | `screens-review-desk--split`, `screens-review-desk--card-follows-wrap-and-split` | twin |
| Components | Shared / Segmented | 7 | `neuve/shared/segmented.tsx` | `review-desk-diff-file--owned-ranges`, `review-desk-diff-file--whole-file`, `review-desk-diff-file--narrow-headers` … | twin |
| Components | Desk / File header | 7 | `neuve/review-desk/diff-file.tsx` | `review-desk-diff-file--sticky-headers`, `review-desk-diff-file--viewed-folds`, `review-desk-diff-file--owned-ranges` … | twin |
| Components | Desk / Gap row | 4 | `neuve/review-desk/diff-file.tsx` | `review-desk-diff-file--gap-opens`, `review-desk-diff-file--crowded-file` | twin |
| Components | Desk / Sibling-owned lines | 1 | `neuve/review-desk/diff-file.tsx` | `review-desk-diff-file--sibling-shown`, `review-desk-diff-file--whole-file` | twin |
| Components | Desk / Generated diff | 3 | `neuve/review-desk/generated-diff.tsx` | `screens-review-desk--static-generated-diff`, `screens-review-desk--static-generated-diff-open` | twin |
| Components | Desk / Feedback option | 2 | `neuve/review-desk/feedback/feedback-controls.tsx` | `screens-real-packet-feedback--reference-rubric`, `screens-real-packet-feedback--unit-call`, `screens-real-packet-feedback--digest-rubric` | twin |
| Components | Desk / Feedback trigger | 4 | `neuve/review-desk/feedback/feedback-controls.tsx` | `screens-real-packet-feedback--unit-call`, `screens-real-packet-feedback--setting-on`, `screens-real-packet-feedback--digest-rubric` | twin |
| Components | Desk / Owner chip | 2 | `neuve/review-desk/diff-file.tsx` | `review-desk-diff-file--whole-file`, `review-desk-diff-file--crowded-file`, `review-desk-context-margin-l0-l2--sibling-row-names-owner` | twin |
| Components | Margin / Pin | 36 | `neuve/review-desk/context-margin.tsx` | `review-desk-context-margin-l0-l2--kinds`, `review-desk-context-margin-l0-l2--states`, `screens-real-packet-feedback--reference-rubric` … | twin |
| Components | Margin / Comment pin | 17 | `neuve/review-desk/context-margin.tsx` | `review-desk-context-margin-l0-l2--comment-pin-states`, `review-desk-overlay-annotations--resolved-shown`, `review-desk-context-margin-l0-l2--shared-line` … | twin |
| Components | Margin / Peek card | 2 | `neuve/review-desk/context-margin.tsx` | `review-desk-context-margin-l0-l2--peek` | twin |
| Components | Margin / Card header | 10 | `neuve/review-desk/context-margin.tsx` | `review-desk-context-margin-l0-l2--card-conflicting-intent` | twin |
| Components | Margin / Sheet header | 3 | `neuve/review-desk/source-sheet.tsx` | `review-desk-source-sheet-l3--ticket` | twin |
| Components | Margin / Citation chip | 27 | `neuve/shared/marker-kind.tsx`, `components/tooltip.tsx` | `review-desk-context-margin-l0-l2--citation-chips`, `screens-review-desk-briefing-links--icon-only-chips` | twin |
| Components | Margin / Comment preview · Component | 1 | `neuve/review-desk/context-margin.tsx` | `review-desk-context-margin-l0-l2--comment-preview` | twin |
| Components | Margin / Peek row | 4 | `neuve/review-desk/context-margin.tsx` | `review-desk-context-margin-l0-l2--peek`, `review-desk-context-margin-l0-l2--peek-references`, `screens-real-packet-feedback--reference-rubric` | twin |
| Components | Margin / History source | 1 | `neuve/review-desk/history-source.tsx` | `review-desk-history-source--snapshot` | twin |
| Components | Margin / Reference card | 6 | `neuve/review-desk/context-margin.tsx`, `neuve/review-desk/floating.tsx`, `neuve/review-desk/reference-parts.tsx`, `neuve/review-desk/feedback/feedback-controls.tsx` | `review-desk-context-margin-l0-l2--card-reference-supports`, `review-desk-context-margin-l0-l2--card-reference-with-feedback`, `screens-real-packet-feedback--reference-rubric` … | twin |
| Components | Margin / Reference sheet | 1 | `neuve/review-desk/source-sheet.tsx`, `neuve/review-desk/reference-parts.tsx` | `review-desk-source-sheet-l3--reference-supports`, `review-desk-source-sheet-l3--reference-background`, `review-desk-source-sheet-l3--reference-at-phone-width` … | twin |
| Components | Margin / Checkpoint state | 10 | `neuve/review-desk/checkpoint-parts.tsx` | `screens-review-desk-checkpoints--every-state` | twin |
| Components | Margin / Checkpoint pin | 15 | `neuve/review-desk/checkpoint-parts.tsx`, `neuve/review-desk/context-margin.tsx` | `screens-review-desk-checkpoints--every-state`, `screens-review-desk-checkpoints--shared-line`, `screens-review-desk-checkpoints--card-open` | twin |
| Components | Margin / Checkpoint peek | 6 | `neuve/review-desk/checkpoint-parts.tsx` | `screens-review-desk-checkpoints--every-state`, `screens-review-desk-checkpoints--shared-line` | twin |
| Components | Margin / Checkpoint card | 6 | `neuve/review-desk/checkpoint-parts.tsx`, `neuve/review-desk/floating.tsx` | `screens-review-desk-checkpoints--card-open` | twin |
| Components | Desk / Checkpoint row | 5 | `neuve/review-desk/checkpoint-parts.tsx`, `neuve/review-desk/briefing.tsx` | `screens-review-desk-checkpoints--every-state` (only a checkpoint no line meets is a row; the rest are pins) | twin |
| Components | Desk / Claim bullet | 1 | `neuve/review-desk/briefing.tsx` | `screens-review-desk-briefing-links--claim-per-line` | twin |
| Components | Desk / Claim | 1 | `neuve/review-desk/briefing.tsx`, `neuve/review-desk/briefing-claims.ts` | `screens-review-desk-briefing-links--claim-per-line` | twin |
| Components | Delivery / Before and After | 3 | `neuve/review-desk/delivery/explained-prose.tsx` | `screens-review-desk-redesigned-review--explained-per-section`, `screens-review-desk-explained--prose` | twin |
| Components | Delivery / Before and After header | 1 | `neuve/review-desk/delivery/explained-prose.tsx` | `screens-review-desk-redesigned-review--explained-per-section` | twin |
| Components | Delivery / Explained term | 1 | `neuve/review-desk/delivery/explained-prose.tsx` | `screens-review-desk-redesigned-review--explained-per-section` | twin |
| Components | Desk / Section row | 9 | `neuve/review-desk/section-rows.tsx` | `screens-review-desk-sections--rows`, `screens-review-desk-sections--split`, `screens-review-desk-sections--phone` … | twin |
| Components | Margin / Section title | 3 | `neuve/review-desk/section-rows.tsx` | `screens-review-desk-sections--margin-title-holds` | twin |
| Components | Delivery / Dial | 29 | `neuve/shared/delivery-dial.tsx` | `shared-delivery-dial--compact`, `shared-delivery-dial--compact-narrow`, `shared-delivery-dial--mini-follows` … | twin |
| Components | Delivery / Title glyph | 13 | `neuve/review-desk/delivery/delivery-title-dial.tsx` | `screens-review-desk-delivery-title-dial--rest`, `screens-review-desk-delivery-title-dial--hover-tooltip`, `screens-review-desk-delivery-title-dial--keyboard-focus` … | twin |
| Components | Delivery / Source excerpt | 1 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided-excerpt` | twin |
| Components | Delivery / Criterion row | 4 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided`, `screens-review-desk-delivery--guided-excerpt` | twin |
| Components | Delivery / Blast radius row | 1 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided` | twin |
| Components | Delivery / Scope row | 3 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided-scope` | twin |
| Components | Delivery / Gathered row | 3 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided-gathered-scope` | twin |
| Components | Overview / Start review | 2 | `neuve/batch-overview/batch-hero.tsx` | `screens-batch-overview--rest`, `batch-overview-sections--hero` | twin |
| Components | Overview / Meta item | 1 | `neuve/batch-overview/batch-hero.tsx` | `batch-overview-sections--hero` | twin |
| Components | Overview / Judgment table | 6 | `neuve/batch-overview/judgment-table.tsx` | `batch-overview-sections--needs-your-judgment`, `batch-overview-sections--judgment-cells-truncate`, `batch-overview-sections--unmet-checkpoints` | twin |
| Components | Overview / Lane bar | 3 | `neuve/batch-overview/lane-bar.tsx` | `batch-overview-sections--lanes-rest`, `batch-overview-sections--lanes-with-empty-lane`, `batch-overview-sections--lanes-agentic` | twin |
| Components | Overview / Unmet count | 1 | `neuve/batch-overview/checkpoint-count.tsx` | `batch-overview-sections--unmet-checkpoints`, `screens-batch-overview--row-counts-checkpoints` | twin |
| Components | Revision / New-commit notice | 1 | `neuve/cycle/new-commit-notice.tsx` | `screens-commit-lineage--notice` | twin |
| Components | Revision / New-commit pill | 1 | `neuve/cycle/new-commit-notice.tsx` | `screens-commit-lineage--notice-parked` | twin |
| Components | Revision / Lineage list row | 2 | `neuve/cycle/lineage-screen.tsx` | `screens-commit-lineage--registered` | twin |
| Components | States / Empty | 9 | `neuve/states/empty-states.tsx`, `neuve/states/error-page.tsx` | `screens-states--desk-no-decision`, `screens-states--load-error-with-details`, `screens-states--no-review-batch` … | twin |
| Components | States / Start review | 3 | `neuve/states/start-review.tsx` | `screens-states--overview-empty-idle`, `screens-states--overview-empty-starting`, `screens-states--overview-empty-failed` | twin |
| Components | States / Retry button | 1 | `neuve/states/error-page.tsx` | `screens-states--load-error` | twin |
| Components | States / Error details | 2 | `neuve/states/error-page.tsx` | `screens-states--load-error`, `screens-states--load-error-with-details` | twin |
| Components | States / Skeleton · Component | 4 | `neuve/states/skeletons.tsx` | `screens-states--batch-overview-loading`, `screens-states--review-desk-loading`, `screens-states--lineage-loading` | twin |
| Components | Shared / Theme toggle | 2 | `neuve/shared/theme-toggle.tsx` | `shared--theme-switch` | twin |
| Components | Shared / Nav link | 2 | `neuve/shared/nav-link.tsx` | `screens-states--not-found` | twin |
| Components | Shared / Icon button | 2 | `components/button.tsx` | `primitives-button--variants` | twin |
| Components | Shared / Disclosure | 4 | `neuve/shared/disclosure.tsx` | `shared--disclosure-rows` | twin |
| Components | Shared / Live status | 2 | `neuve/shared/app-header.tsx` | `review-desk-chrome--header-live`, `review-desk-chrome--header-reconnecting` | twin |
| Components | Shared / Find button | 1 | `neuve/shared/app-header.tsx` | `review-desk-chrome--header` | twin |
| Components | Shared / Batch menu trigger | 3 | `neuve/shared/batch-menu.tsx` | `review-desk-chrome--header-several-batches`, `screens-batch-overview--several-batches-menu-open` | twin |
| Components | Shared / Batch row | 3 | `neuve/shared/batch-menu.tsx` | `screens-batch-overview--several-batches-menu-open`, `review-desk-chrome--header-several-batches` | twin |
| Components | Shared / Pagination link | 13 | `components/pagination.tsx` | `primitives-pagination--first-of-two`, `primitives-pagination--middle-of-many`, `primitives-pagination--last-page` | twin |
| Components | Shared / Pagination | 4 | `components/pagination.tsx`, `neuve/reviews/reviews-screen.tsx` | `screens-reviews--first-page`, `screens-reviews--second-page`, `screens-reviews--phone` | twin |
| Components | Reviews / Run state | 4 | `neuve/reviews/review-row.tsx` | `screens-reviews--first-page`, `screens-reviews--running`, `screens-reviews--failed` | twin |
| Components | Reviews / Gate square | 4 | `neuve/reviews/review-row.tsx` | `screens-reviews--first-page`, `screens-reviews--nothing-waits` | twin |
| Components | Reviews / Lane count | 4 | `neuve/reviews/review-row.tsx` | `screens-reviews--first-page` | twin |
| Components | Reviews / Batches trigger | 3 | `neuve/reviews/review-row.tsx` | `screens-reviews--batches-open` | twin |
| Components | Reviews / Batch item | 2 | `neuve/reviews/review-row.tsx` | `screens-reviews--batches-open` | twin |
| Patterns | Desk / Back link | 2 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail` | twin |
| Patterns | Desk / Rail unit row | 5 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail`, `review-desk-chrome--rail-linked-from-graph`, `review-desk-chrome--rail-switching-unit` | twin |
| Patterns | Desk / Rail collapse button | 1 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail-collapse-toggle` | twin |
| Patterns | Desk / Rail | 1 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail-collapsed` | twin |
| Patterns | Desk / Rail row | 5 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail-lane-groups-open`, `review-desk-chrome--rail-approved`, `review-desk-chrome--rail-long-lane` | twin |
| Patterns | Desk / Rail section label | 1 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail` | twin |
| Patterns | Desk / Status chip | 3 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail`, `screens-review-desk--approved` | twin |
| Patterns | Desk / Rail lane header | 1 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail` | twin |
| Patterns | Desk / Rail lane row | 7 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail-lane-group-expand`, `review-desk-chrome--rail-linked-from-doc`, `review-desk-chrome--rail-linked-from-graph` | twin |
| Patterns | Desk / Rail file row | 4 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail-files-tab` | twin |
| Patterns | Desk / Rail lane group | 2 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail-long-lane`, `review-desk-chrome--rail-long-lane-phone`, `review-desk-chrome--rail-long-lane-at-860` | twin |
| Patterns | Desk / Rail lane sheet | 1 | `neuve/review-desk/unit-rail.tsx` | `review-desk-chrome--rail-long-lane-phone` | twin |
| Patterns | Desk / Dock | 26 | `neuve/review-desk/decision-dock.tsx` | `review-desk-decision-dock--rest`, `review-desk-decision-dock--composing-with-draft`, `review-desk-decision-dock--composing` … | twin |
| Patterns | Desk / Read-only neighbor | 3 | `neuve/review-desk/read-only-neighbor.tsx` | `review-desk-read-only-neighbor--collapsed`, `review-desk-read-only-neighbor--expanded`, `screens-review-desk--neighbor-expanded` | twin |
| Patterns | Desk / Review card | 5 | `neuve/review-desk/briefing.tsx` | `screens-review-desk-delivery--human-suggested-briefed`, `screens-review-desk-delivery--guided-human-suggested`, `screens-review-desk-delivery--guided-human-suggested-why-open` … | twin |
| Patterns | Desk / Feedback layer | 6 | `neuve/review-desk/feedback/feedback-controls.tsx` | `screens-real-packet-feedback--reference-rubric`, `screens-real-packet-feedback--reference-rubric-keyboard`, `screens-real-packet-feedback--layer-stays-with-its-card-wide` … | twin |
| Patterns | Desk / Briefing header | 2 | `neuve/review-desk/briefing.tsx` | `screens-review-desk--rest`, `screens-review-desk-delivery--guided-human-suggested` | twin |
| Patterns | Desk / Briefing row | 6 | `neuve/review-desk/briefing.tsx`, `neuve/review-desk/briefing-claims.ts` | `screens-review-desk-redesigned-review--briefed-per-section`, `screens-review-desk-redesigned-review--explained-per-section` | twin |
| Patterns | Margin / Context card | 7 | `neuve/review-desk/context-margin.tsx` | `review-desk-context-margin-l0-l2--card-documentation`, `review-desk-context-margin-l0-l2--card-committed-graph`, `review-desk-context-margin-l0-l2--card-conflicting-intent` … | twin |
| Patterns | Margin / Source sheet | 7 | `neuve/review-desk/source-sheet.tsx` | `review-desk-source-sheet-l3--captured-source`, `review-desk-source-sheet-l3--ticket`, `review-desk-source-sheet-l3--verification-evidence` … | twin |
| Patterns | Margin / Thread card | 9 | `neuve/review-desk/thread-card.tsx` | `screens-review-desk--thread-open`, `review-desk-context-margin-l0-l2--thread-queued`, `review-desk-context-margin-l0-l2--thread-sent` … | twin |
| Patterns | Desk / Mini diff | 2 | `neuve/review-desk/diff-file.tsx` | `review-desk-overlay-annotations--select-single-line`, `review-desk-overlay-annotations--drag-range` | twin |
| Patterns | Desk / Gutter comment handle | 1 | `neuve/review-desk/diff-file.tsx` | `review-desk-overlay-annotations--select-single-line` | twin |
| Patterns | Margin / Selection chip | 1 | `neuve/review-desk/context-margin.tsx` | `review-desk-overlay-annotations--drag-range` | twin |
| Patterns | Margin / Comment composer | 1 | `neuve/review-desk/context-margin.tsx` | `review-desk-overlay-annotations--composer-open-on-range` | twin |
| Patterns | Margin / Comment preview · Pattern | 1 | `neuve/review-desk/context-margin.tsx` | `review-desk-context-margin-l0-l2--comment-preview` | twin |
| Patterns | Delivery / Flow card | 1 | `neuve/review-desk/delivery/flow-card.tsx` | `screens-review-desk-delivery--explained` | twin |
| Patterns | Delivery / Term row | 1 | `neuve/review-desk/delivery/terms-card.tsx` | `screens-review-desk-delivery--explained` | twin |
| Patterns | Delivery / Terms card | 1 | `neuve/review-desk/delivery/terms-card.tsx` | `screens-review-desk-delivery--explained` | twin |
| Patterns | Delivery / Basis rows | 6 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided`, `screens-review-desk-delivery--guided-scope`, `screens-review-desk-delivery--guided-gathered-scope` … | twin |
| Patterns | Delivery / Basis card | 5 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided`, `screens-review-desk-delivery--guided-scope`, `screens-review-desk-delivery--guided-gathered-scope` … | twin |
| Patterns | Delivery / Suggested review | 3 | `neuve/review-desk/delivery/criteria-card.tsx` | `screens-review-desk-delivery--guided`, `screens-review-desk-delivery--suggested-review-sent`, `screens-review-desk-delivery--guided-suggests-approve` | twin |
| Patterns | Overview / Hero | 2 | `neuve/batch-overview/batch-hero.tsx` | `batch-overview-sections--hero`, `batch-overview-sections--hero-digest-sections`, `screens-batch-overview--all-approved` | twin |
| Patterns | Overview / Digest section | 2 | `neuve/batch-overview/batch-hero.tsx` | `batch-overview-sections--hero-digest-sections`, `batch-overview-sections--hero-briefing-with-phrase` | twin |
| Patterns | Overview / Decision panel | 4 | `neuve/batch-overview/decision-panel.tsx` | `screens-batch-overview--waiting`, `screens-batch-overview--some-decided`, `screens-batch-overview--all-approved`, `screens-batch-overview--all-decided` | twin |
| Patterns | Overview / Gate cell | 3 | `neuve/batch-overview/decision-panel.tsx` | `screens-batch-overview--some-decided` | twin |
| Patterns | Overview / Review action | 2 | `neuve/batch-overview/decision-panel.tsx` | `screens-batch-overview--waiting`, `screens-batch-overview--all-decided` | twin |
| Patterns | Overview / Lane counts | 1 | `neuve/batch-overview/lane-bar.tsx` | `screens-batch-overview--all-approved` | twin |
| Patterns | Overview / Unit group | 3 | `neuve/batch-overview/unit-list.tsx` | `screens-batch-overview--waiting`, `screens-batch-overview--agent-lanes` | twin |
| Patterns | Overview / Unit row | 1 | `neuve/batch-overview/unit-list.tsx` | `screens-batch-overview--all-decided`, `screens-batch-overview--agent-lanes`, `screens-batch-overview--row-counts-checkpoints` | twin |
| Patterns | Overview / New work notice | 1 | `neuve/batch-overview/new-work-notice.tsx` | `screens-batch-overview--branch-moved` | twin |
| Patterns | Overview / Section heading | 1 | `neuve/batch-overview/judgment-table.tsx`, `neuve/batch-overview/unit-list.tsx` | `batch-overview-sections--needs-your-judgment` | twin |
| Patterns | Settings / Language row | 6 | `neuve/settings/review-delivery-section.tsx` | `settings-review-delivery--default`, `settings-review-delivery--previewing-go`, `settings-review-delivery--phone` | twin |
| Patterns | Settings / Delivery preview | 4 | `neuve/settings/delivery-preview.tsx` | `settings-review-delivery--facts`, `settings-review-delivery--briefed`, `settings-review-delivery--explained` … | twin |
| Patterns | Settings / Section nav | 1 | `neuve/settings/settings-screen.tsx` | `settings-review-delivery--default` | twin |
| Patterns | Settings / Workspace default | 2 | `neuve/settings/review-delivery-section.tsx` | `settings-review-delivery--default`, `settings-review-delivery--phone` | twin |
| Patterns | Settings / Refine by language | 2 | `neuve/settings/review-delivery-section.tsx` | `settings-review-delivery--default`, `settings-review-delivery--phone` | twin |
| Patterns | Shared / Top bar | 7 | `neuve/shared/app-header.tsx` | `review-desk-chrome--header`, `review-desk-chrome--header-several-batches`, `screens-batch-overview--several-batches` … | twin |
| Patterns | Shared / Batch menu | 1 | `neuve/shared/batch-menu.tsx` | `screens-batch-overview--several-batches-menu-open`, `review-desk-chrome--header-several-batches` | twin |
| Patterns | Revision / Lineage title row | 1 | `neuve/cycle/lineage-screen.tsx` | `screens-commit-lineage--renewed-open` | twin |
| Patterns | Revision / Lineage column labels | 1 | `neuve/cycle/lineage-screen.tsx` | `screens-commit-lineage--renewed-open` | twin |
| Patterns | Revision / Lineage row | 4 | `neuve/cycle/lineage-screen.tsx` | `screens-commit-lineage--renewed-open`, `screens-commit-lineage--corrected-open`, `screens-commit-lineage--regrouped-open` … | twin |
| Patterns | Reviews / Row | 3 | `neuve/reviews/review-row.tsx` | `screens-reviews--first-page`, `screens-reviews--phone`, `screens-reviews--running` | twin |
| Patterns | Reviews / Batches list | 1 | `neuve/reviews/review-row.tsx` | `screens-reviews--batches-open` | twin |
| Patterns | Reviews / Waiting panel | 3 | `neuve/reviews/reviews-screen.tsx` | `screens-reviews--first-page`, `screens-reviews--nothing-waits`, `screens-reviews--phone` | twin |
| Patterns | Reviews / Failed start notice | 2 | `neuve/reviews/reviews-screen.tsx`, `neuve/states/start-review.tsx` | `screens-reviews--newest-failed` | twin |
| Patterns | Reviews / List bar | 3 | `neuve/reviews/reviews-screen.tsx` | `screens-reviews--first-page`, `screens-reviews--waiting-on-you` | twin |
| Patterns | Reviews / List footer | 2 | `neuve/reviews/reviews-screen.tsx` | `screens-reviews--first-page`, `screens-reviews--second-page`, `screens-reviews--phone` | twin |
| Screens | Desk · Guided | 1 | `neuve/review-desk/review-desk-screen.tsx` | `screens-review-desk-delivery--guided` | twin |
| Screens | Batch overview · rest | 1 | `neuve/batch-overview/batch-overview-screen.tsx` | `screens-batch-overview--rest` | twin |
| Screens | Batch overview · partly decided | 1 | `neuve/batch-overview/batch-overview-screen.tsx` | `screens-batch-overview--some-decided` | twin |
| Screens | Batch overview · all decided | 1 | `neuve/batch-overview/batch-overview-screen.tsx` | `screens-batch-overview--all-decided` | twin |
| Screens | Batch overview · branch moved | 1 | `neuve/batch-overview/batch-overview-screen.tsx` | `screens-batch-overview--branch-moved` | twin |
| Screens | Settings · review delivery | 1 | `neuve/settings/settings-screen.tsx` | `settings-review-delivery--default` | twin |
| Screens | Reviews · rest | 1 | `neuve/reviews/reviews-screen.tsx` | `screens-reviews--first-page`, `screens-reviews--first-page-dark` | twin |
| Screens | Reviews · second page | 1 | `neuve/reviews/reviews-screen.tsx` | `screens-reviews--second-page` | twin |
| Screens | Reviews · waiting on you | 1 | `neuve/reviews/reviews-screen.tsx` | `screens-reviews--waiting-on-you` | twin |
| Screens | Reviews · newest failed | 1 | `neuve/reviews/reviews-screen.tsx` | `screens-reviews--newest-failed` | twin |
| Screens | Reviews · batches open | 1 | `neuve/reviews/reviews-screen.tsx` | `screens-reviews--batches-open` | twin |
| Screens | Reviews · phone | 1 | `neuve/reviews/reviews-screen.tsx` | `screens-reviews--phone` | twin |

Two variants lack stories. `Delivery / Dial / Compact / Briefed / Set by workspace` reserves an outline for a workspace lock the app does not expose. `Desk / Dock / Agentic review / Awaiting review` represents the dock awaiting a review.

## Keeping every surface in step

1. A visual change starts at the lowest affected atom or component. Screens inherit it through instances. A detached instance requires a documented reason.
2. The same change covers the approved Figma component, Storybook, the running web app, every live canvas board showing the part, including older boards, and the [published canvas export](design-export/). This includes fixes that start in code, motion and tokens. Review checks each affected component across all five surfaces. The commit names them and gives a reason for any surface that does not apply.
3. Storybook covers every interactive state. The live boards read the generated tokens after they load. Figma’s motion sheet, the canvas and its export follow [the app’s motion values](../../apps/neuve-web/packages/ui/src/lib/motion.ts). [Delivery transitions](review-interactions.md#delivery-transitions) describe the timing of the desk and settings preview.

## What Figma can't match

- Individual shadow parts have Figma-only WEB names such as `--nv-shadow-card-y`. The app and effect styles use composite shadows such as `--nv-shadow-card`.
- Dev Mode can copy code tokens and trailing spaces with non-breaking spaces (U+00A0) to keep runs together.
- Four component bases stay detached because instances cannot override nested sizes or layout direction. They are the Compact and Mini touch dials, the Static empty lane bar and the Phone variant of Refine by language. Each description records the exception.
- Split-row code cells, delivery glyphs in briefing headers and one peek card use plain frames where screens replace slot contents. In engaged and selected diff rows, draw the background first, then the ring and finally the code.
- Unclipped frames can lose the ring of a ringed shadow on cards, dial thumbs and docks. The dock uses an approximation of the app’s single filtered shadow.
- A briefing’s claims and Facts use browser line breaks, with words, `Desk / Phrase link` and `Margin / Citation chip` instances per line. Joined units follow `Desk / Briefing row` with each change’s own lines because instances cannot accept another change’s lines.
- `Delivery / Before and After` uses 328px and 492px columns for the desk’s 2fr to 3fr grid. Line-height ratios remain literals because variables take pixels. Easing curves are `cubic-bezier()` strings.
- Figma shows shortened folders already cut from the left and long scrollable lists clipped. Motion lives in the motion sheet and rules.

## Design principles

Every element gives the reader information they can act on. Prefer a visual to repeated captions, provenance lines and explanations of the mechanism. Use the [review vocabulary](../../vocabulary.md#review-interface) and the source’s own words such as “Done when”. UI copy calls a disposition a *review* and a prepared one a *suggested review*. The [delivery stops](review-interactions.md#review-delivery) have working labels Facts, Briefed, Explained and Guided.

Keep the diff readable. Context opens on demand in [layers beside the code](context-markers.md#disclosure-layers). Each shadcn layer isolates the controls beneath it and closes on an outside press, Escape from the top layer down, or its trigger. Hints appear only on real pointer hover or keyboard focus-visible and disappear on leave. Keyboard tooltips appear immediately. Use the shared [disclosure row](../../apps/neuve-web/packages/ui/src/neuve/shared/disclosure.tsx) for expandable content, with a 40px row, label, optional count chip and 90° chevron turn over 200ms. On reduced motion the chevron snaps and content fades.

### Tokens and accessibility

- [Global styles](../../apps/neuve-web/packages/ui/src/styles/globals.css), the [shared palette](../../apps/neuve-web/packages/ui/src/styles/colour.css), [motion tokens](../../apps/neuve-web/packages/ui/src/lib/motion.ts) and [generated canvas tokens](design-export/tokens.css) supply colour, type, spacing, radius, shadow and motion. Figma binds the same names apart from individual shadow parts. The 2px avatar padding remains unbound.
- Light is the default. The same screen switches to dark. Keep surfaces flat, without gradients or coloured edge rails for state. Use words, shape and tone so colour never carries meaning alone.
- Meet WCAG 1.4.3 for text and 1.4.11 for non-text marks. The [contrast checks](../../apps/neuve-web/packages/ui/test/foundations/contrast.test.ts) allow for rounding with floors of 4.55:1 for code, comments, literals, signs, line numbers and read-only ink, and 3.05:1 for non-text marks. Check both themes across plain, hovered, engaged, landed and selected rows. The read-only surface steps at least 1.1:1 from its surroundings. Hollow ticks, the “Follows default” outline, the Viewed box, shared dots and range outlines must remain visible.
- Keyboard focus uses a solid 2px outline with 2px offset on buttons. The rule covers toggles, badges, fields and native inputs, selects and summaries. `--nv-focus` is `#866400` in light and `#e2ca5e` in dark. The dock, new-commit notice and capture player use `data-surface="inverse"` with `--nv-focus-inverse` (`#e2ca5e`) in both themes. Theme-aware peeks contain no focusable control.
- Use `--nv-muted` for secondary text including paths, graph branches, read-only status, “vs”, history quotes and sibling locks. Find’s shortcut uses `--nv-ink-2` and dock shortcut labels stay at full opacity.
- Motion uses `motion/react`, the shared springs and specified easing curves. Animate transform and opacity only, without blur. Reverse interrupted movement in place. Reduced motion uses a 150ms opacity transition or an instant change.

The design’s reference contrasts are 3.17:1 for focus on light surfaces, 5.09:1 on dark and 7.55:1 on inverse. Button outlines reach 4.3:1 in light and 8.7:1 in dark, and toggles, badges and fields 4.77:1. Secondary desk text targets 4.75:1, carried rows 4.97:1 and the Split fallback 5.38:1.

### Review identity

Placement changes size alone. Avatars are 24px in Agents, 20px on cards, threads and margin pins, and 16px in the rail, unit rows and lineage. A lone avatar carries its name. An avatar next to the name is decorative.

- The [person avatar](../../apps/neuve-web/packages/ui/src/neuve/shared/person-avatar.tsx) is a speech bubble with `50% 50% 50% 14%` corners, initials in Geist 600 and `--nv-ink-2` on `--nv-raised-2`.
- The [agent avatar](../../apps/neuve-web/packages/ui/src/neuve/agents/agent-avatar.tsx) defines the exact edge and ring paths. Its SVG uses `viewBox="0 -1.2 24 29.2"` and a 10% upward shift to align the body. The 20×20 body at (2, 6) has 5.5 radius. The antenna runs at x=12 from y=1.4 to 6.4 with 0.85 round stroke and a 1.7 radius ball at (12, 1.2). The outer edge leaves a 3.6 gap for the antenna, with `stroke-dasharray="2.619 1.964"` on the path, stroke 1 and opacity 0.5. Centre the Geist Mono 8.6/600 identifier at y=16.3. Implementers use `--nv-agt-tint` and `--nv-agt-fg`, reviewers `--nv-sug-tint` and `--nv-sug-ink`.
- A [review mark](../../apps/neuve-web/packages/ui/src/neuve/shared/review-mark.tsx) puts the verdict beside the avatar. Only the icon takes colour, a `--nv-agt` check or `--nv-req` cross. Words such as “You approved” or “R1 requested changes” stay in ink with no fill or chip. Hover or keyboard focus on the avatar reveals actor, role, lane and revision. Comments pair the avatar with text alone.
- An unsent suggestion has a dashed edge around the mark only, no avatar and words such as “Suggested · request changes”. The card stays plain. Sending replaces the mark with the person’s avatar and verdict. Undo restores the suggestion. [Comment pin states](context-markers.md#comments-and-threads) draw around the avatar.

### Code

UI work covers only the frontend and the BFF under `apps/web/src` unless the owner expands the scope. The [shared UI](../../apps/neuve-web/packages/ui) uses the installed library’s official guidance. The [diff package](../../packages/diffs), shared with Ace, extends Pierre’s renderer for the diff and margin. This design system remains specific to the review desk. The [web server layer](../../apps/neuve-web/apps/web/src/server) connects the review interface to the records.

- [State](#state) lives in Jotai. A `useEffect` requires an external effect and a `// Effect:` justification.
- Bun supplies the runtime and package manager. The [release age floor](../../bunfig.toml) is ten days and the [trusted dependency list](../../package.json) limits install scripts. Exceptions require owner approval.
- The [story kit](../../apps/neuve-web/packages/ui/src/neuve/story-kit) supplies the app’s compositions, providers, frames, play helpers and a fresh in-memory store per story. [Fixtures](../../apps/neuve-web/packages/ui/src/fixtures) stay isolated from the reader’s preferences and comments. `DeskMainBoard` mirrors the Main artboard. Plays cover pointer and keyboard paths and require document focus for focus-ring checks. The story kit and DialKit are for stories only.

### State

The [React state rule](../../apps/neuve-web/packages/ui/eslint/neuve-react-rules.js) covers the desk and Ace. It bans `useState` and `useReducer`. A ref that forces a redraw or a hand-written store would duplicate the same state.

- [Ace’s Plan tab](../../apps/app/src/panels/plan.tsx) creates instance state with `useMemo(() => atom(…), [])`. Each split tab owns its atom for its lifetime. A module-level atom would share the value across tabs and retain it across openings.
- One atom holds one state. Values that make sense together, including sending, failure and its reason, belong to one named state at a time.
- Ace reads one atom per host fact through [useHostFact](../../apps/app/src/host-facts.ts). A component subscribes only to what it displays. Panels inside the channel use `memo` to avoid parent redraws.
- A shared [Ace UI component](../../packages/ui) receives values and actions from its caller and imports nothing from the app or host.
- A write before `useAtomValue` subscribes can be missed. For an external writer that can run that early, `useAtomValueRawSync` from `jotai/react` reads on subscription, as `useHostFact` does.
