import { expect, waitFor } from "storybook/test"
import type { Meta, StoryObj } from "@storybook/react-vite"

import {
  LONG_FILE_LINES,
  LONG_FILE_PATH,
  longNew,
} from "@workspace/ui/fixtures/long-file"

import aceCss from "../../../../../app/src/styles.css?inline"
import { diff } from "../../../../../../packages/ui/src/components/blocks"
import { FileView } from "../../../../../../packages/ui/src/components/file/file-view"
import {
  Diff,
  DiffView,
  type DiffViewFile,
} from "../../../../../../packages/ui/src/index"

const meta = {
  title: "Ace/Diff",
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

/** Two changes far apart, the second at the end of a file with no last newline. */
const EDIT = `diff --git a/src/links.ts b/src/links.ts
index 1111111..2222222 100644
--- a/src/links.ts
+++ b/src/links.ts
@@ -4,7 +4,8 @@ import { clock } from "./clock"
 
 export async function revoke(id: string) {
   const link = await links.find(id)
-  if (!link) return
+  // A link that is gone already needs no second answer, however long the line that says so runs on past the edge.
+  if (!link || link.revokedAt) return
   await links.update(id, { revokedAt: clock.now() })
 }
 
@@ -40,4 +41,4 @@ export function url(id: string) {
 
 export function expired(link: Link) {
-  return link.expiresAt < clock.now()
+  return link.expiresAt <= clock.now()
 }
\\ No newline at end of file
`

const added = (path: string, lines: ReadonlyArray<string>) =>
  `diff --git a/${path} b/${path}
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/${path}
@@ -0,0 +1,${lines.length} @@
${lines.map((line) => `+${line}`).join("\n")}
`

/** Every kind of entry the Diff tab lists. */
const FILES: Array<DiffViewFile> = [
  { group: "Committed", file: "src/links.ts", patch: EDIT, adds: 3, dels: 2 },
  {
    group: "Committed",
    file: "src/share/token.ts",
    from: "src/token.ts",
    patch: `diff --git a/src/token.ts b/src/share/token.ts
similarity index 100%
rename from src/token.ts
rename to src/share/token.ts
`,
    adds: 0,
    dels: 0,
  },
  {
    group: "Uncommitted",
    file: "src/links.ts",
    patch: `diff --git a/src/links.ts b/src/links.ts
index 2222222..4444444 100644
--- a/src/links.ts
+++ b/src/links.ts
@@ -1,2 +1,2 @@
-import { links } from "./db"
+import { links } from "./store"
 import { clock } from "./clock"
`,
    adds: 1,
    dels: 1,
  },
  { group: "Uncommitted", file: "logo.png", binary: true, adds: 0, dels: 0 },
  {
    group: "Uncommitted",
    file: "src/slow.ts",
    pending: true,
    adds: 4,
    dels: 1,
  },
  {
    group: "Uncommitted",
    file: "src/lost.ts",
    error: "The channel did not answer.",
    adds: 2,
    dels: 0,
  },
  {
    group: "Untracked",
    file: "src/empty.ts",
    patch: `diff --git a/src/empty.ts b/src/empty.ts
new file mode 100644
index 0000000..e69de29
`,
    adds: 0,
    dels: 0,
  },
  {
    group: "Untracked",
    file: LONG_FILE_PATH,
    patch: added(LONG_FILE_PATH, longNew),
    adds: LONG_FILE_LINES,
    dels: 0,
  },
  {
    group: "Untracked",
    file: "vendor",
    note: "212 files",
    count: 212,
    adds: 0,
    dels: 0,
  },
]

/** The Diff tab with a long file and every kind of entry. */
export const Tab: Story = {
  render: () => <DiffView files={FILES} head="share-links" base="main" />,
}

export const TabDark: Story = { ...Tab, globals: { theme: "dark" } }

const WIDTH = 560

/**
 * A change in a chat. A chat places each message by the height worked out before it is drawn, so
 * the drawn diff must fit that height, with less than a line to spare.
 */
export const Chat: Story = {
  render: () => <div style={{ width: WIDTH }}>{diff(EDIT).render(WIDTH)}</div>,
  play: async ({ canvasElement }) => {
    const code = await waitFor(() => {
      const found = canvasElement
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector("[data-code]")
      if (!found) throw new Error("The diff is not drawn")
      return found
    })
    const drawn = code.getBoundingClientRect()
    const box = canvasElement
      .querySelector("diffs-container")!
      .getBoundingClientRect()
    await expect(box.height).toBe(diff(EDIT).measure(WIDTH).height)
    const spare = box.bottom - drawn.bottom
    await expect(spare).toBeGreaterThan(0)
    await expect(spare).toBeLessThan(20)
  },
}

export const ChatDark: Story = { ...Chat, globals: { theme: "dark" } }

/** A change a person is asked to allow: long lines wrap, so that every word shows. */
export const Request: Story = {
  render: () => (
    <div style={{ width: WIDTH }}>
      <Diff patch={EDIT} hunkSeparators="metadata" overflow="wrap" />
    </div>
  ),
}

export const RequestDark: Story = { ...Request, globals: { theme: "dark" } }

/** A text file attached to a message, opened. */
export const Attachment: Story = {
  render: () => (
    <div className="h-96">
      <FileView
        path={LONG_FILE_PATH}
        source={longNew.slice(0, 120).join("\n")}
      />
    </div>
  ),
}

export const AttachmentDark: Story = {
  ...Attachment,
  globals: { theme: "dark" },
}
