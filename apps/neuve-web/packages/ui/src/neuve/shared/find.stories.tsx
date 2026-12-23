import type { Decorator, Meta, StoryObj } from "@storybook/react-vite"
import { atom, createStore, useAtomValue } from "jotai"
import {
  expect,
  fireEvent,
  fn,
  screen,
  userEvent,
  waitFor,
  within,
} from "storybook/test"

import { linkExpiryWholeOverviewFixture } from "@workspace/ui/fixtures/lanes-overview.fixtures"
import {
  EXPIRED_UNIT_ID,
  EXPIRY_PATH,
} from "@workspace/ui/fixtures/lanes-scenario.fixtures"
import { reviewDeskFixture } from "@workspace/ui/fixtures/review-batch.fixtures"
import { BatchOverviewScreen } from "@workspace/ui/neuve/batch-overview/batch-overview-screen"
import {
  NeuveLinkProvider,
  destinationHref,
} from "@workspace/ui/neuve/shared/nav-link"
import type {
  NeuveDestination,
  NeuveLinkProps,
} from "@workspace/ui/neuve/shared/nav-link"
import {
  DESK_VIEWPORTS,
  DeskAt,
  composingAt,
  deskAt,
} from "@workspace/ui/neuve/story-kit/desk"
import {
  diffRoot,
  expectOnScreen,
  fileCard,
  floatingCard,
  openCard,
  placedPin,
} from "@workspace/ui/neuve/story-kit/dom"
import { frames } from "@workspace/ui/neuve/story-kit/play"
import type { BatchOverviewData, OverviewUnit } from "@workspace/ui/neuve/types"

/** Where the page's links went: a story keeps its page instead of leaving. */
const opened = fn<(destination: NeuveDestination) => void>()

function StoryLink({ destination, onClick, ...props }: NeuveLinkProps) {
  return (
    <a
      href={destinationHref(destination)}
      {...props}
      onClick={(event) => {
        onClick?.(event)
        if (event.defaultPrevented) return
        event.preventDefault()
        opened(destination)
      }}
    />
  )
}

const staysOnPage: Decorator = (Story) => (
  <NeuveLinkProvider component={StoryLink}>
    <Story />
  </NeuveLinkProvider>
)

/** Runs the story as on this platform, whatever the browser's own is. */
const onPlatform = (platform: string) => () => {
  Object.defineProperty(navigator, "platform", {
    configurable: true,
    value: platform,
  })
  return () => {
    Reflect.deleteProperty(navigator, "platform")
  }
}

/**
 * The header's Find where the built app's own browser test
 * (apps/web/browser/open-pages.test.ts) doesn't reach: the other platform's
 * shortcut, units that leave, a large batch, the desk's layers and a phone.
 */
const meta = {
  title: "Shared/Find",
  decorators: [staysOnPage],
  beforeEach: () => {
    opened.mockClear()
    return onPlatform("MacIntel")()
  },
  parameters: {
    layout: "fullscreen",
    viewport: { options: DESK_VIEWPORTS },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const field = () => screen.findByRole("combobox", { name: "Find" })
const closed = () =>
  waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Find" })).toBeNull()
  )
/** The highlighted result's title, once the field announces that same result. */
const highlighted = () => {
  const rows = screen.queryAllByRole("option", { selected: true })
  const announced = screen
    .getByRole("combobox", { name: "Find" })
    .getAttribute("aria-activedescendant")
  expect(announced || undefined).toBe(rows[0]?.id)
  return rows.map((row) => row.innerText.split("\n")[0])
}

const withKeys = () => userEvent.keyboard("{Meta>}k{/Meta}")
const withButton = () =>
  userEvent.click(screen.getByRole("button", { name: /^Find/ }))

/** Opens Find and types into it. */
async function find(text: string, open: () => Promise<unknown> = withKeys) {
  await open()
  const input = await field()
  await waitFor(() => expect(input).toHaveFocus())
  await userEvent.type(input, text)
  return input
}

/** The desk's history card, with its pin scrolled into view: a pin out of view hides its card. */
async function historyCard(canvasElement: HTMLElement) {
  await diffRoot(canvasElement)
  const pin = await placedPin(canvasElement, "history")
  pin.scrollIntoView({ block: "center" })
  return floatingCard(canvasElement)
}

const sheet = () => document.querySelector("aside[data-source-sheet]")

/** Chooses a file in Find: it comes into view with nothing over it, and its header takes focus once, for good, never while hidden from assistive technology. */
async function chooseFile(canvasElement: HTMLElement) {
  const focused: Array<string> = []
  const note = ({ target }: FocusEvent) => {
    if (!(target instanceof Element) || target.closest("[data-find]")) return
    const hidden = target.closest("[aria-hidden=true]") ? ", hidden" : ""
    focused.push(`${target.getAttribute("aria-label")}${hidden}`)
  }
  await find("access-policy")
  document.addEventListener("focusin", note)
  await userEvent.keyboard("{Enter}")
  await closed()
  const file = fileCard(canvasElement, "src/sharing/access-policy.ts")
  const path = file.querySelector("[data-path]")!
  await waitFor(
    () => {
      const { left, top } = path.getBoundingClientRect()
      expect(
        file.contains(document.elementFromPoint(left + 4, top + 4)),
        "The file is in view, with nothing over it"
      ).toBe(true)
      expect(file.querySelector("[data-file-header] button")).toHaveFocus()
    },
    { timeout: 3000 }
  )
  await waitFor(() => expect(sheet()).toBeNull())
  await frames()
  document.removeEventListener("focusin", note)
  await expect(focused).toEqual(["Collapse access-policy.ts"])
}

const overview = (data: BatchOverviewData) => (
  <BatchOverviewScreen data={data} />
)

/** Off a Mac the shortcut is Ctrl+K, and the button says so. */
export const CtrlK: Story = {
  render: () => overview(linkExpiryWholeOverviewFixture),
  beforeEach: onPlatform("Linux x86_64"),
  play: async ({ canvas }) => {
    const button = canvas.getByRole("button", { name: /^Find/ })
    await expect(button).toHaveTextContent("FindCtrl K")
    await expect(
      button.scrollWidth,
      "The longer shortcut fits the button's one width"
    ).toBe(button.clientWidth)
    await userEvent.keyboard("{Meta>}k{/Meta}")
    await frames()
    await expect(screen.queryByRole("dialog", { name: "Find" })).toBeNull()
    await userEvent.keyboard("{Control>}k{/Control}")
    const input = await field()
    await waitFor(() => expect(input).toHaveFocus())
  },
}

const liveAtom = atom(linkExpiryWholeOverviewFixture)
const live = createStore()
function LiveOverview() {
  return overview(useAtomValue(liveAtom, { store: live }))
}

/** As the page's units change, the highlight stays on its result, moved to or not; when that one leaves, or the search changes, it returns to the first. */
export const UnitsLeave: Story = {
  render: () => <LiveOverview />,
  beforeEach: () => live.set(liveAtom, linkExpiryWholeOverviewFixture),
  play: async () => {
    const units = linkExpiryWholeOverviewFixture.units!
    const reversed = [...units].reverse()
    const show = async (next: Array<OverviewUnit>) => {
      live.set(liveAtom, (data) => ({ ...data, units: next }))
      await frames()
    }
    const [first, second, third] = [
      "Expired links refuse new sessions",
      "Expiry dates accept a time zone",
      "Rename the expiry constants",
    ]
    const input = await find(EXPIRY_PATH)
    await expect(highlighted()).toEqual([first])
    await show(reversed)
    await expect(highlighted(), "The first stays, unmoved").toEqual([first])
    await show(units)
    await userEvent.keyboard("{ArrowDown}{ArrowDown}")
    await expect(highlighted()).toEqual([third])

    await show(reversed)
    await expect(highlighted(), "It moves with its row").toEqual([third])
    await userEvent.keyboard("{ArrowDown}")
    await expect(highlighted(), "Arrows go on from there").toEqual([second])
    await show(reversed.filter((unit) => unit.title !== second))
    await expect(highlighted(), "Its row left").toEqual([third])
    await show(units.filter((unit) => unit.title === second))
    await expect(highlighted(), "It left with others").toEqual([second])

    await show(units)
    await userEvent.keyboard("{Home}")
    await expect(input).toHaveProperty("selectionStart", 0)
    await userEvent.keyboard("{End}")
    await expect(input).toHaveProperty("selectionStart", EXPIRY_PATH.length)
    await expect(highlighted(), "Only the caret moved").toEqual([second])
    await userEvent.keyboard(" ")
    await expect(highlighted(), "A new search").toEqual([first])
    await userEvent.keyboard("{Backspace}{ArrowDown}")
    // The two ways a browser says an input method takes a press, on simulated events: no input method runs here.
    for (const taken of [{ isComposing: true }, { keyCode: 229 }]) {
      for (const key of ["ArrowDown", "Enter", "k"])
        await expect(
          fireEvent.keyDown(input, { key, metaKey: key === "k", ...taken }),
          `${key} is left to the input method, ${JSON.stringify(taken)}`
        ).toBe(true)
      await fireEvent.keyDown(input, { key: "Escape", ...taken })
      await expect(highlighted(), "Find stays as it was").toEqual([second])
    }
    await expect(input).toHaveValue(EXPIRY_PATH)
    await expect(opened).not.toHaveBeenCalled()

    await show([])
    await expect(highlighted()).toEqual([])
    await expect(input).toHaveAttribute("aria-expanded", "false")
    await userEvent.keyboard("{Enter}")
    await expect(opened).not.toHaveBeenCalled()
    await show(units.filter((unit) => unit.id === EXPIRED_UNIT_ID))
    await expect(highlighted()).toEqual([first])
    await expect(input).toHaveValue(EXPIRY_PATH)
    await expect(input).toHaveFocus()
    for (const modifier of ["Meta", "Control", "Alt", "Shift"]) {
      await userEvent.keyboard(`{${modifier}>}{Enter}{/${modifier}}`)
      await expect(opened, `${modifier} and Enter`).not.toHaveBeenCalled()
      await expect(input).toHaveFocus()
    }
    await userEvent.keyboard("{Enter}")
    await expect(opened.mock.calls).toEqual([
      [{ to: "unit", unitId: EXPIRED_UNIT_ID }],
    ])
  },
}

/** Results that arrive for a search with none leave focus on the close button, and Enter there closes Find. */
export const ResultsArrive: Story = {
  render: () => <LiveOverview />,
  beforeEach: () =>
    live.set(liveAtom, { ...linkExpiryWholeOverviewFixture, units: [] }),
  play: async () => {
    const input = await find(EXPIRY_PATH)
    await userEvent.keyboard("{ArrowDown}{ArrowUp}")
    await expect(highlighted()).toEqual([])
    await userEvent.tab()
    const close = screen.getByRole("button", { name: "Close Find" })
    await expect(close).toHaveFocus()
    live.set(liveAtom, linkExpiryWholeOverviewFixture)
    await frames()
    await expect(highlighted()).toEqual(["Expired links refuse new sessions"])
    await expect(input).toHaveAttribute("aria-expanded", "true")
    await expect(close).toHaveFocus()
    await userEvent.keyboard("{Meta>}{Enter}{/Meta}{Control>}{Enter}{/Control}")
    await expect(close, "Only Enter alone presses it").toHaveFocus()
    await userEvent.keyboard("{Enter}")
    await closed()
    await expect(opened).not.toHaveBeenCalled()
  },
}

const MANY = Array.from({ length: 400 }, (_, index): OverviewUnit => ({
  id: `unit-${index + 1}`,
  title: `Change ${index + 1}`,
  lane: "agentic-review",
  paths: [`src/part-${index + 1}/index.ts`],
}))

/** In a large batch the arrows keep the highlighted row in view. */
export const LargeBatch: Story = {
  render: () => overview({ ...linkExpiryWholeOverviewFixture, units: MANY }),
  play: async () => {
    await find("part-")
    await expect(screen.getAllByRole("option")).toHaveLength(MANY.length)
    await userEvent.keyboard("{ArrowDown>20/}")
    await expect(highlighted()).toEqual(["Change 21"])
    const list = screen.getByRole("listbox")
    const row = screen.getAllByRole("option")[20]!
    await waitFor(() =>
      expect(row.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        list.getBoundingClientRect().bottom + 1
      )
    )
  },
}

/** A comment being written stays as it was, opened over by key or by one press, or reopened as it closes. Choosing a file sets it aside as a draft. */
export const KeepsTheComposer: Story = {
  render: () => (
    <DeskAt
      {...deskAt("revoke", {
        state: {
          ...composingAt(reviewDeskFixture.files[0]!.path, 21, 23),
          commentDraft: "Half a thought",
        },
      })}
    />
  ),
  play: async ({ canvasElement }) => {
    const composer = () =>
      document.querySelector<HTMLTextAreaElement>(
        '[role="dialog"][aria-label^="New review comment"] textarea'
      )
    await diffRoot(canvasElement)
    await waitFor(() => expect(composer()).toBeVisible())
    await userEvent.click(composer()!)
    for (const open of [withKeys, withButton]) {
      const input = await find("policy", open)
      await userEvent.click(input)
      await expect(input).toHaveValue("policy")
      await userEvent.keyboard("{Escape}")
      await closed()
      await expect(composer()).toHaveValue("Half a thought")
      await waitFor(() => expect(composer()).toHaveFocus())
    }

    const input = await find("policy")
    // One press right behind the other, before Find has given focus back.
    await fireEvent.keyDown(input, { key: "Escape" })
    await fireEvent.keyDown(document.body, { key: "k", metaKey: true })
    await frames()
    await expect(await field(), "Open again").toHaveFocus()
    await expect(await field()).not.toBe(input)
    await userEvent.keyboard("{Escape}")
    await closed()
    await waitFor(() => expect(composer()).toHaveFocus())

    await chooseFile(canvasElement)
    await waitFor(() => expect(composer()).toBeNull())
    await userEvent.keyboard("q")
    await userEvent.click(
      await within(canvasElement).findByRole("button", {
        name: /^Draft comment on/,
      })
    )
    await waitFor(() => expect(composer()).toHaveFocus())
    await expect(composer()).toHaveValue("Half a thought")
  },
}

/** An open context card stays open under Find, and after it. */
export const KeepsTheCard: Story = {
  render: () => <DeskAt {...deskAt("revoke-live", { open: "history" })} />,
  play: async ({ canvasElement }) => {
    await historyCard(canvasElement)
    for (const open of [withKeys, withButton]) {
      await find("policy", open)
      expectOnScreen(openCard(canvasElement))
      await userEvent.click(screen.getByRole("button", { name: "Close Find" }))
      await closed()
      await frames()
      expectOnScreen(openCard(canvasElement))
    }
  },
}

/** With nothing left to return to, as from a row of the batch menu, which closes under Find, or from the page itself, closing gives focus to the Find button. Choosing a result doesn't. */
export const OpenerGone: Story = {
  render: () => overview(linkExpiryWholeOverviewFixture),
  play: async ({ canvas }) => {
    const button = canvas.getByRole("button", { name: /^Find/ })
    const menu = canvas.getByRole("button", { name: /batch 1 of 3/ })
    // Under Find it is hidden from assistive technology before it is gone.
    const menuGone = () =>
      waitFor(() =>
        expect(screen.queryByRole("menu", { hidden: true })).toBeNull()
      )
    const fromMenuRow = async () => {
      menu.focus()
      await userEvent.keyboard("{Enter}")
      await screen.findByRole("menu")
      await userEvent.keyboard("{ArrowDown}")
      await waitFor(() =>
        expect(document.activeElement).toHaveAttribute("role", "menuitem")
      )
      await withKeys()
      await waitFor(async () => expect(await field()).toHaveFocus())
    }
    await fromMenuRow()
    await menuGone()
    await userEvent.keyboard("{Escape}")
    await closed()
    await waitFor(() => expect(button).toHaveFocus())
    await userEvent.tab()
    await expect(canvas.getByRole("link", { name: "Settings" })).toHaveFocus()

    await fromMenuRow()
    await userEvent.keyboard("{Escape}")
    await closed()
    await menuGone()
    await frames()
    await expect(button, "Closed while the menu still fades").toHaveFocus()

    button.blur()
    await find(EXPIRY_PATH)
    await userEvent.keyboard("{Escape}")
    await closed()
    await waitFor(() => expect(button, "Opened from the page").toHaveFocus())

    menu.focus()
    await find(EXPIRY_PATH)
    await userEvent.keyboard("{Escape}")
    await closed()
    await waitFor(() => expect(menu, "Still there").toHaveFocus())

    menu.blur()
    await find(EXPIRY_PATH)
    await userEvent.keyboard("{Enter}")
    await closed()
    await frames()
    await expect(opened).toHaveBeenCalledOnce()
    await expect(button, "A result was chosen").not.toHaveFocus()
  },
}

/** Over a source sheet opened from its card, Escape closes Find first and the sheet next. A file chosen there closes both layers and comes into view. */
export const OverTheSourceSheet: Story = {
  render: () => <DeskAt {...deskAt("revoke-live", { open: "history" })} />,
  play: async ({ canvasElement }) => {
    const card = await historyCard(canvasElement)
    const trigger = card.querySelector<HTMLElement>("[data-source-trigger]")!
    const openSheet = async () => {
      await userEvent.click(trigger)
      // The sheet fades in and out on drawn frames, which a busy browser can hold back for longer than a wait lasts.
      await frames()
      await waitFor(() => expect(sheet()).toBeVisible())
    }
    await openSheet()
    await find("policy")
    await userEvent.keyboard("{Escape}")
    await closed()
    await frames()
    await expect(sheet()).toBeVisible()
    await userEvent.keyboard("{Escape}")
    await frames()
    await waitFor(() => expect(sheet()).toBeNull())
    await waitFor(() => expect(trigger, "The card is back").toHaveFocus())

    await openSheet()
    await chooseFile(canvasElement)
    await expect(openCard(canvasElement)).toBeNull()
  },
}

/** On a phone the sheet covers the whole page, so the file shows only once it has closed. */
export const PhoneOverTheSourceSheet: Story = {
  ...OverTheSourceSheet,
  globals: { viewport: { value: "phone390" } },
}

/** The briefing's citation outlives the sheet it opens: Escape and Back return to it, and a file chosen over the sheet doesn't. The unit on screen, chosen there, leaves the sheet as it was. */
export const OverACitedSource: Story = {
  render: () => (
    <DeskAt
      {...deskAt({
        ...reviewDeskFixture,
        unit: {
          ...reviewDeskFixture.unit,
          briefing: [
            {
              kind: "cite",
              label: "History",
              markerKey: "history",
              ariaLabel: "History, INC-41",
              presentation: "source-sheet",
            },
          ],
        },
      })}
    />
  ),
  play: async ({ canvas, canvasElement }) => {
    await diffRoot(canvasElement)
    const citation = canvas.getByRole("button", { name: "History, INC-41" })
    const onBack = () =>
      waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Back to unit" })
        ).toHaveFocus()
      )
    citation.focus()
    for (const [way, key] of [
      ["Escape", "{Escape}"],
      ["Back to unit", "{Enter}"],
    ] as const) {
      await userEvent.keyboard("{Enter}")
      await onBack()
      await find("access-policy")
      await userEvent.keyboard("{Escape}")
      await closed()
      await onBack()
      await userEvent.keyboard(key)
      await waitFor(() => expect(sheet()).toBeNull())
      await waitFor(() => expect(citation, way).toHaveFocus())
    }

    await userEvent.keyboard("{Enter}")
    await onBack()
    const { title } = reviewDeskFixture.unit
    const here = () => screen.getByRole("option", { current: "page" })
    await find(title)
    await expect(highlighted()).toEqual([title])
    await userEvent.keyboard("{Enter}")
    await closed()
    await onBack()
    await find(title)
    await userEvent.click(here())
    await closed()
    await onBack()
    await expect(opened, "It is on screen already").not.toHaveBeenCalled()
    await find(title)
    await fireEvent.click(here(), { metaKey: true })
    await closed()
    await onBack()
    await expect(opened, "A new tab is the link's").toHaveBeenCalledOnce()

    await chooseFile(canvasElement)
    await userEvent.keyboard("{Enter}")
    await frames()
    await expect(sheet(), "Enter is the file's").toBeNull()
    await expect(
      canvas.getByRole("button", { name: "Expand access-policy.ts" })
    ).toHaveFocus()
  },
}

/** On a phone the panel fits the window, long paths wrap inside it, and its close button is the next stop after the field. */
export const Phone: Story = {
  render: () => overview(linkExpiryWholeOverviewFixture),
  globals: { viewport: { value: "phone320" } },
  play: async ({ canvas }) => {
    await find("src/", withButton)
    const panel = screen.getByRole("dialog", { name: "Find" })
    await waitFor(() => {
      const { left, right } = panel.getBoundingClientRect()
      const { clientWidth } = document.documentElement
      expect([left, clientWidth - right], "Both gutters").toEqual([16, 16])
    })
    const list = screen.getByRole("listbox")
    await expect(list.scrollWidth).toBe(list.clientWidth)
    await userEvent.tab()
    await expect(
      screen.getByRole("button", { name: "Close Find" })
    ).toHaveFocus()
    await userEvent.keyboard("{Enter}")
    await closed()
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: "Find" })).toHaveFocus()
    )
  },
}
