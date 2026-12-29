import { Provider, atom, useAtom } from "jotai"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { expect, userEvent, within } from "storybook/test"

import {
  HOME_NOW,
  HOME_TIME_ZONE,
  realHome,
} from "@workspace/ui/fixtures/real-home.fixtures"
import {
  PARTLY_LISTED_VERIFICATION,
  REVIEW_CONDITIONS,
} from "@workspace/ui/fixtures/redesigned-overview.fixtures"
import {
  startAfterFailureFixture,
  startPreviewFixture,
} from "@workspace/ui/fixtures/review-start.fixtures"
import type { HomeData, HomeReview } from "@workspace/ui/neuve/home/home-data"
import { HomeScreen } from "@workspace/ui/neuve/home/home-screen"
import type { HomeScreenProps } from "@workspace/ui/neuve/home/home-screen"
import type { ReviewsFilter } from "@workspace/ui/neuve/types"
import { visible } from "@workspace/ui/neuve/story-kit/play"

/**
 * The home page (`/`) on the Neuve repository's own reviews, read through
 * the page's BFF load (fixtures/real-home.fixtures.ts). The state stories
 * change one real review where Records had no example: a run still going,
 * one that failed, one still publishing its batches, nothing waiting.
 */
const meta = {
  title: "Screens/Home",
  component: HomeScreen,
  args: {
    data: realHome,
    filter: "all",
    now: HOME_NOW,
    timeZone: HOME_TIME_ZONE,
  },
  parameters: {
    layout: "fullscreen",
    viewport: {
      options: {
        phone390: {
          name: "Phone 390",
          styles: { width: "390px", height: "844px" },
          type: "mobile",
        },
      },
    },
  },
} satisfies Meta<typeof HomeScreen>

export default meta
type Story = StoryObj<typeof meta>

const withFirst = (data: HomeData, change: Partial<HomeReview>): HomeData => ({
  ...data,
  lists: {
    ...data.lists,
    all: {
      ...data.lists.all,
      reviews: data.lists.all.reviews.map((review, index) =>
        index === 0 ? { ...review, ...change } : review
      ),
    },
  },
})

const allReviews = realHome.lists.all.reviews

/**
 * The first page: what waits on you, then each review under its day with
 * its batches, each batch with its digest, lanes and what waits on you.
 * Nothing is opened for the reader.
 */
export const FirstPage: Story = {
  play: async ({ canvas }) => {
    await visible(canvas.getByRole("heading", { level: 1, name: "Reviews" }))
    await visible(canvas.getByText("1–10 of 481 reviews"))
    const card = canvas.getByRole("article", {
      name: "Refusal and cleanup hardening",
    })
    const batch = within(card)
    await expect(
      batch.getByRole("link", { name: "Refusal and cleanup hardening" })
    ).toHaveAttribute("href", expect.stringContaining("/batch/"))
    await expect(batch.getByText("1 to decide")).toBeVisible()
    await expect(
      batch.getByRole("link", { name: "Open desk" })
    ).toHaveAttribute("href", expect.stringContaining("/review/"))
  },
}

export const FirstPageDark: Story = {
  ...FirstPage,
  globals: { theme: "dark" },
}

export const FirstPagePhone: Story = {
  ...FirstPage,
  globals: { viewport: { value: "phone390", isRotated: false } },
}

/** "Waiting on you": only the reviews with a unit that waits on you. */
export const WaitingOnYou: Story = {
  args: { filter: "waiting" },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole("radio", { name: /Waiting on you/ })
    ).toHaveAttribute("aria-checked", "true")
  },
}

/**
 * The branch's earlier review, under the newer one that holds its units:
 * it says a newer review replaced it, and its batches ask for nothing.
 */
export const OlderReview: Story = {
  play: async ({ canvas }) => {
    const older = canvas
      .getByText("Replaced by a newer review")
      .closest("section")
    await expect(older).not.toBeNull()
    await expect(
      within(older as HTMLElement).queryByText(/to decide/)
    ).toBeNull()
  },
}

/** The newest review is running and has published none of its batches yet. */
export const Running: Story = {
  args: {
    data: withFirst(realHome, {
      state: "running",
      title: "Preserve listed member whitespace",
      lanes: [],
      gate: [],
      batches: [],
    }),
  },
  play: async ({ canvas }) => {
    await visible(
      canvas.getByText("Its batches appear here as the review publishes them.")
    )
  },
}

/** A running review that has published one batch of three. */
export const RunningWithBatches: Story = {
  args: {
    data: withFirst(realHome, {
      state: "running",
      batches: allReviews[0]!.batches.slice(0, 1),
      pendingBatches: 2,
    }),
  },
  play: async ({ canvas }) => {
    await visible(canvas.getByText("1 of 3 batches"))
    await visible(canvas.getByText("Reviewing 2 more batches"))
  },
}

/**
 * A digest written while Records couldn't list the proof: the card says so
 * before the recorded words, and shows them whole.
 */
export const ProofUnlisted: Story = {
  args: {
    data: withFirst(realHome, {
      batches: allReviews[0]!.batches.slice(0, 1).map((batch) => ({
        ...batch,
        toCheck: "2 checkpoints across this batch's units: 2 without proof.",
        toCheckUnlisted: true,
      })),
    }),
  },
  play: async ({ canvas }) => {
    await visible(
      canvas.getByText(
        /Recorded proof couldn’t be listed when this was written: 2 checkpoints across this batch's units: 2 without proof\./
      )
    )
  },
}

export const ProofUnlistedPhone: Story = {
  ...ProofUnlisted,
  globals: { viewport: { value: "phone390", isRotated: false } },
}

/**
 * A digest written over proof Records listed only in part, at phone width:
 * the card says that before the recorded words, and shows them whole.
 */
export const ProofPartlyListedPhone: Story = {
  args: {
    data: withFirst(realHome, {
      batches: allReviews[0]!.batches.slice(0, 1).map((batch) => ({
        ...batch,
        toCheck: PARTLY_LISTED_VERIFICATION,
        toCheckUnlisted: "partly" as const,
      })),
    }),
  },
  globals: { viewport: { value: "phone390", isRotated: false } },
  play: async ({ canvas }) => {
    await visible(
      canvas.getByText(
        /Recorded proof was listed only in part when this was written: 2 checkpoints across this batch's units: 2 unknown because the proof listing was truncated\./
      )
    )
  },
}

/** The newest run failed before it published a batch. */
export const Failed: Story = {
  args: {
    data: withFirst(realHome, {
      state: "failed",
      lanes: [],
      gate: [],
      batches: [],
    }),
  },
  play: async ({ canvas }) => {
    await visible(canvas.getByText("This review published no batch."))
  },
}

/** A review that ended with no batch still says its conditions, and opens their proof. */
export const NoBatchConditions: Story = {
  args: {
    data: withFirst(realHome, {
      state: "completed",
      lanes: [],
      gate: [],
      batches: [],
      conditions: {
        ...REVIEW_CONDITIONS,
        pending: 0,
        unread: 0,
        rows: REVIEW_CONDITIONS.rows.filter((row) => row.batches.length === 0),
      },
    }),
  },
  play: async ({ canvas, canvasElement }) => {
    await visible(canvas.getByText("This review published no batch."))
    await visible(canvas.getByText(/Not checked: past this review’s limit/))
    await userEvent.click(canvas.getByText("Attached proof"))
    await userEvent.click(
      canvas.getByRole("button", { name: /the log holds one probe/ })
    )
    await visible(
      await within(canvasElement.ownerDocument.body).findByRole("dialog")
    )
  },
}

/** Every human unit is decided: the panel says so and offers no action. */
export const NothingWaits: Story = {
  args: {
    data: {
      ...realHome,
      counts: { ...realHome.counts, waiting: 0 },
      waiting: { units: 0, reviews: 0 },
      lists: {
        all: {
          ...realHome.lists.all,
          reviews: allReviews.map((review) => ({
            ...review,
            batches: review.batches.map((batch) => ({ ...batch, needYou: 0 })),
          })),
        },
        waiting: { reviews: [], page: 1, total: 0 },
      },
    },
  },
  play: async ({ canvas }) => {
    await visible(canvas.getByText("Nothing waits on you"))
  },
}

/** Nothing waits, yet All lists reviews: Clear, which clears both lists, is offered here too. */
export const NothingWaitsUnderWaiting: Story = {
  args: {
    data: {
      ...realHome,
      counts: { ...realHome.counts, waiting: 0 },
      waiting: { units: 0, reviews: 0 },
      lists: { ...realHome.lists, waiting: { reviews: [], page: 1, total: 0 } },
    },
    filter: "waiting",
    onClear: async () => {},
  },
  play: async ({ canvas }) => {
    await visible(canvas.getByText("Nothing waits on you."))
    await visible(canvas.getByRole("button", { name: "Clear" }))
  },
}

/** The branch moved past the newest review: Start a review offers the new work. */
export const NewWork: Story = {
  args: { start: startPreviewFixture, onStartReview: async () => {} },
}

/** The newest review failed: Start a review again, with what went wrong. */
export const StartAfterFailure: Story = {
  args: { start: startAfterFailureFixture, onStartReview: async () => {} },
}

/**
 * The page's address as the route keeps it: a press on the filter names the
 * other list, and the screen shows it from the lists it already holds.
 */
const addressAtom = atom<ReviewsFilter>("all")

function AddressedHome(props: HomeScreenProps) {
  const [filter, setFilter] = useAtom(addressAtom)
  return <HomeScreen {...props} filter={filter} onFilterChange={setFilter} />
}

/**
 * A press on the filter moves the control and shows the other list at once,
 * from the page's own lists: no load. The checks run straight after each
 * press, with nothing awaited between.
 */
export const SwitchFilter: Story = {
  render: (args) => (
    <Provider>
      <AddressedHome {...args} />
    </Provider>
  ),
  play: async ({ canvas }) => {
    const control = (name: RegExp) => canvas.getByRole("radio", { name })
    const heading = () => canvas.getByRole("heading", { level: 2 })
    const reviewTitles = () =>
      canvas
        .getAllByRole("heading", { level: 4 })
        .map((title) => title.textContent)
    const listOf = (filter: ReviewsFilter) =>
      realHome.lists[filter].reviews.map((review) => review.title)

    await expect(heading()).toHaveTextContent("All reviews")
    await expect(reviewTitles()).toEqual(listOf("all"))
    // The page itself fades in on mount; the presses come once it shows.
    await visible(canvas.getByText("1–10 of 481 reviews"))

    await userEvent.click(control(/Waiting on you/))
    await expect(control(/Waiting on you/)).toHaveAttribute(
      "aria-checked",
      "true"
    )
    await expect(control(/^All/)).toHaveAttribute("aria-checked", "false")
    await expect(heading()).toHaveTextContent("Waiting on you")
    await expect(reviewTitles()).toEqual(listOf("waiting"))
    await expect(canvas.getByText("1–10 of 172 reviews")).toBeVisible()

    await userEvent.click(control(/^All/))
    await expect(control(/^All/)).toHaveAttribute("aria-checked", "true")
    await expect(heading()).toHaveTextContent("All reviews")
    await expect(reviewTitles()).toEqual(listOf("all"))
    await expect(canvas.getByText("1–10 of 481 reviews")).toBeVisible()
  },
}

export const SwitchFilterDark: Story = {
  ...SwitchFilter,
  globals: { theme: "dark" },
}

export const SwitchFilterPhone: Story = {
  ...SwitchFilter,
  globals: { viewport: { value: "phone390", isRotated: false } },
}

export const SwitchFilterPhoneDark: Story = {
  ...SwitchFilter,
  globals: {
    theme: "dark",
    viewport: { value: "phone390", isRotated: false },
  },
}
