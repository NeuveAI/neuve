// Modified by Neuve AI in 2026: keep the diff worker rendering cases of test/editorWorkerPool.test.ts. See NOTICE.md.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { toHtml } from 'hast-util-to-html';

import { parseDiffFromFile } from '../src';
import { VirtualizedFileDiff } from '../src/components/VirtualizedFileDiff';
import { Virtualizer } from '../src/components/Virtualizer';
import {
  disposeHighlighter,
  getSharedHighlighter,
} from '../src/highlighter/shared_highlighter';
import {
  DiffHunksRenderer,
  type HunksRenderResult,
} from '../src/renderers/DiffHunksRenderer';
import type {
  DiffsHighlighter,
  FileDiffMetadata,
} from '../src/types';
import { renderDiffWithHighlighter } from '../src/utils/renderDiffWithHighlighter';
import type { RenderDiffRequest } from '../src/worker/types';
import type { WorkerPoolManager } from '../src/worker/WorkerPoolManager';
import { createRoot, installDom, wait } from './domHarness';
import { createDeferred, type Deferred } from './testUtils';
import {
  createInitializedManager,
  installAnimationFramePolyfill,
  type TestWorker,
  withTimeout,
} from './workerPoolHarness';

let restoreAnimationFrame: (() => void) | undefined;

class DeferredHighlighterDiffRenderer extends DiffHunksRenderer {
  readonly initializations: Deferred<DiffsHighlighter>[] = [];

  override initializeHighlighter(): Promise<DiffsHighlighter> {
    const deferred = createDeferred<DiffsHighlighter>();
    this.initializations.push(deferred);
    return deferred.promise;
  }
}

let sharedHighlighter: DiffsHighlighter;

beforeAll(async () => {
  restoreAnimationFrame = installAnimationFramePolyfill();
  sharedHighlighter = await getSharedHighlighter({
    themes: ['pierre-dark'],
    langs: ['typescript'],
    preferredHighlighter: 'shiki-js',
  });
});

afterAll(async () => {
  restoreAnimationFrame?.();
  await disposeHighlighter();
});

function renderedDiffHtml(
  result: ReturnType<DiffHunksRenderer['renderDiff']>
): string {
  return toHtml([
    ...(result?.unifiedContentAST ?? []),
    ...(result?.additionsContentAST ?? []),
    ...(result?.deletionsContentAST ?? []),
  ]);
}

function createWorkerDiff(
  cacheKeyPrefix: string,
  contents: string,
  name = 'pending.ts'
): FileDiffMetadata {
  return parseDiffFromFile(
    {
      name,
      contents: name.endsWith('.txt') ? 'before\n' : 'const before = 0;\n',
      cacheKey: `${cacheKeyPrefix}:old`,
    },
    {
      name,
      contents,
      cacheKey: `${cacheKeyPrefix}:new`,
    }
  );
}

function respondWithHighlightedDiff(
  manager: WorkerPoolManager,
  worker: TestWorker,
  request: RenderDiffRequest,
  diff: FileDiffMetadata
): void {
  const options = manager.getDiffRenderOptions();
  worker.respond({
    type: 'success',
    requestType: 'diff',
    id: request.id,
    result: renderDiffWithHighlighter(diff, sharedHighlighter, options),
    options,
    sentAt: Date.now(),
  });
}

async function renderHighlightedDiff(
  renderer: DiffHunksRenderer,
  manager: WorkerPoolManager,
  worker: TestWorker,
  diff: FileDiffMetadata
): Promise<HunksRenderResult> {
  renderer.renderDiff(diff);
  const request = await withTimeout(worker.waitForDiffRequest());
  respondWithHighlightedDiff(manager, worker, request, diff);
  await waitFor(() => expect(manager.getDiffResultCache(diff)).toBeDefined());

  const result = renderer.renderDiff(diff);
  if (result == null) {
    throw new Error('Expected the highlighted diff to render');
  }
  return result;
}

// Budget stays below bun's 5s test timeout so a failing poll rejects (and
// the test's finally-cleanup runs) before bun abandons the test — a zombie
// cleanup firing mid-way through a later test tears down its DOM globals.
async function waitFor(
  assertion: () => void,
  timeoutMs = 4_000
): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - start > timeoutMs) {
        throw error;
      }
      await wait(10);
    }
  }
}

describe('DiffHunksRenderer worker rendering', () => {
  test('keeps a hydrated diff selected until its replacement highlight is ready', async () => {
    const { manager, worker } = await createInitializedManager({
      theme: 'pierre-dark',
    });
    let renderUpdates = 0;
    const renderer = new DiffHunksRenderer(
      { theme: 'pierre-dark' },
      undefined,
      () => renderUpdates++,
      manager
    );
    try {
      const diffA = createWorkerDiff('hydrated:a', 'const alpha = 1;\n');
      const diffB = createWorkerDiff('hydrated:b', 'const beta = 2;\n');

      renderer.hydrate(diffA);
      const requestA = await withTimeout(worker.waitForDiffRequest());
      expect(renderer.getDiffForNextRender(diffB)).toBe(diffA);
      expect(renderer.renderDiff(diffB)).toBeUndefined();

      respondWithHighlightedDiff(manager, worker, requestA, diffA);
      await waitFor(() => expect(worker.diffRequestCount).toBe(2));
      const requestB = await withTimeout(worker.waitForDiffRequest());
      expect(requestB.diff.cacheKey).toBe(diffB.cacheKey);
      expect(renderer.getDiffForNextRender(diffB)).toBe(diffA);

      respondWithHighlightedDiff(manager, worker, requestB, diffB);
      await waitFor(() => expect(renderUpdates).toBe(1));
      expect(renderer.getDiffForNextRender(diffB)).toBe(diffB);

      const renderedB = renderer.renderDiff(diffB);
      expect(renderedB?.fileDiff).toBe(diffB);
      expect(renderedDiffHtml(renderedB)).toContain('beta');
    } finally {
      renderer.cleanUp();
      manager.terminate();
    }
  });

  test('keeps the current highlighted diff visible while highlighting its replacement', async () => {
    const { manager, worker } = await createInitializedManager({
      theme: 'pierre-dark',
    });
    let renderUpdates = 0;
    const renderer = new DiffHunksRenderer(
      { theme: 'pierre-dark' },
      undefined,
      () => renderUpdates++,
      manager
    );
    try {
      const diffA = parseDiffFromFile(
        {
          name: 'pending.ts',
          contents: 'const before = 0;\n',
          cacheKey: 'pending:a:old',
        },
        {
          name: 'pending.ts',
          contents: 'const alpha = 1;\n',
          cacheKey: 'pending:a:new',
        }
      );
      const diffB = parseDiffFromFile(
        {
          name: 'pending.ts',
          contents: 'const before = 0;\n',
          cacheKey: 'pending:b:old',
        },
        {
          name: 'pending.ts',
          contents: 'const beta = 2;\n',
          cacheKey: 'pending:b:new',
        }
      );
      const options = manager.getDiffRenderOptions();
      const highlightedA = renderDiffWithHighlighter(
        diffA,
        sharedHighlighter,
        options
      );
      const highlightedB = renderDiffWithHighlighter(
        diffB,
        sharedHighlighter,
        options
      );
      renderer.renderDiff(diffA);
      const requestA = await withTimeout(worker.waitForDiffRequest());
      worker.respond({
        type: 'success',
        requestType: 'diff',
        id: requestA.id,
        result: highlightedA,
        options,
        sentAt: Date.now(),
      });
      await waitFor(() => expect(renderUpdates).toBe(1));

      const settledA = renderer.renderDiff(diffA);
      const settledAHtml = renderedDiffHtml(settledA);
      expect(settledA?.fileDiff).toBe(diffA);
      expect(settledAHtml).toContain('alpha');

      renderUpdates = 0;
      const whileBPending = renderer.renderDiff(diffB);
      await waitFor(() => expect(worker.diffRequestCount).toBe(2));
      const requestB = await withTimeout(worker.waitForDiffRequest());

      expect(requestB.diff.cacheKey).toBe(diffB.cacheKey);
      expect(whileBPending?.fileDiff).toBe(diffA);
      expect(renderedDiffHtml(whileBPending)).toBe(settledAHtml);
      expect(renderedDiffHtml(whileBPending)).not.toContain('beta');
      expect(renderUpdates).toBe(0);

      worker.respond({
        type: 'success',
        requestType: 'diff',
        id: requestB.id,
        result: highlightedB,
        options,
        sentAt: Date.now(),
      });
      await waitFor(() => expect(renderUpdates).toBe(1));

      // Completing B only stages its highlighted result. A stays active until
      // the next render transaction promotes B.
      expect(renderer.getDiffForNextRender(diffB)).toBe(diffB);

      const settledB = renderer.renderDiff(diffB);
      const settledBHtml = renderedDiffHtml(settledB);
      expect(settledB?.fileDiff).toBe(diffB);
      expect(settledBHtml).toContain('beta');
      expect(settledBHtml).not.toContain('alpha');

      renderer.onHighlightSuccess(diffA, highlightedA, options);
      expect(renderUpdates).toBe(1);
      expect(renderedDiffHtml(renderer.renderDiff(diffB))).toBe(settledBHtml);
    } finally {
      renderer.cleanUp();
      manager.terminate();
    }
  });

  test('renders a plain-text replacement immediately instead of retaining highlighted content', async () => {
    const { manager, worker } = await createInitializedManager({
      theme: 'pierre-dark',
    });
    const renderer = new DiffHunksRenderer(
      { theme: 'pierre-dark' },
      undefined,
      undefined,
      manager
    );
    try {
      const highlightedDiff = createWorkerDiff(
        'plain:a',
        'const highlighted = 1;\n'
      );
      const plainTextDiff = createWorkerDiff(
        'plain:b',
        'plain replacement\n',
        'pending.txt'
      );
      const current = await renderHighlightedDiff(
        renderer,
        manager,
        worker,
        highlightedDiff
      );
      expect(renderedDiffHtml(current)).toContain('highlighted');

      const replacement = renderer.renderDiff(plainTextDiff);

      expect(replacement?.fileDiff).toBe(plainTextDiff);
      expect(renderedDiffHtml(replacement)).toContain('plain replacement');
      expect(renderedDiffHtml(replacement)).not.toContain('highlighted');
      expect(worker.diffRequestCount).toBe(1);
    } finally {
      renderer.cleanUp();
      manager.terminate();
    }
  });

  test('renders an already-cached replacement immediately instead of retaining highlighted content', async () => {
    const { manager, worker } = await createInitializedManager({
      theme: 'pierre-dark',
    });
    const renderer = new DiffHunksRenderer(
      { theme: 'pierre-dark' },
      undefined,
      undefined,
      manager
    );
    try {
      const currentDiff = createWorkerDiff('cached:a', 'const current = 1;\n');
      const cachedDiff = createWorkerDiff('cached:b', 'const cached = 2;\n');
      const current = await renderHighlightedDiff(
        renderer,
        manager,
        worker,
        currentDiff
      );
      expect(renderedDiffHtml(current)).toContain('current');

      const primeCache = manager.primeDiffHighlightCache(cachedDiff);
      await waitFor(() => expect(worker.diffRequestCount).toBe(2));
      const cachedRequest = await withTimeout(worker.waitForDiffRequest());
      respondWithHighlightedDiff(manager, worker, cachedRequest, cachedDiff);
      await withTimeout(primeCache);

      const replacement = renderer.renderDiff(cachedDiff);

      expect(replacement?.fileDiff).toBe(cachedDiff);
      expect(renderedDiffHtml(replacement)).toContain('cached');
      expect(renderedDiffHtml(replacement)).not.toContain('current');
      expect(worker.diffRequestCount).toBe(2);
    } finally {
      renderer.cleanUp();
      manager.terminate();
    }
  });

  test('keeps hydrated content selected until a local plain-text replacement is ready', async () => {
    let renderUpdates = 0;
    const renderer = new DeferredHighlighterDiffRenderer(
      { theme: 'andromeeda' },
      undefined,
      () => renderUpdates++
    );
    try {
      const diffA = createWorkerDiff('hydrated-local:a', 'const alpha = 1;\n');
      const diffB = createWorkerDiff(
        'hydrated-local:b',
        'plain replacement\n',
        'pending.txt'
      );

      renderer.hydrate(diffA);
      expect(renderer.initializations).toHaveLength(1);
      expect(renderer.getDiffForNextRender(diffB)).toBe(diffA);

      expect(renderer.renderDiff(diffB)).toBeUndefined();
      expect(renderer.initializations).toHaveLength(2);
      expect(renderer.getDiffForNextRender(diffB)).toBe(diffA);

      const replacementHighlighter = await getSharedHighlighter({
        themes: ['andromeeda'],
        langs: ['typescript'],
        preferredHighlighter: 'shiki-js',
      });
      const replacementInitialization = renderer.initializations[1];
      if (replacementInitialization == null) {
        throw new Error('Expected replacement highlighter initialization');
      }
      replacementInitialization.resolve(replacementHighlighter);
      await waitFor(() => expect(renderUpdates).toBe(1));

      expect(renderer.getDiffForNextRender(diffB)).toBe(diffB);
      const renderedB = renderer.renderDiff(diffB);
      expect(renderedB?.fileDiff).toBe(diffB);
      expect(renderedDiffHtml(renderedB)).toContain('plain replacement');
    } finally {
      renderer.cleanUp();
    }
  });

  test('keeps a hydrated plain-text diff selected until a local highlighted replacement is ready', async () => {
    let renderUpdates = 0;
    const renderer = new DeferredHighlighterDiffRenderer(
      { theme: 'ayu-dark' },
      undefined,
      () => renderUpdates++
    );
    try {
      const diffA = createWorkerDiff(
        'hydrated-plain:a',
        'plain current\n',
        'current.txt'
      );
      const diffB = createWorkerDiff(
        'hydrated-plain:b',
        'const replacement = 2;\n'
      );

      renderer.hydrate(diffA);
      expect(renderer.initializations).toHaveLength(1);
      expect(renderer.getDiffForNextRender(diffB)).toBe(diffA);

      expect(renderer.renderDiff(diffB)).toBeUndefined();
      expect(renderer.initializations).toHaveLength(2);
      expect(renderer.getDiffForNextRender(diffB)).toBe(diffA);

      const replacementHighlighter = await getSharedHighlighter({
        themes: ['ayu-dark'],
        langs: ['typescript'],
        preferredHighlighter: 'shiki-js',
      });
      const replacementInitialization = renderer.initializations[1];
      if (replacementInitialization == null) {
        throw new Error('Expected replacement highlighter initialization');
      }
      replacementInitialization.resolve(replacementHighlighter);
      await waitFor(() => expect(renderUpdates).toBe(1));

      expect(renderer.getDiffForNextRender(diffB)).toBe(diffB);
      const renderedB = renderer.renderDiff(diffB);
      expect(renderedB?.fileDiff).toBe(diffB);
      expect(renderedDiffHtml(renderedB)).toContain('replacement');
    } finally {
      renderer.cleanUp();
    }
  });

  test('keeps the rendered diff active until a local async replacement is promoted', async () => {
    let renderUpdates = 0;
    const renderer = new DeferredHighlighterDiffRenderer(
      { theme: 'pierre-dark' },
      undefined,
      () => renderUpdates++
    );
    try {
      const diffA = createWorkerDiff('local:a', 'const alpha = 1;\n');
      const diffB = createWorkerDiff('local:b', 'const beta = 2;\n');
      const settledA = renderer.renderDiff(diffA);
      expect(settledA?.fileDiff).toBe(diffA);
      expect(renderedDiffHtml(settledA)).toContain('alpha');

      renderer.setOptions({ theme: 'github-dark' });
      const whileBPending = renderer.renderDiff(diffB);
      expect(renderer.initializations).toHaveLength(1);
      expect(whileBPending?.fileDiff).toBe(diffA);
      expect(renderedDiffHtml(whileBPending)).toContain('alpha');

      const githubHighlighter = await getSharedHighlighter({
        themes: ['github-dark'],
        langs: ['typescript'],
        preferredHighlighter: 'shiki-js',
      });
      const initialization = renderer.initializations[0];
      if (initialization == null) {
        throw new Error('Expected a pending highlighter initialization');
      }
      initialization.resolve(githubHighlighter);
      await waitFor(() => expect(renderUpdates).toBe(1));

      expect(renderer.getDiffForNextRender(diffB)).toBe(diffB);

      const settledB = renderer.renderDiff(diffB);
      expect(settledB?.fileDiff).toBe(diffB);
      expect(renderedDiffHtml(settledB)).toContain('beta');
      expect(renderedDiffHtml(settledB)).not.toContain('alpha');
    } finally {
      renderer.cleanUp();
    }
  });
});

describe('VirtualizedFileDiff worker rendering', () => {
  test.each([false, true])('updates layout (hidden=%s)', async (hidden) => {
    const dom = installDom();
    const { manager, worker } = await createInitializedManager({
      theme: 'pierre-dark',
    });
    const virtualizer = new Virtualizer();
    const consoleError = spyOn(console, 'error').mockImplementation(() => {});
    const instance = new VirtualizedFileDiff<undefined>(
      { theme: 'pierre-dark', disableFileHeader: true },
      virtualizer,
      undefined,
      manager
    );
    const onRender = spyOn(instance, 'onRender');
    const currentDiff = createWorkerDiff(
      'virtualized:current',
      'const current = 1;\n'
    );
    const replacementDiff = createWorkerDiff(
      'virtualized:replacement',
      'const replacement = 2;\nconst extra = 3;\nconst last = 4;\n'
    );
    const primeCurrent = manager.primeDiffHighlightCache(currentDiff);

    try {
      const currentRequest = await withTimeout(worker.waitForDiffRequest());
      respondWithHighlightedDiff(manager, worker, currentRequest, currentDiff);
      await withTimeout(primeCurrent);

      const root = createRoot();
      const content = document.createElement('div');
      const fileContainer = document.createElement('div');
      root.appendChild(content);
      content.appendChild(fileContainer);
      virtualizer.setup(root, content);

      expect(instance.render({ fileDiff: currentDiff, fileContainer })).toBe(
        true
      );
      dom.triggerIntersectionObserver(fileContainer, true);
      await waitFor(() =>
        expect(fileContainer.shadowRoot?.innerHTML ?? '').toContain('current')
      );
      await waitFor(() => expect(onRender).toHaveReturnedWith(false));

      // The replacement keeps the highlighted current diff visible, and the
      // following real virtualizer frame records that current diff for layout.
      expect(instance.render({ fileDiff: replacementDiff })).toBe(true);
      onRender.mockClear();
      expect(fileContainer.shadowRoot?.innerHTML ?? '').not.toContain(
        'replacement'
      );

      await waitFor(() => expect(worker.diffRequestCount).toBe(2));
      const replacementRequest = await withTimeout(worker.waitForDiffRequest());
      // Observe a completed no-op pass while the worker still holds B. This
      // proves the stale layout exists without assuming a particular delay.
      await waitFor(() => expect(onRender).toHaveReturnedWith(false));

      const previousHeight = instance.height;
      if (hidden) {
        dom.triggerIntersectionObserver(fileContainer, false);
        await waitFor(() =>
          expect(
            fileContainer.shadowRoot?.querySelector('[data-placeholder]')
          ).not.toBeNull()
        );
        expect(instance.height).toBe(previousHeight);
      }
      respondWithHighlightedDiff(
        manager,
        worker,
        replacementRequest,
        replacementDiff
      );
      if (hidden) {
        // The completed worker result must update the retained placeholder
        // layout before the instance is shown again.
        await waitFor(() =>
          expect(instance.height).toBeGreaterThan(previousHeight)
        );
        expect(
          fileContainer.shadowRoot?.querySelector<HTMLElement>(
            '[data-placeholder]'
          )?.style.height
        ).toBe(`${instance.height}px`);
        dom.triggerIntersectionObserver(fileContainer, true);
      }

      await waitFor(() =>
        expect(fileContainer.shadowRoot?.innerHTML ?? '').toContain(
          'replacement'
        )
      );
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      onRender.mockRestore();
      consoleError.mockRestore();
      instance.cleanUp();
      virtualizer.cleanUp();
      manager.terminate();
      dom.cleanup();
    }
  });
});

describe('local highlighter engine', () => {
  test("diff renderer uses the worker pool's preferred engine for local highlighting", async () => {
    const { manager } = await createInitializedManager({ theme: 'pierre-dark' });
    try {
      const preferred = spyOn(manager, 'getPreferredHighlighter');
      const diffRenderer = new DiffHunksRenderer({ theme: 'pierre-dark' }, undefined, undefined, manager);
      await diffRenderer.initializeHighlighter();
      expect(preferred).toHaveBeenCalled();
      diffRenderer.cleanUp();
      preferred.mockRestore();
    } finally {
      manager.terminate();
    }
  });
});
