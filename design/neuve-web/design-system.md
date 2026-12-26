# neuve-web design system

The design system lives in the Figma file [Design System](https://www.figma.com/design/Ye2zTyk0LbcwufrAKv3HAS/Design-System). It is edited through the Figma integration, and a design change reaches Figma only after the owner approves it.

Some details here are working rules rather than decisions: the sizes, the override limits, the code-twin descriptions and what commit messages name. They can change without a new call, and the owner is told when they do.

Paths below are relative to `apps/neuve-web/packages/ui/src/`.

## Working in the file

- **Approval first.** A change reaches Figma only after the owner approves it.
- **Through the Figma integration.** Load the `figma:figma-use` skill before any `use_figma` call, and read the file before changing it.
- **The code wins** where Figma and the code differ, for shape and for motion.
- **Never publish or share** the Figma library, and never touch other Figma files. This is a working rule of the Figma track; ask the owner before changing it.
- **The local copy.** design.fig (kept in the private archive) is a dated snapshot, re-saved after each reviewed change as [the port notes](figma/README.md#the-figma-file) describe. The live file is the authority.

## Pages and layers

Foundations, Atoms, Components, Patterns, Screens and Rules are the layers. In Figma they sit on six pages: Foundations; Components, which holds the atoms first, then the icons and the components, one section per area; Patterns; Screens; Motion and rules; and Changelog, with one entry per round.

| Layer | What lives there | Examples | Rule |
|---|---|---|---|
| **Foundations** | Variables in four collections (Colour with Light and Dark modes, Spacing and radius, Type, Motion), text styles and effect styles, with specimen sheets on the Foundations page. The motion sheet, generated from the Motion collection, mirrors `lib/motion.ts` | `ink`, `raised-2`, `req`, `agt-tint`, `line-strong`, `focus`, `shadow-thumb` | Names and values as in `styles/globals.css` and `lib/motion.ts`; each variable carries its CSS variable as its code syntax. The code is the source, and Figma follows it. No raw colours, sizes or fonts anywhere else, apart from the literals a component's description notes. |
| **Atoms** | The smallest pieces with their own identity, in the "Atoms · area" sections of the Components page | Person avatar, agent avatar, marker-kind icon, verdict icon, delivery ticks, status mark (fill or ring), focus ring, divider | One component each, with variants for size and state. Placement never changes identity. |
| **Components** | Atoms composed into reusable parts | Review mark, delivery dial (compact, large, mini, each with a touch size), marker pin, comment pin, citation chip, evidence pin row, criterion row, segmented control, dock button | Built only from atoms. Variants for state and size, not copies. |
| **Patterns** | Larger, recognisable blocks | Review card, basis card (Done when, Scope, Gathered scope), flow card, terms card, decision dock (per lane), rail row, margin column, settings language row, settings preview | Built only from components. A block that varies by lane or basis is a variant or property, not a new drawing. Content that comes from data, such as diff code, sits in a slot. |
| **Screens** | One screen per delivery stop and surface, in one section per area: Desk, Overview, Revision, Settings, States, Reviews | Desk at Facts, Briefed, Explained and Guided; settings at 1440 and on a phone; batch overview; lineage; error and empty states; the Reviews page at 1440 and on a phone | **Instances only.** Overrides may change text and data, never shape or colour. Dark is the same screen with the Colour collection set to Dark. Other states are component variants on their sheets; Storybook covers how screens behave. |
| **Rules** | Guidance and flows, on the Motion and rules page | Identity, placement and state; dial anatomy and motion; delivery stops; comment steps; desk flows; copy rules | Short and built from instances. Each rule board names the layer sections it governs. |

## Naming

Names follow `<Area> / <Component> / <Variant> / <State>`, with size as a trailing segment where a component has sizes. Theme is never a segment: dark is the theme switch. In Figma the last segments are variant properties, such as `State=Rest, Other units=true`.

The area names where the code lives. A Figma component should lead to its code twin through its area, and a part keeps its name when it moves up a layer. Where one family has a set on two layers, Figma adds the layer to the name, as in `States / Skeleton · Atom` and `States / Skeleton · Component`. The table covers every component folder; `review-comments/` holds data and stories only, so it has no area.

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
| Shared | the rest of `neuve/shared/*`: app header, brand mark, logo, nav link, theme toggle, disclosure, segmented, lane glyph; and `components/pagination.tsx` | `Shared / Top bar / Review desk`, `Shared / Disclosure / Open`, `Shared / Lane glyph / Human-required` |

Only `/` separates segments; `·` joins words inside one segment. A name never records history, behaviour notes or sample content. History goes in the Changelog page, behaviour in the component description, and content in properties.

## Code twins

Every Atom, Component and Pattern names its code twin and Storybook story in its component description: the file under `apps/neuve-web/packages/ui/src` and the story id. A component with no code twin says so and gives the reason. The table has one row per component family, read from the Figma file on 2026-10-24, with the Reviews families added on 2026-10-25; paths are relative to `apps/neuve-web/packages/ui/src`, and a family with more stories lists the first three. The variant counts include one variant that exists only in Figma: `Desk / Rail lane row` with `Lane=Human-suggested, State=Expanded`, because Figma can't rotate an icon inside an instance.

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

Exceptions inside a family:
- `Delivery / Dial / Compact / Briefed / Set by workspace` has no story: it is reserved for a workspace-locked stop the code doesn't render yet.
- `Desk / Dock / Agentic review / Awaiting review` has no story: the code's awaiting-review dock (`decision-dock.tsx`) has none yet.

## Keeping every surface in step

1. **A visual change starts at the lowest layer it touches.** Fix the atom or component, and the screens follow through their instances.
2. **The same unit updates every surface.** When a commit changes a component's visuals in code, the same round updates its Figma component, once the owner has approved the change, and every canvas board that shows it, and refreshes the export. The reviewer's gate includes parity on each of those for every component the commit touches, and the commit message names them.
3. **The owner approves new design before it reaches Figma; Storybook is the truth for behaviour.** After approval, Figma, the code, the canvas boards and the export are updated together, as the [workflow](README.md#workflow) describes. A code-only fix is carried back to Figma, once approved, and to the canvas and the export in the same round. The real batch in the desk has no design round: it is built from the Figma components and the Storybook stories.
4. **No detached copies.** Detaching an instance is a defect, unless a written note gives the reason.
5. **Five surfaces, every time.** A visual, token or motion change is done only when it has landed in Figma, Storybook, the web app, every board of the live design canvas it appears on (older rounds included) and the design export, or each is marked not applicable with a reason. Motion values come from `lib/motion.ts` everywhere. The owner set this on 2026-10-14, when the Pen held the design system: "the full extend of our updates is applied at the design system level in .pen, in storybook, in the web app and in our canvas here and the exported version for all pages … I also want our motion primitives properly consolidated in all those places." Since 2026-10-23 Figma takes the Pen's place.
6. **Motion follows the code.** Where the canvas and the code animate the same thing differently, the code's `lib/motion.ts` values win, and the canvas, Figma's motion sheet and the export are brought to them. The owner confirmed this on 2026-10-14 for the two cases that felt different, in the Motion calls, kept privately: Done when marks pop on the snappy spring, and leaving layers fade together over 200ms (emphasized accelerate).

## What Figma can't match

Some things are written down rather than worked around. The port notes give the detail, under [what won't map one to one](figma/README.md#what-wont-map-one-to-one), [Pen versus code](figma/README.md#pen-versus-code) and the deliberate choices in [the Figma file](figma/README.md#the-figma-file):
- an icon can't be rotated inside an instance, hence the Figma-only lane-row variant;
- an instance can't override nested sizes or layout direction, so four component bases stay detached, each saying so in its description;
- a frame that doesn't clip its content drops the ring of a ringed shadow, so about a hundred cards, dial thumbs and docks draw no ring (an open item);
- a CSS filter can't be drawn, so the dock's one silhouette shadow is approximated;
- text can't wrap around an instance, so a briefing's claims and Facts are drawn line by line, as the browser breaks them: words, `Desk / Phrase link` and `Margin / Citation chip` instances in each Line. A joined unit's rows on the screens follow `Desk / Briefing row`'s anatomy with each change's own lines, since an instance can't take another change's lines;
- a 2fr to 3fr grid can't be drawn, so `Delivery / Before and After` uses fixed 328 and 492 columns at the desk's body width;
- line-height variables are in pixels, so ratio line heights are stored as literals, and easing curves are stored as `cubic-bezier()` strings;
- text can't be truncated at its start, so a folder that the code cuts from the left (an untitled unit's row in the rail) is written already cut;
- nothing scrolls, so a bounded list (a long lane group in the rail) is drawn as a clipped list;
- nothing in the file animates, so motion lives in the motion sheet and the Rules.

## Design principles

### The design ethos

| Principle | In practice |
|---|---|---|
| **Less is more** | Every element must carry information the reader acts on. Cut repeated terms, captions and meta. Consolidate rather than add. |
| **No self-describing copy** | No provenance lines or captions that narrate the mechanism, such as "Prepared by the harness", "Built from the graph…" or "From the context margin". Use the source's own words, such as a ticket's "Done when", and the [vocabulary](../../vocabulary.md) nouns. Conclusions like "2 of 3 not done" are computed from the data. |
| **Show, don't tell** | Prefer a visual to an explanation, in the UI and in how work is presented for a decision. |
| **Context stays out of the code until asked** | Context sits in the [context margin](../../vocabulary.md#surfaces) and opens in [disclosure layers](../../vocabulary.md#context-elements), L0 pin to L3 source sheet. The code never moves. |
| **Distinct identities, not more options** | Clarity comes from one consistent identity per kind. Human and agent differ by a single, consistent avatar identity, not by a growing set of visual treatments. |
| **Never assume the reader** | No inference of anyone's proficiency or preferences. The [review delivery](../../vocabulary.md#surfaces) stop comes only from the workspace setting or from the reader moving the dial. |
| **Layers behave like layers** | An open layer isolates what is beneath it, so hovers and other controls don't bleed through. Every separate visual layer dismisses the same way: a press outside, Escape (topmost layer first) or the trigger again. Use shadcn primitives for it. |
| **Hover is real hover** | A hint shows only on real pointer hover or on keyboard focus-visible, and goes away when the pointer leaves. |
| **One connection, one treatment** | Anything that links to code (a citation chip, a marker pin, a briefing link) hovers and lands the same way, so the eye connects context to its lines. |
| **Motion explains change** | Motion is purposeful, spring-first and phased: one movement for height, then contents, slightly staggered, with exits in reverse. It must never read as a "shutter" or show two states at once. Reduced motion is mandatory. |
| **Quiet until wanted** | Controls the reader rarely needs stay discreet and are toggled into view. For example, the delivery dial is a four-tick glyph in the unit title rather than a permanent row. |
| **Read-only reads as read-only** | Read-only units use a more muted palette, and still come with their surrounding context. |
| **Flat and calm** | No gradients, and no coloured edge rails to signal state. Use a tone shift, a full focus ring for keyboard, or a label. |
| **Best-in-class diff** | The diff is the heart of the desk. It builds on Pierre's diff work (our fork lives in `apps/neuve-web/packages/diffs`), with GitHub-grade affordances such as sticky file headers and drag-to-select line ranges. |

### Guidelines

#### Visual and interaction

- **Tokens.** Colour, type, spacing, radius, shadow and motion come from the tokens: [`globals.css`](../../apps/neuve-web/packages/ui/src/styles/globals.css), [`lib/motion.ts`](../../apps/neuve-web/packages/ui/src/lib/motion.ts) and the generated `tokens.css`. Figma binds to the same names. Literals are exceptions, each written down: the two deliberate literals and the four Pen-only tokens in [Pen versus code](figma/README.md#pen-versus-code), and the off-scale values and avatar id sizes in the [Figma file notes](figma/README.md#the-figma-file). The unbound 2px avatar padding is an open item.
- **Flat.** No gradients, and no coloured edge rails for state.
- **Light and dark, light by default.** Dark is the same screen with the dark theme on, never a separate drawing.
- **Contrast.** Text meets WCAG 1.4.3 and non-text marks (focus rings, hollow ticks, the "Follows default" outline) meet 1.4.11 at 3:1. Colour is never the only signal.
- **Marker identity.** Pins, previews, cards, source sheets and citation chips follow [context-markers.md](context-markers.md). Colour is reserved for kinds that ask something of the reader: magenta when a decision is needed, amber when evidence is missing or failed. A dashed edge marks transient context or unsaved work.
- **Review identity.** Identity is who, so each actor has one avatar, never altered by placement or state.
  - **People** are a chat bubble.
  - **Agents** are a rounded square in their role tint, with an antenna and a dashed outer edge. When a ring appears around an agent's comment pin, the antenna rises to clear it. A resolved agent comment drops the ring and keeps only the dashed edge.
  - **State** sits beside the avatar, never on it.

  The full identity is in [round 4.2](changes/round-4.md#review-identity-round-42).
- **Motion.** Motion uses `motion/react` with the neuve-motion springs, and transform and opacity only, never blur. On a stop change:
  - the height moves once;
  - contents follow 27.5ms apart;
  - exits play in reverse;
  - a quick return reverses from where things are;
  - the glyph's bars chain at 85% of the previous bar's travel.

  Values and storyboard: [round 6](changes/round-6.md#phased-choreography).
- **Copy.** Use vocabulary nouns. In UI copy a disposition is a *review*, and the harness's prepared one is a *suggested review*. The delivery stop names (Facts, Briefed, Explained, Guided) are still proposed: use them in copy and code, but don't add them to the vocabulary without approval.
- **Product rules from the rounds.**
  - Agree reads as your approval ([round 3](changes/round-3.md#shell-and-smaller-refinements)).
  - The lane decides the dock.
  - Guided never shows code.
  - A unit's language is provider data, never a shipped list ([round 4](changes/round-4.md)).

#### Code

Paths here are relative to `apps/neuve-web`.
- **Skills.** For UI and motion work, load `/interface-craft`, `/interface-design-guardrails` and `/neuve-motion`. Use `/shadcn-ui` primitives for layers, popovers and tooltips. Load `modern-web-guidance` for any web task. Put the same instructions in every brief to an agent doing UI work.
- **State** lives in jotai atoms, as [State](#state) describes. `useEffect` only where React's "You Might Not Need an Effect" justifies it, with a `// Effect:` comment.
- **Bun** as package manager and runtime, with the ten-day minimum release age and the short list of packages that may run install scripts, both set at the repository root ([`bunfig.toml`](../../bunfig.toml) and `trustedDependencies` in [`package.json`](../../package.json)). Exceptions need the user's approval.
- **Storybook** validates every state. Fixtures live in `packages/ui/src/fixtures`. Stories reuse the shared compositions in `packages/ui/src/neuve/story-kit` instead of rebuilding layouts. Plays exercise keyboard and pointer paths, including focus rings.
- **Scope.** UI work stays in the frontend and the BFF (`apps/web/src`) unless the user widens it.

#### State

These hold for the desk and for Ace. [The lint rule](../../apps/neuve-web/packages/ui/eslint/neuve-react-rules.js) bans `useState` and `useReducer`. A ref with a forced redraw, or a new hand-written store, is the same defect, and only review catches it. Copy from [Ace's Plan tab](../../apps/app/src/panels/plan.tsx).

- **A part's own state belongs to that copy of the part.** Make its atoms inside it, with `useMemo(() => atom(…), [])`. An atom made at the top of a file is one value for the whole page: two split tabs would share it, and it would still hold its last value when the part opens again. Atoms made in the part go when it does.
- **One state is one atom.** Values that only make sense together, such as sending, failed and why, are one atom that holds one named state at a time.
- **What the host tells Ace** is read with `useHostFact`, one atom per fact, all in [`host-facts.ts`](../../apps/app/src/host-facts.ts). Read only the facts the part shows: it draws again when one of those changes and not for the others. A parent that draws takes its children with it, so a panel inside the channel is also wrapped in `memo`.
- **A shared part** in [`packages/ui`](../../packages/ui) takes its values and actions from outside. It imports nothing from the app or its host.
- **A write before the part has mounted** can be missed: `useAtomValue` subscribes after the first draw and does not look again. Where something outside React can write that early, read with `useAtomValueRawSync` from `jotai/react`, as `useHostFact` does.

#### Figma

- **The lowest layer first.** Fix the atom or component, and the screens follow through their instances. Screens hold instances only. A detached copy is a defect unless a note gives the reason ([design-system.md](design-system.md#keeping-every-surface-in-step)).
- **The code wins** where Figma and the code differ, for both shape and motion. The limits Figma can't match are listed in [design-system.md](design-system.md#what-figma-cant-match).
- **One Figma-only variant**: `Desk / Rail lane row` with `Lane=Human-suggested, State=Expanded`. It exists because Figma won't rotate an icon inside an instance. Figma's other deliberate choices are listed in [figma/README.md](figma/README.md).
- **Never publish or share** the Figma library, and never touch other Figma files. This is a working rule of the Figma track; ask the user before changing it.
