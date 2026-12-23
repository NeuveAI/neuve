import { AccountStatus } from "@neuve/runtime/status"
import { Provider, atom, useAtom } from "jotai"
import { expect, waitFor, within } from "storybook/test"
import type { Meta, StoryObj } from "@storybook/react-vite"

import aceCss from "../../../../../app/src/styles.css?inline"
import { UsageView } from "../../../../../app/src/routing-usage"
import { Limits } from "../../../../../app/src/routing-limits"
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "../../../../../../packages/ui/src/index"
import { NOW, month } from "./usage.fixtures"

const report = month()
const refresh = atom({ busy: false, loaded: false })
const samples = {
  month: report,
  providers: {
    ...report,
    rows: [
      ...report.rows,
      ...["local", "studio"].map((server) => ({
        ...report.rows[1],
        model: { provider: `endpoint:${server}:demo`, modelId: "Coder" },
        decision: undefined,
      })),
    ],
  },
  many: {
    gaps: [],
    rows: report.rows
      .filter((row) => row.model.modelId === "Coder")
      .map((row, i) => ({
        ...row,
        model: {
          ...row.model,
          provider: `endpoint:server-${(i % 16) + 1}:demo`,
        },
        decision: undefined,
      })),
  },
  empty: { rows: [], gaps: [] },
  missing: {
    rows: [
      { ...report.rows[1], partial: true, workspace: "demo" },
      { ...report.rows[4], workspace: "demo · aux" },
    ],
    gaps: [
      { workspace: "demo", message: "Some stores have no write-ahead log." },
      {
        workspace: "demo · aux",
        message: "One review receipt had no token counts.",
      },
      { message: "Some routing decisions could not be displayed." },
    ],
  },
  // One counted call, then two rejected retries on another server that reported no tokens.
  counts: {
    gaps: [],
    rows: [
      {
        input: 101,
        output: 13,
        cacheRead: 16,
        cacheWrite: 7,
        costUsd: 0.0003005,
        pricing: "estimated" as const,
        partial: false,
        server: "primary",
      },
      ...Array.from({ length: 2 }, () => ({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: null,
        pricing: "unknown" as const,
        partial: true,
        server: "backup",
      })),
    ].map(({ server, ...row }) => ({
      ...report.rows[1],
      ...row,
      calls: 1,
      model: { provider: `endpoint:${server}:demo`, modelId: "Coder" },
      at: new Date(NOW - 3_600_000).toISOString(),
      decision: undefined,
    })),
  },
  // One call of 23 tokens that cost $0.00003.
  small: {
    gaps: [],
    rows: [
      {
        ...report.rows[1],
        input: 20,
        output: 3,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0.00003,
        pricing: "estimated" as const,
        partial: false,
        calls: 1,
        at: new Date(NOW - 3_600_000).toISOString(),
        decision: undefined,
      },
    ],
  },
}

type Sample = keyof typeof samples

/** Refresh prepends a call to a new server whose name sorts before the original servers. */
function Usage({ sample = "month" }: { sample?: Sample }) {
  const [request, setRequest] = useAtom(refresh)
  const data = samples[sample]
  const usage =
    request.loaded && data.rows.length
      ? {
          ...data,
          rows: [
            {
              ...data.rows[1],
              model: { provider: "endpoint:edge:demo", modelId: "Qwen3" },
              at: new Date(NOW - 3_600_000).toISOString(),
              decision: undefined,
            },
            ...data.rows,
          ],
        }
      : data
  return (
    <div className="flex flex-wrap items-center justify-end gap-y-3">
      <UsageView
        models={[]}
        usage={usage}
        now={NOW}
        busy={request.busy}
        initialPeriod={30}
        reload={() => {
          setRequest({ ...request, busy: true })
          setTimeout(() => setRequest({ busy: false, loaded: true }), 400)
        }}
      />
    </div>
  )
}

const meta = {
  title: "Settings/Usage",
  component: Usage,
  // Ace's own sheet, only while an Ace story is shown.
  beforeEach: () => {
    const style = document.createElement("style")
    style.textContent = aceCss
    document.head.append(style)
    return () => style.remove()
  },
  decorators: [
    // The Settings pane has a 712px column and 24px of padding on either side.
    (Story) => (
      <Provider>
        <div className="h-svh overflow-auto bg-background p-4 text-xs/relaxed text-foreground">
          <div className="mx-auto w-[min(712px,100%)] rounded-xl bg-popover text-popover-foreground">
            <header className="py-4 pr-12 pl-6">
              <h2 className="text-base font-semibold">Usage & routing</h2>
            </header>
            <div className="@container min-h-0 px-6 pb-6">
              <Story />
            </div>
          </div>
        </div>
      </Provider>
    ),
  ],
} satisfies Meta<typeof Usage>
export default meta
type Story = StoryObj<typeof meta>

/** Compare the colours a person sees, including theme overrides, instead of checking class names. */
function colours(element: HTMLElement) {
  return new Map(
    Array.from(
      element.querySelectorAll<HTMLElement>("[data-series]"),
      (mark) =>
        [mark.dataset.series!, getComputedStyle(mark).backgroundColor] as const
    )
  )
}

export const Month: Story = {
  play: async ({ canvas }) => {
    await expect(canvas.getByText("376.2M")).toBeVisible()
    await expect(canvas.getByText("$344.02")).toBeVisible()
    await expect(canvas.getByText("49% of tokens priced")).toBeVisible()
    const keys = colours(canvas.getByRole("region", { name: "Usage by model" }))
    await expect(new Set(keys.values()).size).toBe(5)
    await expect(colours(canvas.getByRole("slider"))).toEqual(keys)
  },
}

export const Dark: Story = { ...Month, globals: { theme: "dark" } }

export const Cost: Story = {
  play: async ({ canvas, userEvent }) => {
    const tokens = colours(canvas.getByRole("slider"))
    await userEvent.click(canvas.getByRole("radio", { name: "Cost" }))
    const cost = colours(
      canvas.getByRole("slider", { name: "Priced cost per day" })
    )
    await expect(cost.size).toBe(2)
    for (const [model, colour] of cost)
      await expect(colour).toBe(tokens.get(model))
    await expect(canvas.getByText("$344.02")).toBeVisible()
    await expect(canvas.getByText("Plan")).toBeVisible()
    await expect(canvas.getAllByText("Unpriced")).toHaveLength(2)
  },
}

export const ExploreDay: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("radio", { name: "Tokens" }))
    await userEvent.keyboard("{ArrowRight}")
    await expect(canvas.getByRole("radio", { name: "Cost" })).toHaveFocus()
    await userEvent.keyboard("{ArrowLeft}")
    await userEvent.tab()
    const chart = canvas.getByRole("slider", { name: "Tokens per day" })
    await expect(chart).toHaveFocus()
    await userEvent.keyboard("{Home}{ArrowRight}")
    await expect(chart).toHaveAttribute("aria-valuenow", "2")
    await expect(chart).toHaveAttribute(
      "aria-valuetext",
      expect.stringContaining("Small · local")
    )
    await userEvent.keyboard("{End}{Escape}")
    await expect(chart).toHaveAttribute("aria-valuenow", "30")
    await expect(chart.querySelector("time")).toBeNull()
    await userEvent.keyboard("{ArrowLeft>14/}")
    await expect(chart.querySelector("time")).toHaveAttribute(
      "datetime",
      "2026-12-03"
    )
    await expect(canvas.getByText("14,987,658 tokens")).toBeVisible()
  },
}

export const Filters: Story = {
  play: async ({ canvas, userEvent }) => {
    const chart = canvas.getByRole("slider")
    const keys = colours(chart)
    await userEvent.selectOptions(canvas.getByLabelText("Period"), "90")
    await expect(chart).toHaveAttribute("aria-valuemax", "90")
    await userEvent.click(canvas.getByRole("button", { name: "Filter" }))
    const panel = within(
      await within(document.body).findByRole("dialog", {
        name: "Usage filters",
      })
    )
    const models = panel.getByLabelText("Model")
    await userEvent.selectOptions(
      models,
      panel.getByRole("option", { name: "Qwen3 · studio" })
    )
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(colours(chart).size).toBe(1))
    for (const [model, colour] of colours(chart))
      await expect(colour).toBe(keys.get(model))
    await userEvent.click(
      canvas.getByRole("button", { name: /Remove Model filter/ })
    )
    await expect(colours(chart)).toEqual(keys)
  },
}

export const Providers: Story = {
  args: { sample: "providers" },
  play: async ({ canvas, userEvent }) => {
    const chart = canvas.getByRole("slider")
    await userEvent.click(
      canvas.getByRole("button", { name: "Show all 7 models" })
    )
    const rows = canvas.getByRole("region", { name: "Usage by model" })
    const keys = colours(rows)
    await expect(new Set(keys.values()).size).toBe(7)
    await expect(colours(chart)).toEqual(keys)
    const coder = canvas.getByRole("button", { name: /Coder · studio/ })
    await userEvent.hover(coder)
    const key = coder
      .querySelector("[data-series]")
      ?.getAttribute("data-series")
    await waitFor(() => {
      const focused = Array.from(
        chart.querySelectorAll<HTMLElement>("[data-series]")
      ).filter((mark) => getComputedStyle(mark).opacity === "1")
      expect(focused.map((mark) => mark.dataset.series)).toEqual([key])
    })
    await userEvent.unhover(coder)
  },
}

/**
 * Exercise the extended palette with the same model on sixteen servers. Only a model whose row
 * is on screen dims the others in the chart.
 */
export const ManyProviders: Story = {
  args: { sample: "many" },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(
      canvas.getByRole("button", { name: "Show all 16 models" })
    )
    const region = canvas.getByRole("region", { name: "Usage by model" })
    const chart = canvas.getByRole("slider")
    const keys = colours(region)
    await expect(keys.size).toBe(16)
    await expect(colours(chart)).toEqual(keys)
    const rows = (expanded: boolean) =>
      within(region).queryAllByRole("button", { expanded })
    const series = (row: HTMLElement) =>
      row.querySelector<HTMLElement>("[data-series]")!.dataset.series
    // Every chart segment at full strength, or only the named model's.
    const lit = (key?: string) =>
      waitFor(() =>
        expect(
          Array.from(
            chart.querySelectorAll<HTMLElement>("[data-series]")
          ).filter(
            (mark) =>
              getComputedStyle(mark).opacity !==
              (!key || mark.dataset.series === key ? "1" : "0.2")
          ).length
        ).toBe(0)
      )
    const fewer = () =>
      userEvent.click(canvas.getByRole("button", { name: "Show fewer models" }))
    const more = () =>
      userEvent.click(
        canvas.getByRole("button", { name: "Show all 16 models" })
      )

    const hidden = rows(false).at(-1)!
    await userEvent.click(hidden)
    await expect(hidden).toHaveAttribute("aria-expanded", "true")
    await lit(series(hidden))
    await fewer()
    await expect(rows(false)).toHaveLength(5)
    await expect(rows(true)).toHaveLength(0)
    await lit()

    const shown = rows(false)[0]!
    await userEvent.click(shown)
    await more()
    await lit(series(shown))
    await fewer()
    await lit(series(shown))
    await userEvent.click(shown)
    await expect(rows(true)).toHaveLength(0)
    await more()
    await expect(rows(false)).toHaveLength(16)
    await expect(rows(true)).toHaveLength(0)
    await lit()
    // Reject swatches within one sixteenth of the sRGB range on all three channels.
    const pen = document.createElement("canvas").getContext("2d")!
    const inks = Array.from(keys.values(), (colour) => {
      pen.fillStyle = colour
      pen.fillRect(0, 0, 1, 1)
      return Array.from(pen.getImageData(0, 0, 1, 1).data.slice(0, 3))
    })
    for (const [i, a] of inks.entries())
      for (const b of inks.slice(i + 1))
        await expect(
          Math.max(...a.map((value, k) => Math.abs(value - b[k])))
        ).toBeGreaterThanOrEqual(16)
  },
}

export const ManyProvidersDark: Story = {
  ...ManyProviders,
  globals: { theme: "dark" },
}

export const Breakdown: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /Breakdown/ }))
    await expect(canvas.getByText("376,231,176 tokens")).toBeVisible()
    await expect(
      canvas.getByText("2,490 records without a call count")
    ).toBeVisible()
    await expect(canvas.getByText("5,040 unpriced records")).toBeVisible()
    await expect(
      canvas.getByRole("region", { name: "Coverage gaps" })
    ).toBeVisible()
  },
}

export const Narrow: Story = {
  globals: { viewport: { value: "mobile1" } },
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.selectOptions(canvas.getByLabelText("Period"), "90")
    await expect(canvas.getByRole("slider")).toHaveAttribute(
      "aria-valuemax",
      "90"
    )
    const pane = canvasElement.firstElementChild!
    await expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth)
    await userEvent.selectOptions(canvas.getByLabelText("Period"), "30")
    await expect(canvas.getByText("Small · local")).toBeVisible()
  },
}

/**
 * A day pinned by pointer or keyboard on a phone leaves the measure switch reachable and covers no
 * model row. Hit testing proves what a person can press; visibility checks pass under an overlay.
 * A pane-high run of Settings below the report lets the plot scroll out of view on any window.
 */
export const NarrowPinned: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: (args) => (
    <>
      <Usage {...args} />
      <div className="h-svh" />
    </>
  ),
  play: async ({ canvas, canvasElement, userEvent }) => {
    const centre = (element: Element) => {
      const box = element.getBoundingClientRect()
      return document.elementFromPoint(
        box.x + box.width / 2,
        box.y + box.height / 2
      )
    }
    const pane = canvasElement.firstElementChild!
    const chart = canvas.getByRole("slider")
    const measures = canvas.getByRole("radiogroup", { name: "Measure" })
    const models = canvas.getByRole("region", { name: "Usage by model" })
    const tip = () => chart.querySelector("time")!.parentElement!.parentElement!
    const reachable = () => {
      const box = tip().getBoundingClientRect()
      const switcher = measures.getBoundingClientRect()
      const apart = box.top >= switcher.bottom || box.bottom <= switcher.top
      expect(apart).toBe(true)
      expect(box.bottom).toBeLessThanOrEqual(models.getBoundingClientRect().top)
      for (const radio of within(measures).getAllByRole("radio"))
        expect(radio.contains(centre(radio))).toBe(true)
    }
    // The model list's distance below the chart, which a pinned detail widens while it shows.
    const gap = () =>
      models.getBoundingClientRect().top -
      canvas.getByRole("slider").getBoundingClientRect().bottom
    const rest = gap()
    chart.scrollIntoView({ block: "center" })
    await userEvent.click(centre(chart)!)
    await userEvent.keyboard("{Home}")
    await waitFor(reachable)
    await userEvent.keyboard("{Escape}")
    await expect(chart.querySelector("time")).toBeNull()
    await userEvent.keyboard("{ArrowRight}")
    await new Promise(requestAnimationFrame)
    await waitFor(reachable)
    // Scrolled past the plot toward the models, the detail under the dates stays shown.
    const past = chart.getBoundingClientRect().bottom + 1
    pane.scrollBy(0, past - pane.getBoundingClientRect().top)
    await new Promise(requestAnimationFrame)
    await expect(chart.getBoundingClientRect().bottom).toBeLessThan(
      pane.getBoundingClientRect().top
    )
    await expect(getComputedStyle(tip()).visibility).toBe("visible")
    // Scrolled to a model row, pressing it closes the detail; the row stays under the press and opens on release.
    const row = within(models).getAllByRole("button", { expanded: false })[0]!
    row.scrollIntoView({ block: "center" })
    await new Promise(requestAnimationFrame)
    await expect(chart.querySelector("time")).not.toBeNull()
    const top = row.getBoundingClientRect().top
    await userEvent.pointer({ keys: "[MouseLeft>]", target: row })
    await expect(chart.querySelector("time")).toBeNull()
    await expect(row.getBoundingClientRect().top).toBe(top)
    await userEvent.pointer({ keys: "[/MouseLeft]", target: row })
    await expect(row).toHaveAttribute("aria-expanded", "true")
    await expect(gap()).toBe(rest)
    // Keys pin a day; a click on a day that focus already pinned would unpin it.
    const pin = async () => {
      chart.focus()
      await userEvent.keyboard("{End}")
      await waitFor(() => expect(gap()).toBeGreaterThan(rest))
    }
    // A press the browser cancels, such as a touch that turns into a scroll, frees the space too.
    await pin()
    const pointer = (type: string) =>
      document.body.dispatchEvent(new PointerEvent(type, { bubbles: true }))
    pointer("pointerdown")
    await userEvent.keyboard("{Escape}")
    await expect(chart.querySelector("time")).toBeNull()
    await expect(gap()).toBeGreaterThan(rest)
    pointer("pointercancel")
    await expect(gap()).toBe(rest)
    await pin()
    await userEvent.click(canvas.getByRole("radio", { name: "Cost" }))
    await waitFor(() => expect(gap()).toBe(rest))
    await expect(
      canvas.getByRole("slider", { name: "Priced cost per day" })
    ).toBeInTheDocument()
  },
}

/** Each gridline names its exact amount, in whole tokens and sub-cent dollars, inside a 320px pane. */
export const SmallAmounts: Story = {
  args: { sample: "small" },
  globals: { viewport: { value: "mobile1" } },
  play: async ({ canvas, canvasElement, userEvent }) => {
    const pane = canvasElement.firstElementChild!
    // Gridline labels, and how far the widest reaches past its figure.
    const ticks = (chart: HTMLElement) => {
      const labels = Array.from(
        chart.querySelectorAll(":scope > div > span")
      ).filter((span) => span.textContent)
      const right = chart.closest("figure")!.getBoundingClientRect().right
      return {
        texts: labels.map((label) => label.textContent),
        past: Math.max(
          ...labels.map((label) => label.getBoundingClientRect().right - right)
        ),
      }
    }
    const tokens = ticks(canvas.getByRole("slider", { name: "Tokens per day" }))
    await expect(tokens.texts).toEqual(["0", "20", "40"])
    await expect(tokens.past).toBeLessThanOrEqual(0)
    await userEvent.click(canvas.getByRole("radio", { name: "Cost" }))
    const cost = ticks(
      canvas.getByRole("slider", { name: "Priced cost per day" })
    )
    await expect(cost.texts).toEqual(["$0", "$0.00002", "$0.00004"])
    await expect(cost.past).toBeLessThanOrEqual(0)
    await expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth)
  },
}

/**
 * Settings' own dialog and scroll pane, cut short so the day detail fits neither above nor below
 * the chart. Hit testing proves what a person can reach; visibility checks pass behind the dialog.
 */
export const InSettings: Story = {
  render: () => (
    <Dialog open>
      <DialogContent
        className="grid h-[min(40rem,var(--dialog-max))] w-[min(56rem,calc(100vw-2rem))] max-w-none grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:max-w-none sm:grid-cols-[11.5rem_minmax(0,1fr)] sm:grid-rows-1"
        style={{ height: "min(22rem, var(--dialog-max))" }}
      >
        <div className="flex min-w-0 flex-col gap-3 border-b border-border/60 bg-muted/40 p-3 sm:border-r sm:border-b-0">
          <DialogTitle className="px-2 pt-1">Settings</DialogTitle>
        </div>
        <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)]">
          <header className="py-4 pr-12 pl-6">
            <h2 className="text-base font-semibold">Usage & routing</h2>
          </header>
          <div className="@container min-h-0 overflow-y-auto overscroll-contain px-6 pb-6">
            <Usage />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  ),
  play: async ({ userEvent }) => {
    const page = within(document.body)
    const settings = await page.findByRole("dialog", { name: "Settings" })
    const pane = settings.querySelector<HTMLElement>(".overflow-y-auto")!
    const centre = (element: Element) => {
      const box = element.getBoundingClientRect()
      return document.elementFromPoint(
        box.x + box.width / 2,
        box.y + box.height / 2
      )
    }

    await userEvent.click(
      within(settings).getByRole("button", { name: "Filter" })
    )
    const panel = await page.findByRole("dialog", { name: "Usage filters" })
    const model = within(panel).getByLabelText("Model")
    await waitFor(() => expect(centre(model)).toBe(model))
    await expect(panel.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      window.innerHeight
    )
    await userEvent.keyboard("{Escape}")
    await waitFor(() =>
      expect(page.queryByRole("dialog", { name: "Usage filters" })).toBeNull()
    )
    await expect(settings).toBeInTheDocument()

    const chart = within(settings).getByRole("slider")
    chart.scrollIntoView({ block: "center" })
    const day = centre(chart)!
    await expect(chart.contains(day)).toBe(true)
    await userEvent.click(day)
    await userEvent.keyboard("{Home}")
    const tip = () => chart.querySelector("time")!.parentElement!.parentElement!
    const inside = () => {
      const view = pane.getBoundingClientRect()
      const plot = chart.getBoundingClientRect()
      expect(tip().scrollHeight).toBeGreaterThan(plot.top - view.top)
      expect(tip().scrollHeight).toBeGreaterThan(view.bottom - plot.bottom)
      expect(tip().querySelectorAll("[data-series]")).toHaveLength(5)
      for (const part of [tip(), ...tip().children]) {
        const box = part.getBoundingClientRect()
        expect(box.top).toBeGreaterThanOrEqual(view.top)
        expect(box.bottom).toBeLessThanOrEqual(view.bottom)
      }
    }
    await waitFor(inside)
    pane.scrollBy(0, chart.offsetHeight / 2)
    await new Promise(requestAnimationFrame)
    await waitFor(inside)
    await userEvent.keyboard("{Escape}")
    await expect(chart.querySelector("time")).toBeNull()
  },
}

export const Calls: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(
      canvas.getByRole("button", { name: /Coder · gateway/ })
    )
    await expect(canvas.getByText("1,194,750")).toBeVisible()
    const rows = canvas.getByRole("list")
    await expect(within(rows).getAllByRole("time")).toHaveLength(12)
    await userEvent.click(canvas.getByRole("button", { name: /Show more/ }))
    await expect(within(rows).getAllByRole("time")).toHaveLength(60)
  },
}

export const Gaps: Story = {
  args: { sample: "missing" },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(
      canvas.getByRole("button", { name: /3 coverage gaps/ })
    )
    await expect(
      canvas.getByText("demo · aux · One review receipt had no token counts.")
    ).toBeVisible()
    await userEvent.click(canvas.getByRole("radio", { name: "Cost" }))
    await expect(
      canvas.getByText("No call in this selection has a price.")
    ).toBeVisible()
    await expect(canvas.queryByText(/\$0\.00/)).toBeNull()
    await userEvent.click(canvas.getByRole("button", { name: "Filter" }))
    const panel = within(
      await within(document.body).findByRole("dialog", {
        name: "Usage filters",
      })
    )
    await userEvent.selectOptions(panel.getByLabelText("Workspace"), "demo")
    await userEvent.keyboard("{Escape}")
    const gaps = within(canvas.getByRole("region", { name: "Coverage gaps" }))
    await expect(
      gaps.getAllByRole("listitem").map((item) => item.textContent)
    ).toEqual([
      "demo · Some stores have no write-ahead log.",
      "Some routing decisions could not be displayed.",
    ])
    await expect(
      canvas.getByRole("button", { name: /2 coverage gaps/ })
    ).toBeVisible()
  },
}

/** Calls that reported no tokens read as no count, never as zero, beside a counted one and alone. */
export const MissingCounts: Story = {
  args: { sample: "counts" },
  play: async ({ canvas, userEvent }) => {
    const summary = within(
      canvas.getByRole("region", { name: "Usage summary" })
    )
    const tokens = () => summary.getByText("Tokens").nextElementSibling
    const unpriced = () =>
      summary.getByText("2 unpriced calls", { selector: "dt" })
        .nextElementSibling!
    await expect(tokens()).toHaveTextContent("137")
    await userEvent.click(canvas.getByRole("button", { name: /Breakdown/ }))
    await expect(summary.getByText("137 tokens")).toBeVisible()
    await expect(unpriced()).toHaveTextContent("No token count")
    await expect(
      canvas.getByRole("button", { name: /Coder · backup/ })
    ).toHaveAccessibleName(/No token count/)
    await expect(canvas.getByRole("slider")).toHaveAttribute(
      "aria-valuetext",
      expect.not.stringContaining("backup")
    )
    await userEvent.click(canvas.getByRole("button", { name: "Filter" }))
    const panel = within(
      await within(document.body).findByRole("dialog", {
        name: "Usage filters",
      })
    )
    await userEvent.selectOptions(
      panel.getByLabelText("Model"),
      panel.getByRole("option", { name: "Coder · backup" })
    )
    await userEvent.keyboard("{Escape}")
    await expect(tokens()).toHaveTextContent("No token count")
    await expect(summary.getByText("Unpriced")).toBeVisible()
    // With no count anywhere, the breakdown opens on what is priced, not on a repeated heading.
    const prices = unpriced().closest("dl")!
    await expect(unpriced()).toHaveTextContent("No token count")
    await expect(prices.parentElement!.firstElementChild).toBe(prices)
    await expect(canvas.queryByText(/daily average/)).toBeNull()
    await expect(
      canvas.getByText("No call in this selection recorded tokens.")
    ).toBeVisible()
  },
}

export const Empty: Story = {
  args: { sample: "empty" },
  play: async ({ canvas }) => {
    await expect(canvas.getByText("No usage recorded yet")).toBeVisible()
    await expect(canvas.queryByRole("slider")).toBeNull()
  },
}

const observedAt = new Date(NOW - 60_000).toISOString()
const alias = "OpusProductionWestEurope"
const claude = AccountStatus.parse({
  name: "work",
  kind: "claude-subscription",
  signIn: { state: "signed-in" },
  checkedAt: observedAt,
  limits: [
    {
      window: "five-hour",
      status: "allowed",
      utilization: 0.125,
      resetsAt: new Date(NOW + 3_600_000).toISOString(),
      observedAt,
    },
    { window: "weekly-model", model: alias, status: "allowed", observedAt },
    { window: "weekly-model", model: "Sonnet", status: "rejected", observedAt },
    { window: "weekly", status: "allowed", utilization: 0, observedAt },
  ],
})

/** Each amount sits beside its own window, and only measured or reached windows expose a meter. */
export const AccountLimits: Story = {
  render: () => <Limits accounts={[claude]} now={NOW} />,
  play: async ({ canvas }) => {
    const section = canvas.getByRole("region", { name: "Claude" })
    await expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth)
    for (const [label, amount] of [
      ["5-hour limit", "87.5% left"],
      [`Weekly limit (${alias})`, "No amount reported"],
      ["Weekly limit (Sonnet)", "Limit reached"],
      ["Weekly limit", "100% left"],
    ]) {
      const name = canvas
        .getByText(label, { exact: true })
        .getBoundingClientRect()
      const value = canvas.getByText(amount).getBoundingClientRect()
      await expect(value.top).toBeLessThan(name.bottom)
      await expect(value.bottom).toBeGreaterThan(name.top)
      await expect(value.left).toBeGreaterThanOrEqual(name.right)
    }
    await expect(
      canvas.getByText("No amount reported").getBoundingClientRect().height
    ).toBeLessThanOrEqual(
      canvas.getByText("Limit reached").getBoundingClientRect().height
    )
    await expect(
      canvas
        .getAllByRole("meter")
        .map((meter) => [
          meter.getAttribute("aria-label"),
          meter.getAttribute("aria-valuenow"),
        ])
    ).toEqual([
      ["5-hour limit used", "12.5"],
      ["Weekly limit (Sonnet) used", "100"],
      ["Weekly limit used", "0"],
    ])
    await expect(section.querySelectorAll("[aria-valuenow]")).toHaveLength(3)
  },
}

export const AccountLimitsNarrow: Story = {
  ...AccountLimits,
  globals: { viewport: { value: "mobile1" } },
}

export const Refresh: Story = {
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByText("15,000 records")).toBeVisible()
    const chart = canvas.getByRole("slider")
    const before = colours(chart)
    await expect(before.size).toBe(5)
    await userEvent.click(canvas.getByRole("button", { name: "Refresh" }))
    await expect(
      canvas.getByRole("button", { name: "Refreshing…" })
    ).toBeDisabled()
    await expect(await canvas.findByText("15,001 records")).toBeVisible()
    await userEvent.click(
      canvas.getByRole("button", { name: "Show all 6 models" })
    )
    const after = colours(chart)
    await expect(after.size).toBe(6)
    await expect(
      colours(canvas.getByRole("region", { name: "Usage by model" }))
    ).toEqual(after)
    for (const [model, colour] of before)
      await expect(after.get(model)).toBe(colour)
    await expect(new Set(after.values()).size).toBe(6)
    await expect(
      canvas.getByRole("button", { name: /Qwen3 · edge/ })
    ).toBeVisible()
  },
}
