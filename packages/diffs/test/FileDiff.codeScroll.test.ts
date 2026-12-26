// Modified by Neuve AI in 2026: keep the FileDiff rendering and code column scroll cases of test/virtualizedEditorViewport.test.ts. See NOTICE.md.

import { describe, expect, test } from 'bun:test';

import { VirtualizedFileDiff } from '../src/components/VirtualizedFileDiff';
import { DEFAULT_THEMES } from '../src/constants';
import { parseDiffFromFile } from '../src/utils/parseDiffFromFile';
import { installDom, waitFor } from './domHarness';

function createSimpleVirtualizer(root: HTMLElement) {
  return {
    type: 'simple',
    config: {},
    connect(_: unknown, instance: { measureTop(): void }) {
      instance.measureTop();
    },
    disconnect() {},
    getRoot: () => root,
    getWindowSpecs: () => ({ top: 0, bottom: 800 }),
    getOffsetInScrollContainer: () => 0,
    instanceChanged(instance: { onRender(): boolean }) {
      instance.onRender();
    },
    isInstanceVisible: () => true,
    markDOMDirty() {},
    requestHeightReconcile() {},
  } as never;
}

async function renderFileDiff(
  fileDiff: VirtualizedFileDiff<undefined>,
  root: HTMLElement
): Promise<{ additions: HTMLElement; deletions?: HTMLElement }> {
  const fileContainer = document.createElement('div');
  root.appendChild(fileContainer);
  fileDiff.render({
    fileDiff: parseDiffFromFile(
      { name: 'state.txt', contents: 'alpha\nbravo\n', lang: 'text' },
      { name: 'state.txt', contents: 'alpha\ncharlie\n', lang: 'text' }
    ),
    fileContainer,
    forceRender: true,
  });
  await waitFor(
    () =>
      fileContainer.shadowRoot?.querySelector(
        '[data-code]:not([data-deletions])'
      ) instanceof HTMLElement
  );
  const additions = fileContainer.shadowRoot?.querySelector(
    '[data-code]:not([data-deletions])'
  );
  const deletions = fileContainer.shadowRoot?.querySelector(
    '[data-code][data-deletions]'
  );
  expect(additions).toBeInstanceOf(HTMLElement);
  return {
    additions: additions as HTMLElement,
    deletions: deletions instanceof HTMLElement ? deletions : undefined,
  };
}

describe('FileDiff rendering and code column scroll', () => {
  test('renders fresh parsed contents without deriving a filename cache key', async () => {
    const dom = installDom();
    const root = document.createElement('div');
    const virtualizer = createSimpleVirtualizer(root);
    const fileContainer = document.createElement('div');
    root.appendChild(fileContainer);
    const fileDiff = new VirtualizedFileDiff(
      {
        diffStyle: 'unified',
        disableFileHeader: true,
        theme: DEFAULT_THEMES,
      },
      virtualizer
    );
    const firstDiff = parseDiffFromFile(
      { name: 'same.txt', contents: 'base\n', lang: 'text' },
      { name: 'same.txt', contents: 'first marker\n', lang: 'text' }
    );
    const secondDiff = parseDiffFromFile(
      { name: 'same.txt', contents: 'base\n', lang: 'text' },
      { name: 'same.txt', contents: 'second marker\n', lang: 'text' }
    );

    try {
      expect(firstDiff.cacheKey).toBeUndefined();
      expect(secondDiff.cacheKey).toBeUndefined();

      fileDiff.render({ fileDiff: firstDiff, fileContainer });
      await waitFor(
        () =>
          fileContainer.shadowRoot?.textContent?.includes('first marker') ===
          true
      );
      expect(fileContainer.shadowRoot?.textContent).toContain('first marker');

      fileDiff.render({ fileDiff: secondDiff, fileContainer });
      await waitFor(
        () =>
          fileContainer.shadowRoot?.textContent?.includes('second marker') ===
          true
      );

      expect(fileContainer.shadowRoot?.textContent).toContain('second marker');
      expect(fileContainer.shadowRoot?.textContent).not.toContain(
        'first marker'
      );
      expect(firstDiff.cacheKey).toBeUndefined();
      expect(secondDiff.cacheKey).toBeUndefined();
    } finally {
      fileDiff.cleanUp();
      dom.cleanup();
    }
  });

  for (const diffStyle of ['unified', 'split'] as const) {
    test(`reads ${diffStyle} FileDiff horizontal state from active code columns`, async () => {
      const dom = installDom();
      const root = document.createElement('div');
      root.scrollLeft = 900;
      const virtualizer = createSimpleVirtualizer(root);
      const fileDiff = new VirtualizedFileDiff(
        {
          diffStyle,
          disableFileHeader: true,
          theme: DEFAULT_THEMES,
        },
        virtualizer
      );

      try {
        const code = await renderFileDiff(fileDiff, root);
        code.additions.scrollLeft = 40;
        if (code.deletions !== undefined) {
          code.deletions.scrollLeft = 60;
        }

        expect(fileDiff.getCodeScrollLeft()).toBe(
          diffStyle === 'split' ? 60 : 40
        );
      } finally {
        fileDiff.cleanUp();
        dom.cleanup();
      }
    });
  }

  test('restores split FileDiff horizontal state to both code columns', async () => {
    const dom = installDom();
    const root = document.createElement('div');
    const virtualizer = createSimpleVirtualizer(root);
    const fileDiff = new VirtualizedFileDiff(
      {
        diffStyle: 'split',
        disableFileHeader: true,
        theme: DEFAULT_THEMES,
      },
      virtualizer
    );

    try {
      const code = await renderFileDiff(fileDiff, root);
      expect(code.deletions).toBeDefined();

      fileDiff.setCodeScrollLeft(60);

      expect(code.additions.scrollLeft).toBe(60);
      expect(code.deletions?.scrollLeft).toBe(60);
    } finally {
      fileDiff.cleanUp();
      dom.cleanup();
    }
  });
});
