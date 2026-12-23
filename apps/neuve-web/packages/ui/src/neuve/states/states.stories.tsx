import type { Meta, StoryObj } from "@storybook/react-vite"
import * as React from "react"
import { Provider, atom, useAtomValue, useSetAtom } from "jotai"
import { expect, fn, screen, waitFor, within } from "storybook/test"

import {
  REVIEWS_NOW,
  REVIEWS_TIME_ZONE,
  realReviews,
} from "@workspace/ui/fixtures/real-reviews.fixtures"
import {
  batchOverviewFixture,
  deskBatchContextFixture,
  reviewBatchesFixture,
} from "@workspace/ui/fixtures/review-batch.fixtures"
import {
  runningHeldClaudeFixture,
  runningHeldFixture,
  RECORDED_ORDER,
  runningFindingFixture,
  runningNoWorkerFixture,
  runningPublishingFixture,
  runningQueuedFixture,
  runningWorkingFixture,
  startAfterFailureFixture,
  startOnMainFixture,
  startPreviewFixture,
  startRefusedFixture,
} from "@workspace/ui/fixtures/review-start.fixtures"
import { HomePage } from "@workspace/ui/neuve/home/home-screen"
import {
  NoBatchEmpty,
  NoDecisionEmpty,
  NotFoundEmpty,
  UnknownCommitEmpty,
  UnknownUnitEmpty,
} from "@workspace/ui/neuve/states/empty-states"
import { ErrorPage } from "@workspace/ui/neuve/states/error-page"
import {
  BatchOverviewPage,
  ReviewDeskPage,
  ReviewsPage,
} from "@workspace/ui/neuve/states/pages"
import type { ReviewStage } from "@workspace/ui/neuve/states/review-start"
import { RunningReviewEmpty } from "@workspace/ui/neuve/states/running-review"
import {
  BatchOverviewSkeleton,
  LineageSkeleton,
  ReviewDeskSkeleton,
  ReviewsSkeleton,
} from "@workspace/ui/neuve/states/skeletons"
import {
  AppHeader,
  LiveStatusProvider,
  NewerReviewProvider,
} from "@workspace/ui/neuve/shared/app-header"
import {
  DESK_UNITS,
  DeskAt,
  deskAt,
  deskMeta,
} from "@workspace/ui/neuve/story-kit/desk"

/** Widths the loading header is checked at against the loaded one. */
const HEADER_VIEWPORTS = {
  phone375: {
    name: "Phone 375",
    styles: { width: "375px", height: "812px" },
    type: "mobile",
  },
  w600: {
    name: "600×900",
    styles: { width: "600px", height: "900px" },
    type: "tablet",
  },
  w768: {
    name: "Tablet 768",
    styles: { width: "768px", height: "1024px" },
    type: "tablet",
  },
  w860: {
    name: "860×1000",
    styles: { width: "860px", height: "1000px" },
    type: "tablet",
  },
  w1024: {
    name: "1024×768",
    styles: { width: "1024px", height: "768px" },
    type: "desktop",
  },
  w1280: {
    name: "1280×800",
    styles: { width: "1280px", height: "800px" },
    type: "desktop",
  },
} as const

/**
 * Loading and empty states of the route pages. Skeletons reserve the real
 * layout (no shift on swap); they breathe only when motion is allowed.
 * Theme with the toolbar or `&globals=theme:dark`.
 */
const meta = {
  title: "Screens/States",
  component: BatchOverviewSkeleton,
  parameters: { viewport: { options: HEADER_VIEWPORTS } },
} satisfies Meta<typeof BatchOverviewSkeleton>

export default meta
type Story = StoryObj<typeof meta>

/** Batch overview loading: busy region, header, hero, lanes, table. */
export const BatchOverviewLoading: Story = {
  play: async ({ canvas }) => {
    const region = canvas.getByRole("region", {
      name: "Loading the review batch",
    })
    await expect(region).toHaveAttribute("aria-busy", "true")
  },
}

/** Review desk loading: header, rail rows, briefing, gutter-shaped diff rows. */
export const ReviewDeskLoading: Story = {
  render: () => <ReviewDeskSkeleton />,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole("region", { name: "Loading the review unit" })
    ).toHaveAttribute("aria-busy", "true")
  },
}

/** Commit lineage loading. */
export const LineageLoading: Story = {
  render: () => <LineageSkeleton />,
}

const loadedAtom = atom(false)

/** A page's skeleton until "Finish loading", then its content. */
function SkeletonThen({
  skeleton,
  content,
}: {
  skeleton: React.ReactNode
  content: React.ReactNode
}) {
  const loaded = useAtomValue(loadedAtom)
  const setLoaded = useSetAtom(loadedAtom)
  return (
    <>
      <button
        type="button"
        onClick={() => setLoaded(true)}
        className="fixed right-4 bottom-4 z-50 rounded-lg bg-ink px-3 py-2 text-xs text-paper"
      >
        Finish loading
      </button>
      {loaded ? content : skeleton}
    </>
  )
}

function SkeletonThenContent() {
  return (
    <SkeletonThen
      skeleton={<BatchOverviewSkeleton />}
      content={
        <BatchOverviewPage
          load={{ status: "ready", data: batchOverviewFixture }}
        />
      }
    />
  )
}

/**
 * Skeleton → content: the play finishes loading; the content replaces the
 * skeleton with a quick fade (none under reduced motion) and the header
 * keeps its height, so nothing below it shifts.
 */
export const SkeletonToContent: Story = {
  // A story-scoped store, so every run starts loading.
  render: () => (
    <Provider>
      <SkeletonThenContent />
    </Provider>
  ),
  play: async ({ canvas, canvasElement, userEvent }) => {
    const header = () => canvasElement.querySelector("header")!
    const before = header().getBoundingClientRect().height
    await userEvent.click(
      canvas.getByRole("button", { name: "Finish loading" })
    )
    await waitFor(() =>
      expect(canvas.getByRole("heading", { level: 1 })).toHaveTextContent(
        "Revoked share links stop working immediately"
      )
    )
    await expect(header().getBoundingClientRect().height).toBe(before)
    await expect(canvasElement.querySelector(".content-fade")).toBeTruthy()
  },
}

/**
 * Finishes loading and fails if the header's height changed: the loading
 * header reserves the loaded one's rows at this width, so the page below it
 * never jumps as it loads.
 */
async function expectHeaderHolds(
  canvasElement: HTMLElement,
  user: { click: (element: Element) => Promise<unknown> },
  width: number
) {
  const doc = canvasElement.ownerDocument
  await expect(doc.documentElement.clientWidth, `A ${width}px frame`).toBe(
    width
  )
  const header = () => canvasElement.querySelector("header")!
  await expect(
    canvasElement.querySelector("[role=region][aria-busy=true]"),
    "The page is loading"
  ).not.toBeNull()
  const loading = header().getBoundingClientRect().height
  await user.click(
    within(canvasElement).getByRole("button", { name: "Finish loading" })
  )
  await waitFor(() =>
    expect(
      canvasElement.querySelector("[role=region][aria-busy=true]")
    ).toBeNull()
  )
  await expect(
    header().getBoundingClientRect().height,
    "The header keeps its height as the page loads"
  ).toBe(loading)
}

const atWidth = (value: keyof typeof HEADER_VIEWPORTS) => ({
  globals: { viewport: { value, isRotated: false } },
})

/** The Reviews page: its breadcrumb is short, so it wraps only on a phone. */
function ReviewsLoads() {
  return (
    <Provider>
      <SkeletonThen
        skeleton={<ReviewsSkeleton />}
        content={
          <ReviewsPage
            load={{ status: "ready", data: realReviews }}
            now={REVIEWS_NOW}
            timeZone={REVIEWS_TIME_ZONE}
          />
        }
      />
    </Provider>
  )
}

/** The desk: its header wraps from 600px until about 1000px. */
function DeskLoads() {
  return (
    <Provider>
      <SkeletonThen
        skeleton={<ReviewDeskSkeleton />}
        content={<DeskAt {...deskAt("revoke-live")} />}
      />
    </Provider>
  )
}

export const ReviewsHeaderHolds375: Story = {
  ...atWidth("phone375"),
  render: () => <ReviewsLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 375),
}

export const ReviewsHeaderHolds600: Story = {
  ...atWidth("w600"),
  render: () => <ReviewsLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 600),
}

export const ReviewsHeaderHolds768: Story = {
  ...atWidth("w768"),
  render: () => <ReviewsLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 768),
}

export const ReviewsHeaderHolds1024: Story = {
  ...atWidth("w1024"),
  render: () => <ReviewsLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 1024),
}

/** The desk's stories carry the in-memory delivery setting it reads. */
const DESK_DECORATORS = deskMeta().decorators

export const DeskHeaderHolds375: Story = {
  ...atWidth("phone375"),
  decorators: DESK_DECORATORS,
  render: () => <DeskLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 375),
}

export const DeskHeaderHolds600: Story = {
  ...atWidth("w600"),
  decorators: DESK_DECORATORS,
  render: () => <DeskLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 600),
}

export const DeskHeaderHolds768: Story = {
  ...atWidth("w768"),
  decorators: DESK_DECORATORS,
  render: () => <DeskLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 768),
}

/** The widest the desk's header still wraps (two rows, 103px). */
export const DeskHeaderHolds860: Story = {
  ...atWidth("w860"),
  decorators: DESK_DECORATORS,
  render: () => <DeskLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 860),
}

export const DeskHeaderHolds1024: Story = {
  ...atWidth("w1024"),
  decorators: DESK_DECORATORS,
  render: () => <DeskLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 1024),
}

/** Far longer than the 20 characters the loading header reserves. */
const LONG_BRANCH = "feature/revoked-share-links-stop-working-immediately"

/** The desk on a branch with a long name. */
function LongBranchDeskLoads() {
  return (
    <Provider>
      <SkeletonThen
        skeleton={<ReviewDeskSkeleton />}
        content={
          <DeskAt
            {...deskAt({ ...DESK_UNITS["revoke-live"], branch: LONG_BRANCH })}
          />
        }
      />
    </Provider>
  )
}

/** The header's branch name: shortened when its text is wider than its box. */
const branchName = (canvasElement: HTMLElement) =>
  within(canvasElement.querySelector("header")!).getByText(LONG_BRANCH)

/**
 * Fails if the branch is shortened while its row has room: between the last
 * item on the branch's line and the next item of the header there is no more
 * than the header's two gaps around its empty spacer.
 */
async function expectShortenedOnlyWithoutRoom(
  branch: HTMLElement,
  width: number
) {
  if (branch.scrollWidth <= branch.clientWidth) return
  const header = branch.closest("header")!
  const crumb = branch.closest("div")!
  const line = (box: DOMRect) =>
    box.width > 0 && Math.abs(box.top - branch.getBoundingClientRect().top) < 8
  const end = Math.max(
    ...[...crumb.querySelectorAll(":scope > *, .contents > *")]
      .map((item) => item.getBoundingClientRect())
      .filter(line)
      .map((box) => box.right)
  )
  const next = [...header.children]
    .slice([...header.children].indexOf(crumb) + 1)
    .filter((item) => item.childNodes.length > 0)
    .map((item) => item.getBoundingClientRect())
    .find((box) => box.width > 0)
  if (next === undefined || next.top > branch.getBoundingClientRect().bottom)
    return
  const gap = parseFloat(getComputedStyle(header).columnGap)
  await expect(
    Math.round(next.left - end),
    `At ${width}px the long branch shortens only with no room left`
  ).toBeLessThanOrEqual(2 * gap)
}

export const LongBranchHeaderHolds600: Story = {
  ...atWidth("w600"),
  decorators: DESK_DECORATORS,
  render: () => <LongBranchDeskLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 600),
}

export const LongBranchHeaderHolds768: Story = {
  ...atWidth("w768"),
  decorators: DESK_DECORATORS,
  render: () => <LongBranchDeskLoads />,
  play: ({ canvasElement, userEvent }) =>
    expectHeaderHolds(canvasElement, userEvent, 768),
}

/**
 * The width where the reserved branch fits on one row and the long one does
 * not: the long one shortens to the room left, and names itself in full on
 * hover.
 */
export const LongBranchHeaderHolds860: Story = {
  ...atWidth("w860"),
  decorators: DESK_DECORATORS,
  render: () => <LongBranchDeskLoads />,
  play: async ({ canvasElement, userEvent }) => {
    await expectHeaderHolds(canvasElement, userEvent, 860)
    const branch = branchName(canvasElement)
    await expect(branch.scrollWidth, "The branch is shortened").toBeGreaterThan(
      branch.clientWidth
    )
    await expect(branch).toHaveAttribute("title", LONG_BRANCH)
    await expectShortenedOnlyWithoutRoom(branch, 860)
  },
}

/** Where the row has room for it, the long branch shows in full. */
export const LongBranchHeaderWhole: Story = {
  ...atWidth("w1280"),
  decorators: DESK_DECORATORS,
  render: () => <LongBranchDeskLoads />,
  play: async ({ canvasElement, userEvent }) => {
    await expectHeaderHolds(canvasElement, userEvent, 1280)
    const branch = branchName(canvasElement)
    await expect(branch.scrollWidth, "The branch is whole").toBe(
      branch.clientWidth
    )
  },
}

/** Row widths the long and short headers are compared at, from 600px up. */
const ROW_WIDTHS = [600, 640, 700, 768, 860, 1024, 1280]

/**
 * The header with everything its breadcrumb can hold: the commit, the batch
 * menu, the "Newer review" link and the live status, in a row of `width`.
 */
function FullCrumbHeader({ branch, width }: { branch: string; width: number }) {
  return (
    <div data-row={width} data-branch={branch} style={{ width }}>
      <AppHeader
        repo="acme/share"
        branch={branch}
        commit="b71e5aa · cycle 3"
        batches={reviewBatchesFixture}
      />
    </div>
  )
}

/**
 * A long branch never adds a row a 20-character one would not: from 600px
 * up, with every item the breadcrumb can hold, the long branch's header is
 * as tall as the short one's, the long name shortens only when its row has
 * no room left, and the other items keep their full size.
 */
export const LongBranchKeepsTheRows: Story = {
  render: () => (
    <Provider>
      <LiveStatusProvider status={{ kind: "live" }}>
        <NewerReviewProvider newer={{ batchId: "batch-share-dialog" }}>
          {ROW_WIDTHS.map((width) => (
            <React.Fragment key={width}>
              <FullCrumbHeader branch="shr-212-revoke-links" width={width} />
              <FullCrumbHeader branch={LONG_BRANCH} width={width} />
            </React.Fragment>
          ))}
        </NewerReviewProvider>
      </LiveStatusProvider>
    </Provider>
  ),
  play: async ({ canvasElement }) => {
    for (const width of ROW_WIDTHS) {
      const [short, long] = [
        ...canvasElement.querySelectorAll(
          `[data-row="${width}"] header:not(.hidden)`
        ),
      ].filter((header) => header.getBoundingClientRect().height > 0)
      await expect(
        long!.getBoundingClientRect().height,
        `At ${width}px the long branch's header is as tall as the short one's`
      ).toBe(short!.getBoundingClientRect().height)
      const branch = within(long as HTMLElement).getByText(LONG_BRANCH)
      await expect(branch).toHaveAttribute("title", LONG_BRANCH)
      const whole = [
        within(long as HTMLElement).getByText("b71e5aa · cycle 3"),
        within(long as HTMLElement).getByRole("button", {
          name: /batch 1 of 3/,
        }),
        within(long as HTMLElement).getByRole("link", {
          name: "Newer review",
        }),
        within(long as HTMLElement).getByRole("status"),
      ]
      for (const item of whole)
        for (const part of [item, ...item.querySelectorAll(".truncate")])
          await expect(
            part.scrollWidth,
            `At ${width}px "${item.textContent}" keeps its full size`
          ).toBeLessThanOrEqual(part.clientWidth)
      await expectShortenedOnlyWithoutRoom(branch, width)
    }
  },
}

/** Opens Find from the header and reads the pages it lists. */
async function findLists(user: {
  click: (element: Element) => Promise<unknown>
}) {
  await user.click(screen.getByRole("button", { name: /^Find/ }))
  const rows = await screen.findAllByRole("option")
  return rows.map((row) => row.innerText)
}

/** No review batch yet, on the desk and lineage (no action). */
export const NoReviewBatch: Story = {
  render: () => <NoBatchEmpty />,
  play: async ({ canvas, userEvent }) => {
    await waitFor(() =>
      expect(
        canvas.getByRole("heading", { level: 1, name: "No review batch yet" })
      ).toBeVisible()
    )
    await expect(
      canvas.queryAllByRole("link", { name: /Batch overview/ })
    ).toHaveLength(0)
    await expect(await findLists(userEvent)).toEqual(["Reviews", "Settings"])
  },
}

/** The Reviews page itself with no review yet, idle and while its first one runs: Find leaves out the page it is on. */
export const ReviewsPageEmpty: Story = {
  render: () => <HomePage load={{ status: "empty" }} filter="waiting" />,
  play: async ({ userEvent }) => {
    await expect(await findLists(userEvent)).toEqual(["Settings"])
  },
}

export const ReviewsPageRunning: Story = {
  render: () => (
    <HomePage
      load={{ status: "empty" }}
      filter="waiting"
      start={runningQueuedFixture}
    />
  ),
  play: ReviewsPageEmpty.play,
}

/** (a) No units need your decision → "Open other review lanes". */
export const DeskNoDecision: Story = {
  render: () => <NoDecisionEmpty batch={deskBatchContextFixture} />,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole("link", { name: /Open other review lanes/ })
    ).toHaveAttribute("href", "/batch/batch-share-dialog#lanes")
  },
}

/** (b) The unit isn't in this revision → batch overview. */
export const DeskUnknownUnit: Story = {
  render: () => (
    <UnknownUnitEmpty
      unitId="revoke-returns-204"
      batch={deskBatchContextFixture}
    />
  ),
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole("link", { name: /Batch overview/ })
    ).toHaveAttribute("href", "/batch/batch-share-dialog")
  },
}

/** (c) No batch yet, as the desk route renders it. */
export const DeskNoBatch: Story = {
  render: () => (
    <ReviewDeskPage load={{ status: "empty", reason: "no-batch" }} />
  ),
}

const MOCK_START_MS = 800
const startedMock = fn()
const failingStart = fn(() =>
  Promise.reject(
    new Error("The harness didn’t answer. Nothing was registered.")
  )
)

/** Idle: the one primary action, a button (it acts; it doesn't navigate). */
export const OverviewEmptyIdle: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      onStartReview={fn()}
    />
  ),
  play: async ({ canvas }) => {
    const button = canvas.getByRole("button", { name: /Start a review/ })
    await expect(button.tagName).toBe("BUTTON")
    await waitFor(() =>
      expect(
        canvas.getByText(
          "Pick a branch and Neuve gathers what needs your decision."
        )
      ).toBeVisible()
    )
  },
}

/** Starting: disabled, spinner, "Starting…", aria-busy. */
export const OverviewEmptyStarting: Story = {
  render: () => (
    <NoBatchEmpty
      onStartReview={fn()}
      startReviewState={{ status: "starting" }}
    />
  ),
  play: async ({ canvas }) => {
    const button = canvas.getByRole("button", { name: /Starting…/ })
    await expect(button).toBeDisabled()
    await expect(button).toHaveAttribute("aria-busy", "true")
  },
}

/** Failed: the reason inline, and "Try again" (the play retries and fails). */
export const OverviewEmptyFailed: Story = {
  render: () => (
    <NoBatchEmpty
      onStartReview={failingStart}
      startReviewState={{
        status: "failed",
        message: "The harness didn’t answer. Nothing was registered.",
      }}
    />
  ),
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Nothing was registered."
    )
    await userEvent.click(canvas.getByRole("button", { name: /Try again/ }))
    await waitFor(() => expect(failingStart).toHaveBeenCalled())
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: /Try again/ })).toBeEnabled()
    )
  },
}

/**
 * A handler that takes ~800ms: the play presses the button, sees "Starting…",
 * and waits for the handler to finish.
 */
export const OverviewEmptyMockFlow: Story = {
  render: () => (
    <NoBatchEmpty
      onStartReview={async () => {
        await new Promise((resolve) => setTimeout(resolve, MOCK_START_MS))
        startedMock()
      }}
    />
  ),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(
      canvas.getByRole("button", { name: /Start a review/ })
    )
    await expect(
      canvas.getByRole("button", { name: /Starting…/ })
    ).toHaveAttribute("aria-busy", "true")
    await waitFor(() => expect(startedMock).toHaveBeenCalledOnce(), {
      timeout: 3000,
    })
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: /Start a review/ })
      ).toBeEnabled()
    )
  },
}

const startLive = fn()

/** Before the press: the checked-out branch against its base. */
export const OverviewStartPreview: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={startPreviewFixture}
      onStartReview={startLive}
    />
  ),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText("stall-retry")).toBeVisible())
    await expect(canvas.getByText("main")).toBeVisible()
    await expect(canvas.getByText("openai/gpt-6.1-sol")).toBeVisible()
    await expect(
      canvas.getByRole("button", { name: /Start a review/ })
    ).toBeEnabled()
  },
}

/** On main itself: the work not yet on its remote-tracking copy. */
export const OverviewStartOnMain: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={startOnMainFixture}
      onStartReview={fn()}
    />
  ),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText("origin/main")).toBeVisible())
    await expect(canvas.getByText(/2 commits ahead of/)).toBeVisible()
  },
}

/** A branch with nothing ahead: refused in the button's failed state. */
export const OverviewStartRefused: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={startRefusedFixture}
      onStartReview={fn()}
    />
  ),
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "empty-branch has nothing ahead of main."
    )
    await expect(
      canvas.getByRole("button", { name: /Try again/ })
    ).toBeEnabled()
  },
}

/** The newest review failed: the reason, and the branch to try again. */
export const OverviewStartAfterFailure: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={startAfterFailureFixture}
      onStartReview={fn()}
    />
  ),
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "The last review failed"
    )
    await waitFor(() =>
      expect(canvas.getByText(/3 commits ahead of/)).toBeVisible()
    )
  },
}

/** Queued with no worker running: how to start one. */
export const RunningNoWorker: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={runningNoWorkerFixture}
    />
  ),
  play: async ({ canvas }) => {
    await waitFor(() =>
      expect(
        canvas.getByRole("heading", {
          level: 1,
          name: "Reviewing stall-retry",
        })
      ).toBeVisible()
    )
    await expect(canvas.getByText("neuve worker start")).toBeVisible()
    await expect(canvas.getByText("openai/gpt-6.1-sol")).toBeVisible()
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Queued, no worker is running"
    )
    await expect(
      canvas.queryByRole("button", { name: /Start a review|Try again/ })
    ).toBeNull()
  },
}

/** The running worker lacks the sign-in and holds the job: the CLI's words. */
export const RunningHeld: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={runningHeldFixture}
    />
  ),
  play: async ({ canvas }) => {
    await waitFor(() =>
      expect(
        canvas.getByText(
          /so it holds this job; a worker that has it picks it up/
        )
      ).toBeVisible()
    )
  },
}

/** On the Claude route the worker says what the account lacks and what to run. */
export const RunningHeldClaude: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={runningHeldClaudeFixture}
    />
  ),
  play: async ({ canvas }) => {
    await waitFor(() =>
      expect(
        canvas.getByText(/The running worker holds this job for/)
      ).toBeVisible()
    )
    await expect(canvas.getByText("neuve auth login claude")).toBeVisible()
    await expect(canvas.queryByText(/lacks/)).toBeNull()
  },
}

/** Queued for a running worker. */
export const RunningQueued: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={runningQueuedFixture}
    />
  ),
}

/** Link's fill is in and no finder yet: Map is done, only Find works. */
export const RunningFinding: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={runningFindingFixture}
    />
  ),
  play: async ({ canvas }) => {
    const stages = canvas.getByRole("list", { name: "Review stages" })
    await expect(stages).toHaveTextContent("Map, done")
    await expect(stages).not.toHaveTextContent("Link, working")
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Find is working"
    )
  },
}

/** Working, as for most of a run: three stages done, Find, Verify and Link working together. */
export const RunningWorking: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={runningWorkingFixture}
    />
  ),
  play: async ({ canvas }) => {
    const stages = canvas.getByRole("list", { name: "Review stages" })
    const current = stages.querySelector('[aria-current="step"]')
    await expect(current).toHaveTextContent("Find")
    await expect(stages).toHaveTextContent("Link, working")
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Find, Verify and Link are working"
    )
  },
}

/**
 * Publishing has ended: everything before Publish is done and it works in
 * the list until the batch opens; a screen reader hears "Opening the batch".
 */
export const RunningPublishing: Story = {
  render: () => (
    <BatchOverviewPage
      load={{ status: "empty", reason: "no-batch" }}
      start={runningPublishingFixture}
    />
  ),
  play: async ({ canvas }) => {
    const stages = canvas.getByRole("list", { name: "Review stages" })
    await expect(stages).toHaveTextContent("Link, done")
    await expect(stages).toHaveTextContent("Publish, working")
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Opening the batch"
    )
  },
}

const recordedAtom = atom<Array<ReviewStage>>([])

function StagesTickingIn() {
  const recorded = useAtomValue(recordedAtom)
  const setRecorded = useSetAtom(recordedAtom)
  const next = RECORDED_ORDER[recorded.length]
  return (
    <>
      <button
        type="button"
        disabled={next === undefined}
        onClick={() => next && setRecorded([...recorded, next])}
        className="fixed right-4 bottom-4 z-50 rounded-lg bg-ink px-3 py-2 text-xs text-paper disabled:opacity-50"
      >
        Next stage records a part
      </button>
      <RunningReviewEmpty
        run={{
          subject: "stall-retry",
          route: "openai/gpt-6.1-sol",
          phase: { kind: "working" },
          recorded,
        }}
      />
    </>
  )
}

/**
 * Stages ticking in: each press records the next stage's first part, in
 * the order real runs record them (Link's fill before any Find). Up to Map
 * the stage before it is then done: its dots leave and the check pops in (a
 * fade under reduced motion). Link's fill sets only Find working; the first
 * Find sets Verify and Link working beside it; Publish finishes all three.
 */
export const RunningStagesTickIn: Story = {
  render: () => (
    <Provider>
      <StagesTickingIn />
    </Provider>
  ),
  play: async ({ canvas, userEvent }) => {
    const step = () =>
      canvas
        .getByRole("list", { name: "Review stages" })
        .querySelector('[aria-current="step"]')
    await expect(step()).toHaveTextContent("Precompute")
    await userEvent.click(
      canvas.getByRole("button", { name: "Next stage records a part" })
    )
    await expect(step()).toHaveTextContent("Precompute")
    await userEvent.click(
      canvas.getByRole("button", { name: "Next stage records a part" })
    )
    await waitFor(() => expect(step()).toHaveTextContent("Frame"))
    await expect(
      canvas.getByRole("list", { name: "Review stages" }).querySelector("li")
    ).toHaveTextContent("Precompute, done")
  },
}

/** Unknown address. */
export const NotFound: Story = {
  render: () => <NotFoundEmpty />,
}

const retry = fn()

/** A route that failed: the message (announced once) and Retry. */
export const LoadError: Story = {
  render: () => (
    <ErrorPage message="The review service didn’t answer." onRetry={retry} />
  ),
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "The review service didn’t answer."
    )
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await expect(retry).toHaveBeenCalledOnce()
  },
}

/**
 * A route error with technical detail: one plain sentence, Retry,
 * and the detail folded into a mono "Details" disclosure with Copy.
 */
export const LoadErrorWithDetails: Story = {
  render: () => (
    <ErrorPage
      detail={
        'SchemaError: Expected a string matching the pattern ^(?:[a-f0-9]{40}|[a-f0-9]{64})$, got "4fc76f5"\n  at ["commit"]'
      }
      onRetry={retry}
    />
  ),
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Something went wrong while loading it."
    )
    const summary = canvas.getByText("Details")
    const details = summary.closest("details")!
    await expect(details.open).toBe(false)
    await userEvent.click(summary)
    await expect(details.open).toBe(true)
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: "Copy" })).toBeVisible()
    )
  },
}

/** `/changes/<short sha>` that the review doesn't know: a plain not-found. */
export const UnknownCommit: Story = {
  render: () => <UnknownCommitEmpty commit="4fc76f5" />,
}

/** A short id several revisions start with: asks for more characters. */
export const AmbiguousCommit: Story = {
  render: () => <UnknownCommitEmpty commit="4fc7" candidates={2} />,
}

/** A very long echoed id is shortened, never an unbroken line. */
export const UnknownCommitLongInput: Story = {
  render: () => <UnknownCommitEmpty commit={"a".repeat(300)} />,
  play: async ({ canvasElement }) => {
    const code = canvasElement.querySelector("code")!
    await expect(code.textContent.length).toBeLessThanOrEqual(25)
    await expect(code.scrollWidth).toBeLessThanOrEqual(code.clientWidth + 1)
  },
}
