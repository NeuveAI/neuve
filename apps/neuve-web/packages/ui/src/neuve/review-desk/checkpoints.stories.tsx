import type { Meta, StoryObj } from "@storybook/react-vite"
import { expect, userEvent, waitFor, within } from "storybook/test"

import {
  allStatesDesk,
  allStatesLeadLine,
  checkpointLines,
  provenDesk,
  scopeProofDesk,
  sharedLineDesk,
  twoLinesDesk,
  uncheckedDesk,
  unitProofDesk,
} from "@workspace/ui/fixtures/checkpoint.fixtures"
import { DEFAULT_DELIVERY_SETTINGS } from "@workspace/ui/neuve/shared/delivery"
import type { DeskAt } from "@workspace/ui/neuve/story-kit/desk"
import { deskAt, deskMeta } from "@workspace/ui/neuve/story-kit/desk"
import {
  expectNoLayoutShift,
  pause,
  visible,
} from "@workspace/ui/neuve/story-kit/play"

/**
 * Checkpoints: each sits beside the line's reference pin with its proof
 * state; the briefing names only those no line meets, since they have no
 * pin. Real
 * units of the packet with the checkpoints Records holds for them
 * (checkpoint.fixtures.ts); "Every state" restates them, as the review
 * recorded only Missing.
 */
const [onFirst, onSecond] = checkpointLines(twoLinesDesk)
const [shared] = checkpointLines(sharedLineDesk)
/** A line's pin when both of its checkpoints are Missing. */
const bothMissing = (line: { lineNumber: number }) =>
  `2 checkpoints on line ${line.lineNumber}, missing, missing`

const meta = {
  title: "Screens/Review desk/Checkpoints",
  ...deskMeta(twoLinesDesk, {}, { settings: DEFAULT_DELIVERY_SETTINGS }),
} satisfies Meta<typeof DeskAt>

export default meta
type Story = StoryObj<typeof meta>

/**
 * Two checkpoints, both Missing, on the first of the lines they mark: a pin
 * in the margin, and no rows in the briefing.
 */
export const PlanUnit: Story = {
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole("list", { name: "Checkpoints" })).toBeNull()
    // The margin places its marks once the diff has laid out.
    await waitFor(
      () =>
        expect(
          canvas.getByRole("button", { name: bothMissing(onFirst!) })
        ).toBeVisible(),
      { timeout: 5000 }
    )
  },
}

/** Both checkpoints on one line, beside its references. */
export const SharedLine: Story = {
  args: deskAt(sharedLineDesk),
  play: async ({ canvas }) => {
    await waitFor(
      () =>
        expect(
          canvas.getByRole("button", { name: bothMissing(shared!) })
        ).toBeVisible(),
      { timeout: 5000 }
    )
  },
}

/**
 * Every proof state, and a ticket item no requirement covers, anchored to
 * the unit as a whole: only that one is a row in the briefing. Records that
 * disagree lead the first line's pin, as an unmet state, over the thin one
 * beside it.
 */
export const EveryState: Story = {
  args: deskAt(allStatesDesk),
  play: async ({ canvas }) => {
    const list = canvas.getByRole("list", { name: "Checkpoints" })
    await expect(within(list).getAllByRole("listitem")).toHaveLength(1)
    await visible(within(list).getByText("Nothing names what proves it."))
    await expect(within(list).queryByText("Conflicting")).toBeNull()
    await waitFor(
      () =>
        expect(
          canvas.getByRole("button", {
            name: `2 checkpoints on line ${allStatesLeadLine.lineNumber}, conflicting, thin`,
          })
        ).toBeVisible(),
      { timeout: 5000 }
    )
  },
}

/** The card, opened from the margin: the line's checkpoints in full. */
export const CardOpen: Story = {
  args: deskAt(sharedLineDesk),
  play: async ({ canvas, canvasElement }) => {
    const mark = await canvas.findByRole(
      "button",
      { name: bothMissing(shared!) },
      { timeout: 5000 }
    )
    await userEvent.click(mark)
    const body = within(canvasElement.ownerDocument.body)
    const card = await body.findByRole("dialog", { name: "2 checkpoints" })
    await expect(within(card).getAllByRole("listitem")).toHaveLength(2)
    await userEvent.keyboard("{Escape}")
    await waitFor(() =>
      expect(body.queryByRole("dialog", { name: "2 checkpoints" })).toBeNull()
    )
  },
}

/**
 * Opening a checkpoint's card from its pin turns the toolbar's Show
 * comments into Dismiss all, and nothing on the page moves. The toggle is
 * measured as well: it starts disabled, and Chrome reports no layout shift
 * for an element that becomes enabled as it changes, so the shift check
 * alone would miss the toolbar moving on this first open. The frame is tall
 * enough for the checkpoint's lines above the decision dock; on a shorter
 * one the desk scrolls them into view on purpose.
 */
export const CardOpenMovesNothing: Story = {
  globals: { viewport: { value: "wide1500", isRotated: false } },
  play: async ({ canvas, canvasElement }) => {
    const pin = await canvas.findByRole(
      "button",
      { name: bothMissing(onFirst!) },
      { timeout: 5000 }
    )
    // The desk's own scroll on arrival settles before the pin opens.
    await pause(1000)
    const toggle = canvas.getByRole("button", { name: "Show comments" })
    const before = toggle.getBoundingClientRect()
    await expectNoLayoutShift(async () => {
      await userEvent.click(pin)
      await visible(
        within(canvasElement.ownerDocument.body).getByRole("dialog", {
          name: "2 checkpoints",
        })
      )
    })
    await expect(toggle).toHaveAccessibleName("Dismiss all")
    const after = toggle.getBoundingClientRect()
    await expect({
      left: after.left,
      top: after.top,
      width: after.width,
    }).toEqual({ left: before.left, top: before.top, width: before.width })
  },
}

/**
 * The unit's checkpoints mark several ranges that only unchanged lines
 * separate, so they show once, on the first of them: no pin on the second
 * line, and the first line's card lists both.
 */
export const OnceAcrossItsLines: Story = {
  play: async ({ canvas, canvasElement }) => {
    const first = await canvas.findByRole(
      "button",
      { name: bothMissing(onFirst!) },
      { timeout: 5000 }
    )
    await expect(
      canvas.queryByRole("button", { name: bothMissing(onSecond!) })
    ).toBeNull()
    await expect(
      canvasElement.querySelectorAll("[data-checkpoint-mark]")
    ).toHaveLength(1)
    // The desk's own scroll on arrival settles before the pin opens.
    await pause(1000)
    await userEvent.click(first)
    const card = await waitFor(
      () => {
        const found = within(canvasElement.ownerDocument.body).getByRole(
          "dialog",
          { name: "2 checkpoints" }
        )
        expect(found).toBeVisible()
        return found
      },
      { timeout: 5000 }
    )
    await expect(within(card).getAllByRole("listitem")).toHaveLength(2)
    await expect(first).toHaveAttribute("aria-expanded", "true")
  },
}

/** At phone width, the rail folded away. */
export const Phone: Story = {
  args: deskAt(twoLinesDesk, { rail: "collapsed" }),
  globals: { viewport: { value: "phone", isRotated: false } },
}

/* ── The proof a checkpoint rests on ───────────────────── */

/** The first line's pin on the desk whose checkpoints carry their records. */
const provenPin = `2 checkpoints on line ${onFirst!.lineNumber}, out of date, proven`

/** Opens the first line's card and returns it. */
async function openProofCard(canvasElement: HTMLElement) {
  const body = within(canvasElement.ownerDocument.body)
  const pin = await within(canvasElement).findByRole(
    "button",
    { name: provenPin },
    { timeout: 5000 }
  )
  // The desk's own scroll on arrival settles before the pin opens.
  await pause(1000)
  await userEvent.click(pin)
  return body.findByRole("dialog", { name: "2 checkpoints" })
}

/** Opens a record's row in the card and returns the sheet it opens. */
async function openRecord(canvasElement: HTMLElement, claim: RegExp) {
  const card = await openProofCard(canvasElement)
  await userEvent.click(within(card).getByRole("button", { name: claim }))
  return within(canvasElement.ownerDocument.body).findByRole("dialog", {
    name: /./,
    description: /./,
  })
}

/** The kind, claim and "recorder · time · revision" line of each row in a list. */
const rowsOf = (list: HTMLElement) =>
  within(list)
    .getAllByRole("listitem")
    .map((row) => row.textContent ?? "")

/**
 * The card lists the records each checkpoint rests on: the Out of date one
 * first, on a stale test run and a log, then the Proven one on every kind.
 */
export const ProofInTheCard: Story = {
  args: deskAt(provenDesk),
  play: async ({ canvasElement }) => {
    const card = await openProofCard(canvasElement)
    const [stale, proven] = within(card).getAllByRole("list", { name: "Proof" })
    const staleRows = rowsOf(stale!)
    await expect(staleRows).toHaveLength(2)
    await expect(staleRows[0]).toMatch(/^Test runOut of date/)
    await expect(staleRows[0]).toContain("The excerpt byte-limit test passes.")
    await expect(staleRows[0]).toMatch(/Codex · .+ · 4f0c9e1$/)
    await expect(staleRows[1]).toMatch(/^LogCurrent/)
    const provenRows = rowsOf(proven!)
    await expect(
      provenRows.map(
        (row) => row.match(/^(\w[\w ]*?)(Current|Out of date)/)?.[1]
      )
    ).toEqual([
      "Test run",
      "Static check",
      "Log",
      "Telemetry",
      "Screenshot",
      "Video",
    ])
    for (const row of provenRows) await expect(row).toContain("Current")
    // The video's recorder had uncommitted changes.
    await expect(provenRows[5]).toMatch(/with uncommitted changes$/)
    await expect(provenRows[2]).toContain("Claude Code, reviewer subagent · ")
  },
}

/** A record whose currency could not be checked says so in the card and the sheet. */
export const ProofUnchecked: Story = {
  args: deskAt(uncheckedDesk),
  play: async ({ canvasElement }) => {
    const card = await openProofCard(canvasElement)
    const [unchecked] = within(card).getAllByRole("list", { name: "Proof" })
    const rows = rowsOf(unchecked!)
    await expect(rows).toHaveLength(1)
    await expect(rows[0]).toMatch(/^Test runCouldn’t be checked/)
    await userEvent.click(
      within(unchecked!).getByRole("button", { name: /byte-limit test/ })
    )
    const sheet = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: /./, description: /./ }
    )
    await visible(await within(sheet).findByText("Couldn’t be checked"))
  },
}

/** A screenshot record opens in the checkpoint's sheet as an image. */
export const ScreenshotOpens: Story = {
  args: deskAt(provenDesk),
  play: async ({ canvasElement }) => {
    const sheet = await openRecord(canvasElement, /The batch overview opens/)
    const image = within(sheet).getByRole("img", {
      name: /The batch overview opens/,
    }) as HTMLImageElement
    // Loaded and decoded, not a broken image with its alt text.
    await waitFor(() =>
      expect(image.complete && image.naturalWidth).toBeGreaterThan(0)
    )
    await visible(image)
  },
}

/** A video record opens as a video with its controls. */
export const VideoOpens: Story = {
  args: deskAt(provenDesk),
  play: async ({ canvasElement }) => {
    const sheet = await openRecord(canvasElement, /Reading the batch overview/)
    await waitFor(() =>
      expect(sheet.querySelector("video[controls]")).toBeVisible()
    )
  },
}

/** A test run opens as its text output. */
export const TestRunOpens: Story = {
  args: deskAt(provenDesk),
  play: async ({ canvasElement }) => {
    const sheet = await openRecord(canvasElement, /excerpt tests pass/)
    await visible(await within(sheet).findByText(/5 pass/))
  },
}

/** A log whose artefact retention pruned keeps its claim and facts. */
export const PrunedArtefact: Story = {
  args: deskAt(provenDesk),
  play: async ({ canvasElement }) => {
    const sheet = await openRecord(canvasElement, /refused whole/)
    await visible(
      await within(sheet).findByText("The artefact is no longer kept.")
    )
  },
}

/** The card's records at phone width: every row whole inside the screen. */
export const ProofPhone: Story = {
  args: deskAt(provenDesk, { rail: "collapsed" }),
  globals: { viewport: { value: "phone", isRotated: false } },
  play: async ({ canvasElement }) => {
    const card = await openProofCard(canvasElement)
    await visible(card)
    const width = canvasElement.ownerDocument.documentElement.clientWidth
    const rows = within(card)
      .getAllByRole("list", { name: "Proof" })
      .flatMap((list) => within(list).getAllByRole("button"))
    await expect(rows).toHaveLength(8)
    for (const row of rows) {
      const box = row.getBoundingClientRect()
      await expect(box.left).toBeGreaterThanOrEqual(0)
      await expect(box.right).toBeLessThanOrEqual(width)
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth)
    }
  },
}

/** The sheet's scrolling box. */
const sheetScroller = (sheet: HTMLElement) => sheet.closest("aside") ?? sheet

/**
 * The briefing's entry for a checkpoint on the unit as a whole lists its
 * record, and the row opens the checkpoint's sheet on it.
 */
export const ProofInTheBriefing: Story = {
  args: deskAt(unitProofDesk),
  play: async ({ canvas, canvasElement }) => {
    const entries = canvas.getByRole("list", { name: "Checkpoints" })
    const proof = within(entries).getByRole("list", { name: "Proof" })
    const [row] = rowsOf(proof)
    await expect(row).toMatch(/^Test runCurrent/)
    await expect(row).toContain("The judge's excerpt tests pass")
    await userEvent.click(within(proof).getByRole("button"))
    const sheet = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog",
      { name: /Heading context is described/ }
    )
    await visible(await within(sheet).findByText(/5 pass/))
  },
}

/**
 * Guided's Scope card lists the records under its Conflicting checkpoint;
 * a row opens the checkpoint's sheet on that record.
 */
export const ProofInGuided: Story = {
  args: { data: scopeProofDesk, initialDeliveryStop: "guided" },
  play: async ({ canvasElement }) => {
    const card = within(canvasElement).getByRole("region", {
      name: /^Scope:/,
    })
    await visible(card)
    const proof = within(card).getByRole("list", { name: "Proof" })
    const rows = rowsOf(proof)
    await expect(rows).toHaveLength(2)
    await expect(rows[0]).toMatch(/^Test runCurrent/)
    await expect(rows[1]).toMatch(/^LogCurrent/)
    await expect(rows[1]).toContain("kept loading the document's content")
  },
}

/**
 * A record's row lands the sheet on that record; the checkpoint's sheet
 * opened again from its pin starts at its top, not at the record chosen
 * before.
 */
export const SheetFromItsTop: Story = {
  args: { data: scopeProofDesk, initialDeliveryStop: "guided" },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    const card = within(canvasElement).getByRole("region", {
      name: /^Scope:/,
    })
    await visible(card)
    const proof = within(card).getByRole("list", { name: "Proof" })
    await userEvent.click(
      within(proof).getByRole("button", { name: /kept loading/ })
    )
    const sheet = await body.findByRole("dialog", { name: /A revoke refuses/ })
    await waitFor(() =>
      expect(sheetScroller(sheet).scrollTop).toBeGreaterThan(0)
    )
    await userEvent.click(
      within(sheet).getByRole("button", { name: /Back to unit/ })
    )
    await waitFor(() =>
      expect(
        body.queryByRole("dialog", { name: /A revoke refuses/ })
      ).toBeNull()
    )
    const item = within(card)
      .getAllByRole("listitem")
      .find((li) => li.textContent?.includes("A revoke refuses"))!
    await userEvent.click(
      within(item).getByRole("button", { name: /viewer-access\.ts/ })
    )
    const again = await body.findByRole("dialog", { name: /A revoke refuses/ })
    // Long enough for the sheet's own landing, had it kept the old record.
    await pause(1000)
    await expect(sheetScroller(again).scrollTop).toBe(0)
  },
}
