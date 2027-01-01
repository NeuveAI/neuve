import type { Virtualizer } from '../components/Virtualizer';

const INPUTS = ['wheel', 'touchstart', 'pointerdown', 'keydown', 'click'];

/** Whether an element takes keys as text or as a choice of its own. */
export function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT')
  );
}

/**
 * Keeps a virtualizer's scroll container at its end or top once End or Home
 * has scrolled it there, while wrapped lines are drawn and lengthen its
 * content. The browser decides whether the key scrolls the container; any input
 * on the page lets go. `onEdge` hears of each edge reached. Returns a stop.
 */
export function holdEdges(
  root: HTMLElement,
  virtualizer: Virtualizer,
  onEdge?: (edge: 'start' | 'end') => void
): () => void {
  // How far below the content's top the key takes the container, until its first scroll.
  let edge: number | undefined;
  const note = (event: Event) => {
    edge = undefined;
    virtualizer.release();
    if (!(event instanceof KeyboardEvent)) return;
    // Only a plain key pressed in the container or on the page itself scrolls it.
    const { key, altKey, ctrlKey, metaKey, shiftKey, target } = event;
    if (
      altKey ||
      ctrlKey ||
      metaKey ||
      shiftKey ||
      isTyping(target) ||
      !(target === document.body || root.contains(target as Node))
    ) {
      return;
    }
    // At the edge already, the key scrolls nothing, so the next scroll isn't its own.
    const { scrollTop, scrollHeight, clientHeight } = root;
    if (key === 'End' && scrollHeight - clientHeight - scrollTop >= 1) {
      edge = Infinity;
    }
    if (key === 'Home' && scrollTop > 0) edge = 0;
  };
  const hold = () => {
    const content = root.firstElementChild;
    const offset = edge;
    edge = undefined;
    if (offset === undefined || !(content instanceof HTMLElement)) return;
    virtualizer.scrollToElement(content, 'instant', () => offset);
    onEdge?.(offset === 0 ? 'start' : 'end');
  };
  const listening = new AbortController();
  const { signal } = listening;
  for (const type of INPUTS) {
    window.addEventListener(type, note, {
      capture: true,
      passive: true,
      signal,
    });
  }
  root.addEventListener('scroll', hold, { signal });
  return () => listening.abort();
}
