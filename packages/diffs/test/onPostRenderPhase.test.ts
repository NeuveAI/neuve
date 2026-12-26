// Modified by Neuve AI in 2026: remove the File, UnresolvedFile and CodeView cases. See NOTICE.md.

import { describe, expect, test } from 'bun:test';

import { FileDiff } from '../src/components/FileDiff';
import type { FileDiffMetadata, PostRenderPhase } from '../src/types';
import { installDom } from './domHarness';

function createHydrationContainer(): HTMLElement {
  const container = document.createElement('div');
  container.attachShadow({ mode: 'open' });
  return container;
}

const fileDiff: FileDiffMetadata = {
  name: 'file.ts',
  type: 'change',
  hunks: [],
  splitLineCount: 0,
  unifiedLineCount: 0,
  isPartial: false,
  deletionLines: [],
  additionLines: [],
};

describe('onPostRender phases', () => {
  test('FileDiff emits mount, update, and unmount around cleanup', () => {
    const { cleanup } = installDom();
    const phases: PostRenderPhase[] = [];
    const instance = new FileDiff({
      collapsed: true,
      disableFileHeader: true,
      onPostRender(_node, _instance, phase) {
        phases.push(phase);
      },
    });
    const fileContainer = createHydrationContainer();

    try {
      instance.hydrate({ fileDiff, fileContainer });
      instance.render({ fileDiff, fileContainer, forceRender: true });
      instance.cleanUp();
      instance.cleanUp();

      expect(phases).toEqual(['mount', 'update', 'unmount']);
    } finally {
      cleanup();
    }
  });

  test('FileDiff emits unmount for the previous container when render swaps containers', () => {
    const { cleanup } = installDom();
    const firstContainer = createHydrationContainer();
    const secondContainer = createHydrationContainer();
    const phases: { container: 'first' | 'second'; phase: PostRenderPhase }[] =
      [];
    const instance = new FileDiff({
      collapsed: true,
      disableFileHeader: true,
      onPostRender(node, _instance, phase) {
        phases.push({
          container: node === firstContainer ? 'first' : 'second',
          phase,
        });
      },
    });

    try {
      instance.render({ fileDiff, fileContainer: firstContainer });
      instance.render({ fileDiff, fileContainer: secondContainer });

      expect(phases).toEqual([
        { container: 'first', phase: 'mount' },
        { container: 'first', phase: 'unmount' },
        { container: 'second', phase: 'mount' },
      ]);
    } finally {
      instance.cleanUp();
      cleanup();
    }
  });

  test('FileDiff placeholder rendering unmounts once and allows render remount', () => {
    const { cleanup } = installDom();
    const phases: PostRenderPhase[] = [];
    const instance = new FileDiff({
      collapsed: true,
      disableFileHeader: true,
      onPostRender(_node, _instance, phase) {
        phases.push(phase);
      },
    });
    const fileContainer = createHydrationContainer();

    try {
      instance.hydrate({ fileDiff, fileContainer });
      instance.renderPlaceholder(24);
      instance.renderPlaceholder(48);
      instance.render({ fileDiff, fileContainer, forceRender: true });

      expect(phases).toEqual(['mount', 'unmount', 'mount']);
    } finally {
      instance.cleanUp();
      cleanup();
    }
  });
});
