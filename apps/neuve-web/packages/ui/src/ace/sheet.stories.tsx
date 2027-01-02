import {
  expect,
  fireEvent,
  screen,
  userEvent as directUserEvent,
  waitFor,
} from "storybook/test"
import type { Meta, StoryObj } from "@storybook/react-vite"

import { Rename } from "../../../../../app/src/layout/rename"
import { Note } from "../../../../../app/src/panels/note"
import aceCss from "../../../../../app/src/styles.css?inline"
import {
  parseSegments,
  text,
  tool,
} from "../../../../../../packages/ui/src/components/blocks"
import { ToolProvider } from "../../../../../../packages/ui/src/components/blocks/tool-context"
import { AttachmentList } from "../../../../../../packages/ui/src/components/composer/attachment-list"
import { RichText } from "../../../../../../packages/ui/src/components/rich-text/rich-text"
import { RowMenu } from "../../../../../../packages/ui/src/components/session-item/session-item-actions"
import {
  Button,
  buttonVariants,
  Checkbox,
  ChoiceCards,
  CommandPalette,
  ConfirmDialog,
  CopyField,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Layout,
  type LayoutEdge,
  OPTION,
  Segmented,
  Select,
  SessionDetailsView,
  Spinner,
  Textarea,
  ThemeProvider,
} from "../../../../../../packages/ui/src/index"
import { useLocalAtom } from "../../../../../../packages/ui/src/hooks/use-local-atom"
import { Waveform } from "../../../../../../packages/ui/src/ui/waveform"

type RowMenuData = Parameters<typeof RowMenu>[0]["data"]

const EDGES: (LayoutEdge | undefined)[] = [
  undefined,
  "connecting",
  "done",
  "failed",
  "person",
]

const meta = {
  title: "Ace/Sheet",
  // Ace's own sheet, only while an Ace story is shown, in the story's theme: Storybook sets the
  // theme only once a story's checks have run.
  beforeEach: ({ globals }) => {
    const page = document.documentElement.classList
    const dark = page.contains("dark")
    page.toggle("dark", globals.theme === "dark")
    const style = document.createElement("style")
    style.textContent = aceCss
    document.head.append(style)
    return () => {
      style.remove()
      page.toggle("dark", dark)
    }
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

/** The element holding Ace's own sheet, beside the desk's and Storybook's. */
const aceStyle = () => [...document.head.querySelectorAll("style")].at(-1)!

const WIDTH = 420

/** Loads a message's text the way a chat draws it. */
const prose = async (markdown: string) => {
  const part = (await parseSegments(markdown)).at(0)
  if (part?.kind !== "text") throw new Error("The prose did not parse")
  return { prose: text(part.raw, undefined, false, part.blocks) }
}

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
  play: async ({ canvasElement }) => {
    const looks = [
      ...canvasElement.querySelectorAll<HTMLElement>("[data-edge]"),
    ].map((edge) => {
      edge.getAnimations().forEach((fade) => fade.finish())
      const { boxShadow, outlineStyle } = getComputedStyle(edge)
      const colour = boxShadow.slice(0, boxShadow.indexOf(" 0px"))
      return { cause: edge.dataset.edge, colour, outlineStyle }
    })
    await expect(looks.map(({ cause }) => cause)).toEqual(EDGES.slice(1))
    const colours = looks.map(({ colour }) => colour)
    await expect(new Set(colours).size).toBe(looks.length)
    await expect(colours).not.toContain("rgba(0, 0, 0, 0)")
    // Colour alone must not tell a failed run from a finished one.
    const style = (cause: LayoutEdge) =>
      looks.find((look) => look.cause === cause)!.outlineStyle
    await expect(style("failed")).not.toBe(style("done"))
  },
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
    const names = new Set(
      VARIANTS.flatMap((variant) =>
        SIZES.flatMap((size) => buttonVariants({ variant, size }).split(" "))
      )
    )
    const missing = [...names].filter(
      (name) =>
        !name.startsWith("group/") &&
        !aceStyle().textContent.includes(`.${CSS.escape(name)}`)
    )
    await expect(missing).toEqual([])
  },
}

export const ButtonsDark: Story = { ...Buttons, globals: { theme: "dark" } }

const PLACES = [
  {
    value: "here",
    title: "This Mac",
    detail: "Nothing to deploy. Pauses while this Mac is offline.",
  },
  { value: "server", title: "A machine that stays on" },
]
const THEMES = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
]

/** One choice among a few: short names side by side, and cards where each needs a sentence. */
export const Choices: Story = {
  render: function Chosen() {
    const [theme, setTheme] = useLocalAtom<string>(() => "light")
    const [place, setPlace] = useLocalAtom<string>(() => "here")
    return (
      <div className="flex max-w-sm flex-col items-start gap-6">
        <Segmented
          aria-label="Theme"
          value={theme}
          options={THEMES}
          onValueChange={setTheme}
        />
        <ChoiceCards
          label="Where it runs"
          value={place}
          choices={PLACES}
          onValueChange={setPlace}
        />
        <ChoiceCards
          label="Where it runs, while it can't change"
          value="here"
          choices={PLACES}
          disabled
          onValueChange={() => {}}
        />
      </div>
    )
  },
}

export const ChoicesDark: Story = { ...Choices, globals: { theme: "dark" } }

/** The browser's own controls in Ace's look: at rest, refused, and unavailable. */
export const Controls: Story = {
  render: () => (
    <div className="grid max-w-xl grid-cols-3 items-start gap-4">
      {[
        { state: "at rest" },
        { state: "refused", "aria-invalid": true },
        { state: "unavailable", disabled: true },
      ].map(({ state, ...props }) => (
        <div key={state} className="flex flex-col gap-3">
          <Input
            aria-label={`Field, ${state}`}
            defaultValue="neuve"
            {...props}
          />
          <Select aria-label={`Select, ${state}`} {...props}>
            <option>Automatic</option>
          </Select>
          <Textarea
            aria-label={`Text area, ${state}`}
            defaultValue={"git status *\nbun test *"}
            {...props}
          />
          <label className={OPTION}>
            <Checkbox className="mt-0.5" defaultChecked {...props} /> A row to
            tick, {state}
          </label>
        </div>
      ))}
    </div>
  ),
}

export const ControlsDark: Story = { ...Controls, globals: { theme: "dark" } }

/** Values to take elsewhere: one shown whole, and what stands in for a secret. */
export const Copying: Story = {
  render: () => (
    <div className="flex w-72 flex-col gap-3">
      <CopyField value="https://studio-of-ana.tailnet-example.ts.test" />
      <CopyField value="made-up" shown={"•".repeat(12)} name="Copy secret" />
    </div>
  ),
}

export const CopyingDark: Story = { ...Copying, globals: { theme: "dark" } }

/** What Ace asks before an action that can't be undone. */
export const Question: Story = {
  render: () => (
    <ConfirmDialog
      title="Delete #checkout?"
      description="This permanently removes the channel's messages, runs, chats, and tool results."
      action="Delete channel"
      variant="destructive"
      onCancel={() => {}}
    />
  ),
}

export const QuestionDark: Story = { ...Question, globals: { theme: "dark" } }

/** The same question while its action runs. */
export const QuestionBusy: Story = {
  render: () => (
    <ConfirmDialog
      title="Delete #checkout?"
      description="This permanently removes the channel's messages, runs, chats, and tool results."
      action="Delete channel"
      variant="destructive"
      busy="Deleting…"
      onCancel={() => {}}
    />
  ),
}

/** The one mark for what the keyboard is on. */
export const Focus: Story = {
  render: () => (
    <div className="flex gap-4">
      <Button variant="outline">Button</Button>
      <a href="#focus">Link</a>
    </div>
  ),
  play: async ({ canvasElement, userEvent }) => {
    const others = [...document.styleSheets].filter(
      (sheet) => !sheet.disabled && sheet !== aceStyle().sheet
    )
    for (const part of canvasElement.querySelectorAll("button, a")) {
      await userEvent.tab()
      await expect(part).toHaveFocus()
      const probe = document.createElement("i")
      probe.style.color = "var(--ring)"
      part.append(probe)
      // The desk's sheet draws a ring of its own, so only Ace's is read.
      others.forEach((sheet) => (sheet.disabled = true))
      part.getAnimations().forEach((fade) => fade.finish())
      const { outlineStyle, outlineWidth, outlineColor } =
        getComputedStyle(part)
      const drawn = [outlineStyle, outlineWidth, outlineColor]
      const ring = getComputedStyle(probe).color
      others.forEach((sheet) => (sheet.disabled = false))
      probe.remove()
      await expect(drawn).toEqual(["solid", "2px", ring])
    }
  },
}

export const FocusDark: Story = { ...Focus, globals: { theme: "dark" } }

/** Controls at the edge of a part that clips its content: each ring is drawn whole. */
export const FocusAtEdge: Story = {
  loaders: [() => prose("[The notes](https://neuve.ai) say why.")],
  render: (_, { loaded }) => (
    <div className="flex h-96 w-80 flex-col gap-4">
      <div className="shrink-0">
        {loaded.prose.render(WIDTH)}
        <ToolProvider value={() => {}}>
          {tool({
            id: "read",
            name: "read",
            status: "success",
            args: "notes.txt",
            result: "Notes",
          }).render(WIDTH)}
        </ToolProvider>
      </div>
      <AttachmentList
        attachments={[{ id: "notes", name: "notes.txt", type: "text/plain" }]}
        onRemove={() => {}}
      />
      <SessionDetailsView
        changes={[{ adds: 1, dels: 0, files: 1, lines: true }]}
        onDiff={() => {}}
        onClose={() => {}}
      />
    </div>
  ),
  play: async ({ canvas }) => {
    for (const part of [
      canvas.getByRole("link", { name: "The notes" }),
      canvas.getByRole("button", { name: /^read/i }),
      canvas.getByRole("button", { name: "Remove notes.txt" }),
      canvas.getByRole("button", { name: /^Changes/ }),
    ]) {
      part.focus()
      const { outlineOffset, outlineWidth } = getComputedStyle(part)
      const reach = parseFloat(outlineOffset) + parseFloat(outlineWidth)
      let clip = part.parentElement!
      while (
        getComputedStyle(clip).overflow === "visible" &&
        getComputedStyle(clip).contain === "none"
      )
        clip = clip.parentElement!
      const [ring, edge] = [part, clip].map((e) => e.getBoundingClientRect())
      const spare = [
        ring.top - edge.top,
        ring.left - edge.left,
        edge.right - ring.right,
        edge.bottom - ring.bottom,
      ].map((gap) => gap - reach)
      await expect(Math.min(...spare)).toBeGreaterThan(-0.5)
    }
  },
}

/** A control resting on a scroller's fold: focus scrolls far enough to show its whole ring. */
export const FocusAtFold: Story = {
  render: () => (
    <div data-testid="scroller" className="h-40 overflow-y-auto">
      <div className="h-80" />
      <Button>Allow</Button>
      <div className="h-4" />
    </div>
  ),
  play: async ({ canvas }) => {
    const part = canvas.getByRole("button", { name: "Allow" })
    const scroller = canvas.getByTestId("scroller")
    scroller.scrollTop =
      part.getBoundingClientRect().bottom -
      scroller.getBoundingClientRect().bottom
    part.focus()
    const { outlineOffset, outlineWidth } = getComputedStyle(part)
    const ring =
      part.getBoundingClientRect().bottom +
      parseFloat(outlineOffset) +
      parseFloat(outlineWidth)
    await expect(ring).toBeLessThanOrEqual(
      scroller.getBoundingClientRect().bottom + 0.5
    )
  },
}

/** Lets a coarse pointer's rules through, which a desktop's never matches, then measures each part. */
const reaches = async (parts: () => Iterable<HTMLElement>) => {
  const open = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (
        rule instanceof CSSMediaRule &&
        /pointer: ?coarse/.test(rule.conditionText)
      )
        rule.media.mediaText = "all"
      if ("cssRules" in rule) open((rule as CSSGroupingRule).cssRules)
    }
  }
  open(aceStyle().sheet!.cssRules)
  const found = await waitFor(() => {
    const list = [...parts()]
    if (!list.length) throw new Error("Nothing to measure")
    return list
  })
  for (const part of found)
    await expect(part.offsetHeight).toBeGreaterThanOrEqual(44)
}

/** Fields, a row to tick and a menu's rows as a finger meets them. */
export const Touch: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      <Input aria-label="Field" />
      <Select aria-label="Select" />
      <label className={OPTION}>
        <Checkbox /> Tick
      </label>
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Rename</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  ),
  play: async () => {
    await reaches(() => [
      screen.getByLabelText("Field"),
      screen.getByLabelText("Select"),
      screen.getByText("Tick"),
    ])
    await reaches(() => screen.getAllByRole("menuitem"))
  },
}

/** A channel's own menu as a finger meets it. */
export const TouchChannelMenu: Story = {
  render: () => (
    <RowMenu
      data={{ uid: "port", name: "port" } as RowMenuData}
      onRename={() => {}}
      onArchive={() => {}}
    >
      {() => <p>port</p>}
    </RowMenu>
  ),
  play: async ({ canvas }) => {
    await fireEvent.contextMenu(canvas.getByText("port"))
    await reaches(() => screen.getAllByRole("menuitem"))
  },
}

/** What the message box suggests while typing, as a finger meets it. */
export const TouchSuggestions: Story = {
  render: () => <RichText aria-label="Message" mentions={[{ name: "port" }]} />,
  play: async ({ canvasElement }) => {
    const box = canvasElement.querySelector<HTMLElement>("[contenteditable]")!
    await directUserEvent.click(box)
    await directUserEvent.type(box, "@")
    await reaches(() => screen.getAllByRole("option", { name: /port/ }))
  },
}

/** The command palette's rows as a finger meets them. */
export const TouchPalette: Story = {
  render: () => (
    <CommandPalette
      items={[
        { kind: "command", id: "new", label: "New channel", group: "Go" },
      ]}
      onOpenChange={() => {}}
      onSelect={() => {}}
    />
  ),
  play: async () => {
    await reaches(() => screen.getAllByRole("option"))
  },
}

/** The rename field as a finger meets it. */
export const TouchRename: Story = {
  render: () => <Rename name="port" onSave={() => {}} onCancel={() => {}} />,
  play: async () => {
    await reaches(() => [screen.getByLabelText("Tab name")])
  },
}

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

/** A tab beside the chat with nothing to draw but a line. */
export const EmptyTab: Story = {
  render: () => (
    <div className="h-80">
      <Note>This plan is no longer in the chat.</Note>
    </div>
  ),
}

export const EmptyTabDark: Story = { ...EmptyTab, globals: { theme: "dark" } }

/** Under reduced motion the spinner stands still. */
export const WorkingStill: Story = {
  ...Working,
  globals: { reducedMotion: "reduce" },
  play: async ({ canvasElement }) => {
    const turning = [...canvasElement.querySelectorAll("svg")].map(
      (mark) => getComputedStyle(mark).animationName
    )
    await expect(turning.length).toBeGreaterThan(0)
    await expect(new Set(turning)).toEqual(new Set(["none"]))
  },
}

/** A level that never repeats, so bars that follow it never rest. */
const NOISE = {
  frequencyBinCount: 32,
  getByteFrequencyData: (data: Uint8Array) => {
    data.forEach((_, i) => (data[i] = Math.random() * 255))
  },
} as AnalyserNode

/** Under reduced motion the recording bars stand still, whatever the microphone hears. */
export const RecordingStill: Story = {
  render: () => (
    <ThemeProvider defaultTheme="light">
      <Waveform analyser={NOISE} data-testid="bars" />
    </ThemeProvider>
  ),
  globals: { reducedMotion: "reduce" },
  play: async ({ canvas }) => {
    const bars = [...canvas.getByTestId("bars").children]
    const seen = new Set<string>()
    for (let frame = 0; frame < 60; frame++) {
      await new Promise(requestAnimationFrame)
      seen.add(bars.map((bar) => getComputedStyle(bar).clipPath).join())
    }
    await expect(seen.size).toBe(1)
  },
}

const PROSE =
  "Run `bun run dev` first: it starts the app and `scripts/dev.ts` waits for the port. ".repeat(
    6
  )

/**
 * A chat places each message by the height worked out for its text before it is drawn, and cuts off
 * what is taller, so inline code may not stretch a line.
 */
export const CodeInProse: Story = {
  loaders: [() => prose(PROSE)],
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
