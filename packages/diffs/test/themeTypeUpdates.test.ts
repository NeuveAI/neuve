// Modified by Neuve AI in 2026: remove the File and CodeView cases. See NOTICE.md.

import { afterAll, describe, expect, test } from 'bun:test';

import {
  DEFAULT_THEMES,
  disposeHighlighter,
  type FileContents,
  FileDiff,
  parseDiffFromFile,
  type RenderRange,
} from '../src';
import { installDom, wait } from './domHarness';

afterAll(async () => {
  await disposeHighlighter();
});

function makeRange(startingLine: number, totalLines: number): RenderRange {
  return {
    startingLine,
    totalLines,
    bufferBefore: 0,
    bufferAfter: 0,
  };
}

function makeLongFile(name: string, changedValue: number): FileContents {
  const lines = Array.from({ length: 20 }, (_, index) => {
    const value = index === 8 ? changedValue : index;
    return `const value${index} = ${value};`;
  });
  return {
    name,
    contents: `${lines.join('\n')}\n`,
    cacheKey: `${name}:${changedValue}`,
  };
}

function makeDiff() {
  return parseDiffFromFile(
    { name: 'example.ts', contents: 'const value = 1;\n' },
    { name: 'example.ts', contents: 'const value = 2;\n' }
  );
}

async function waitForThemeScheme(
  element: HTMLElement,
  scheme: 'light' | 'dark'
): Promise<HTMLStyleElement> {
  const expected = `color-scheme: ${scheme};`;
  // ~4s budget: returns as soon as the style lands, so passing runs only pay
  // a few iterations; the headroom is for loaded CI runners.
  for (let attempt = 0; attempt < 400; attempt++) {
    const style = element.shadowRoot?.querySelector<HTMLStyleElement>(
      'style[data-theme-css]'
    );
    if (style?.textContent?.includes(expected) === true) {
      return style;
    }
    await wait(10);
  }
  throw new Error(`Timed out waiting for ${expected}`);
}

describe('themeType updates', () => {
  test('FileDiff.setThemeType applies paired themeType changes immediately', async () => {
    const { cleanup } = installDom();
    let instance: FileDiff | undefined;
    try {
      const fileContainer = document.createElement('div');
      instance = new FileDiff({
        disableErrorHandling: true,
        disableFileHeader: true,
        theme: DEFAULT_THEMES,
        themeType: 'light',
      });

      instance.render({
        fileContainer,
        fileDiff: makeDiff(),
        deferManagers: true,
        preventEmit: true,
      });

      const style = await waitForThemeScheme(fileContainer, 'light');

      instance.setThemeType('dark');
      expect(style.textContent).toContain('color-scheme: dark;');
      expect(style.textContent).not.toContain('color-scheme: light;');

      instance.setThemeType('light');
      expect(style.textContent).toContain('color-scheme: light;');
      expect(style.textContent).not.toContain('color-scheme: dark;');
    } finally {
      instance?.cleanUp();
      cleanup();
    }
  });

  test('FileDiff.render applies themeType changes during partial renders', async () => {
    const { cleanup } = installDom();
    let instance: FileDiff | undefined;
    try {
      const fileDiff = parseDiffFromFile(
        makeLongFile('example.ts', 8),
        makeLongFile('example.ts', 9)
      );
      const fileContainer = document.createElement('div');
      instance = new FileDiff({
        disableErrorHandling: true,
        disableFileHeader: true,
        theme: DEFAULT_THEMES,
        themeType: 'light',
      });

      instance.render({
        fileContainer,
        fileDiff,
        renderRange: makeRange(0, 8),
        deferManagers: true,
        preventEmit: true,
      });

      const style = await waitForThemeScheme(fileContainer, 'light');

      instance.setOptions({ ...instance.options, themeType: 'dark' });
      instance.render({
        fileContainer,
        fileDiff,
        renderRange: makeRange(4, 8),
        deferManagers: true,
        preventEmit: true,
      });

      expect(style.textContent).toContain('color-scheme: dark;');
      expect(style.textContent).not.toContain('color-scheme: light;');
    } finally {
      instance?.cleanUp();
      cleanup();
    }
  });
});
