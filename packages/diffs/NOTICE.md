# NOTICE

`@workspace/diffs` is a modified copy of **`@pierre/diffs`** 1.5.1 by The
Pierre Computer Company (<https://github.com/pierrecomputer/pierre>,
`packages/diffs`, upstream commit `228c5848583efb501ef5dbaf859a60eac3391ccb`), licensed under the Apache
License 2.0. The original license is kept unchanged in [`LICENSE.md`](LICENSE.md).
Each modified file carries its own prominent change notice for section 4(b)
of that license. This file records the source and the complete inventory.

Copyright for the original work remains with its authors. The modifications
below were made in 2026 for the Neuve web workspace and are distributed under
the same Apache-2.0 license.

## What was copied

The comparison uses all tracked files in upstream `packages/diffs/` at the
commit above, plus four files from upstream `apps/demo/src/mocks/` mapped to
`test/fixtures/`: `fileOld.txt`, `fileNew.txt`, `diff.patch` and
`fileConflictLarge.txt`. The three fixtures still kept are byte-identical to
upstream, so they carry no added notice. `LICENSE.md` is also byte-identical.
Generated files and installed dependencies are outside this inventory.

The comparison found 134 identical files, 50 modified files, 8 files added
by Neuve and 227 upstream files omitted from this copy. Two of the omitted
test files continue, cut down to the cases the review desk runs, under new
names: `test/editorWorkerPool.test.ts` as `test/workerDiffRendering.test.ts`
and `test/virtualizedEditorViewport.test.ts` as `test/FileDiff.codeScroll.test.ts`.
Both are listed with the modified files.

## Modified files

Every file below starts with a notice in this form:
`Modified by Neuve AI in 2026: <what changed>. See NOTICE.md.`
TypeScript and `tsconfig.json` use line comments, CSS uses a block comment,
and Markdown uses an HTML comment. `package.json` keeps valid JSON with the
notice in its first `_comment` field, since JSON does not support comments.
Existing upstream attribution and license text remain unchanged.

| File                                                | Change                                                                                                                                                                |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md`                                         | Document the fork and workspace commands.                                                                                                                             |
| `package.json`                                      | Adapt workspace exports, dependencies and scripts.                                                                                                                    |
| `src/components/FileDiff.ts`                        | Add overlay annotations, presentation controls and skeleton rows; remove the code editor integration and the merge conflict check.                                    |
| `src/components/VirtualizedFileDiff.ts`             | Position overlay annotations; read positions together; remove the code editor and CodeView integration and the members only CodeView read.                            |
| `src/components/Virtualizer.ts`                     | Read every position before any render; draw changed instances in the current window; keep the reader's line when the layout changes, and hold an element scrolled to. |
| `src/components/VirtulizerDevelopment.d.ts`         | Remove the CodeView instance type.                                                                                                                                    |
| `src/components/web-components.ts`                  | Add a placeholder slot before rendering.                                                                                                                              |
| `src/constants.ts`                                  | Remove the CodeView layout, scroll and file metrics defaults.                                                                                                         |
| `src/highlighter/languages/constants.ts`            | Remove the replaced language promise map.                                                                                                                             |
| `src/highlighter/languages/resolveLanguage.ts`      | Share language loading through SharedWork.                                                                                                                            |
| `src/highlighter/shared_highlighter.ts`             | Handle disposal during highlighter loading.                                                                                                                           |
| `src/index.ts`                                      | Export the annotation overlay manager; remove the code editor integration.                                                                                            |
| `src/managers/InteractionManager.ts`                | Add accessible expansion, commentable lines and controlled keyboard selection; remove the code editor integration.                                                    |
| `src/managers/ResizeManager.ts`                     | Expose the observed line number width.                                                                                                                                |
| `src/renderers/DiffHunksRenderer.ts`                | Add ranged review gutters, folds and gap controls; remove the code editor integration.                                                                                |
| `src/style.css`                                     | Style overlays, skeletons and ranged review rows; remove the code editor active-line and merge conflict rules.                                                        |
| `src/types.ts`                                      | Add overlay annotation and ranged review options; remove the code editor and CodeView types.                                                                          |
| `src/utils/areDiffLineAnnotationsEqual.ts`          | Compare annotation ids and anchor slots.                                                                                                                              |
| `src/utils/areOptionsEqual.ts`                      | Import file options without React; remove the code editor and CodeView options.                                                                                       |
| `src/utils/createSeparator.ts`                      | Add accessible expansion and hidden line ranges.                                                                                                                      |
| `src/utils/getDiffHunksRendererOptions.ts`          | Forward ranged review options.                                                                                                                                        |
| `src/utils/hast_utils.ts`                           | Render dual line numbers in unified gutters.                                                                                                                          |
| `src/utils/virtualDiffLayout.ts`                    | Remove the code editor's nearest-renderable-line lookup.                                                                                                              |
| `src/worker/WorkerPoolManager.ts`                   | Remove the unused cache eviction methods.                                                                                                                             |
| `test/DiffHunksRender.test.ts`                      | Check the renamed unchanged-lines label.                                                                                                                              |
| `test/FileDiff.codeScroll.test.ts`                  | Keep the FileDiff rendering and code column scroll cases of test/virtualizedEditorViewport.test.ts.                                                                   |
| `test/FileDiff.headerSlots.test.ts`                 | Remove the code editor tests.                                                                                                                                         |
| `test/FileDiff.partialHydration.test.ts`            | Remove the code editor tests.                                                                                                                                         |
| `test/FileDiff.rerenderInputs.test.ts`              | Remove the code editor tests.                                                                                                                                         |
| `test/FileDiff.workerRendering.test.ts`             | Remove the File half of the worker fallback case.                                                                                                                     |
| `test/InjectedRowHooks.test.ts`                     | Remove the merge conflict renderer case.                                                                                                                              |
| `test/InteractionManager.gutterUtility.test.ts`     | Remove the code editor active-line tests.                                                                                                                             |
| `test/README.md`                                    | Remove the sections about the code editor, CodeView, merge conflicts, SSR and shiki-stream.                                                                           |
| `test/VirtualizedFileDiff.partialHydration.test.ts` | Remove the code editor and CodeView tests; lay out through render() now that the CodeView layout pass is removed, except one case that uses prepareLayout.            |
| `test/VirtualizedFileDiff.setVisibility.test.ts`    | Measure the position before the replacement.                                                                                                                          |
| `test/Virtualizer.offscreenPlaceholder.test.ts`     | Remove the VirtualizedFile and code editor prediction cases.                                                                                                          |
| `test/Virtualizer.reconcileQueue.test.ts`           | Measure and render the fake instance separately.                                                                                                                      |
| `test/WorkerPoolManager.test.ts`                    | Register custom languages through RegisteredCustomLanguages now that registerCustomLanguage is removed.                                                               |
| `test/domHarness.ts`                                | Remove the CodeView helpers and platform detection reset.                                                                                                             |
| `test/hydration.test.ts`                            | Remove the File, VirtualizedFile and UnresolvedFile cases.                                                                                                            |
| `test/isAdditionLineRenderable.test.ts`             | Remove the code editor's nearest-renderable-line cases.                                                                                                               |
| `test/languageAttachment.test.ts`                   | Register custom languages through RegisteredCustomLanguages now that registerCustomLanguage is removed.                                                               |
| `test/mocks.ts`                                     | Load the relocated demo fixtures.                                                                                                                                     |
| `test/onPostRenderPhase.test.ts`                    | Remove the File, UnresolvedFile and CodeView cases.                                                                                                                   |
| `test/sharedHighlighter.test.ts`                    | Cover disposal during language loading.                                                                                                                               |
| `test/sparseLayoutCheckpoints.test.ts`              | Remove the VirtualizedFile cases; lay out through render() now that the CodeView layout pass is removed; drop the CodeView scroll anchor assertion.                   |
| `test/testUtils.ts`                                 | Add prepareLayout, which replaces the removed CodeView layout pass in layout tests.                                                                                   |
| `test/themeTypeUpdates.test.ts`                     | Remove the File and CodeView cases.                                                                                                                                   |
| `test/virtualFileMetricsPadding.test.ts`            | Remove the VirtualizedFile cases; lay out through render() now that the CodeView layout pass is removed.                                                              |
| `test/virtualizedFileDiffEstimatedHeights.test.ts`  | Remove the code editor and CodeView tests; prepare layout without CodeView; read height and render ranges without CodeView accessors.                                 |
| `test/workerDiffRendering.test.ts`                  | Keep the diff worker rendering cases of test/editorWorkerPool.test.ts.                                                                                                |
| `tsconfig.json`                                     | Configure standalone workspace typechecking.                                                                                                                          |

## Files added by Neuve

These files are Neuve additions, distributed under the same Apache-2.0
license as the package. They are listed explicitly here instead of adding
headers to them.

- `NOTICE.md`.
- `src/managers/AnnotationOverlayManager.ts`.
- `test/annotationOverlay.test.ts`.
- `test/commentableLines.test.ts`.
- `test/keyboardSelection.test.ts`.
- `test/rangedReview.test.ts`.
- `test/resolveLanguage.shared.test.ts`.
- `tsconfig.build.json`.

## What was removed

The following 227 upstream files are omitted. Neuve's React bindings live in
`apps/neuve-web/packages/ui` and `packages/ui` and keep their state in jotai; this copy keeps the vanilla DOM
and web component implementation. The build uses Bun rather than the
upstream pnpm, moon and tsdown setup. The copy also keeps only what the
review desk and Ace run: `FileDiff`, `VirtualizedFileDiff`, `Virtualizer`, the
patch and file parsers, the highlighter and its worker pool. Upstream's code
editor, multi-file `CodeView`, single-file `File` and `VirtualizedFile`
viewers, merge-conflict tooling, streaming tokenizer and their tests are
removed, as is the code editor integration inside `FileDiff`,
`VirtualizedFileDiff`, `DiffHunksRenderer` and `InteractionManager`. A later
sync from upstream skips these files.

### React bindings (21 files)

- `src/react/CodeView.tsx`.
- `src/react/EditContext.tsx`.
- `src/react/File.tsx`.
- `src/react/FileDiff.tsx`.
- `src/react/MultiFileDiff.tsx`.
- `src/react/PatchDiff.tsx`.
- `src/react/UnresolvedFile.tsx`.
- `src/react/Virtualizer.tsx`.
- `src/react/WorkerPoolContext.tsx`.
- `src/react/constants.ts`.
- `src/react/index.ts`.
- `src/react/jsx.d.ts`.
- `src/react/types.ts`.
- `src/react/utils/assignRef.ts`.
- `src/react/utils/renderDiffChildren.tsx`.
- `src/react/utils/renderFileChildren.tsx`.
- `src/react/utils/templateRender.tsx`.
- `src/react/utils/useFileDiffInstance.ts`.
- `src/react/utils/useFileInstance.ts`.
- `src/react/utils/useStableCallback.ts`.
- `src/react/utils/useUnresolvedFileInstance.ts`.

### Server rendering (6 files)

- `src/ssr/FileDiffReact.tsx`.
- `src/ssr/index.ts`.
- `src/ssr/preloadDiffs.ts`.
- `src/ssr/preloadFile.ts`.
- `src/ssr/preloadPatchFile.ts`.
- `src/ssr/renderHTML.ts`.

### Playwright suite (34 files)

- `test/e2e/annotations.pw.ts`.
- `test/e2e/check-playwright-binary.ts`.
- `test/e2e/code-view-annotations.pw.ts`.
- `test/e2e/code-view-prediction.pw.ts`.
- `test/e2e/conflict.pw.ts`.
- `test/e2e/diff-render.pw.ts`.
- `test/e2e/e2e-globals.d.ts`.
- `test/e2e/edit-collapsed.pw.ts`.
- `test/e2e/edit-rewrite.pw.ts`.
- `test/e2e/edit.pw.ts`.
- `test/e2e/file-states.pw.ts`.
- `test/e2e/find-replace.pw.ts`.
- `test/e2e/fixtures/annotations.html`.
- `test/e2e/fixtures/code-view-annotations.html`.
- `test/e2e/fixtures/code-view-prediction.html`.
- `test/e2e/fixtures/conflict.html`.
- `test/e2e/fixtures/diff-render.html`.
- `test/e2e/fixtures/edit-collapsed.html`.
- `test/e2e/fixtures/edit.html`.
- `test/e2e/fixtures/editable.html`.
- `test/e2e/fixtures/file-states.html`.
- `test/e2e/fixtures/index.html`.
- `test/e2e/fixtures/line-select.html`.
- `test/e2e/fixtures/markers.html`.
- `test/e2e/fixtures/selection-action-edges.html`.
- `test/e2e/fixtures/selection-action.html`.
- `test/e2e/fixtures/theme.html`.
- `test/e2e/line-select.pw.ts`.
- `test/e2e/markers.pw.ts`.
- `test/e2e/multi-edit.pw.ts`.
- `test/e2e/playwright.config.ts`.
- `test/e2e/selection-action.pw.ts`.
- `test/e2e/theme.pw.ts`.
- `test/e2e/vite.config.ts`.

### Other tests and tooling (12 files)

- `benchmarks/CSS_PERFORMANCE_BENCHMARK.md`.
- `moon.yml`.
- `scripts/benchmarkEditorPieceTable.ts`.
- `scripts/benchmarkEditorTokenizer.ts`.
- `scripts/benchmarkParseMergeConflictDiffFromFile.ts`.
- `test/preloadAnnotations.test.ts`.
- `test/preloadDiffs.optionalSides.test.ts`.
- `test/preloadThemeType.test.ts`.
- `test/reactCodeViewEditorOptions.test.ts`.
- `test/reactEditorOptions.test.ts`.
- `test/reactPartialHydration.test.ts`.
- `tsdown.config.ts`.

### Code editor (24 files)

- `src/editor/EditStateManager.ts`.
- `src/editor/cloneRetainedDiffSessionSnapshot.ts`.
- `src/editor/command.ts`.
- `src/editor/editPrediction.ts`.
- `src/editor/editStack.ts`.
- `src/editor/editor.css`.
- `src/editor/editor.ts`.
- `src/editor/languages.ts`.
- `src/editor/lineAnnotations.ts`.
- `src/editor/marker.ts`.
- `src/editor/matchBrackets.ts`.
- `src/editor/pieceTable.ts`.
- `src/editor/platform.ts`.
- `src/editor/popover.ts`.
- `src/editor/searchPanel.ts`.
- `src/editor/selection.ts`.
- `src/editor/selectionAction.ts`.
- `src/editor/sprite.ts`.
- `src/editor/textDocument.ts`.
- `src/editor/textDocumentChangeTransaction.ts`.
- `src/editor/textMeasure.ts`.
- `src/editor/tokenizer.ts`.
- `src/editor/types.ts`.
- `src/editor/utils.ts`.

### Viewers, merge conflicts and streaming (46 files)

- `src/components/CodeView.ts`.
- `src/components/File.ts`.
- `src/components/FileStream.ts`.
- `src/components/UnresolvedFile.ts`.
- `src/components/VirtualizedFile.ts`.
- `src/edit/index.ts`.
- `src/highlighter/languages/registerCustomLanguage.ts`.
- `src/renderers/FileRenderer.ts`.
- `src/renderers/UnresolvedFileHunksRenderer.ts`.
- `src/shiki-stream/index.ts`.
- `src/shiki-stream/stream.ts`.
- `src/shiki-stream/tokenizer.ts`.
- `src/shiki-stream/types.ts`.
- `src/utils/annotationHelpers.ts`.
- `src/utils/applyLineTextWithNewline.ts`.
- `src/utils/areFileTargetsEqual.ts`.
- `src/utils/areLineAnnotationsEqual.ts`.
- `src/utils/areManagedSnapshotsEqual.ts`.
- `src/utils/areMergeConflictActionsEqual.ts`.
- `src/utils/areWorkerStatsEqual.ts`.
- `src/utils/createCodeViewHeaderFooterHostElement.ts`.
- `src/utils/createRowNodes.ts`.
- `src/utils/createSpanNodeFromToken.ts`.
- `src/utils/createStyleElement.ts`.
- `src/utils/diffAcceptRejectHunk.ts`.
- `src/utils/editSessionAnnotations.ts`.
- `src/utils/editSessionHunks.ts`.
- `src/utils/getFileRendererOptions.ts`.
- `src/utils/getLineEndingType.ts`.
- `src/utils/getMergeConflictActionSlotName.ts`.
- `src/utils/getMergeConflictLineTypes.ts`.
- `src/utils/getSingularPatch.ts`.
- `src/utils/guardWebKitScrollDuringRebuild.ts`.
- `src/utils/lineAnnotationIdentity.ts`.
- `src/utils/normalizeDiffResolution.ts`.
- `src/utils/parseLineType.ts`.
- `src/utils/parseMergeConflictDiffFromFile.ts`.
- `src/utils/platform.ts`.
- `src/utils/prefersReducedMotion.ts`.
- `src/utils/resolveConflict.ts`.
- `src/utils/resolveRegion.ts`.
- `src/utils/roundToDevicePixel.ts`.
- `src/utils/setLanguageOverride.ts`.
- `src/utils/trimPatchContext.ts`.
- `src/utils/updateDiffHunks.ts`.
- `src/worker/worker-portable.ts`.

### Their tests and fixtures (84 files)

- `test/CodeView.collapsed.test.ts`.
- `test/CodeView.diffIndicators.test.ts`.
- `test/CodeView.edit.test.ts`.
- `test/CodeView.editHighlightCache.test.ts`.
- `test/CodeView.editPrediction.test.ts`.
- `test/CodeView.elementPooling.test.ts`.
- `test/CodeView.headerFooter.test.ts`.
- `test/CodeView.highlighterReady.test.ts`.
- `test/CodeView.interactionOptions.test.ts`.
- `test/CodeView.optionPrototype.test.ts`.
- `test/CodeView.partialHydration.test.ts`.
- `test/CodeView.pointerEvents.test.ts`.
- `test/CodeView.rangeScroll.test.ts`.
- `test/CodeView.removeItem.test.ts`.
- `test/CodeView.scrollAnchoring.test.ts`.
- `test/CodeView.updateItemId.test.ts`.
- `test/CodeView.workerPoolReady.test.ts`.
- `test/CodeView.workerRendering.test.ts`.
- `test/DiffHunksRenderer.editHighlightCache.test.ts`.
- `test/DiffHunksRendererRecompute.test.ts`.
- `test/File.editSessionOwnership.test.ts`.
- `test/File.headerSlots.test.ts`.
- `test/File.partialRender.test.ts`.
- `test/FileDiff.editSessionOwnership.test.ts`.
- `test/FileDiff.unifiedEditSeparators.test.ts`.
- `test/FileRenderer.ast.test.ts`.
- `test/FileRenderer.test.ts`.
- `test/UnresolvedFile.sequentialResolve.test.ts`.
- `test/VirtualizedFile.fileSwap.test.ts`.
- `test/VirtualizedFile.setVisibility.test.ts`.
- `test/__snapshots__/FileRenderer.test.ts.snap`.
- `test/__snapshots__/parseMergeConflictDiffFromFile.test.ts.snap`.
- `test/__snapshots__/trimPatchContext.test.ts.snap`.
- `test/advancedStickySpecs.test.ts`.
- `test/annotationHelpers.test.ts`.
- `test/diffAcceptRejectHunk.test.ts`.
- `test/editSessionHunks.test.ts`.
- `test/editStateManager.test.ts`.
- `test/editorActiveLineHighlight.test.ts`.
- `test/editorApplyEdits.test.ts`.
- `test/editorBracketMatch.test.ts`.
- `test/editorCarets.test.ts`.
- `test/editorClipboard.test.ts`.
- `test/editorCollapsedEdit.test.ts`.
- `test/editorCommand.test.ts`.
- `test/editorComment.test.ts`.
- `test/editorComposition.test.ts`.
- `test/editorDiffActiveLineHighlight.test.ts`.
- `test/editorDiffEmptyDocument.test.ts`.
- `test/editorDisplayOptionResync.test.ts`.
- `test/editorEditStack.test.ts`.
- `test/editorFoldNavigation.test.ts`.
- `test/editorLineAnnotations.test.ts`.
- `test/editorMarkerPopover.test.ts`.
- `test/editorPieceTable.test.ts`.
- `test/editorPoolTheme.test.ts`.
- `test/editorPopover.test.ts`.
- `test/editorPrediction.test.ts`.
- `test/editorPredictionLayout.test.ts`.
- `test/editorPublicApi.test.ts`.
- `test/editorRecycle.test.ts`.
- `test/editorRenderUpdateLifecycle.test.ts`.
- `test/editorSearchPanel.test.ts`.
- `test/editorSelection.test.ts`.
- `test/editorSelectionAction.test.ts`.
- `test/editorState.test.ts`.
- `test/editorTestUtils.ts`.
- `test/editorTextDocument.test.ts`.
- `test/editorTextMeasure.test.ts`.
- `test/editorTokenizer.test.ts`.
- `test/editorVirtualizedEdit.test.ts`.
- `test/editorVirtualizedReveal.test.ts`.
- `test/editorWorkerPool.test.ts`.
- `test/editorWrapCaretPosition.test.ts`.
- `test/fixtures/fileConflictLarge.txt`.
- `test/getMergeConflictLineTypes.test.ts`.
- `test/parseMergeConflictDiffFromFile.test.ts`.
- `test/trim.patch`.
- `test/trimPatchContext.test.ts`.
- `test/updateDiffHunks.test.ts`.
- `test/virtualizedApplyDocumentChange.test.ts`.
- `test/virtualizedColdStartEdit.test.ts`.
- `test/virtualizedEditorViewport.test.ts`.
- `test/virtualizedFileLayout.test.ts`.

## Build and tooling

- pnpm + moon + tsdown → bun. The package is consumed as TypeScript
  source (`exports` → `src/*.ts`; Vite bundles it, including the worker via
  `?worker`). `typecheck` also emits declarations to `dist/types` for
  consumers' `tsc`. Tests still run with `bun test`.

## Functional modifications

The file inventory above covers every modification. Local `NEUVE FORK`
comments also describe some of the changes inside the implementation.

1. **Overlay annotation layer** (`annotationLayout: 'overlay'`).
   - New `src/managers/AnnotationOverlayManager.ts`: a positioned layer in the
     shadow root, beside the code, with one item per anchor (side + line),
     per-annotation pin and body slots, a single shared hint slot, collision
     stacking (downward, then contained inside the host), and state: one
     expanded annotation (isolation: other items dimmed, `inert`, no pointer;
     optional page-wide isolation), dismissed annotations (body collapses to
     the pin), dismiss/reopen all, hint. Alignment and the update triggers are
     documented at the top of that file.
   - `src/components/FileDiff.ts`: in overlay mode the hunks renderer gets no
     annotations, so no annotation rows exist and code rows never shift;
     annotation changes no longer force a code re-render; new public methods
     (`expandAnnotation`, `dismissAnnotation`, `reopenAnnotation`,
     `dismissAllAnnotations`, `reopenAllAnnotations`, `showAnnotationHint`,
     `hideAnnotationHint`, `setAnnotationOverlayState`,
     `getAnnotationOverlayState`, `getAnnotationOverlayLayout`,
     `layoutAnnotationOverlay`) and options (`annotationLayout`,
     `annotationOverlay`, `renderAnnotationPin`).
   - `src/components/VirtualizedFileDiff.ts`: places items for rows outside
     the render window from `getLinePosition()`; overlay annotations do not
     force re-renders or count as a file-annotation row.
   - `src/types.ts`: optional `id` on `DiffLineAnnotation` (also compared in
     `areDiffLineAnnotationsEqual`).
   - `src/style.css`: overlay layer styles (geometry via
     `--diffs-overlay-*` custom properties, L0 underline, expanded and
     active anchor rings, reduced-motion fallbacks).
   - Sticky expanded content: the expanded item runs from its
     anchor to the host bottom (`--diffs-overlay-item-top`, set by the
     manager) so a host can make its card `position: sticky` and cap it at
     the viewport; the item is stacked at its pin-row height, and only
     slotted content takes pointer events.
2. **Keyboard access to hunk expansion.** Expand buttons are focusable with an
   accessible name (`src/utils/createSeparator.ts`) and activate on
   Enter/Space (`src/managers/InteractionManager.ts`).
3. **Tests.** `test/annotationOverlay.test.ts` covers the overlay layer and
   `test/rangedReview.test.ts` the ranged review presentation (item 4). The
   retained upstream tests pass; one is extended:
   `test/DiffHunksRender.test.ts` keeps its "0 unmodified lines" negative
   check and adds "0 unchanged lines", since item 4 renames the separator
   wording and the upstream check alone could no longer fail.
4. **Ranged review presentation.**
   - `unifiedLineNumbers: 'both'`: the unified gutter shows the old and the
     new line number side by side (`src/utils/hast_utils.ts`
     `createGutterItem`, `src/renderers/DiffHunksRenderer.ts`).
   - `hunkFolds`: a fold renders one slotted row above its hunk
     (`createFoldCell`); collapsed, the hunk's rows are skipped; read-only,
     they carry `data-read-only`. For the non-virtualized `FileDiff` only.
   - `FileDiff.setPresentation()` updates folds, `expandUnchanged` and a
     host-owned gap expansion map (`DiffHunksRenderer.applyExpandedHunks`)
     without rebuilding the instance or re-highlighting.
   - Overlay: `DiffLineAnnotation.anchorSlot` places an item at the row
     holding a slot (a fold row or a custom hunk separator); the
     `landing` state tags a range `data-overlay-land` (`a`/`b` restart the
     tint, `static` holds it). The range highlight, the engaged outline and
     the landing each fade as one box: the code root carries their amounts
     (registered `--diffs-overlay-*` numbers, animated once per change) and
     the rows mix their tint by them; lines a layer just left are tagged
     `-leaving` and fade out under the current tint.
   - Skeleton rows: virtualizer buffers show numbered skeleton rows next to
     the rendered window (`FileDiff.fillSkeleton`) and a masked bar pattern
     beyond (`--diffs-skeleton-color`), breathing on opacity; the
     `diffs-container` element has a `placeholder` slot shown until the
     renderer's first output (`src/components/web-components.ts`).
   - CSS hooks: `--diffs-content-buffer-image` / `-color` and
     `--diffs-gutter-buffer-color` replace the split view's hatched missing
     side; a 140ms box-shadow transition on rows no overlay layer paints
     (selection, anchor rings); the landing keyframes on the code root
     (`--diffs-overlay-land`).
   - `HunkFold.row: false`: the read-only decoration without a fold row, for
     virtualized renders (the virtual layout cannot estimate a host row).
   - Separator label: "N unchanged lines" instead of
     "unmodified", and `data-hidden-range` ("L12–30") on the count with the
     new-side lines still hidden, computed in `processDiffResult` from the
     hunk and its expansion region (leading gaps open from both ends, the
     trailing gap from its top). The directional up/down/both expand buttons
     and "Expand all" are unchanged: the Neuve host restyles them to its gap
     row, but plain-file separators keep Pierre's directional controls while
     owned-range gap rows (host-rendered) have one control that opens 20
     lines downward. That difference is accepted.
5. **Commentable lines.** A new
   `isLineCommentable(point)` option (`src/managers/InteractionManager.ts`,
   passed through `pluckInteractionOptions`) says which lines can take a
   comment. When it is set:
   - a focused line number that can't is named just "Line N" (with
     "(removed)" on deletions); one that can keeps "Line N. Enter to comment,
     Shift+Arrow to extend.";
   - the gutter utility ("+") never shows on such a line, whether placed by
     hover, focus or a selection (`showUtilityOnLine`);
   - no selection covers such a line. A press or Space there clears the
     selection; Enter or C there commits the selection only right after
     a clamped Shift+Arrow (focus just past it), otherwise nothing; a plain
     arrow, a press, Space, Escape or any other selection change ends that. Shift+↑/↓, pointer and
     touch selection and a gutter utility drag stop at the last commentable
     line from their anchor (none when the anchor can't take a comment);
     crossing to the other side keeps extending the anchor's side, in row
     order, up to the target row;
   - ↑/↓ still move focus between every line.
     Unset, behaviour is unchanged. `test/commentableLines.test.ts` covers it.
6. **Keyboard selection with a controlled host**, in
   `src/managers/InteractionManager.ts`:
   - Shift+↑/↓ extends from a kept keyboard anchor (set by Space or the
     first extension, kept while it is still an end of the selection), not
     from the range's `start`. A host that echoes the selection back with
     its top line first no longer turns extending upward into shrinking.
   - When a render replaces the focused line number and focus falls to the
     page, `setup()` focuses the same line's new cell as the gutter's tab
     stop (`restoreGutterFocus`). Focus the reader moved elsewhere,
     including to the page, is left alone.
     `test/keyboardSelection.test.ts` covers both.

7. **Language loading and highlighter disposal.**
   `src/highlighter/languages/resolveLanguage.ts` uses Records' `SharedWork`
   for concurrent requests, replacing the promise map in
   `src/highlighter/languages/constants.ts`.
   `test/resolveLanguage.shared.test.ts` covers shared loading and retry.
   `src/highlighter/shared_highlighter.ts` detaches an instance before
   disposal and restarts callers whose instance was disposed during loading;
   `test/sharedHighlighter.test.ts` adds the disposal regression case.
8. **Test isolation and fixture paths.** `test/mocks.ts` reads the identical
   demo data from `test/fixtures/` in this package.
9. **Removed code the desk never runs.** See "What was removed". Kept tests
   that covered both kept and removed components lose only the removed
   components' cases; layout tests that used `CodeView`'s layout pass as
   setup call `prepareLayout` in `test/testUtils.ts`.

## Not verified

- Split view with the overlay layer.
