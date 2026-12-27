<!-- Modified by Neuve AI in 2026: document the fork and workspace commands. See NOTICE.md. -->

# @workspace/diffs

Neuve's fork of `@pierre/diffs`, the [Diffs](https://diffs.com) library by
[The Pierre Computer Company](https://pierre.computer). It renders diffs with
vanilla DOM and web components. The React bindings are separate and both use
Jotai. The review desk uses
[`apps/neuve-web/packages/ui`](../../apps/neuve-web/packages/ui) and Ace uses
[`packages/ui`](../ui).

This copy keeps only what the review desk and Ace run, which is `FileDiff`,
`VirtualizedFileDiff`, `Virtualizer`, the patch and file parsers, the
highlighter and its worker pool. Upstream syncs preserve this boundary.

The fork adds an overlay annotation layer. With `annotationLayout: 'overlay'`,
annotations render beside the code, one can be expanded at a time, and nearby
annotations stack. See
[`AnnotationOverlayManager.ts`](src/managers/AnnotationOverlayManager.ts).

## Commands

Run these from the repository root. The typecheck also emits declarations.

```sh
bun run --filter @workspace/diffs test
bun run --filter @workspace/diffs typecheck
```

## Tests

- Use `installDom` from the shared `domHarness.ts` for tests that need a DOM.
- Prefer the compact behavior projections in `testUtils.ts` to large snapshots.
- Mark a known bug with `test.failing`. The test fails once the bug is fixed,
  which signals that the marker should be removed.

## License

Apache 2.0. See [`LICENSE.md`](LICENSE.md) for the terms and
[`NOTICE.md`](NOTICE.md) for attribution.
