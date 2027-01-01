// Modified by Neuve AI in 2026: remove the code editor and CodeView tests; lay out through render() now that the CodeView layout pass is removed, except one case that uses prepareLayout. See NOTICE.md.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createTwoFilesPatch } from 'diff';

import { disposeHighlighter, parseDiffFromFile, parsePatchFiles } from '../src';
import { VirtualizedFileDiff } from '../src/components/VirtualizedFileDiff';
import type { Virtualizer } from '../src/components/Virtualizer';
import type { FileContents, FileDiffMetadata } from '../src/types';
import { installDom, wait } from './domHarness';
import { assertDefined, createDeferred, prepareLayout } from './testUtils';
import { installAnimationFramePolyfill } from './workerPoolHarness';

let restoreAnimationFrame: (() => void) | undefined;

beforeAll(() => {
  restoreAnimationFrame = installAnimationFramePolyfill();
});

afterAll(async () => {
  restoreAnimationFrame?.();
  await disposeHighlighter();
});

class TestVirtualizedFileDiff extends VirtualizedFileDiff<undefined> {
  getExpandedHunkForTest(index: number) {
    return this.hunksRenderer.getExpandedHunk(index);
  }

  getPendingFileLoadPromiseForTest() {
    return this.pendingFiles?.promise;
  }
}

function createVirtualizer(visible = true): {
  virtualizer: Virtualizer;
  instanceChangedCalls: { layoutDirty: boolean }[];
} {
  const instanceChangedCalls: { layoutDirty: boolean }[] = [];
  const virtualizer = {
    config: { resizeDebugging: false },
    type: 'simple',
    connect() {},
    disconnect() {},
    getOffsetInScrollContainer() {
      return 0;
    },
    getWindowSpecs() {
      return { top: 0, bottom: 1000 };
    },
    instanceChanged(_instance: unknown, layoutDirty: boolean) {
      instanceChangedCalls.push({ layoutDirty });
    },
    markDOMDirty() {},
    requestHeightReconcile() {},
    isInstanceVisible() {
      return visible;
    },
  } as unknown as Virtualizer;

  return { virtualizer, instanceChangedCalls };
}

function parseSinglePartialFile(patch: string): FileDiffMetadata {
  const file = parsePatchFiles(patch, 'partial', true)[0]?.files[0];
  assertDefined(file, 'expected patch to contain one file');
  expect(file.isPartial).toBe(true);
  return file;
}

function createPartialChange(name = 'partial.txt'): {
  oldFile: FileContents;
  newFile: FileContents;
  partial: FileDiffMetadata;
} {
  const oldFile: FileContents = {
    name,
    contents: ['keep 1\n', 'old value\n', 'keep 3\n', 'keep 4\n'].join(''),
    cacheKey: `${name}:old`,
  };
  const newFile: FileContents = {
    name,
    contents: ['keep 1\n', 'new value\n', 'keep 3\n', 'keep 4\n'].join(''),
    cacheKey: `${name}:new`,
  };
  const partial = parseSinglePartialFile(
    createTwoFilesPatch(
      oldFile.name,
      newFile.name,
      oldFile.contents,
      newFile.contents,
      undefined,
      undefined,
      { context: 0 }
    )
  );
  expect(partial.hunks[0]?.collapsedBefore).toBeGreaterThan(0);
  return { oldFile, newFile, partial };
}

function createPartialPureRename(): {
  newFile: FileContents;
  partial: FileDiffMetadata;
} {
  const partial = parseSinglePartialFile(
    [
      'diff --git a/old-name.txt b/new-name.txt\n',
      'similarity index 100%\n',
      'rename from old-name.txt\n',
      'rename to new-name.txt\n',
    ].join('')
  );
  const newFile: FileContents = {
    name: 'new-name.txt',
    contents: 'alpha\nbeta\n',
    cacheKey: 'rename:new',
  };
  expect(partial.type).toBe('rename-pure');
  expect(partial.hunks).toEqual([]);
  return { newFile, partial };
}

async function waitForHydrated(
  instance: VirtualizedFileDiff<undefined>
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (instance.fileDiff?.isPartial === false) {
      return;
    }
    await wait(10);
  }
  throw new Error('Timed out waiting for virtualized partial diff hydration');
}

// NEUVE FORK: the review desk opens lines as upstream does, and Ace in place.
test.each([
  ['the reader keeps their line and the count opens both ends', false],
  ['in place, the row stays and its count opens one end', true],
])('opening unchanged lines: %s', async (_, expandInPlace) => {
  const { cleanup } = installDom();
  let instance: TestVirtualizedFileDiff | undefined;
  try {
    const lines = Array.from({ length: 100 }, (_, line) => `line ${line}\n`);
    const { virtualizer } = createVirtualizer();
    const kept: HTMLElement[] = [];
    virtualizer.keepAbove = (_, row) => void kept.push(row);
    const fileContainer = document.createElement('div');
    instance = new TestVirtualizedFileDiff(
      {
        disableFileHeader: true,
        hunkSeparators: 'line-info',
        expansionLineCount: 20,
        expandInPlace,
      },
      virtualizer
    );
    const edited = lines.with(9, 'first\n').with(89, 'last\n');
    instance.render({
      fileContainer,
      fileDiff: parseDiffFromFile(
        { name: 'a.txt', contents: lines.join('') },
        { name: 'a.txt', contents: edited.join('') }
      ),
    });
    const gap = '[data-content] [data-expand-index="1"]';
    const count = () =>
      fileContainer.shadowRoot?.querySelector<HTMLElement>(
        `${gap} [data-unmodified-lines]`
      );
    instance.setVisibility(true);
    // The first draw waits for the highlighter.
    for (let turn = 0; count() == null && turn < 50; turn++) {
      instance.rerender();
      instance.onRender();
      await wait(10);
    }
    count()!.click();
    expect(instance.getExpandedHunkForTest(1)).toEqual({
      fromStart: 20,
      fromEnd: expandInPlace ? 0 : 20,
    });
    expect(kept).toHaveLength(expandInPlace ? 1 : 0);
  } finally {
    instance?.cleanUp();
    cleanup();
  }
});

describe('VirtualizedFileDiff partial hydration', () => {
  test('expandHunk hydrates once, preserves expansion state, and marks layout dirty', async () => {
    const { cleanup } = installDom();
    let instance: TestVirtualizedFileDiff | undefined;
    try {
      const { oldFile, newFile, partial } = createPartialChange();
      const loadedContents = { oldFile, newFile };
      const deferred = createDeferred<typeof loadedContents>();
      const virtualizerState = createVirtualizer();
      let loadCalls = 0;
      instance = new TestVirtualizedFileDiff(
        {
          disableFileHeader: true,
          loadDiffFiles: (fileDiff) => {
            loadCalls++;
            expect(fileDiff).toBe(partial);
            return deferred.promise;
          },
        },
        virtualizerState.virtualizer
      );

      instance.render({ fileDiff: partial });
      instance.expandHunk(0, 'down', 1);
      instance.expandHunk(0, 'up', 1);

      expect(loadCalls).toBe(1);
      expect(instance.fileDiff).toBe(partial);
      expect(instance.fileDiff?.isPartial).toBe(true);
      expect(instance.getExpandedHunkForTest(0)).toEqual({
        fromStart: 1,
        fromEnd: 1,
      });
      expect(virtualizerState.instanceChangedCalls).toEqual([
        { layoutDirty: true },
        { layoutDirty: true },
      ]);

      deferred.resolve(loadedContents);
      await waitForHydrated(instance);

      expect(instance.fileDiff).toBe(partial);
      expect(instance.fileDiff?.isPartial).toBe(false);
      expect(instance.fileDiff?.additionLines).toEqual([
        'keep 1\n',
        'new value\n',
        'keep 3\n',
        'keep 4\n',
      ]);
      expect(instance.fileDiff?.deletionLines).toEqual([
        'keep 1\n',
        'old value\n',
        'keep 3\n',
        'keep 4\n',
      ]);
      expect(instance.getExpandedHunkForTest(0)).toEqual({
        fromStart: 1,
        fromEnd: 1,
      });
      expect(virtualizerState.instanceChangedCalls.at(-1)).toEqual({
        layoutDirty: true,
      });
      expect(virtualizerState.instanceChangedCalls).toHaveLength(3);
      const hydratedInstanceFileDiff = instance.fileDiff;
      assertDefined(
        hydratedInstanceFileDiff,
        'expected VirtualizedFileDiff to keep hydrated file diff'
      );
    } finally {
      instance?.cleanUp();
      cleanup();
    }
  });

  test('expanding the synthetic bottom hunk starts hydration and marks layout dirty', async () => {
    const { cleanup } = installDom();
    let instance: TestVirtualizedFileDiff | undefined;
    try {
      const { oldFile, newFile, partial } = createPartialChange();
      const loadedContents = { oldFile, newFile };
      const deferred = createDeferred<typeof loadedContents>();
      const virtualizerState = createVirtualizer();
      let loadCalls = 0;
      instance = new TestVirtualizedFileDiff(
        {
          disableFileHeader: true,
          loadDiffFiles: (fileDiff) => {
            loadCalls++;
            expect(fileDiff).toBe(partial);
            return deferred.promise;
          },
        },
        virtualizerState.virtualizer
      );

      instance.render({ fileDiff: partial });
      instance.expandHunk(partial.hunks.length, 'up', 1);
      instance.expandHunk(partial.hunks.length, 'up', 1);

      expect(loadCalls).toBe(1);
      expect(instance.fileDiff).toBe(partial);
      expect(instance.fileDiff?.isPartial).toBe(true);
      expect(instance.getExpandedHunkForTest(partial.hunks.length)).toEqual({
        fromStart: 2,
        fromEnd: 0,
      });
      expect(virtualizerState.instanceChangedCalls).toEqual([
        { layoutDirty: true },
        { layoutDirty: true },
      ]);

      deferred.resolve(loadedContents);
      await waitForHydrated(instance);

      expect(instance.fileDiff).toBe(partial);
      expect(instance.fileDiff?.isPartial).toBe(false);
      expect(virtualizerState.instanceChangedCalls.at(-1)).toEqual({
        layoutDirty: true,
      });
      expect(virtualizerState.instanceChangedCalls).toHaveLength(3);
    } finally {
      instance?.cleanUp();
      cleanup();
    }
  });

  test('ignores stale loader results after the prepared diff changes', async () => {
    let instance: TestVirtualizedFileDiff | undefined;
    try {
      const { oldFile, newFile, partial } = createPartialChange('first.txt');
      const nextDiff = parseDiffFromFile(
        { name: 'second.txt', contents: 'before\n' },
        { name: 'second.txt', contents: 'after\n' }
      );
      const deferred = createDeferred<{
        oldFile: FileContents;
        newFile: FileContents;
      }>();
      const virtualizerState = createVirtualizer();
      instance = new TestVirtualizedFileDiff(
        {
          disableFileHeader: true,
          loadDiffFiles: () => deferred.promise,
        },
        virtualizerState.virtualizer
      );

      prepareLayout(instance, partial, 0);
      instance.expandHunk(0, 'down', 1);
      prepareLayout(instance, nextDiff, 0);

      deferred.resolve({ oldFile, newFile });
      await wait(10);

      expect(instance.fileDiff).toBe(nextDiff);
      expect(instance.fileDiff?.name).toBe('second.txt');
      expect(instance.fileDiff?.isPartial).toBe(false);
      expect(instance.fileDiff?.additionLines).toEqual(['after\n']);
      expect(virtualizerState.instanceChangedCalls).toEqual([
        { layoutDirty: true },
      ]);
    } finally {
      instance?.cleanUp();
    }
  });

  test('rendering a partial diff after a full diff replaces the rendered metadata', () => {
    const { cleanup } = installDom();
    let instance: TestVirtualizedFileDiff | undefined;
    try {
      const { oldFile, newFile, partial } = createPartialChange();
      const fullDiff = parseDiffFromFile(oldFile, newFile);
      const virtualizerState = createVirtualizer();
      const fileContainer = document.createElement('div');
      instance = new TestVirtualizedFileDiff(
        { disableFileHeader: true },
        virtualizerState.virtualizer
      );

      instance.render({
        fileContainer,
        fileDiff: fullDiff,
        deferManagers: true,
        preventEmit: true,
      });

      instance.render({
        fileContainer,
        fileDiff: partial,
        deferManagers: true,
        preventEmit: true,
      });

      expect(instance.fileDiff).toBe(partial);
      expect(instance.fileDiff?.isPartial).toBe(true);
    } finally {
      instance?.cleanUp();
      cleanup();
    }
  });

  test('expandUnchanged starts hydration for pure rename partial diffs', async () => {
    const { cleanup } = installDom();
    let instance: TestVirtualizedFileDiff | undefined;
    try {
      const { newFile, partial } = createPartialPureRename();
      const virtualizerState = createVirtualizer();
      let loadCalls = 0;
      const fileContainer = document.createElement('div');
      instance = new TestVirtualizedFileDiff(
        {
          disableErrorHandling: true,
          disableFileHeader: true,
          expandUnchanged: true,
          loadDiffFiles: (fileDiff) => {
            loadCalls++;
            expect(fileDiff).toBe(partial);
            return Promise.resolve({ oldFile: null, newFile });
          },
        },
        virtualizerState.virtualizer
      );

      instance.render({
        fileContainer,
        fileDiff: partial,
        deferManagers: true,
        preventEmit: true,
      });

      instance.measureTop();
      instance.onRender();
      expect(loadCalls).toBe(1);
      await waitForHydrated(instance);

      expect(instance.fileDiff?.type).toBe('rename-pure');
      expect(instance.fileDiff?.isPartial).toBe(false);
      expect(instance.fileDiff?.additionLines).toEqual(['alpha\n', 'beta\n']);
      expect(instance.fileDiff?.deletionLines).toEqual(['alpha\n', 'beta\n']);
      expect(virtualizerState.instanceChangedCalls.at(-1)).toEqual({
        layoutDirty: true,
      });
    } finally {
      instance?.cleanUp();
      cleanup();
    }
  });
});
