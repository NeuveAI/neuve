import type { Decorator, Meta, StoryObj } from "@storybook/react-vite"
import { createStore } from "jotai"
import { useMemo } from "react"
import type * as React from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import {
  CODE_DIGEST_LIMITATION,
  DIGEST_GAP_NOTE,
  MODEL_DIGEST_OBLIGATIONS,
  PARTLY_LISTED_VERIFICATION,
  REVIEW_CONDITIONS,
  WRAPPING_DIGEST_LINKS,
  digestGapOverviewFixture,
  generatedDigestOverviewFixture,
  inferredConditionsOverviewFixture,
  missingProofOverviewFixture,
  modelDigestOverviewFixture,
  proofPartlyListedOverviewFixture,
  proofShortfallsOverviewFixture,
  proofUnlistedOverviewFixture,
  reviewConditionsOverviewFixture,
  wrappingLinksOverviewFixture,
} from "@workspace/ui/fixtures/redesigned-overview.fixtures"
import { REDESIGNED_UNITS } from "@workspace/ui/fixtures/redesigned-desk.fixtures"
import { BatchOverviewScreen } from "@workspace/ui/neuve/batch-overview/batch-overview-screen"
import { BatchArrivalsStore } from "@workspace/ui/neuve/shared/batch-arrivals"
import { DESK_VIEWPORTS } from "@workspace/ui/neuve/story-kit/desk"
import { visible } from "@workspace/ui/neuve/story-kit/play"

/** Each story's own arrivals store, as on the other overview stories. */
function OwnArrivals({ children }: { children: React.ReactNode }) {
  const store = useMemo(() => createStore(), [])
  return <BatchArrivalsStore store={store}>{children}</BatchArrivalsStore>
}
const ownArrivals: Decorator = (Story) => (
  <OwnArrivals>
    <Story />
  </OwnArrivals>
)

/**
 * The batch overview on a redesigned review, built like the owner's batch:
 * the digest the briefing step writes, code's digest for the generated
 * batch, and code's digest when the briefing's digest failed. Every
 * story's data is in `fixtures/redesigned-overview.fixtures.ts`.
 */
const meta = {
  title: "Screens/Batch overview/Redesigned review",
  component: BatchOverviewScreen,
  decorators: [ownArrivals],
  args: { data: modelDigestOverviewFixture },
} satisfies Meta<typeof BatchOverviewScreen>

export default meta
type Story = StoryObj<typeof meta>

/**
 * The model's digest: its phrases open the units they name; under "What
 * to check", code's verification, then each ticket item across the units,
 * each unit a link under its own status. Nothing says who wrote it.
 */
export const ModelDigest: Story = {
  play: async ({ canvas }) => {
    const changed = canvas.getByRole("region", { name: "What changed" })
    await visible(changed)
    const { CHECKOUT, LOCATE, PROBE } = REDESIGNED_UNITS
    await expect(
      within(changed).getByRole("link", { name: "Checkouts of one folder" })
    ).toHaveAttribute("href", expect.stringContaining(CHECKOUT.id))
    await expect(
      within(changed).getByRole("link", { name: "locating a folder's store" })
    ).toHaveAttribute("href", expect.stringContaining(LOCATE.id))
    const check = canvas.getByRole("region", { name: "What to check" })
    await visible(check)
    await expect(check).toHaveTextContent("Of 5 checkpoints, 1 has thin proof")
    for (const obligation of MODEL_DIGEST_OBLIGATIONS)
      await expect(within(check).getByText(obligation.text)).toBeVisible()
    await expect(check).toHaveTextContent("· Done on 2 of 3 units")
    await expect(check).toHaveTextContent("· Not done")
    await expect(check).toHaveTextContent("Not required: package.json")
    // A unit is a link to its desk, under each item it rests on. Its title
    // shows no lane; the digest names none, so its name keeps the lane words.
    const probe = within(check).getAllByRole("link", {
      name: `${PROBE.title} (human required)`,
    })
    await expect(probe).toHaveLength(2)
    for (const link of probe)
      await expect(link).toHaveAttribute(
        "href",
        expect.stringContaining(PROBE.id)
      )
    await expect(canvas.queryByText(/written by|by the model/i)).toBeNull()
  },
}

/**
 * The same digest where the units with no evidence have no proof recorded:
 * under "What to check", each says Missing after its link, as its unit
 * page's row does. The units that met an item say nothing more.
 */
export const ObligationMissingProof: Story = {
  args: { data: missingProofOverviewFixture },
  play: async ({ canvas }) => {
    const check = canvas.getByRole("region", { name: "What to check" })
    await visible(check)
    const { LOCATE, PROBE, CHECKOUT } = REDESIGNED_UNITS
    const missing = within(check).getAllByText("Missing")
    await expect(missing).toHaveLength(2)
    // Whether Missing follows each of the unit's links, in the list's order.
    const missingAfter = (name: string) =>
      within(check)
        .getAllByRole("link", { name })
        .map((link) => link.nextElementSibling?.textContent === "Missing")
    // probeCache has no evidence for the first item and is not met on the second.
    await expect(missingAfter(`${PROBE.title} (human required)`)).toEqual([
      true,
      false,
    ])
    await expect(missingAfter(`${LOCATE.title} (human required)`)).toEqual([
      true,
    ])
    await expect(missingAfter(`${CHECKOUT.title} (human required)`)).toEqual([
      false,
    ])
    for (const label of missing) await visible(label)
  },
}

/**
 * The whole review's conditions, each once: failed, unverified and not
 * checked read apart, and only a unit's own answer is ever Missing. This
 * batch's units show; the other batch's and the attached proof unfold, and
 * the proof opens in the sheet with no word on whether it counts.
 */
export const ConditionsAcrossReview: Story = {
  args: { data: reviewConditionsOverviewFixture },
  play: async ({ canvas, canvasElement }) => {
    const region = canvas.getByRole("region", {
      name: "Done when, across this review",
    })
    await visible(region)
    for (const { text } of REVIEW_CONDITIONS.rows)
      await expect(
        within(region).getAllByText(text, { exact: false })
      ).toHaveLength(1)
    await expect(region).toHaveTextContent("1 batch not included")
    await expect(region).toHaveTextContent("2 more conditions not checked")
    await expect(region).toHaveTextContent(
      "run one Git probe · Not done · 2 units need your decision"
    )
    await expect(region).toHaveTextContent("This batch: Not done")
    await expect(region).toHaveTextContent("caller retries · No evidence")
    await expect(region).toHaveTextContent(
      "its proof didn’t show this; its proof wasn’t checked"
    )
    await expect(region).toHaveTextContent("Not checked: no unit matched it")
    await expect(region).toHaveTextContent(
      "Not checked: this review left it out"
    )
    await expect(region).toHaveTextContent(
      "Not checked yet: more batches are coming"
    )
    await expect(region).toHaveTextContent(
      "Not checked: past this review’s limit"
    )
    await expect(region).toHaveTextContent(
      "Unknown: part of this review can’t be read"
    )
    await expect(region).toHaveTextContent("1 unit can’t be read")
    await expect(region).toHaveTextContent("This batch: Unknown · Done")
    // A batch alone in its condition doesn't repeat the condition's status.
    await expect(region).not.toHaveTextContent("This batch: No evidence")
    await expect(within(region).getAllByText("Missing")).toHaveLength(1)

    const { RECORDS_TEST, LOCATE } = REDESIGNED_UNITS
    await userEvent.click(within(region).getByText("Other batches"))
    await visible(
      within(region).getByRole("link", { name: RECORDS_TEST.title })
    )
    await expect(region).toHaveTextContent("Reader tests: Done")

    const [rejected, attached] = within(region).getAllByText("Attached proof")
    await userEvent.click(rejected!)
    await visible(
      within(region).getByText(`Didn’t show this for ${LOCATE.title}`)
    )
    await userEvent.click(attached!)
    await userEvent.click(
      within(region).getByRole("button", { name: /the log holds one probe/ })
    )
    const sheet = await within(canvasElement.ownerDocument.body).findByRole(
      "dialog"
    )
    await expect(sheet).toHaveTextContent("The artefact is no longer kept.")
    await expect(
      within(sheet).queryByText(/Current|Out of date|be checked/)
    ).toBeNull()
  },
}

const acrossReview = (canvasElement: HTMLElement) =>
  within(canvasElement).getByRole("region", {
    name: "Done when, across this review",
  })

/**
 * Proof that falls short says how beside its unit: records that disagree,
 * no test run, or contents the check wasn't given in full, which is never
 * said as proof that failed. A met unit leaves the others and the person's
 * decisions standing. Unfolded, each record says what was given of it, and
 * a record no condition matched opens nothing.
 */
export const ProofInspections: Story = {
  args: { data: proofShortfallsOverviewFixture },
  play: async ({ canvasElement }) => {
    const region = acrossReview(canvasElement)
    await visible(region)
    await visible(within(region).getByText("Conflicting"))
    await expect(region).toHaveTextContent(
      "(Its records disagree: a test run and logs)"
    )
    await visible(within(region).getByText("Thin"))
    await expect(region).toHaveTextContent(
      "(No current test run is recorded, and a test can check it)"
    )
    await expect(region).toHaveTextContent(
      "Done on 1 of 2 units · 2 units need your decision"
    )
    await expect(region).toHaveTextContent(
      "No evidence · 1 unit needs your decision"
    )
    await expect(region).toHaveTextContent(
      "(its proof couldn’t be inspected in full)"
    )
    await expect(region).not.toHaveTextContent("didn’t show this")
    await expect(within(region).queryByText("Missing")).toBeNull()

    await userEvent.click(within(region).getByText("Attached proof"))
    const proof = within(region).getByRole("list", { name: "Proof" })
    const [log, screenshot] = within(proof).getAllByRole("button")
    await visible(within(log!).getByText("Contents inspected"))
    await visible(
      within(screenshot!).getByText(
        "Contents not inspected: the check can’t read this kind"
      )
    )

    await userEvent.click(
      within(region).getByText("Unmatched proof", { selector: "summary *" })
    )
    const unmatched = within(region).getByRole("list", {
      name: "Unmatched proof",
    })
    await visible(unmatched)
    await expect(unmatched).toHaveTextContent("names a condition not in force")
    await expect(unmatched).toHaveTextContent(
      "its wording matches no condition"
    )
    await expect(within(unmatched).queryByRole("link")).toBeNull()
    await expect(within(unmatched).queryByRole("button")).toBeNull()
  },
}

/** The same at phone width: every word stays inside the screen. */
export const ProofInspectionsPhone: Story = {
  ...ProofInspections,
  parameters: { viewport: { options: DESK_VIEWPORTS } },
  globals: { viewport: { value: "phone", isRotated: false } },
  play: async (context) => {
    await ProofInspections.play!(context)
    const region = acrossReview(context.canvasElement)
    await expect(region.scrollWidth).toBeLessThanOrEqual(region.clientWidth)
  },
}

/**
 * Proof Records couldn't list: said once for the review, and no unit's
 * proof reads as Missing for it. The digest keeps its own words, under a
 * line that says so.
 */
export const ProofUnlisted: Story = {
  args: { data: proofUnlistedOverviewFixture },
  play: async ({ canvasElement }) => {
    const region = acrossReview(canvasElement)
    await visible(within(region).getByText("Recorded proof couldn’t be listed"))
    await expect(region).toHaveTextContent("probed again · No evidence")
    await expect(within(region).queryByText("Missing")).toBeNull()
    await visible(within(canvasElement).getByText("2 not listed"))
    await expect(within(canvasElement).queryByText(/\d unmet/)).toBeNull()
    const check = within(canvasElement).getByRole("region", {
      name: "What to check",
    })
    await visible(
      within(check).getByText(
        "Recorded proof couldn’t be listed when this was written:"
      )
    )
    await visible(
      within(check).getByText(
        "2 checkpoints across this batch's units: 2 without proof."
      )
    )
  },
}

/**
 * Proof listed only in part for this batch, and not at all for another: each
 * is said in its own words, and nothing reads as Missing for either.
 */
export const ProofPartlyListed: Story = {
  args: { data: proofPartlyListedOverviewFixture },
  play: async ({ canvasElement }) => {
    const region = acrossReview(canvasElement)
    await visible(
      within(region).getByText(
        "Recorded proof couldn’t be listed for 1 batch · Recorded proof was listed only in part for 1 batch"
      )
    )
    await expect(within(region).queryByText("Missing")).toBeNull()
    await visible(within(canvasElement).getByText("2 not listed"))
    const check = within(canvasElement).getByRole("region", {
      name: "What to check",
    })
    await visible(
      within(check).getByText(
        "Recorded proof was listed only in part when this was written:"
      )
    )
    await visible(within(check).getByText(PARTLY_LISTED_VERIFICATION))
    await expect(check).not.toHaveTextContent("couldn’t be listed")
  },
}

/** The same at phone width: every word stays inside the screen. */
export const ProofPartlyListedPhone: Story = {
  ...ProofPartlyListed,
  parameters: { viewport: { options: DESK_VIEWPORTS } },
  globals: { viewport: { value: "phone", isRotated: false } },
  play: async (context) => {
    await ProofPartlyListed.play!(context)
    const region = acrossReview(context.canvasElement)
    await expect(region.scrollWidth).toBeLessThanOrEqual(region.clientWidth)
  },
}

/**
 * Conditions the review inferred from the change say so, and read as covered
 * or not: nobody stated them, so none reads as done.
 */
export const InferredConditions: Story = {
  args: { data: inferredConditionsOverviewFixture },
  play: async ({ canvas }) => {
    const region = canvas.getByRole("region", {
      name: "Done when, across this review",
    })
    await visible(within(region).getByText(/^Inferred from the change/))
    await expect(region).toHaveTextContent("run one Git probe · Not covered")
    await expect(region).toHaveTextContent("This batch: Not covered · Covered:")
    await expect(region).toHaveTextContent("caller retries · No evidence")
    await expect(region).toHaveTextContent("Not checked: no unit matched it")
    await expect(region).not.toHaveTextContent(/\bDone\b(?! when)|Not done/)
  },
}

/**
 * A settled batch folds its briefing, so the conditions' own rows sit inside
 * an open one: each chevron turns with its own row and no other.
 */
export const ClosedRowsInSettledBatch: Story = {
  args: { data: { ...reviewConditionsOverviewFixture, needYou: 0 } },
  play: async ({ canvas }) => {
    const turned = (label: HTMLElement) =>
      getComputedStyle(label.closest("summary")!.querySelector("svg")!).rotate
    const briefing = canvas.getByText("Briefing")
    await userEvent.click(briefing)
    // Every chevron turns over the same time, so once this one has, a row
    // that wrongly followed it has too.
    await waitFor(() => expect(turned(briefing)).toBe("90deg"))
    const others = canvas.getByText("Other batches")
    const [proof, nextProof] = canvas.getAllByText("Attached proof")
    for (const label of [others, proof!, nextProof!]) {
      await visible(label)
      await expect(label.closest("details")).not.toHaveAttribute("open")
      await expect(turned(label)).toBe("none")
    }

    await userEvent.click(proof!)
    await waitFor(() => expect(turned(proof!)).toBe("90deg"))
    await expect(turned(others)).toBe("none")
    await expect(turned(nextProof!)).toBe("none")
  },
}

/**
 * The generated batch: no model call, so code's digest under "What
 * changed" and its limitation, and nothing to check. Nothing waits on a
 * person, so the briefing is folded.
 */
export const GeneratedBatchCodeDigest: Story = {
  args: { data: generatedDigestOverviewFixture },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByText("Briefing"))
    const changed = canvas.getByRole("region", { name: "What changed" })
    await visible(changed)
    await expect(changed).toHaveTextContent("bun.lock at line 95")
    await expect(
      canvas.queryByRole("region", { name: "What to check" })
    ).toBeNull()
    await userEvent.click(canvas.getByText("Limitations"))
    await visible(canvas.getByText(CODE_DIGEST_LIMITATION))
  },
}

/**
 * A digest gap: the briefing's digest failed, so code's digest shows, with
 * its limitation and the gap's line under Limitations.
 */
export const DigestGap: Story = {
  args: { data: digestGapOverviewFixture },
  play: async ({ canvas }) => {
    const changed = canvas.getByRole("region", { name: "What changed" })
    await visible(changed)
    await expect(changed).toHaveTextContent('7 units in 5 files for "Share')
    await expect(
      canvas.queryByRole("region", { name: "What to check" })
    ).toBeNull()
    await userEvent.click(canvas.getByText("Limitations"))
    await visible(canvas.getByText(CODE_DIGEST_LIMITATION))
    await visible(canvas.getByText(DIGEST_GAP_NOTE))
  },
}

/**
 * How far each line of a link's underline runs past that line's last
 * visible character, in px: one entry per line the link spans.
 */
function underlineOverrun(link: HTMLElement) {
  const doc = link.ownerDocument
  const glyphs: Array<DOMRect> = []
  const walker = doc.createTreeWalker(link, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? ""
    for (let i = 0; i < text.length; i += 1) {
      if (/\s/.test(text[i]!)) continue
      const range = doc.createRange()
      range.setStart(node, i)
      range.setEnd(node, i + 1)
      const box = range.getBoundingClientRect()
      if (box.width > 0) glyphs.push(box)
    }
  }
  return Array.from(link.getClientRects()).map((line) => {
    const ends = glyphs
      .filter(
        (glyph) => glyph.top >= line.top - 1 && glyph.bottom <= line.bottom + 1
      )
      .map((glyph) => glyph.right)
    return line.right - Math.max(...ends)
  })
}

/**
 * Unit links in the digest that wrap: each line's underline ends at its
 * last word, as a phrase link's does in the briefing; the paragraph's kept
 * spaces never carry it past ("repeat_").
 */
export const DigestLinksWrap: Story = {
  args: { data: wrappingLinksOverviewFixture },
  decorators: [
    (Story) => (
      <div style={{ width: 360 }}>
        <Story />
      </div>
    ),
  ],
  play: async ({ canvas }) => {
    const changed = canvas.getByRole("region", { name: "What changed" })
    await visible(changed)
    for (const name of WRAPPING_DIGEST_LINKS) {
      const link = within(changed).getByRole("link", { name })
      const overrun = underlineOverrun(link)
      // It wraps, and no line of it is underlined past its last word.
      await expect(overrun.length).toBeGreaterThan(1)
      for (const px of overrun) await expect(px).toBeLessThan(1)
    }
  },
}
