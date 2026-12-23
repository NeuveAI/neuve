import { expect } from "storybook/test"
import type { Meta, StoryObj } from "@storybook/react-vite"

import aceCss from "../../../../../app/src/styles.css?inline"
import {
  parseSegments,
  text,
} from "../../../../../../packages/ui/src/components/blocks"
import {
  Button,
  buttonVariants,
  Layout,
  type LayoutEdge,
  Spinner,
} from "../../../../../../packages/ui/src/index"

const EDGES: (LayoutEdge | undefined)[] = [
  undefined,
  "connecting",
  "done",
  "failed",
  "person",
]

const meta = {
  title: "Ace/Sheet",
  // Ace's own sheet, only while an Ace story is shown.
  beforeEach: () => {
    const style = document.createElement("style")
    style.textContent = aceCss
    document.head.append(style)
    return () => style.remove()
  },
  decorators: [
    (Story) => (
      <div className="bg-sidebar h-svh overflow-auto p-4 text-sm text-foreground">
        <Story />
      </div>
    ),
  ],
} satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/** The window's edge for each cause that lights it, and unlit. */
export const Edge: Story = {
  render: () => (
    <div className="grid grid-cols-2 gap-4">
      {EDGES.map((edge) => (
        <div key={edge ?? "unlit"} className="relative h-40">
          <Layout edge={edge}>
            <p className="p-4">{edge ?? "unlit"}</p>
          </Layout>
        </div>
      ))}
    </div>
  ),
}

export const EdgeDark: Story = { ...Edge, globals: { theme: "dark" } }

const VARIANTS = [
  "default",
  "outline",
  "secondary",
  "ghost",
  "destructive",
  "link",
] as const
const SIZES = ["sm", "default", "lg", "icon-sm", "icon", "icon-lg"] as const

/** Every button in every size. The sheet must hold each class they name. */
export const Buttons: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      {VARIANTS.map((variant) => (
        <div key={variant} className="flex items-center gap-4">
          {SIZES.map((size) => (
            <Button key={size} variant={variant} size={size}>
              {size.startsWith("icon") ? "A" : variant}
            </Button>
          ))}
          <Button variant={variant} disabled>
            {variant}
          </Button>
        </div>
      ))}
    </div>
  ),
  play: async () => {
    const sheet = [...document.head.querySelectorAll("style")].at(-1)!
    const names = new Set(
      VARIANTS.flatMap((variant) =>
        SIZES.flatMap((size) => buttonVariants({ variant, size }).split(" "))
      )
    )
    const missing = [...names].filter(
      (name) =>
        !name.startsWith("group/") &&
        !sheet.textContent.includes(`.${CSS.escape(name)}`)
    )
    await expect(missing).toEqual([])
  },
}

export const ButtonsDark: Story = { ...Buttons, globals: { theme: "dark" } }

/** Work in progress, in the colour and size of the text around it. */
export const Working: Story = {
  render: () => (
    <div className="flex flex-col gap-3">
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner /> Loading review history…
      </p>
      <p className="text-person flex items-center gap-2">
        <Spinner className="size-5" /> Asking to join…
      </p>
    </div>
  ),
}

export const WorkingDark: Story = { ...Working, globals: { theme: "dark" } }

const PROSE =
  "Run `bun run dev` first: it starts the app and `scripts/dev.ts` waits for the port. ".repeat(
    6
  )
const WIDTH = 420

/**
 * A chat places each message by the height worked out for its text before it is drawn, and cuts off
 * what is taller, so inline code may not stretch a line.
 */
export const CodeInProse: Story = {
  loaders: [
    async () => {
      const [part] = await parseSegments(PROSE)
      if (part?.kind !== "text") throw new Error("The prose did not parse")
      return {
        prose: text(part.raw, undefined, false, false, part.blocks),
      }
    },
  ],
  render: (_, { loaded }) => (
    <div data-prose style={{ width: WIDTH }}>
      {loaded.prose.render(WIDTH)}
    </div>
  ),
  play: async ({ canvasElement, loaded }) => {
    const box = canvasElement.querySelector("[data-prose] > *")!
    await expect(box.querySelectorAll("code").length).toBeGreaterThan(6)
    await expect(box.scrollHeight).toBe(loaded.prose.measure(WIDTH).height)
  },
}

export const CodeInProseDark: Story = {
  ...CodeInProse,
  globals: { theme: "dark" },
}
