// Modified by Neuve AI in 2026: read every position before any render; draw changed instances in the current window; keep the reader's line when options change the layout, hold an element scrolled to, and keep the keyboard in the scroll container. See NOTICE.md.
import {
  dequeueRender,
  queueRender,
} from '../managers/UniversalRenderingManager';
import type { SelectionSide, VirtualWindowSpecs } from '../types';
import { areVirtualWindowSpecsEqual } from '../utils/areVirtualWindowSpecsEqual';
import { createWindowFromScrollPosition } from '../utils/createWindowFromScrollPosition';

interface SubscribedInstance {
  /** Reads where the instance is. Called for every instance before any is rendered. */
  measureTop(): void;
  onRender(): boolean;
  reconcileHeights(): boolean;
  setVisibility(visible: boolean): void;
  /** Whether its rows of unchanged lines keep the keyboard when drawn again. */
  readonly expandsInPlace?: boolean;
  /** Where a line is within the instance, drawn or not. */
  getLinePosition(
    lineNumber: number,
    side: SelectionSide
  ): { top: number } | undefined;
}

interface ScrollAnchor {
  fileElement: HTMLElement;
  fileTypeOffset: 'top' | 'bottom';
  fileOffset: number;
  lineIndex: string | undefined;
  lineOffset: number | undefined;
  /** Where the line is within the file, for when it is no longer drawn. */
  getLineTop: (() => number | undefined) | undefined;
}

// 800 seems like the healthy overscan required to
// keep safari from blanking... if we catch it tho, maybe 900
/** How far past the view lines are drawn, in pixels. */
export const DEFAULT_OVERSCROLL_SIZE = 1000;
const INTERSECTION_OBSERVER_MARGIN = DEFAULT_OVERSCROLL_SIZE * 4;
const INTERSECTION_OBSERVER_THRESHOLD = [0, 0.000001, 0.99999, 1];
// What a reader does to move the page, after which no element is held.
const READER_INPUT = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

export interface VirtualizerConfig {
  /** Extra pixels rendered above and below the viewport to reduce blanking during fast scrolls. */
  overscrollSize: number;
  /** Margin used by IntersectionObserver to decide when items should be considered visible. */
  intersectionObserverMargin: number;
  /** Enables noisy resize logs to help tune metrics and investigate scroll jitter. */
  resizeDebugging: boolean;
}

export interface VirtualizerScrollOptions {
  top: number;
  behavior?: ScrollBehavior;
}

const DEFAULT_VIRTUALIZER_CONFIG: VirtualizerConfig = {
  overscrollSize: DEFAULT_OVERSCROLL_SIZE,
  intersectionObserverMargin: INTERSECTION_OBSERVER_MARGIN,
  resizeDebugging: false,
};

let lastSize = 0;

let instance = -1;

export class Virtualizer {
  static __STOP: boolean = false;
  static __lastScrollPosition = 0;

  public readonly __id: string = `virtualizer-${++instance}`;
  public readonly config: VirtualizerConfig;
  public type = 'simple' as const;
  private intersectionObserver: IntersectionObserver | undefined;
  private scrollTop: number = 0;
  private height: number = 0;
  private scrollHeight: number = 0;
  private windowSpecs: VirtualWindowSpecs = { top: 0, bottom: 0 };
  private root: HTMLElement | Document | undefined;
  private contentContainer: HTMLElement | undefined;

  private resizeObserver: ResizeObserver | undefined;
  private observers: Map<HTMLElement, SubscribedInstance> = new Map();
  private visibleInstances: Map<HTMLElement, SubscribedInstance> = new Map();
  private visibleInstancesDirty: boolean = false;
  private instancesChanged: Set<SubscribedInstance> = new Set();
  // Instances whose content was (re)painted outside a virtualizer-driven
  // onRender — host/React render calls, async highlight completions — and
  // still need a measured-height reconciliation pass. See
  // requestHeightReconcile.
  private reconcileQueue: Set<SubscribedInstance> = new Set();

  private scrollDirty = true;
  private heightDirty = true;
  private scrollHeightDirty = true;
  private renderedObservers = 0;
  private connectQueue: Map<HTMLElement, SubscribedInstance> = new Map();
  // NEUVE FORK: the reader's place, taken before new options change the layout.
  private pendingAnchor: ScrollAnchor | undefined;
  // NEUVE FORK: the element kept at the top, the scroll position that puts it
  // there, whether the page glides to it, and the content's height then.
  private held:
    | {
        element: HTMLElement;
        offset: () => number;
        top: number;
        glides: boolean;
        height: number;
      }
    | undefined;

  constructor(config?: Partial<VirtualizerConfig>) {
    this.config = { ...DEFAULT_VIRTUALIZER_CONFIG, ...config };
  }

  setup(root: HTMLElement | Document, contentContainer?: Element): void {
    if (this.root != null) {
      return;
    }
    this.root = root;
    this.resizeObserver = new ResizeObserver(this.handleContainerResize);
    this.intersectionObserver = new IntersectionObserver(
      this.handleIntersectionChange,
      {
        root: this.root,
        threshold: INTERSECTION_OBSERVER_THRESHOLD,
        rootMargin: `${this.config.intersectionObserverMargin}px 0px ${this.config.intersectionObserverMargin}px 0px`,
        // FIXME(amadeus): Figure out the other settings we'll want in here, or
        // if we should make them configurable...
      }
    );
    if (root instanceof Document) {
      this.setupWindow();
    } else {
      this.setupElement(contentContainer);
    }

    // FIXME(amadeus): Remove me before release
    window.__INSTANCE = this;
    window.__TOGGLE = () => {
      if (Virtualizer.__STOP) {
        Virtualizer.__STOP = false;
        const scroller = this.getScrollContainerElement() ?? window;
        scroller.scrollTo({ top: Virtualizer.__lastScrollPosition });
        queueRender(this.computeRenderRangeAndEmit);
      } else {
        Virtualizer.__lastScrollPosition = this.getScrollTop();
        Virtualizer.__STOP = true;
      }
    };
    for (const [container, instance] of this.connectQueue.entries()) {
      this.connect(container, instance);
    }
    this.connectQueue.clear();
    this.markDOMDirty();
    queueRender(this.computeRenderRangeAndEmit);
  }

  /**
   * Notes the reader's line, to be put back once new options are drawn. Call it
   * before they change the layout.
   */
  keepPlace(): void {
    this.pendingAnchor ??= this.getScrollAnchor(this.getHeight());
  }

  /**
   * Keeps what is above a file's row of unchanged lines where it is while lines
   * open there, so that they show beside it. A row scrolled past leaves the
   * reader's line in place instead.
   */
  keepAbove(fileElement: HTMLElement, row: HTMLElement): void {
    const scrollContainer = this.getScrollContainerElement();
    if (getRelativeBoundingTop(row, scrollContainer) + row.offsetHeight <= 0) {
      return;
    }
    this.pendingAnchor = {
      fileElement,
      fileTypeOffset: 'top',
      fileOffset: getRelativeBoundingTop(fileElement, scrollContainer),
      lineIndex: undefined,
      lineOffset: undefined,
      getLineTop: undefined,
    };
  }

  instanceChanged(instance: SubscribedInstance, domDirty: boolean): void {
    this.instancesChanged.add(instance);
    if (domDirty) {
      this.markDOMDirty();
    }
    queueRender(this.computeRenderRangeAndEmit);
  }

  // The render loop only reconciles heights for instances it repainted
  // itself, but content can also land outside a virtualizer pass (a
  // host/React-driven render call, an async highlight completion). Those
  // renders queue themselves here so their measured line deltas — wrapped
  // lines, annotation heights — are re-captured; otherwise a layout reset
  // (e.g. an edit-session exit recompute) leaves the instance stuck on its
  // baseline estimate and its placeholder renders the wrong height.
  requestHeightReconcile(instance: SubscribedInstance): void {
    this.reconcileQueue.add(instance);
    queueRender(this.computeRenderRangeAndEmit);
  }

  getWindowSpecs(): VirtualWindowSpecs {
    if (this.windowSpecs.top === 0 && this.windowSpecs.bottom === 0) {
      this.windowSpecs = createWindowFromScrollPosition({
        scrollTop: this.getScrollTop(),
        height: this.getHeight(),
        scrollHeight: this.getScrollHeight(),
        overscrollSize: this.config.overscrollSize,
      });
    }
    return this.windowSpecs;
  }

  getRoot(): HTMLElement | Document | undefined {
    return this.root;
  }

  isInstanceVisible(elementTop: number, elementHeight: number): boolean {
    const scrollTop = this.getScrollTop();
    const height = this.getHeight();
    const margin = this.config.intersectionObserverMargin;
    const top = scrollTop - margin;
    const bottom = scrollTop + height + margin;
    return !(elementTop < top - elementHeight || elementTop > bottom);
  }

  private handleContainerResize = (entries: ResizeObserverEntry[]) => {
    if (this.root == null) return;
    let shouldQueueUpdate = false;
    for (const entry of entries) {
      const blockSize = entry.borderBoxSize[0].blockSize;
      if (this.root instanceof Document) {
        if (blockSize !== this.scrollHeight) {
          this.scrollHeightDirty = true;
          shouldQueueUpdate = true;
          if (this.config.resizeDebugging) {
            console.log('Virtualizer: content size change', this.__id, {
              sizeChange: blockSize - lastSize,
              newSize: blockSize,
            });
            lastSize = blockSize;
          }
        }
      } else {
        if (entry.target === this.root) {
          if (blockSize !== this.height) {
            this.heightDirty = true;
            shouldQueueUpdate = true;
          }
        } else if (entry.target === this.contentContainer) {
          this.scrollHeightDirty = true;
          shouldQueueUpdate = true;
          if (this.config.resizeDebugging) {
            console.log('Virtualizer: scroller size change', this.__id, {
              sizeChange: blockSize - lastSize,
              newSize: blockSize,
            });
            lastSize = blockSize;
          }
        }
      }
    }

    if (shouldQueueUpdate) {
      queueRender(this.computeRenderRangeAndEmit);
    }
  };

  private setupWindow() {
    if (this.root == null || !(this.root instanceof Document)) {
      throw new Error('Virtualizer.setupWindow: Invalid setup method');
    }
    window.addEventListener('scroll', this.handleWindowScroll, {
      passive: true,
    });
    window.addEventListener('resize', this.handleWindowResize, {
      passive: true,
    });
    this.resizeObserver?.observe(this.root.documentElement);
  }

  private setupElement(contentContainer: Element | undefined) {
    if (this.root == null || this.root instanceof Document) {
      throw new Error('Virtualizer.setupElement: Invalid setup method');
    }
    this.root.addEventListener('scroll', this.handleElementScroll, {
      passive: true,
    });
    for (const type of READER_INPUT) {
      this.root.addEventListener(type, this.release, { passive: true });
    }
    this.resizeObserver?.observe(this.root);
    contentContainer ??= this.root.firstElementChild ?? undefined;
    if (contentContainer instanceof HTMLElement) {
      this.contentContainer = contentContainer;
      this.resizeObserver?.observe(contentContainer);
    }
  }

  cleanUp(): void {
    dequeueRender(this.computeRenderRangeAndEmit);
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = undefined;
    this.root?.removeEventListener('scroll', this.handleElementScroll);
    for (const type of READER_INPUT) {
      this.root?.removeEventListener(type, this.release);
    }
    window.removeEventListener('scroll', this.handleWindowScroll);
    window.removeEventListener('resize', this.handleWindowResize);
    this.release();
    this.root = undefined;
    this.contentContainer = undefined;
    this.observers.clear();
    this.visibleInstances.clear();
    this.instancesChanged.clear();
    this.reconcileQueue.clear();
    this.connectQueue.clear();
    this.visibleInstancesDirty = false;
    this.windowSpecs = { top: 0, bottom: 0 };
    this.scrollTop = 0;
    this.height = 0;
    this.scrollHeight = 0;
    this.scrollDirty = true;
    this.heightDirty = true;
    this.scrollHeightDirty = true;
  }

  getOffsetInScrollContainer(element: HTMLElement): number {
    return (
      this.getScrollTop() +
      getRelativeBoundingTop(element, this.getScrollContainerElement())
    );
  }

  connect(container: HTMLElement, instance: SubscribedInstance): () => void {
    if (this.observers.has(container)) {
      throw new Error('Virtualizer.connect: instance is already connected...');
    }
    // If we are racing against the intersectionObserver, then we should just
    // queue up the connection for when the observer does get set up
    if (this.intersectionObserver == null) {
      this.connectQueue.set(container, instance);
    } else {
      // FIXME(amadeus): Go through the connection phase a bit more closely...
      this.intersectionObserver.observe(container);
      this.observers.set(container, instance);
      this.instancesChanged.add(instance);
      this.markDOMDirty();
      queueRender(this.computeRenderRangeAndEmit);
    }
    return () => this.disconnect(container);
  }

  disconnect(container: HTMLElement): void {
    const instance = this.observers.get(container);
    this.connectQueue.delete(container);
    if (instance == null) {
      return;
    }
    this.intersectionObserver?.unobserve(container);
    this.observers.delete(container);
    this.instancesChanged.delete(instance);
    this.reconcileQueue.delete(instance);
    if (this.visibleInstances.delete(container)) {
      this.visibleInstancesDirty = true;
    }
    this.markDOMDirty();
    queueRender(this.computeRenderRangeAndEmit);
  }

  private handleWindowResize = () => {
    if (Virtualizer.__STOP || window.innerHeight === this.height) {
      return;
    }
    this.heightDirty = true;
    queueRender(this.computeRenderRangeAndEmit);
  };

  private handleWindowScroll = () => {
    if (
      Virtualizer.__STOP ||
      this.root == null ||
      !(this.root instanceof Document)
    ) {
      return;
    }
    this.scrollDirty = true;
    queueRender(this.computeRenderRangeAndEmit);
  };

  private handleElementScroll = () => {
    if (
      Virtualizer.__STOP ||
      this.root == null ||
      this.root instanceof Document
    ) {
      return;
    }
    this.scrollDirty = true;
    queueRender(this.computeRenderRangeAndEmit);
  };

  private computeRenderRangeAndEmit = () => {
    if (Virtualizer.__STOP) {
      return;
    }
    const wrapperDirty = this.heightDirty || this.scrollHeightDirty;
    this.followHeld();
    let instancesHaveChanged = this.instancesChanged.size > 0;

    // NEUVE FORK: a changed instance can move every other one, so the window is
    // worked out afresh, or this pass would draw the lines of the old one.
    const windowSpecs = createWindowFromScrollPosition({
      scrollTop: this.getScrollTop(),
      height: this.getHeight(),
      scrollHeight: this.getScrollHeight(),
      overscrollSize: this.config.overscrollSize,
    });
    if (
      !instancesHaveChanged &&
      !wrapperDirty &&
      areVirtualWindowSpecsEqual(this.windowSpecs, windowSpecs) &&
      this.renderedObservers === this.observers.size &&
      !this.visibleInstancesDirty &&
      this.reconcileQueue.size === 0
    ) {
      return;
    }
    this.windowSpecs = windowSpecs;
    this.visibleInstancesDirty = false;
    this.renderedObservers = this.observers.size;
    const kept = this.pendingAnchor;
    const anchor = kept ?? this.getScrollAnchor(this.height);
    this.pendingAnchor = undefined;
    const releaseFocus = this.holdFocus(anchor?.fileElement);
    const updatedInstances = new Set<SubscribedInstance>();
    // NOTE(amadeus): If the wrapper is dirty, we need to force every component
    // to re-render
    const instances = wrapperDirty ? this.observers : this.visibleInstances;
    // NEUVE FORK: a render changes the DOM, so a position read after one makes
    // the browser lay the page out again. Every position is read first.
    if (wrapperDirty) {
      for (const instance of instances.values()) {
        instance.measureTop();
      }
    }
    for (const instance of instances.values()) {
      if (instance.onRender()) {
        updatedInstances.add(instance);
      }
    }
    for (const instance of this.instancesChanged) {
      if (updatedInstances.has(instance)) continue;
      if (instance.onRender()) {
        updatedInstances.add(instance);
      }
    }

    const anchorDrawn = this.scrollFix(anchor, anchor === kept);

    releaseFocus();

    for (const instance of updatedInstances) {
      this.reconcileQueue.delete(instance);
      instance.reconcileHeights();
    }
    // Reconcile externally-rendered instances that may have new heights
    for (const instance of this.reconcileQueue) {
      if (instance.reconcileHeights()) {
        instancesHaveChanged = true;
      }
    }
    this.reconcileQueue.clear();
    instancesHaveChanged ||= this.instancesChanged.size > 0;

    // Reconciliation reads virtualized offsets and can consume dirty geometry
    // flags, so mark after it when an instance update needs a corrected pass.
    if (instancesHaveChanged) {
      this.markDOMDirty();
    }

    if (instancesHaveChanged || wrapperDirty) {
      queueRender(this.computeRenderRangeAndEmit);
    }
    updatedInstances.clear();
    this.instancesChanged.clear();
    // NEUVE FORK: draw the reader's line in this frame, not in the next one.
    if (!anchorDrawn) {
      this.computeRenderRangeAndEmit();
    }
  };

  /**
   * Keeps the keyboard in the scroll container while lines come and go. Call
   * what it answers once they are drawn: code that is gone leaves the keyboard
   * to its file, or to its row of unchanged lines where those open in place, and
   * anything scrolled far out of view to the file being read.
   */
  private holdFocus(reading: HTMLElement | undefined): () => void {
    const root = this.getScrollContainerElement();
    const { activeElement } = document;
    if (
      !(activeElement instanceof HTMLElement) ||
      activeElement === root ||
      root?.contains(activeElement) !== true
    ) {
      return () => {};
    }
    const code = activeElement.shadowRoot?.activeElement;
    // Without a tabindex, a browser takes the keyboard from code that no longer
    // needs to scroll sideways.
    const inCode = code instanceof HTMLElement && code.dataset.code != null;
    if (inCode) {
      code.tabIndex = 0;
    }
    const row =
      this.observers.get(activeElement)?.expandsInPlace === true
        ? code?.closest<HTMLElement>('[data-expand-index]')
        : undefined;
    const near = this.isInstanceVisible(
      this.getOffsetInScrollContainer(activeElement),
      activeElement.offsetHeight
    );
    return () => {
      // A file takes the keyboard itself, or leaves it to an element around it.
      if (near) {
        if (
          code?.isConnected === false &&
          activeElement.shadowRoot?.activeElement == null
        ) {
          const buttons = Array.from(
            activeElement.shadowRoot?.querySelectorAll<HTMLElement>(
              `[data-expand-index="${row?.dataset.expandIndex}"] [data-expand-button]`
            ) ?? []
          ).filter((button) => button.checkVisibility());
          const next =
            buttons.find(({ ariaLabel }) => ariaLabel === code.ariaLabel) ??
            buttons[0] ??
            activeElement.closest<HTMLElement>('[tabindex]');
          next?.focus({ preventScroll: true });
        }
        return;
      }
      if (reading == null) {
        return;
      }
      const target = reading.closest<HTMLElement>('[tabindex]');
      // An element around the file takes it only from another file, not from a
      // control or a comment being written.
      if (
        target === reading ||
        inCode ||
        activeElement
          .querySelector(reading.localName)
          ?.closest('[tabindex]') === activeElement
      ) {
        target?.focus({ preventScroll: true });
      }
    };
  }

  /**
   * Puts the anchor back where it was. False when its line isn't drawn there: a
   * `kept` one is then put back once more, by what the lines above it measure.
   */
  private scrollFix(anchor: ScrollAnchor | undefined, kept: boolean): boolean {
    // A held edge of the content outranks the reader's line.
    if (this.held != null && this.held.element === this.contentContainer) {
      this.followHeld();
      return true;
    }
    if (anchor == null) {
      return true;
    }
    const scrollContainer = this.getScrollContainerElement();
    const { lineIndex, lineOffset, fileElement, fileOffset, fileTypeOffset } =
      anchor;
    if (lineIndex != null && lineOffset != null) {
      const element = fileElement.shadowRoot?.querySelector(
        `[data-line][data-line-index="${lineIndex}"]`
      );
      if (element instanceof HTMLElement) {
        const top = getRelativeBoundingTop(element, scrollContainer);
        if (top !== lineOffset) {
          const scrollOffset = top - lineOffset;
          this.applyScrollFix(scrollOffset);
        }
        return true;
      }
    }
    const top = getRelativeBoundingTop(fileElement, scrollContainer);
    const lineTop = anchor.getLineTop?.();
    if (lineTop != null && lineOffset != null) {
      this.applyScrollFix(top + lineTop - lineOffset);
      // Lines that wrap above it are only measured once drawn, so the next pass
      // puts the line itself back, or leaves the file here if it isn't drawn.
      if (kept) {
        this.pendingAnchor = {
          ...anchor,
          fileTypeOffset: 'top',
          fileOffset: lineOffset - lineTop,
          getLineTop: undefined,
        };
      }
      return false;
    }
    if (fileTypeOffset === 'top') {
      if (top !== fileOffset) {
        this.applyScrollFix(top - fileOffset);
      }
    } else {
      const bottom = top + fileElement.getBoundingClientRect().height;
      if (bottom !== fileOffset) {
        this.applyScrollFix(bottom - fileOffset);
      }
    }
    return true;
  }

  private applyScrollFix(scrollOffset: number) {
    if (this.root == null || this.root instanceof Document) {
      window.scrollTo({
        top: window.scrollY + scrollOffset,
        behavior: 'instant',
      });
    } else {
      this.root.scrollTo({
        top: this.root.scrollTop + scrollOffset,
        behavior: 'instant',
      });
    }
    // Because we fixed our scroll positions, it means something resized or
    // moved around, so we should mark everything as dirty so the
    // reconciliation call will get the latest data when figuring calling
    // .getOffsetInScrollContainer
    this.markDOMDirty();
  }

  // This function tries to figure out the closest file or line to the viewport
  // top that's visible to use as a relative marker for how to fix scroll
  // position after issuing dom updates
  private getScrollAnchor(viewportHeight: number): ScrollAnchor | undefined {
    const scrollContainer = this.getScrollContainerElement();
    let bestAnchor: ScrollAnchor | undefined;

    for (const [fileElement, instance] of this.visibleInstances.entries()) {
      const fileTop = getRelativeBoundingTop(fileElement, scrollContainer);
      const fileBottom = fileTop + fileElement.offsetHeight;

      // Determine file offset and type based on position
      // Only use bottom anchor when entire file is above viewport
      let fileOffset: number;
      let fileTypeOffset: 'top' | 'bottom';
      if (fileBottom <= 0) {
        // Entire file is above viewport - use bottom as anchor
        fileOffset = fileBottom;
        fileTypeOffset = 'bottom';
      } else {
        // File is at least partially visible or below - use top
        fileOffset = fileTop;
        fileTypeOffset = 'top';
      }

      // Find the best line (first fully visible) within this file
      let bestLineIndex: string | undefined;
      let bestLineOffset: number | undefined;
      let getLineTop: ScrollAnchor['getLineTop'];

      // Only search for lines if file potentially intersects viewport
      if (fileBottom > 0 && fileTop < viewportHeight) {
        for (const line of fileElement.shadowRoot?.querySelectorAll(
          '[data-line][data-line-index]'
        ) ?? []) {
          if (!(line instanceof HTMLElement)) continue;
          const lineIndex = line.dataset.lineIndex;
          if (lineIndex == null) continue;

          const lineOffset = getRelativeBoundingTop(line, scrollContainer);

          // Ignore lines with negative offsets (above viewport top)
          if (lineOffset < 0) continue;

          // First visible line in DOM order is the best one because
          // querySelectorAll will grab lines in order as they appear in the
          // DOM
          bestLineIndex = lineIndex;
          bestLineOffset = lineOffset;
          const lineNumber = Number(line.dataset.line);
          const side =
            line.dataset.lineType === 'change-deletion' ||
            line.closest('[data-deletions]') != null
              ? 'deletions'
              : 'additions';
          getLineTop = () => instance.getLinePosition(lineNumber, side)?.top;
          break;
        }
      }

      // If we already have an anchor with a visible line, skip files without one
      if (bestAnchor?.lineOffset != null && bestLineOffset == null) {
        continue;
      }

      // Decide if this file should become the new best anchor
      let shouldReplace = false;
      // If we don't already have an anchor we should set one
      if (bestAnchor == null) {
        shouldReplace = true;
      }
      // If we found a better line anchor, we should replace the old one
      else if (
        bestLineOffset != null &&
        (bestAnchor.lineOffset == null ||
          bestLineOffset < bestAnchor.lineOffset)
      ) {
        shouldReplace = true;
      }
      // Otherwise we need to compare file only anchors
      else if (bestLineOffset == null && bestAnchor.lineOffset == null) {
        // Favor files with their tops in view
        if (
          fileOffset >= 0 &&
          (bestAnchor.fileOffset < 0 || fileOffset < bestAnchor.fileOffset)
        ) {
          shouldReplace = true;
        }
        // Or the closest file
        else if (
          fileOffset < 0 &&
          bestAnchor.fileOffset < 0 &&
          fileOffset > bestAnchor.fileOffset
        ) {
          shouldReplace = true;
        }
      }

      if (shouldReplace) {
        bestAnchor = {
          fileElement,
          fileTypeOffset,
          fileOffset,
          lineIndex: bestLineIndex,
          lineOffset: bestLineOffset,
          getLineTop,
        };
      }
    }

    return bestAnchor;
  }

  private handleIntersectionChange = (
    entries: IntersectionObserverEntry[]
  ): void => {
    this.scrollDirty = true;
    for (const { target, isIntersecting } of entries) {
      if (!(target instanceof HTMLElement)) {
        throw new Error(
          'Virtualizer.handleIntersectionChange: target not an HTMLElement'
        );
      }
      const instance = this.observers.get(target);
      // IntersectionObserver delivers entries asynchronously, so an entry can
      // arrive after the target was unobserved via disconnect() or releaseElement().
      if (instance == null) {
        continue;
      }
      if (isIntersecting && !this.visibleInstances.has(target)) {
        instance.setVisibility(true);
        this.visibleInstances.set(target, instance);
        this.visibleInstancesDirty = true;
      } else if (!isIntersecting && this.visibleInstances.has(target)) {
        instance.setVisibility(false);
        this.visibleInstances.delete(target);
        this.visibleInstancesDirty = true;
      }
    }

    if (this.visibleInstancesDirty) {
      // Since this call is already debounced, should we just call
      // computeRenderRangeAndEmit directly?
      queueRender(this.computeRenderRangeAndEmit);
    }
    // Debug logging for visible instances
    // console.log(
    //   'handleIntersectionChange',
    //   ...Array.from(this.visibleInstances.keys())
    // );
  };

  /** Return the logical vertical position for the scroll container */
  public getScrollTop(): number {
    if (!this.scrollDirty) {
      return this.scrollTop;
    }
    this.scrollDirty = false;
    let scrollTop = (() => {
      if (this.root == null) {
        return 0;
      }
      if (this.root instanceof Document) {
        return window.scrollY;
      }
      return this.root.scrollTop;
    })();

    // Lets always make sure to clamp scroll position cases of
    // over/bounce scroll
    scrollTop = this.clampScrollTop(scrollTop);
    this.scrollTop = scrollTop;
    return scrollTop;
  }

  /** Scroll to a logical vertical position and queue the normal render pass. */
  public scrollTo({ top, behavior = 'auto' }: VirtualizerScrollOptions): void {
    const { root } = this;
    if (root == null) {
      return;
    }

    const scrollTop = this.clampScrollTop(top);
    if (root instanceof Document) {
      window.scrollTo({ top: scrollTop, behavior });
    } else {
      root.scrollTo({ top: scrollTop, behavior });
    }
    this.scrollDirty = true;
    queueRender(this.computeRenderRangeAndEmit);
  }

  /**
   * Brings an element of the scroll container to its top, and keeps it there
   * while the content changes, until the reader moves the page. With an
   * `offset`, the place that far below the element's top is kept instead.
   */
  public scrollToElement(
    element: HTMLElement,
    behavior?: ScrollBehavior,
    offset = () => 0
  ): void {
    this.release();
    this.markDOMDirty();
    const top = this.clampScrollTop(
      this.getOffsetInScrollContainer(element) + offset()
    );
    const height = this.getScrollHeight();
    this.held = { element, offset, top, glides: behavior === 'smooth', height };
    // The browser would keep a line in place and move the page off a held edge.
    if (element === this.contentContainer) {
      this.getScrollContainerElement()?.style.setProperty(
        'overflow-anchor',
        'none'
      );
    }
    this.scrollTo({ top, behavior });
  }

  /**
   * Scrolls back to the held element once a change in the content has moved it
   * or the page. A page that moves with no such change was scrolled by
   * something else, such as the browser's find or focus, and is let go. After a
   * glide such a scroll goes unnoticed: the element stays held until the
   * reader's next input in the container.
   */
  private followHeld(): void {
    const { held } = this;
    if (held == null) {
      return;
    }
    this.markDOMDirty();
    const top = this.clampScrollTop(
      this.getOffsetInScrollContainer(held.element) + held.offset()
    );
    const height = this.getScrollHeight();
    const from = held.glides ? held.top : this.getScrollTop();
    const changed = height !== held.height || Math.abs(top - held.top) >= 1;
    held.top = top;
    held.height = height;
    if (Math.abs(top - from) < 1) {
      return;
    }
    if (changed) {
      this.scrollTo({ top, behavior: 'instant' });
    } else {
      this.release();
    }
  }

  /** Lets go of the held element, for a scroll that starts outside the container. */
  release = (): void => {
    if (this.held != null && this.held.element === this.contentContainer) {
      this.getScrollContainerElement()?.style.removeProperty('overflow-anchor');
    }
    this.pendingAnchor = undefined;
    this.held = undefined;
  };

  private clampScrollTop(scrollTop: number): number {
    return Math.max(
      0,
      Math.min(scrollTop, this.getScrollHeight() - this.getHeight())
    );
  }

  private getScrollHeight() {
    if (!this.scrollHeightDirty) {
      return this.scrollHeight;
    }
    this.scrollHeightDirty = false;
    this.scrollHeight = (() => {
      if (this.root == null) {
        return 0;
      }
      if (this.root instanceof Document) {
        return this.root.documentElement.scrollHeight;
      }
      return this.root.scrollHeight;
    })();
    return this.scrollHeight;
  }

  private getHeight() {
    if (!this.heightDirty) {
      return this.height;
    }
    this.heightDirty = false;
    this.height = (() => {
      if (this.root == null) {
        return 0;
      }
      if (this.root instanceof Document) {
        return globalThis.innerHeight;
      }
      return this.root.getBoundingClientRect().height;
    })();
    return this.height;
  }

  markDOMDirty(): void {
    this.scrollDirty = true;
    this.scrollHeightDirty = true;
    this.heightDirty = true;
  }

  private getScrollContainerElement(): HTMLElement | undefined {
    return this.root == null || this.root instanceof Document
      ? undefined
      : this.root;
  }
}

// This function is like a generalized getBoundingClientRect for it's relative
// scroll container
function getRelativeBoundingTop(
  element: HTMLElement,
  scrollContainer: HTMLElement | undefined
) {
  const rect = element.getBoundingClientRect();
  const scrollContainerTop = scrollContainer?.getBoundingClientRect().top ?? 0;
  return rect.top - scrollContainerTop;
}
