// NEUVE FORK: new file. See NOTICE.md ("Overlay annotation layer").
//
// Upstream Pierre renders every line annotation as an extra row inside the
// code grid (`[data-line-annotation]`), so opening an annotation pushes the
// code below it down. In `annotationLayout: 'overlay'` mode the renderer is
// given no annotations at all and this manager instead renders them into a
// separate, absolutely positioned layer inside the same shadow root. The code
// rows never move; only the layer's items do.
//
// Alignment
// ---------
// The layer is a sibling of the `<pre>` and is positioned against the host
// element (`:host([data-annotation-layout='overlay'])` is `position:
// relative`). Each item is placed with `transform: translateY(top)` where
// `top` is the anchor row's offset from the top of the host:
//
//   1. If the anchor row is rendered, `top = row.top - layer.top` from
//      `getBoundingClientRect()`. Both rectangles live in the same scroll
//      content, so the difference does not change while scrolling and no
//      scroll listener is needed.
//   2. If the row is not rendered (virtualized out of the window), the host
//      supplies a layout estimate — VirtualizedFileDiff uses
//      `getLinePosition()`, which already accounts for expanded hunks,
//      separators and measured row heights. The estimate is replaced by a
//      measurement as soon as the row renders again.
//   3. Otherwise (the line is folded inside collapsed context) the item is
//      hidden until the line becomes renderable.
//
// After the anchor tops are known, items are stacked in anchor order: an item
// never starts above its anchor, and never overlaps the item above it
// (`top_i = max(anchorTop_i, bottom_{i-1} + gap)`). A pushed item is flagged
// `data-displaced`. Layout runs after every render (scroll windows,
// expandHunk, diff or option changes), on host and item resize, and when
// slotted content changes, always coalesced into one animation frame.
//
// Isolation
// ---------
// At most one annotation is expanded per layer. While one is, every other
// item is dimmed, `inert` (no focus, no pointer) and the shared hint is
// hidden. Dismissed annotations collapse to their pin: only their body slot
// is hidden, so the L0 pin stays visible and can reopen it.
import type {
  AnnotationSide,
  DiffLineAnnotation,
  SelectedLineRange,
} from '../types';

export type AnnotationLayout = 'inline' | 'overlay';

export interface AnnotationOverlayAnchor {
  side: AnnotationSide;
  lineNumber: number;
  /** NEUVE FORK: anchored at the row holding this slot (see anchorSlot). */
  slot?: string;
}

export interface AnnotationOverlayEntry extends AnnotationOverlayAnchor {
  /** Stable annotation id: `annotation.id` or a positional fallback. */
  id: string;
}

export type AnnotationOverlayPositionSource =
  | 'measured'
  | 'estimated'
  | 'unavailable';

export interface AnnotationOverlayItemLayout extends AnnotationOverlayAnchor {
  /** `${side}:${lineNumber}` */
  anchorKey: string;
  annotationIds: string[];
  /** Offset of the anchor row from the top of the host, in px. */
  anchorTop: number | undefined;
  /** Where the item was placed after stacking, in px. */
  top: number | undefined;
  height: number;
  /** True when stacking pushed the item below its anchor row. */
  displaced: boolean;
  source: AnnotationOverlayPositionSource;
}

export interface AnnotationOverlayState {
  /** The single expanded annotation in this layer, if any. */
  expandedId: string | undefined;
  /** Annotations collapsed back to their pin. */
  dismissedIds: string[];
  /** Annotation whose pin currently owns the shared hint. */
  hintId: string | undefined;
  /**
   * A layer elsewhere (another file, another surface) is expanded: every item
   * here dims and stops responding too, so isolation spans the whole page.
   */
  isolated: boolean;
  /**
   * A line range to tint on the code, tying an annotation to the lines it is
   * about: `strong` while it is open, `hint` while its pin is pointed at.
   */
  highlight: AnnotationOverlayHighlight | undefined;
  /**
   * NEUVE FORK: lines a jump just landed on. Tagged `data-overlay-land` with
   * `key`; the host alternates the key ('a' / 'b') so a repeat landing
   * restarts the tint, or passes 'static' for a reduced-motion tint.
   */
  landing: AnnotationOverlayLanding | undefined;
  /**
   * NEUVE FORK: lines an open marker (its card, or its line's list) is
   * about. Tagged `data-overlay-engaged` (`first` / `mid` / `last` / `only`
   * in each column) alongside any `highlight`, so a pointed-at range and an
   * open one show together.
   */
  engaged?: SelectedLineRange | undefined;
}

export interface AnnotationOverlayHighlight {
  range: SelectedLineRange;
  /** NEUVE FORK: more ranges tinted the same (a section's separate runs). */
  ranges?: SelectedLineRange[];
  tone: 'strong' | 'hint';
}

export interface AnnotationOverlayLanding {
  range: SelectedLineRange;
  /** NEUVE FORK: more ranges that land with it (a section's separate runs). */
  ranges?: SelectedLineRange[];
  key: 'a' | 'b' | 'static';
}

export interface AnnotationOverlayHost {
  /** Locate the rendered content row for an anchor, if it is in the DOM. */
  findRenderedRow(anchor: AnnotationOverlayAnchor): HTMLElement | undefined;
  /** Locate every rendered element (content row and gutter cell) to tag. */
  findRenderedRowElements(anchor: AnnotationOverlayAnchor): HTMLElement[];
  /** The element rows are rendered into; tags are cleared from it. */
  getCodeRoot(): HTMLElement | undefined;
  /** Every rendered row element (content rows and gutter cells) in a range. */
  findRangeRowElements(range: SelectedLineRange): HTMLElement[];
  /** Layout estimate (px from host top) for a row that is not rendered. */
  estimateLineTop?(anchor: AnnotationOverlayAnchor): number | undefined;
}

export interface AnnotationOverlayOptions {
  /** Vertical gap between stacked items, px. Defaults to 2. */
  stackGap?: number;
  /** Vertical gap between a pin row and the shared hint, px. Defaults to 6. */
  hintGap?: number;
  /**
   * Keep stacked items inside the host's height (an upward pass after the
   * downward one). Defaults to true; the expanded item is exempt.
   */
  containWithinHost?: boolean;
  onLayout?(layout: AnnotationOverlayItemLayout[]): void;
  onStateChange?(state: AnnotationOverlayState): void;
}

export const OVERLAY_HINT_SLOT_NAME = 'overlay-hint';

export function getOverlayAnnotationId<LAnnotation>(
  annotation: DiffLineAnnotation<LAnnotation>,
  index: number
): string {
  return (
    annotation.id ?? `${annotation.side}:${annotation.lineNumber}:${index}`
  );
}

export function getOverlayAnchorKey(anchor: AnnotationOverlayAnchor): string {
  return anchor.slot != null
    ? `slot:${anchor.slot}`
    : `${anchor.side}:${anchor.lineNumber}`;
}

/** Slot for an annotation's L0 pin; always visible. */
export function getOverlayPinSlotName(id: string): string {
  return `overlay-pin:${id}`;
}

/** Slot for an annotation's body; hidden while dismissed (unless expanded). */
export function getOverlayBodySlotName(id: string): string {
  return `overlay-body:${id}`;
}

export function toOverlayEntries<LAnnotation>(
  annotations: DiffLineAnnotation<LAnnotation>[]
): AnnotationOverlayEntry[] {
  return annotations.map((annotation, index) => ({
    id: getOverlayAnnotationId(annotation, index),
    side: annotation.side,
    lineNumber: annotation.lineNumber,
    ...(annotation.anchorSlot != null ? { slot: annotation.anchorSlot } : {}),
  }));
}

interface OverlayItem {
  anchor: AnnotationOverlayAnchor;
  anchorKey: string;
  element: HTMLDivElement;
  pins: HTMLDivElement;
  bodies: HTMLDivElement;
  ids: string[];
  pinSlots: Map<string, HTMLSlotElement>;
  bodyWrappers: Map<string, HTMLDivElement>;
  layout: AnnotationOverlayItemLayout | undefined;
  /** NEUVE FORK: the pin row's rendered width, from the last layout. */
  pinsWidth: number;
}

/** The room an anchor row keeps clear of its pins (style.css). */
function setPinsWidth(row: HTMLElement, width: number): void {
  row.style.setProperty('--diffs-overlay-pins-width', `${Math.ceil(width)}px`);
}

const SIDE_ORDER: Record<AnnotationSide, number> = {
  deletions: 0,
  additions: 1,
};

// NEUVE FORK: one fade per overlay layer. The range highlight and the engaged
// outline each fade as one box: the code root carries the layer's amount
// (`--diffs-overlay-<layer>-in`, and `-out` for lines it has just left) and
// every tagged row mixes its tint by it, so a range of any length — rows that
// render later, across hunks, scrolled away — runs one animation, not one per
// row. The amounts are registered so they interpolate and inherit into rows.
type FadeLayer = 'range' | 'engaged';

interface OverlayFade<Leaving> {
  /** What the layer shows now (its lines), or undefined. */
  key: string | undefined;
  /** Lines the layer has just left, fading out under the current tint. */
  leaving: (Leaving & { key: string }) | undefined;
  enter: Animation | undefined;
  exit: Animation | undefined;
}

interface RangeLeaving {
  ranges: SelectedLineRange[];
  tone: AnnotationOverlayHighlight['tone'];
  /** Lines the engaged outline covered then: the range's tint never showed there. */
  mask: SelectedLineRange | undefined;
}

let overlayAmountsRegistered = false;

function registerOverlayAmounts(): void {
  if (overlayAmountsRegistered) return;
  overlayAmountsRegistered = true;
  if (typeof CSS === 'undefined' || !('registerProperty' in CSS)) return;
  for (const name of [
    '--diffs-overlay-range-in',
    '--diffs-overlay-range-out',
    '--diffs-overlay-engaged-in',
    '--diffs-overlay-engaged-out',
    '--diffs-overlay-land-amount',
  ]) {
    try {
      CSS.registerProperty({
        name,
        syntax: '<number>',
        inherits: true,
        initialValue: '0',
      });
    } catch {
      // Already registered in this document (another copy of the renderer).
    }
  }
}

function rangesKey(ranges: SelectedLineRange[] | undefined): string | undefined {
  return ranges == null ? undefined : JSON.stringify(ranges);
}

function msOf(duration: string): number {
  const value = parseFloat(duration);
  if (!Number.isFinite(value)) return 0;
  return duration.trim().endsWith('ms') ? value : value * 1000;
}

/** Tag each column's elements (code rows, number cells, per side) by place. */
function tagColumns(
  elements: HTMLElement[],
  attribute: string,
  suffix = ''
): void {
  const columns = new Map<Element | null, HTMLElement[]>();
  for (const element of [...elements].sort((a, b) =>
    a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
  )) {
    const column = columns.get(element.parentElement) ?? [];
    column.push(element);
    columns.set(element.parentElement, column);
  }
  for (const column of columns.values()) {
    column.forEach((element, index) => {
      const first = index === 0;
      const last = index === column.length - 1;
      element.setAttribute(
        attribute,
        `${first && last ? 'only' : first ? 'first' : last ? 'last' : 'mid'}${suffix}`
      );
    });
  }
}

export class AnnotationOverlayManager {
  private layer: HTMLDivElement | undefined;
  private hint: HTMLDivElement | undefined;
  private items: Map<string, OverlayItem> = new Map();
  private entries: AnnotationOverlayEntry[] = [];
  private expandedId: string | undefined;
  private dismissed: Set<string> = new Set();
  private hintId: string | undefined;
  private isolated = false;
  private highlight: AnnotationOverlayHighlight | undefined;
  private landing: AnnotationOverlayLanding | undefined;
  private engaged: SelectedLineRange | undefined;
  private activeAnchorKey: string | undefined;
  private resizeObserver: ResizeObserver | undefined;
  private frame: number | undefined;
  private lastLayout: AnnotationOverlayItemLayout[] = [];
  private visible = true;
  private rangeFade: OverlayFade<RangeLeaving> = {
    key: undefined,
    leaving: undefined,
    enter: undefined,
    exit: undefined,
  };
  /** The host's outline tone (`data-engaged-tone`) while the outline showed. */
  private engagedTone: string | null = null;
  private engagedFade: OverlayFade<{
    range: SelectedLineRange;
    tone: string | null;
  }> = {
    key: undefined,
    leaving: undefined,
    enter: undefined,
    exit: undefined,
  };

  constructor(
    private readonly host: AnnotationOverlayHost,
    private options: AnnotationOverlayOptions = {}
  ) {
    registerOverlayAmounts();
  }

  setOptions(options: AnnotationOverlayOptions): void {
    this.options = options;
  }

  /** Ensure the layer exists inside `shadowRoot`, after the code. */
  attach(hostElement: HTMLElement, shadowRoot: ShadowRoot): void {
    hostElement.dataset.annotationLayout = 'overlay';
    if (this.layer == null) {
      this.layer = document.createElement('div');
      this.layer.dataset.annotationOverlay = '';
      this.layer.setAttribute('role', 'presentation');
      this.layer.addEventListener('slotchange', this.handleSlotChange);
      this.hint = document.createElement('div');
      this.hint.dataset.overlayHint = '';
      this.hint.hidden = true;
      this.hint.setAttribute('aria-hidden', 'true');
      const hintSlot = document.createElement('slot');
      hintSlot.name = OVERLAY_HINT_SLOT_NAME;
      this.hint.appendChild(hintSlot);
      this.layer.appendChild(this.hint);
      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver(this.handleResize);
        this.resizeObserver.observe(hostElement);
        for (const item of this.items.values()) {
          this.resizeObserver.observe(item.element);
        }
      }
    }
    // Keep the layer last so it paints above the code without z-index games.
    if (this.layer.parentNode !== shadowRoot || this.layer.nextSibling != null) {
      shadowRoot.appendChild(this.layer);
    }
  }

  setAnnotations(entries: AnnotationOverlayEntry[]): void {
    this.entries = entries;
    const byAnchor = new Map<string, AnnotationOverlayEntry[]>();
    for (const entry of entries) {
      const key = getOverlayAnchorKey(entry);
      const list = byAnchor.get(key) ?? [];
      list.push(entry);
      byAnchor.set(key, list);
    }

    for (const [key, item] of this.items) {
      if (!byAnchor.has(key)) {
        this.resizeObserver?.unobserve(item.element);
        item.element.remove();
        this.items.delete(key);
      }
    }

    for (const [key, list] of byAnchor) {
      let item = this.items.get(key);
      if (item == null) {
        item = this.createItem(list[0]);
        this.items.set(key, item);
      }
      this.syncItemSlots(item, list);
    }

    // Forget state for annotations that no longer exist.
    const ids = new Set(entries.map((entry) => entry.id));
    for (const id of this.dismissed) {
      if (!ids.has(id)) this.dismissed.delete(id);
    }
    if (this.expandedId != null && !ids.has(this.expandedId)) {
      this.expandedId = undefined;
    }
    if (this.hintId != null && !ids.has(this.hintId)) {
      this.hintId = undefined;
    }
    this.applyState();
    this.scheduleLayout();
  }

  getEntries(): AnnotationOverlayEntry[] {
    return this.entries;
  }

  getState(): AnnotationOverlayState {
    return {
      expandedId: this.expandedId,
      dismissedIds: [...this.dismissed],
      hintId: this.hintId,
      isolated: this.isolated,
      highlight: this.highlight,
      landing: this.landing,
      engaged: this.engaged,
    };
  }

  /** Replace the whole state (hosts that keep state elsewhere sync here). */
  setState(state: Partial<AnnotationOverlayState>): void {
    if ('expandedId' in state) this.expandedId = state.expandedId;
    if (state.dismissedIds != null) this.dismissed = new Set(state.dismissedIds);
    if ('hintId' in state) this.hintId = state.hintId;
    if (state.isolated != null) this.isolated = state.isolated;
    const { highlight, engaged } = this;
    if ('highlight' in state) this.highlight = state.highlight;
    if ('landing' in state) this.landing = state.landing;
    if ('engaged' in state) this.engaged = state.engaged;
    this.moveFade(
      this.rangeFade,
      'range',
      rangesKey(
        this.highlight && [this.highlight.range, ...(this.highlight.ranges ?? [])]
      ),
      highlight && {
        ranges: [highlight.range, ...(highlight.ranges ?? [])],
        tone: highlight.tone,
        mask: engaged,
      },
      // The same lines written another way (a pointed-at pin, then its open
      // card) are the same box: only the tone changes.
      () => {
        if (highlight == null || this.highlight == null) return false;
        const rows = (h: AnnotationOverlayHighlight) =>
          new Set(
            [h.range, ...(h.ranges ?? [])].flatMap((range) =>
              this.host.findRangeRowElements(range)
            )
          );
        const before = rows(highlight);
        const after = rows(this.highlight);
        return (
          before.size > 0 &&
          before.size === after.size &&
          [...after].every((row) => before.has(row))
        );
      }
    );
    // An outline that keeps some of its lines (the composer's selection as it
    // is dragged) is the same box changing shape, so it does not fade again.
    this.moveFade(
      this.engagedFade,
      'engaged',
      rangesKey(this.engaged && [this.engaged]),
      engaged && { range: engaged, tone: this.engagedTone },
      () => {
        if (engaged == null || this.engaged == null) return false;
        const kept = new Set(this.host.findRangeRowElements(engaged));
        return this.host
          .findRangeRowElements(this.engaged)
          .some((row) => kept.has(row));
      }
    );
    this.commitState();
  }

  /** Expand one annotation; any other expanded annotation collapses. */
  expand(id: string | undefined): void {
    this.expandedId = id;
    if (id != null) this.hintId = undefined;
    this.commitState();
  }

  collapse(): void {
    this.expand(undefined);
  }

  dismiss(id: string): void {
    this.dismissed.add(id);
    if (this.expandedId === id) this.expandedId = undefined;
    this.commitState();
  }

  reopen(id: string): void {
    this.dismissed.delete(id);
    this.commitState();
  }

  dismissAll(): void {
    for (const entry of this.entries) this.dismissed.add(entry.id);
    this.expandedId = undefined;
    this.hintId = undefined;
    this.commitState();
  }

  reopenAll(): void {
    this.dismissed.clear();
    this.commitState();
  }

  /** Show the shared hint under an annotation's pin (hover or focus). */
  showHint(id: string): void {
    if (this.expandedId != null || this.isolated) return;
    this.hintId = id;
    this.commitState();
  }

  hideHint(id?: string): void {
    if (id != null && this.hintId !== id) return;
    this.hintId = undefined;
    this.commitState();
  }

  /** Hide the whole layer (collapsed file, placeholder). */
  setVisible(visible: boolean): void {
    this.visible = visible;
    if (this.layer != null) this.layer.hidden = !visible;
  }

  getLayout(): AnnotationOverlayItemLayout[] {
    return this.lastLayout;
  }

  /** Re-measure after a render. Coalesced into the next frame. */
  sync(): void {
    this.tagRows();
    this.scheduleLayout();
  }

  /** Measure and place immediately (tests, or callers that need it now). */
  layoutNow(): AnnotationOverlayItemLayout[] {
    if (this.frame != null) {
      cancelAnimationFrame(this.frame);
      this.frame = undefined;
    }
    return this.layout();
  }

  cleanUp(): void {
    for (const fade of [this.rangeFade, this.engagedFade]) {
      fade.enter?.cancel();
      fade.exit?.cancel();
      fade.enter = fade.exit = fade.leaving = undefined;
    }
    if (this.frame != null) {
      cancelAnimationFrame(this.frame);
      this.frame = undefined;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    this.layer?.removeEventListener('slotchange', this.handleSlotChange);
    this.layer?.remove();
    this.layer = undefined;
    this.hint = undefined;
    this.items.clear();
    this.lastLayout = [];
  }

  private commitState(): void {
    this.applyState();
    this.tagRows();
    this.scheduleLayout();
    this.options.onStateChange?.(this.getState());
  }

  /**
   * NEUVE FORK: a layer moved to other lines (or none). The old lines fade
   * out from where they are and the new ones fade in, each one animation on
   * the code root (TIMING.lineTint, the overlay highlight). Re-entering lines
   * still fading out picks them up where they are. Instant under reduced
   * motion, and when `sameBox` says the layer only changed shape.
   */
  private moveFade<Leaving>(
    fade: OverlayFade<Leaving>,
    layer: FadeLayer,
    key: string | undefined,
    leaving: Leaving | undefined,
    sameBox?: () => boolean
  ): void {
    const before = fade.key;
    if (before === key) return;
    fade.key = key;
    if (sameBox?.() === true) return;
    const root = this.host.getCodeRoot();
    if (
      root == null ||
      typeof root.animate !== 'function' ||
      (typeof matchMedia === 'function' &&
        matchMedia('(prefers-reduced-motion: reduce)').matches)
    ) {
      fade.enter?.cancel();
      fade.exit?.cancel();
      fade.enter = fade.exit = fade.leaving = undefined;
      return;
    }
    // Read before this change is tagged: the amounts as they are on screen.
    const style = getComputedStyle(root);
    const amount = (name: string, fallback: number) => {
      const value = parseFloat(style.getPropertyValue(name));
      return Number.isFinite(value) ? value : fallback;
    };
    const shown = amount(`--diffs-overlay-${layer}-in`, 1);
    const fading = amount(`--diffs-overlay-${layer}-out`, 0);
    const timing = {
      duration: msOf(style.getPropertyValue('--nv-dur-line-tint')),
      easing: style.getPropertyValue('--nv-ease-standard').trim() || 'ease',
    };
    const resumes = key != null && key === fade.leaving?.key;
    if (before != null && leaving != null) {
      fade.exit?.cancel();
      const exit = root.animate(
        { [`--diffs-overlay-${layer}-out`]: [`${shown}`, '0'] },
        timing
      );
      fade.exit = exit;
      fade.leaving = { ...leaving, key: before };
      exit.onfinish = () => {
        if (fade.exit !== exit) return;
        fade.exit = fade.leaving = undefined;
        this.tagRows();
      };
    } else if (resumes) {
      fade.exit?.cancel();
      fade.exit = fade.leaving = undefined;
    }
    fade.enter?.cancel();
    fade.enter =
      key == null
        ? undefined
        : root.animate(
            {
              [`--diffs-overlay-${layer}-in`]: [
                `${resumes ? fading : 0}`,
                '1',
              ],
            },
            timing
          );
  }

  private createItem(anchor: AnnotationOverlayAnchor): OverlayItem {
    const element = document.createElement('div');
    element.dataset.overlayItem = '';
    element.dataset.side = anchor.side;
    element.dataset.lineNumber = `${anchor.lineNumber}`;
    // Shown before the pins when stacking moved the item off its row.
    element.style.setProperty(
      '--diffs-overlay-line-label',
      `"${anchor.side === 'deletions' ? '−' : '+'}${anchor.lineNumber}"`
    );
    element.hidden = true;
    const pins = document.createElement('div');
    pins.dataset.overlayPins = '';
    const bodies = document.createElement('div');
    bodies.dataset.overlayBodies = '';
    element.append(pins, bodies);
    // Pointing at or focusing an item marks its anchor row, so a stacked
    // (displaced) item is still visibly tied to its line.
    const key = getOverlayAnchorKey(anchor);
    const activate = () => this.setActiveAnchor(key);
    const deactivate = () => this.setActiveAnchor(undefined, key);
    element.addEventListener('pointerenter', activate);
    element.addEventListener('pointerleave', deactivate);
    element.addEventListener('focusin', activate);
    element.addEventListener('focusout', deactivate);
    if (this.layer != null) this.layer.insertBefore(element, this.hint ?? null);
    this.resizeObserver?.observe(element);
    return {
      anchor: {
        side: anchor.side,
        lineNumber: anchor.lineNumber,
        ...(anchor.slot != null ? { slot: anchor.slot } : {}),
      },
      anchorKey: getOverlayAnchorKey(anchor),
      element,
      pins,
      bodies,
      ids: [],
      pinSlots: new Map(),
      bodyWrappers: new Map(),
      layout: undefined,
      pinsWidth: 0,
    };
  }

  private syncItemSlots(
    item: OverlayItem,
    list: AnnotationOverlayEntry[]
  ): void {
    if (item.element.parentNode == null && this.layer != null) {
      this.layer.insertBefore(item.element, this.hint ?? null);
    }
    const nextIds = list.map((entry) => entry.id);
    for (const id of item.ids) {
      if (nextIds.includes(id)) continue;
      item.pinSlots.get(id)?.remove();
      item.pinSlots.delete(id);
      item.bodyWrappers.get(id)?.remove();
      item.bodyWrappers.delete(id);
    }
    for (const id of nextIds) {
      let pin = item.pinSlots.get(id);
      if (pin == null) {
        pin = document.createElement('slot');
        pin.name = getOverlayPinSlotName(id);
        item.pinSlots.set(id, pin);
      }
      item.pins.appendChild(pin);
      let body = item.bodyWrappers.get(id);
      if (body == null) {
        body = document.createElement('div');
        body.dataset.overlayBody = '';
        body.dataset.annotationId = id;
        const slot = document.createElement('slot');
        slot.name = getOverlayBodySlotName(id);
        body.appendChild(slot);
        item.bodyWrappers.set(id, body);
      }
      item.bodies.appendChild(body);
    }
    item.ids = nextIds;
  }

  private applyState(): void {
    const { layer } = this;
    if (layer == null) return;
    const hasExpanded = this.expandedId != null || this.isolated;
    layer.toggleAttribute('data-has-expanded', hasExpanded);
    for (const item of this.items.values()) {
      const expanded =
        this.expandedId != null && item.ids.includes(this.expandedId);
      item.element.toggleAttribute('data-expanded', expanded);
      // Isolation: everything but the expanded item is dimmed by CSS and made
      // inert here, which removes it from the tab order and from hit-testing
      // (slotted light-DOM content included, since inertness follows the
      // flat tree).
      item.element.toggleAttribute('inert', hasExpanded && !expanded);
      for (const [id, body] of item.bodyWrappers) {
        const dismissed = this.dismissed.has(id) && this.expandedId !== id;
        body.toggleAttribute('data-dismissed', dismissed);
        body.toggleAttribute('data-expanded', this.expandedId === id);
        // A body with nothing slotted takes no space (and adds no gap), so
        // pin-only annotations stack at pin height.
        const slot = body.firstElementChild as HTMLSlotElement | null;
        body.toggleAttribute(
          'data-empty',
          slot == null || slot.assignedNodes().length === 0
        );
      }
      item.element.toggleAttribute(
        'data-all-dismissed',
        item.ids.every((id) => this.dismissed.has(id))
      );
    }
    if (this.hint != null) {
      this.hint.hidden = hasExpanded || this.hintId == null;
    }
  }

  private setActiveAnchor(key: string | undefined, onlyIf?: string): void {
    if (onlyIf != null && this.activeAnchorKey !== onlyIf) return;
    if (this.activeAnchorKey === key) return;
    this.activeAnchorKey = key;
    this.tagRows();
  }

  /** Mark rendered anchor rows so the code can show the L0 hint. */
  private tagRows(): void {
    const root = this.host.getCodeRoot();
    if (root == null) return;
    for (const element of root.querySelectorAll<HTMLElement>(
      '[data-overlay-anchor]'
    )) {
      element.removeAttribute('data-overlay-anchor');
      element.removeAttribute('data-overlay-anchor-expanded');
      element.removeAttribute('data-overlay-anchor-active');
    }
    for (const element of root.querySelectorAll<HTMLElement>(
      '[data-overlay-range]'
    )) {
      element.removeAttribute('data-overlay-range');
    }
    if (this.highlight != null) {
      for (const range of [
        this.highlight.range,
        ...(this.highlight.ranges ?? []),
      ]) {
        for (const element of this.host.findRangeRowElements(range)) {
          element.setAttribute('data-overlay-range', this.highlight.tone);
        }
      }
    }
    // NEUVE FORK: the open marker's lines. Each column (code rows and number
    // cells, per side in split view) marks its first and last element, so
    // the range is outlined as a closed shape on each side.
    for (const element of root.querySelectorAll<HTMLElement>(
      '[data-overlay-engaged], [data-overlay-engaged-leaving], [data-overlay-range-leaving]'
    )) {
      element.removeAttribute('data-overlay-engaged');
      element.removeAttribute('data-overlay-engaged-leaving');
      element.removeAttribute('data-overlay-range-leaving');
    }
    if (this.engaged != null) {
      tagColumns(
        this.host.findRangeRowElements(this.engaged),
        'data-overlay-engaged'
      );
      // Kept for the lines it leaves: the host drops its tone with the outline.
      const shadow = root.getRootNode() as Partial<ShadowRoot>;
      this.engagedTone =
        shadow.host?.getAttribute('data-engaged-tone') ?? null;
    }
    // NEUVE FORK: the lines each layer has just left, while they fade out.
    const rangeLeaving = this.rangeFade.leaving;
    if (rangeLeaving != null) {
      const masked = new Set(
        rangeLeaving.mask ? this.host.findRangeRowElements(rangeLeaving.mask) : []
      );
      for (const range of rangeLeaving.ranges) {
        for (const element of this.host.findRangeRowElements(range)) {
          if (!masked.has(element)) {
            element.setAttribute('data-overlay-range-leaving', rangeLeaving.tone);
          }
        }
      }
    }
    const engagedLeaving = this.engagedFade.leaving;
    if (engagedLeaving != null) {
      tagColumns(
        this.host.findRangeRowElements(engagedLeaving.range),
        'data-overlay-engaged-leaving',
        engagedLeaving.tone != null ? ` ${engagedLeaving.tone}` : ''
      );
    }
    // NEUVE FORK: the code root holds each layer's amount (style.css).
    root.toggleAttribute('data-overlay-range-shown', this.highlight != null);
    root.toggleAttribute('data-overlay-engaged-shown', this.engaged != null);
    // NEUVE FORK: landing tint. The root runs the one fade (`key`); rows
    // carry the key too, so hosts can read which landing they show.
    for (const element of root.querySelectorAll<HTMLElement>(
      '[data-overlay-land]'
    )) {
      element.removeAttribute('data-overlay-land');
    }
    if (this.landing != null) {
      root.setAttribute('data-overlay-landing', this.landing.key);
      for (const range of [this.landing.range, ...(this.landing.ranges ?? [])]) {
        for (const element of this.host.findRangeRowElements(range)) {
          element.setAttribute('data-overlay-land', this.landing.key);
        }
      }
    } else {
      root.removeAttribute('data-overlay-landing');
    }
    const expandedEntry =
      this.expandedId != null
        ? this.entries.find((entry) => entry.id === this.expandedId)
        : undefined;
    for (const item of this.items.values()) {
      const expanded =
        expandedEntry != null &&
        getOverlayAnchorKey(expandedEntry) === item.anchorKey;
      for (const element of this.host.findRenderedRowElements(item.anchor)) {
        element.setAttribute('data-overlay-anchor', '');
        // A re-rendered row keeps its pins' room from the first frame, so
        // wrapped code never reflows (and moves the rows below) until the
        // next layout.
        if (item.pinsWidth > 0) setPinsWidth(element, item.pinsWidth);
        if (expanded) element.setAttribute('data-overlay-anchor-expanded', '');
        if (item.anchorKey === this.activeAnchorKey) {
          element.setAttribute('data-overlay-anchor-active', '');
        }
      }
    }
  }

  private scheduleLayout(): void {
    if (this.frame != null || typeof requestAnimationFrame === 'undefined') {
      return;
    }
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      this.layout();
    });
  }

  private handleResize = (): void => {
    this.scheduleLayout();
  };

  private handleSlotChange = (): void => {
    this.applyState();
    this.scheduleLayout();
  };

  private resolveAnchorTop(
    anchor: AnnotationOverlayAnchor,
    layerTop: number
  ): { top: number | undefined; source: AnnotationOverlayPositionSource } {
    const row = this.host.findRenderedRow(anchor);
    if (row != null) {
      return {
        top: row.getBoundingClientRect().top - layerTop,
        source: 'measured',
      };
    }
    const estimate = this.host.estimateLineTop?.(anchor);
    if (estimate != null) {
      return { top: estimate, source: 'estimated' };
    }
    return { top: undefined, source: 'unavailable' };
  }

  private layout(): AnnotationOverlayItemLayout[] {
    const { layer } = this;
    if (layer == null || !this.visible) {
      this.lastLayout = [];
      return this.lastLayout;
    }
    const layerTop = layer.getBoundingClientRect().top;
    const stackGap = this.options.stackGap ?? 2;

    // Pass 1: read every anchor position.
    const measured: AnnotationOverlayItemLayout[] = [];
    const wasHidden = new Map<string, boolean>();
    for (const item of this.items.values()) {
      const { top, source } = this.resolveAnchorTop(item.anchor, layerTop);
      measured.push({
        ...item.anchor,
        anchorKey: item.anchorKey,
        annotationIds: item.ids,
        anchorTop: top,
        top: undefined,
        height: 0,
        displaced: false,
        source,
      });
    }

    // Pass 2: show placeable items, hide the rest, then read their heights
    // (one forced layout for the whole layer).
    for (const entry of measured) {
      const item = this.items.get(entry.anchorKey)!;
      wasHidden.set(entry.anchorKey, item.element.hidden === true);
      item.element.hidden = entry.anchorTop == null;
    }
    for (const entry of measured) {
      const item = this.items.get(entry.anchorKey)!;
      // NEUVE FORK: an expanded item stretches to the host bottom so its
      // card can stick while scrolling; stack it at its pin-row height so
      // expanding never moves (or is moved by) the other items.
      const expanded =
        this.expandedId != null && entry.annotationIds.includes(this.expandedId);
      entry.height = item.element.hidden
        ? 0
        : expanded
          ? item.pins.offsetHeight
          : item.element.offsetHeight;
      item.pinsWidth = item.element.hidden ? 0 : item.pins.offsetWidth;
    }

    // Pass 3: stack in anchor order.
    const placed = measured
      .filter((entry) => entry.anchorTop != null)
      .sort(
        (a, b) =>
          a.anchorTop! - b.anchorTop! || SIDE_ORDER[a.side] - SIDE_ORDER[b.side]
      );
    let bottom = Number.NEGATIVE_INFINITY;
    for (const entry of placed) {
      entry.top = Math.max(entry.anchorTop!, bottom);
      bottom = entry.top + entry.height + stackGap;
    }

    // Upward pass: keep the stack inside the host so items never spill into
    // whatever follows it (the next file's margin). Items that would overflow
    // move up, never overlapping, never above the host top. A final downward
    // pass removes overlaps the clamp can create when the stack is taller
    // than the host, so only that excess overflows at the bottom.
    const limit = layer.clientHeight;
    // clientHeight is 0 before layout (or without one, e.g. jsdom): skip.
    if (this.options.containWithinHost !== false && limit > 0) {
      let ceiling = limit;
      for (let i = placed.length - 1; i >= 0; i--) {
        const entry = placed[i];
        const maxTop = ceiling - entry.height;
        if (entry.top! > maxTop) entry.top = Math.max(0, maxTop);
        ceiling = entry.top! - stackGap;
      }
      let floor = Number.NEGATIVE_INFINITY;
      for (const entry of placed) {
        entry.top = Math.max(entry.top!, floor);
        floor = entry.top + entry.height + stackGap;
      }
    }

    // The expanded item sits on its own anchor row and floats above the
    // (dimmed, inert) others. Stacking above treated it as collapsed, so
    // expanding never moves any other item.
    for (const entry of placed) {
      if (
        this.expandedId != null &&
        entry.annotationIds.includes(this.expandedId)
      ) {
        entry.top = entry.anchorTop!;
      }
      entry.displaced = Math.abs(entry.top! - entry.anchorTop!) > 0.5;
    }

    // Pass 4: write positions.
    for (const entry of measured) {
      const item = this.items.get(entry.anchorKey);
      if (item == null) continue;
      item.layout = entry;
      if (entry.top == null) continue;
      item.element.style.transform = `translateY(${Math.round(entry.top)}px)`;
      // NEUVE FORK: lets an expanded item end at the host bottom (CSS).
      item.element.style.setProperty(
        '--diffs-overlay-item-top',
        `${Math.round(entry.top)}px`
      );
      item.element.toggleAttribute('data-displaced', entry.displaced);
      // NEUVE FORK: a host that lays the pins over the code can keep the
      // anchor row's text clear of them (CSS); unused beside the code.
      for (const row of this.host.findRenderedRowElements(item.anchor)) {
        setPinsWidth(row, item.pinsWidth);
      }
      item.element.dataset.position = entry.source;
      // Only animate moves of items that were already placed, so the first
      // placement (and a row returning from virtualization) does not slide in.
      item.element.toggleAttribute(
        'data-placed',
        wasHidden.get(entry.anchorKey) === false
      );
    }

    this.placeHint(layerTop);
    this.lastLayout = measured;
    this.options.onLayout?.(measured);
    return measured;
  }

  private placeHint(layerTop: number): void {
    const { hint } = this;
    if (hint == null) return;
    if (this.hintId == null || this.expandedId != null || this.isolated) {
      hint.hidden = true;
      return;
    }
    const id = this.hintId;
    const item = [...this.items.values()].find((candidate) =>
      candidate.ids.includes(id)
    );
    const pinSlot = item?.pinSlots.get(id);
    const pin = pinSlot?.assignedElements()[0];
    if (item == null || item.element.hidden || pin == null) {
      hint.hidden = true;
      return;
    }
    // A `display: contents` wrapper has no box; measure its first child.
    let pinRect = pin.getBoundingClientRect();
    if (pinRect.width === 0 && pinRect.height === 0) {
      pinRect = pin.firstElementChild?.getBoundingClientRect() ?? pinRect;
    }
    const layerRect = this.layer!.getBoundingClientRect();
    const top = pinRect.bottom - layerTop + (this.options.hintGap ?? 6);
    // NEUVE FORK: keep the hint inside the layer. It starts under its pin,
    // but a wide hint (e.g. a comment preview) on a right-hand pin shifts
    // left rather than overflowing the margin.
    hint.hidden = false;
    const maxLeft = Math.max(0, layerRect.width - hint.offsetWidth);
    const left = Math.min(Math.max(0, pinRect.left - layerRect.left), maxLeft);
    hint.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  }
}
