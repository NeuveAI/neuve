<!-- Modified by Neuve AI in 2026: remove the sections about the code editor, CodeView, merge conflicts, SSR and shiki-stream. See NOTICE.md. -->

# @pierre/diffs tests

Run from this package directory:

```bash
AGENT=1 bun test
```

## Conventions

- Shared DOM bootstrap lives in `domHarness.ts` (`installDom` always installs
  the same superset of globals — per-file subsets drifted in the past).
- Shared assertion/projection helpers live in `testUtils.ts`. Prefer asserting
  behavioral projections (`projectColumn`, `rowDigests`, `hunkDigest`,
  `annotationProjection`) over snapshotting whole render results.
- Snapshot policy: every snapshot should be a compact projection of just the
  behavior its test owns, small enough to review line by line. When a snapshot
  fails, read the diff — do not reflexively `bun test -u`.
- `test.failing(...)` marks a **known bug**: the test encodes the _correct_
  expected behavior and currently fails. When the bug is fixed, `bun test` will
  report the test as unexpectedly passing — remove the `.failing` modifier then.
  `DIVERGENCE:` comments pin places where this package intentionally (or at
  least knowingly) behaves differently from an alternative it was compared
  against; those tests pin _our_ behavior and document the difference — they are
  decisions, not bugs. `KNOWN BUG:` comments accompany every `test.failing` with
  the root cause.

## Known coverage gaps (confirmed by the 2026-06 test audit)

Important behaviors that currently have no direct tests, in rough priority
order. If you touch one of these areas, consider adding the missing coverage:

- **WorkerPoolManager pipeline** (`src/worker/WorkerPoolManager.ts`): task
  routing, result caching by cacheKey, stale-response gating after
  `setRenderOptions`, error fallback freeing the worker, init-failure fallback
  to the shared highlighter. Only the terminate-during-initialize paths are
  tested.
- **ScrollSyncManager**: split-diff horizontal scroll synchronization.
- **Virtualizer / ReducedVirtualizer** (`src/managers/`): the real scroll
  window, visibility, and height-reconciliation anchoring (component tests stub
  the virtualizer).
- **Mouse-driven line selection** (`src/managers/InteractionManager.ts`): drag,
  shift-click extension, single-line unselect.
- **getFiletypeFromFileName**: filename → language detection and the custom
  extension registry.
- **Interaction option updates, disable direction**: only the enable direction
  of `setOptions` interaction toggles is covered.
- **getMeasuredScrollbarGutter**: the namesake measurement function of the
  scrollbar-gutter CSS helpers.
- **createFileHeaderElement**: diff metadata counts and change-type rendering
  branches.
- **DOM virtualization buffers** (`data-virtualizer-buffer`): created by
  FileDiff `applyBuffers` on live DOM; no test asserts them anywhere.
