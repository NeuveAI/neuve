import { expect, fn, screen, userEvent, within } from "storybook/test"
import type { Meta, StoryObj } from "@storybook/react-vite"

import aceCss from "../../../../../app/src/styles.css?inline"
import { CanvasCard } from "../../../../../../packages/ui/src/components/requests/canvas"
import {
  CanvasBar,
  CanvasOpenProvider,
  CanvasPointer,
} from "../../../../../../packages/ui/src/index"

const open = fn()
const back = fn()
const undo = fn()

const meta = {
  title: "Ace/Canvas",
  // Ace's own sheet, only while an Ace story is shown, in the story's theme.
  beforeEach: ({ globals }) => {
    const page = document.documentElement.classList
    const dark = page.contains("dark")
    page.toggle("dark", globals.theme === "dark")
    const style = document.createElement("style")
    style.textContent = aceCss
    document.head.append(style)
    for (const call of [open, back, undo]) call.mockClear()
    return () => {
      style.remove()
      page.toggle("dark", dark)
    }
  },
} satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/** The card in the chat, the bar with its list of changes, and a person's and an agent's pointers. */
export const Parts: Story = {
  render: () => (
    <div className="flex h-svh flex-col gap-4 bg-background p-4 text-sm text-foreground">
      <CanvasOpenProvider value={open}>
        <CanvasCard
          width={420}
          fold={{ key: "bench", open: true }}
          view={{
            canvas: "bench",
            title: "Build queue bench",
            meta: "Built by Neuve, 1:10 PM",
          }}
        />
      </CanvasOpenProvider>
      <div className="relative h-16">
        <CanvasPointer name="Jonas" agent={false} />
        <CanvasPointer name="Neuve" agent className="left-32" />
      </div>
      <CanvasBar
        title="Build queue bench"
        undo={{ text: "Added an agent run at 1:40", run: undo }}
        changes={[
          {
            id: "run",
            name: "Jonas",
            agent: false,
            text: "Added an agent run at 1:40",
            time: "1:14 PM",
            current: true,
          },
          {
            id: "floor",
            name: "Neuve",
            agent: true,
            text: "Set the floor to 24 GB",
            time: "1:11 PM",
            undoneBy: "Jonas",
          },
          {
            id: "bench",
            name: "Neuve",
            agent: true,
            text: "Built it",
            time: "1:10 PM",
          },
        ]}
        onBack={back}
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement)
    await userEvent.click(
      page.getByRole("button", { name: "Open panel Build queue bench" })
    )
    await expect(open).toHaveBeenCalledWith("bench")
    await userEvent.click(page.getByRole("button", { name: "Undo" }))
    await expect(undo).toHaveBeenCalled()
    await expect(page.getByRole("button", { name: "Redo" })).toBeDisabled()
    await userEvent.click(page.getByRole("button", { name: "Changes" }))
    await userEvent.click(
      await screen.findByRole("button", { name: /Built it/ })
    )
    await expect(back).toHaveBeenCalledWith("bench")
  },
}

export const PartsDark: Story = { ...Parts, globals: { theme: "dark" } }
