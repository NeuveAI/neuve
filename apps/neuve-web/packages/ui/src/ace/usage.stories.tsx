import { Provider, atom, useAtom } from "jotai"
import { expect, waitFor, within } from "storybook/test"
import type { Meta, StoryObj } from "@storybook/react-vite"

import aceCss from "../../../../../app/src/styles.css?inline"
import { UsageView } from "../../../../../app/src/routing-usage"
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
  empty: { rows: [], gaps: [] },
  missing: {
    rows: [{ ...report.rows[1], partial: true }, report.rows[4]],
    gaps: ["One review receipt had no token counts."],
  },
}

type Sample = keyof typeof samples

/** Refresh replaces the data just as a new host reply would. */
function Usage({ sample = "month" }: { sample?: Sample }) {
  const [request, setRequest] = useAtom(refresh)
  const data = samples[sample]
  const usage =
    request.loaded && data.rows.length
      ? {
          ...data,
          rows: [
            ...data.rows,
            {
              ...data.rows.at(-1)!,
              at: new Date(NOW - 3_600_000).toISOString(),
            },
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
              <h2 className="text-lg font-semibold">Usage & routing</h2>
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
      canvas.getByRole("button", { name: /1 coverage gap/ })
    )
    await expect(
      canvas.getByText("One review receipt had no token counts.")
    ).toBeVisible()
    await userEvent.click(canvas.getByRole("radio", { name: "Cost" }))
    await expect(
      canvas.getByText("No call in this selection has a price.")
    ).toBeVisible()
    await expect(canvas.queryByText(/\$0\.00/)).toBeNull()
  },
}

export const Empty: Story = {
  args: { sample: "empty" },
  play: async ({ canvas }) => {
    await expect(canvas.getByText("No usage recorded yet")).toBeVisible()
    await expect(canvas.queryByRole("slider")).toBeNull()
  },
}

export const Refresh: Story = {
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByText("15,000 records")).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Refresh" }))
    await expect(
      canvas.getByRole("button", { name: "Refreshing…" })
    ).toBeDisabled()
    await expect(await canvas.findByText("15,001 records")).toBeVisible()
  },
}
