/* ─────────────────────────────────────────────────────────
 * ANIMATION STORYBOARD — Find (header)
 *
 *    0ms   button hover (real pointer hover): tone shift (surfaceTone)
 *    0ms   the panel enters: opacity 0 → 1, y -4 → 0, scale .98 → 1
 *          (card 220ms, emphasized decelerate, from its top)
 *    0ms   a row is highlighted (pointer or arrow keys): at once, so held
 *          arrow keys never trail
 *  close   at once: what was chosen is already opening
 *
 * Reduced motion: opacity-only 150ms; no tone transition.
 * ───────────────────────────────────────────────────────── */

import * as React from "react"
import { useCombobox } from "downshift"
import type { UseComboboxPropGetters } from "downshift"
import { atom, useAtomValue, useSetAtom, useStore } from "jotai"
import { motion, useReducedMotion } from "motion/react"
import { CheckIcon, SearchIcon, XIcon } from "lucide-react"
import { Dialog } from "radix-ui"

import { Button } from "@workspace/ui/components/button"
import {
  EASE,
  OFFSET,
  REDUCED_TRANSITION,
  SCALE,
  TIMING,
  ms,
} from "@workspace/ui/lib/motion"
import { findMatches, findTerms } from "@workspace/ui/neuve/shared/find-matches"
import type {
  FindGroup,
  FindMatch,
} from "@workspace/ui/neuve/shared/find-matches"
import { LaneGlyph } from "@workspace/ui/neuve/shared/lane-glyph"
import { NeuveLink } from "@workspace/ui/neuve/shared/nav-link"

const ENTER = { duration: ms(TIMING.card), ease: EASE.emphasizedDecelerate }

/** What Find is searching for; null while it is closed (one header per screen). */
export const findQueryAtom = atom<string | null>(null)

const isApple = () => /Mac|iPhone|iPad|iPod/.test(navigator.platform)
const unchanging = () => () => {}

/** Whether the shortcut is ⌘K, not Ctrl K. The server renders ⌘K. */
const useApple = () =>
  React.useSyncExternalStore(unchanging, isApple, () => true)

/** Whether an input method takes this press. Safari marks the press that ends a composition by its key code alone. */
const isComposing = (event: KeyboardEvent) =>
  event.isComposing || event.keyCode === 229

/** Whether a modifier is held: such a press is never a plain one on a result. */
const isModified = (event: React.KeyboardEvent | React.MouseEvent) =>
  event.metaKey || event.ctrlKey || event.altKey || event.shiftKey

/** What has focus, inside shadow roots too, as a diff's line numbers are. For a menu's row it is the page: the menu closes as the row loses focus. */
function focusedElement() {
  let element = document.activeElement
  while (element?.shadowRoot?.activeElement)
    element = element.shadowRoot.activeElement
  return element?.closest("[role=menu]") ? document.body : element
}

/**
 * Opens and closes Find with ⌘K on a Mac and Ctrl+K elsewhere: Ctrl+K on a
 * Mac deletes to the end of the line in a text field. A native modal dialog
 * on the page keeps the keys to itself. Opening notes the `opener`.
 */
function useFindShortcut(opener: React.RefObject<Element | null>) {
  const setQuery = useSetAtom(findQueryAtom)
  // Effect: subscribes to document keyboard events (an external system), and closes Find as its header leaves. A layout effect, so a header on screen always answers its shortcut.
  React.useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const [wanted, other] = isApple()
        ? [event.metaKey, event.ctrlKey]
        : [event.ctrlKey, event.metaKey]
      if (event.key.toLowerCase() !== "k" || !wanted || other) return
      if (event.shiftKey || event.altKey || event.defaultPrevented) return
      if (isComposing(event)) return
      if (document.querySelector("dialog:modal")) return
      event.preventDefault()
      if (event.repeat) return
      opener.current ??= focusedElement()
      setQuery((query) => (query === null ? "" : null))
    }
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("keydown", onKeyDown)
      setQuery(null)
    }
  }, [setQuery, opener])
}

const escaped = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Text with the words that matched in bold. */
function Marked({
  text,
  terms,
}: {
  text: string
  terms: ReadonlyArray<string>
}) {
  if (terms.length === 0) return text
  // Splitting on a captured group leaves what matched at the odd places.
  return text
    .split(new RegExp(`(${terms.map(escaped).join("|")})`, "gi"))
    .map((part, index) =>
      index % 2 === 1 ? (
        <mark key={index} className="bg-transparent font-bold text-ink">
          {part}
        </mark>
      ) : (
        part
      )
    )
}

/** One result: its title, then what tells it apart, then one file it owns. */
function FindRow({
  match,
  terms,
  index,
  getItemProps,
}: {
  match: FindMatch
  terms: ReadonlyArray<string>
  /** Its place among every group's results. */
  index: number
  getItemProps: UseComboboxPropGetters<string>["getItemProps"]
}) {
  const setQuery = useSetAtom(findQueryAtom)
  const { item, path } = match
  const { open } = item
  const others = (item.paths?.length ?? 0) - 1
  const row = getItemProps({
    index,
    // A link is a tab stop of its own; the field keeps focus for its options.
    tabIndex: -1,
    "aria-current": item.current ? "page" : undefined,
    onClick: (event) => {
      setQuery(null)
      if (typeof open === "function") {
        event.preventDefault()
        open()
      } else if (item.current && !isModified(event)) {
        // Its page is on screen: following the link would only reload it and scroll it to its top.
        event.preventDefault()
      }
    },
    className:
      "grid cursor-pointer grid-cols-[16px_minmax(0,1fr)] gap-x-2 rounded-lg px-2.5 py-2 text-ink no-underline outline-hidden hover:text-ink aria-selected:bg-raised-2",
  })
  const content = (
    <>
      <span className="flex h-5 items-center justify-center">
        {item.current ? (
          <CheckIcon
            aria-hidden="true"
            strokeWidth={1.75}
            className="size-3.5"
          />
        ) : (
          item.lane && <LaneGlyph lane={item.lane} />
        )}
      </span>
      <span className="flex min-w-0 flex-col gap-0.5 wrap-anywhere">
        <span className="text-[13px] leading-5 font-medium">
          <Marked text={item.title} terms={terms} />
        </span>
        {item.within && (
          <span className="text-[12px] leading-4 text-ink-2">
            <Marked text={item.within} terms={terms} />
          </span>
        )}
        {item.note && (
          <span className="text-[12px] leading-4 text-ink-2">{item.note}</span>
        )}
        {path && (
          <span className="font-mono text-[11px] leading-4 text-ink-2">
            <Marked text={path} terms={terms} />
            {others > 0 && ` +${others} ${others === 1 ? "file" : "files"}`}
          </span>
        )}
      </span>
    </>
  )
  return typeof open === "function" ? (
    <div {...row}>{content}</div>
  ) : (
    <NeuveLink destination={open} {...row}>
      {content}
    </NeuveLink>
  )
}

/**
 * The field, its close button and the results. A new query highlights its
 * first result. When the page's data moves the results under one query, the
 * highlight stays on its result, or goes to the first once that one has left.
 */
function FindResults({
  groups,
  query,
}: {
  groups: ReadonlyArray<FindGroup>
  query: string
}) {
  const setQuery = useSetAtom(findQueryAtom)
  const labels = React.useId()
  const terms = findTerms(query)
  const matches = findMatches(groups, terms)
  // An item's id is unique only in its group.
  const keys = matches.flatMap(({ label, items }) =>
    items.map(({ item }) => JSON.stringify([label, item.id]))
  )
  const {
    getInputProps,
    getMenuProps,
    getItemProps,
    highlightedIndex,
    setHighlightedIndex,
  } = useCombobox({
    items: keys,
    // Open as long as the panel is, matches or none: the primitive takes focus to the field each time it opens.
    isOpen: true,
    inputValue: query,
    selectedItem: null,
    initialHighlightedIndex: 0,
    defaultHighlightedIndex: 0,
    // The highlight stays when the pointer leaves the list or focus leaves the field.
    stateReducer: ({ highlightedIndex: held }, { changes }) =>
      changes.highlightedIndex === -1
        ? { ...changes, highlightedIndex: held }
        : changes,
  })
  const shown = React.useRef({ query, keys })
  // Effect: the primitive holds its highlight by position, so when the page's data moves the results this sets it to the same result's new place, before the browser paints.
  React.useLayoutEffect(() => {
    const before = shown.current
    shown.current = { query, keys }
    if (query !== before.query) return
    const held = before.keys[highlightedIndex] ?? ""
    const next = Math.max(0, keys.indexOf(held))
    if (next !== highlightedIndex) setHighlightedIndex(next)
  })
  let place = 0
  return (
    <>
      <div className="flex shrink-0 items-center gap-2.5 border-b border-line pr-1.5 pl-4">
        <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-ink-2" />
        <input
          {...getInputProps({
            "aria-label": "Find",
            ...(keys.length === 0 && {
              "aria-expanded": false,
              "aria-activedescendant": undefined,
            }),
            type: "text",
            autoCapitalize: "none",
            autoCorrect: "off",
            spellCheck: false,
            placeholder: groups.some(({ items }) =>
              items.some((item) => item.paths)
            )
              ? "Title or file path"
              : "Title",
            onChange: (event) => setQuery(event.currentTarget.value),
            onKeyDown: (event) => {
              // Home and End are the text's own, and Enter presses the highlighted link, so it opens as a click does.
              const composing = isComposing(event.nativeEvent)
              if (!composing && !["Home", "End", "Enter"].includes(event.key))
                return
              Object.assign(event.nativeEvent, {
                preventDownshiftDefault: true,
              })
              if (composing || event.key !== "Enter") return
              event.preventDefault()
              const row = event.currentTarget.getAttribute(
                "aria-activedescendant"
              )
              if (row) document.getElementById(row)?.click()
            },
            className:
              "h-12 min-w-0 flex-auto border-0 bg-transparent p-0 text-[15px] text-ink outline-none placeholder:text-ink-muted max-[600px]:text-base",
          })}
        />
        <Dialog.Close asChild>
          <Button
            type="button"
            variant="quiet"
            size="icon-nav"
            aria-label="Close Find"
            className="relative after:absolute after:-inset-1.5"
          >
            <XIcon aria-hidden="true" className="size-4" />
          </Button>
        </Dialog.Close>
      </div>
      {/* Always here, so a screen reader hears its text arrive. */}
      <div
        role="status"
        aria-atomic="true"
        className="px-4 py-8 text-center wrap-anywhere text-ink-2 empty:p-0"
      >
        {keys.length === 0 && <>No matches for “{query.trim()}”</>}
      </div>
      <div
        {...getMenuProps({
          "aria-label": "Results",
          className:
            "min-h-0 scroll-py-1 overflow-y-auto overscroll-contain p-1 empty:p-0",
        })}
      >
        {matches.map((group, at) => (
          <div
            key={group.label}
            role="group"
            aria-labelledby={`${labels}-${at}`}
            className="pb-1"
          >
            <div
              id={`${labels}-${at}`}
              className="px-2.5 pt-2.5 pb-1.5 label-mono"
            >
              {group.label}
            </div>
            {group.items.map((match) => (
              <FindRow
                key={match.item.id}
                match={match}
                terms={terms}
                index={place++}
                getItemProps={getItemProps}
              />
            ))}
          </div>
        ))}
      </div>
    </>
  )
}

function FindPanel({
  groups,
  query,
  opener,
  button,
}: {
  groups: ReadonlyArray<FindGroup>
  query: string
  /** Has focus back on a close with nothing chosen. Either way it is then let go. */
  opener: React.RefObject<Element | null>
  /** Takes focus on such a close when the opener can't: it has left the page, or nothing had focus. */
  button: React.RefObject<HTMLButtonElement | null>
}) {
  const reduce = useReducedMotion()
  const store = useStore()
  /** Whether a result was chosen: its page or file is what comes next. */
  const chosen = React.useRef(false)
  return (
    <Dialog.Portal>
      <Dialog.Overlay
        data-find="panel"
        className="fixed inset-0 z-50 flex items-start justify-center bg-scrim px-4 pt-[12svh] max-[600px]:pt-4"
      >
        <Dialog.Content
          asChild
          aria-describedby={undefined}
          onKeyDownCapture={(event) => {
            // With a modifier, Enter is the page's decision, never a result or a button here.
            if (event.key !== "Enter" || isComposing(event.nativeEvent)) return
            if (!isModified(event)) return
            event.preventDefault()
            event.stopPropagation()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            // This runs after the panel has gone: Find opened again by then has focus, and its own close gives it back.
            if (chosen.current || store.get(findQueryAtom) !== null) return
            if (opener.current instanceof HTMLElement)
              opener.current.focus({ preventScroll: true })
            opener.current = null
            if (document.activeElement === document.body)
              button.current?.focus({ preventScroll: true })
          }}
          onClick={({ target, defaultPrevented }) => {
            // This page stays, as on a close, for a result opened in a new tab, which is the browser's to open, and for the one it already shows.
            if (!defaultPrevented || !(target instanceof Element)) return
            if (!target.closest("[role=option]:not([aria-current])")) return
            chosen.current = true
            opener.current = null
          }}
          onEscapeKeyDown={(event) => {
            // The press closes Find alone, or only an input method's candidates.
            event.stopPropagation()
            if (isComposing(event)) event.preventDefault()
          }}
        >
          <motion.div
            initial={
              reduce
                ? { opacity: 0 }
                : { opacity: 0, y: -OFFSET.card, scale: SCALE.enter }
            }
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={reduce ? REDUCED_TRANSITION : ENTER}
            style={{ transformOrigin: "top" }}
            className="flex max-h-[min(560px,76svh)] w-full max-w-[600px] flex-col overflow-hidden rounded-xl bg-surface font-sans text-sm text-ink shadow-card outline-none"
          >
            <Dialog.Title className="sr-only">Find</Dialog.Title>
            <FindResults groups={groups} query={query} />
          </motion.div>
        </Dialog.Content>
      </Dialog.Overlay>
    </Dialog.Portal>
  )
}

/**
 * The header's Find: the button and its shortcut open one panel over the
 * page. It lists `groups` in order, read as it opens and at each change of
 * the page, and opens a result through the page's links and navigation.
 *
 * `data-find` marks the button and the panel: a page's layers don't take a
 * press there as outside them, so Find opens over a layer in one press and
 * closing it leaves the layer, and the focus in it, as they were. A chosen
 * result never gives focus back: what it opens decides where keys go next.
 * The result already on screen opens nothing, so choosing it is a close. A
 * page's own keys stop at the panel (`data-find="panel"`).
 */
export function Find({ groups }: { groups: () => ReadonlyArray<FindGroup> }) {
  const query = useAtomValue(findQueryAtom)
  const setQuery = useSetAtom(findQueryAtom)
  const apple = useApple()
  const button = React.useRef<HTMLButtonElement>(null)
  /** What had focus before Find took it, kept until a close gives it back or a result is chosen. */
  const opener = React.useRef<Element>(null)
  useFindShortcut(opener)
  return (
    <>
      <button
        ref={button}
        type="button"
        data-find=""
        aria-haspopup="dialog"
        aria-keyshortcuts={apple ? "Meta+K" : "Control+K"}
        // A press leaves focus where it was, as the shortcut does: closing returns there.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          opener.current ??= focusedElement()
          setQuery("")
        }}
        // One width for either shortcut, the one the loading header reserves (skeletons.tsx): the platform is known only once the page runs.
        className="inline-flex h-8 w-[121px] items-center gap-2 rounded-lg border-0 bg-raised pr-2 pl-2.5 text-[12.5px] whitespace-nowrap text-ink-muted transition-colors duration-surface-tone ease-standard hover:bg-raised-2 hover:text-ink motion-reduce:transition-none max-[600px]:w-8 max-[600px]:justify-center max-[600px]:px-0"
      >
        <SearchIcon aria-hidden="true" className="size-3.5" />
        <span className="max-[600px]:sr-only">Find</span>
        <kbd className="ml-auto rounded-sm bg-raised-2 px-[5px] py-px font-mono text-[10.5px] text-ink-2 max-[600px]:hidden">
          {apple ? "⌘K" : "Ctrl K"}
        </kbd>
      </button>
      <Dialog.Root
        open={query !== null}
        onOpenChange={(open) => {
          if (!open) setQuery(null)
        }}
      >
        {query !== null && (
          <FindPanel
            groups={groups()}
            query={query}
            opener={opener}
            button={button}
          />
        )}
      </Dialog.Root>
    </>
  )
}
