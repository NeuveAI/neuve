/* ─────────────────────────────────────────────────────────
 * ANIMATION STORYBOARD — Home page (`/`)
 *
 *    0ms   a page of the list opens (a page number, Previous or Next): its
 *          reviews and their batches fade in where they stand (contentFade
 *          160ms), the page back at the list's top under its bar
 *    0ms   the filter pressed: the other list shows at once, with no fade,
 *          and the window stays where it is
 *    0ms   a batch card hovered: see the batch card's storyboard
 *    0ms   a review's "Show all" opened: see the disclosure's storyboard
 *  rest    a running review's mark turns (pendingSpin), static under
 *          reduced motion
 *
 * Nothing moves on first paint. Reduced motion: the fade only (reduced
 * 150ms, from globals.css).
 * ───────────────────────────────────────────────────────── */

import type * as React from "react"
import { Provider, atom, useAtom } from "jotai"
import { MotionConfig } from "motion/react"
import { LoaderCircleIcon } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { cn } from "@workspace/ui/lib/utils"
import { Conditions } from "@workspace/ui/neuve/batch-overview/batch-hero"
import { conditionMarkers } from "@workspace/ui/neuve/batch-overview/condition-markers"
import { NewWorkNotice } from "@workspace/ui/neuve/batch-overview/new-work-notice"
import { BatchCard } from "@workspace/ui/neuve/home/batch-card"
import type {
  HomeData,
  HomeLoad,
  HomeReview,
} from "@workspace/ui/neuve/home/home-data"
import { SourceSheet } from "@workspace/ui/neuve/review-desk/source-sheet"
import {
  LaneCountsInline,
  RunState,
} from "@workspace/ui/neuve/reviews/review-row"
import {
  FailedStartNotice,
  ReviewsPagination,
  WaitingPanel,
  dayGroups,
} from "@workspace/ui/neuve/reviews/reviews-screen"
import { AppHeader } from "@workspace/ui/neuve/shared/app-header"
import { Disclosure } from "@workspace/ui/neuve/shared/disclosure"
import { Segmented } from "@workspace/ui/neuve/shared/segmented"
import { regionTransition } from "@workspace/ui/neuve/shared/view-transitions"
import { NoBatchEmpty } from "@workspace/ui/neuve/states/empty-states"
import type { ReviewStart } from "@workspace/ui/neuve/states/review-start"
import type { StartReviewHandler } from "@workspace/ui/neuve/states/start-review"
import type { ReviewsFilter } from "@workspace/ui/neuve/types"

const STROKE = 1.75

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`

const Dot = () => (
  <span aria-hidden="true" className="text-faint">
    ·
  </span>
)

/** "3 batches", or "2 of 5 batches" while the review still publishes them. */
const batchCount = (review: HomeReview) => {
  const pending = review.pendingBatches ?? 0
  const shown = review.batches.length
  return pending > 0
    ? `${shown} of ${shown + pending} batches`
    : plural(shown, "batch", "batches")
}

/**
 * The batches a review hasn't published: "Reviewing 2 more batches" while
 * it runs, "2 batches not reviewed" once it stopped without them.
 */
function PendingBatches({ review }: { review: HomeReview }) {
  const pending = review.pendingBatches ?? 0
  if (pending === 0) return null
  const running = review.state === "running"
  return (
    <div className="flex min-h-[120px] items-center justify-center gap-2 rounded-[14px] border border-dashed border-line-strong p-5 text-[13.5px] text-ink-muted">
      {running && (
        <LoaderCircleIcon
          aria-hidden="true"
          strokeWidth={STROKE}
          className="size-3.5 motion-safe:animate-pending-spin"
        />
      )}
      {running
        ? `Reviewing ${plural(pending, "more batch", "more batches")}`
        : `${plural(pending, "batch", "batches")} not reviewed`}
    </div>
  )
}

/** A review with no batch yet: running, or stopped before it published one; its title heads it. */
function NoBatchYet({ review }: { review: HomeReview }) {
  return (
    <p className="m-0 rounded-[14px] border border-dashed border-line-strong px-5 py-4 text-[13px] text-ink-muted">
      {review.state === "running"
        ? "Its batches appear here as the review publishes them."
        : "This review published no batch."}
    </p>
  )
}

/** The batches a review shows before "Show all": its first row. */
const FIRST_ROW = 2

/** A list of batch cards, two to a row. */
function BatchGrid({ children }: { children: React.ReactNode }) {
  return (
    <ul className="m-0 grid list-none grid-cols-2 gap-3 p-0 max-[900px]:grid-cols-1">
      {children}
    </ul>
  )
}

/**
 * One review under its title, then when it ran, its range, where its run
 * stands, how many batches it has and its units by lane across all of them.
 * One row of its batches shows, those that wait on the reader first;
 * "Show all" opens the rest. At a cycle's own address, every batch shows. An older review says a newer one
 * replaced it, and its batches ask for nothing.
 */
function ReviewGroup({
  review,
  time,
  whole,
}: {
  review: HomeReview
  time: string
  /** A cycle's own address shows every batch. */
  whole: boolean
}) {
  const older = review.newer === true
  const card = (batch: HomeReview["batches"][number]) => (
    <li key={batch.id} className="flex min-w-0">
      <BatchCard batch={batch} older={older} />
    </li>
  )
  // Batches that wait on the reader take the first row, each side in packet order.
  const ordered = [
    ...review.batches.filter((batch) => batch.needYou > 0),
    ...review.batches.filter((batch) => batch.needYou === 0),
  ]
  const shown = whole ? review.batches : ordered.slice(0, FIRST_ROW)
  const rest = whole ? [] : ordered.slice(FIRST_ROW)
  return (
    <section aria-label={review.title} className="flex flex-col gap-3">
      {/* Pinned under the list bar while its cards scroll, above their links (z-10); the next review pushes it off. Like the bar, its paper reaches 2px past each side over the cards' rings. */}
      <div className="sticky top-(--nv-list-bar-h,60px) z-15 flex flex-col gap-1 bg-paper shadow-[-2px_0_var(--nv-bg),2px_0_var(--nv-bg)]">
        <h4 className="m-0 text-[17px] leading-6 font-semibold tracking-[-0.01em] text-pretty">
          {review.title}
        </h4>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-ink-muted">
          <span className="font-mono tabular-nums">{time}</span>
          <Dot />
          <span translate="no" className="font-mono">
            {review.range}
          </span>
          <Dot />
          <RunState state={review.state} />
          {review.batches.length > 0 && (
            <>
              <Dot />
              <span>{batchCount(review)}</span>
            </>
          )}
          {review.lanes.length > 0 && (
            <>
              <Dot />
              <LaneCountsInline lanes={review.lanes} />
            </>
          )}
          {older && (
            <>
              <Dot />
              <span className="text-ink-2">Replaced by a newer review</span>
            </>
          )}
        </div>
      </div>
      {review.batches.length === 0 && (review.pendingBatches ?? 0) === 0 ? (
        <NoBatchYet review={review} />
      ) : (
        <>
          <BatchGrid>
            {shown.map(card)}
            {(review.pendingBatches ?? 0) > 0 && (
              <li className="min-w-0">
                <PendingBatches review={review} />
              </li>
            )}
          </BatchGrid>
          {rest.length > 0 && (
            <Disclosure
              label={`Show all ${review.batches.length} batches`}
              className="-mt-1"
              summaryClassName="-ml-2.5 w-fit"
              contentClassName="p-0 pt-2"
            >
              <BatchGrid>{rest.map(card)}</BatchGrid>
            </Disclosure>
          )}
        </>
      )}
      {review.conditions && (
        <div className="flex max-w-[760px] flex-col gap-1.5">
          <h5 className="m-0 text-[13px] leading-5 font-semibold">Done when</h5>
          <Conditions conditions={review.conditions} />
        </div>
      )}
    </section>
  )
}

/**
 * Publishes the list bar's height to its section as `--nv-list-bar-h`, so
 * each review's pinned heading sits right beneath it, however the bar wraps.
 * A ref callback owns the ResizeObserver, so no effect is needed.
 */
function measureListBar(node: HTMLDivElement | null) {
  const section = node?.parentElement
  if (!node || !section || typeof ResizeObserver === "undefined") return
  const observer = new ResizeObserver(([entry]) => {
    if (!entry) return
    const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height
    section.style.setProperty("--nv-list-bar-h", `${Math.ceil(height)}px`)
  })
  observer.observe(node)
  return () => {
    observer.disconnect()
    section.style.removeProperty("--nv-list-bar-h")
  }
}

export type ClearHandler = (restore: boolean) => Promise<void>

/**
 * A clear or its undo: pending while it is recorded (the button waits, so one
 * press records one), or the reason the last one was not.
 */
const clearingAtom = atom<{ pending: boolean; failure?: string }>({
  pending: false,
})

/**
 * "Clear" empties both lists, "Waiting on you" and All, and what waits on
 * you above them, until later reviews run; "Undo", offered
 * while that clear still empties the list shown, brings back what it hid. Nothing is deleted. A refused
 * one leaves the list as it was and says why beside the button.
 */
function ClearButton({
  cleared,
  onClear,
}: {
  cleared?: true
  onClear: ClearHandler
}) {
  const [clearing, setClearing] = useAtom(clearingAtom)
  return (
    <>
      {clearing.failure && (
        <p
          role="alert"
          className="m-0 text-[12.5px] leading-[18px] text-req-fg"
        >
          {clearing.failure}
        </p>
      )}
      <Button
        type="button"
        variant="quiet"
        disabled={clearing.pending}
        onClick={() => {
          setClearing({ pending: true })
          void onClear(cleared === true).then(
            () => setClearing({ pending: false }),
            (error: unknown) =>
              setClearing({
                pending: false,
                failure:
                  error instanceof Error && error.message
                    ? error.message
                    : cleared
                      ? "The list wasn’t restored."
                      : "The list wasn’t cleared.",
              })
          )
        }}
      >
        {cleared ? "Undo" : "Clear"}
      </Button>
    </>
  )
}

export interface HomeScreenProps {
  data: HomeData
  /** The list shown, of the two the page holds (the page's address). */
  filter: ReviewsFilter
  /**
   * The filter the reader chose whose list still loads (a later page, or a
   * single review's address, moving to the first page): the control shows
   * it at once. Absent, the control shows `filter`.
   */
  chosen?: ReviewsFilter
  /** Shows the list's other filter; the host moves to it (the page's address). */
  onFilterChange?: (filter: ReviewsFilter) => void
  /** "Clear" on either list, or its undo (`restore`); once recorded, the host reloads the list. */
  onClear?: ClearHandler
  /** What "Start a review" would review now, once the branch moved on. */
  start?: ReviewStart
  onStartReview?: StartReviewHandler
  /** The day groups' "now" and time zone (stories pin them; the page reads the clock). */
  now?: Date
  timeZone?: string
}

function Home({
  data,
  filter,
  chosen = filter,
  onFilterChange,
  onClear,
  start,
  onStartReview,
  now = new Date(),
  timeZone,
}: HomeScreenProps) {
  const list = data.lists[filter]
  const groups = dayGroups(list.reviews, now, timeZone)
  const first = (list.page - 1) * data.pageSize + 1
  const last = first + list.reviews.length - 1
  const conditions = list.reviews.flatMap((review) => review.conditions ?? [])
  return (
    <div className="min-h-svh bg-paper font-sans text-sm text-ink">
      <AppHeader
        repo={data.repo}
        current="reviews"
        partial={data.cycle !== undefined}
        find={() => [
          {
            label: "Reviews on this page",
            items: list.reviews.flatMap((review) =>
              review.batches.map((batch) => ({
                id: batch.id,
                title: batch.title,
                within: review.title === batch.title ? undefined : review.title,
                note: review.newer
                  ? `${review.range} · Replaced by a newer review`
                  : review.range,
                open: { to: "overview", batchId: batch.id } as const,
              }))
            ),
          },
        ]}
      />
      <main className="mx-auto box-border flex max-w-[1180px] content-fade flex-col gap-10 px-6 pt-14 pb-24 max-[600px]:gap-8 max-[600px]:px-4 max-[600px]:pt-10">
        <section
          {...regionTransition("reviews-hero", 1)}
          className="flex flex-col gap-5"
        >
          <h1 className="m-0 text-[40px] leading-[46px] font-semibold tracking-[-0.03em] max-[600px]:text-[30px] max-[600px]:leading-9">
            Reviews
          </h1>
          {start?.status === "ready" &&
          start.failure !== undefined &&
          onStartReview ? (
            <FailedStartNotice start={start} onStartReview={onStartReview} />
          ) : (
            data.newestHead && (
              <NewWorkNotice
                start={start?.status === "ready" ? start : undefined}
                revision={data.newestHead}
                onStartReview={onStartReview}
                since="the newest review"
              />
            )
          )}
          <WaitingPanel data={data} />
        </section>
        <section
          {...regionTransition("reviews-list", 2)}
          id="reviews"
          aria-labelledby="reviews-heading"
          className="flex scroll-mt-0 flex-col gap-6"
        >
          <div
            ref={measureListBar}
            className="sticky top-0 z-20 -my-3 flex flex-wrap items-center justify-between gap-3 bg-paper py-3 shadow-[-2px_0_var(--nv-bg),2px_0_var(--nv-bg)]"
          >
            <h2
              id="reviews-heading"
              className="m-0 text-[22px] font-semibold tracking-[-0.02em]"
            >
              {data.cycle
                ? "Review"
                : filter === "waiting"
                  ? "Waiting on you"
                  : "All reviews"}
            </h2>
            <div className="flex items-center gap-2">
              {onClear &&
                !data.cycle &&
                (list.cleared || data.counts.all > 0) && (
                  <ClearButton cleared={list.cleared} onClear={onClear} />
                )}
              <Segmented
                label="Show"
                value={chosen}
                onValueChange={onFilterChange}
                options={[
                  { value: "all", label: "All", count: data.counts.all },
                  {
                    value: "waiting",
                    label: "Waiting on you",
                    count: data.counts.waiting,
                  },
                ]}
              />
            </div>
          </div>
          {/* Keyed by page: each page fades in where it stands; the other list swaps in place. */}
          <div key={list.page} className="flex content-fade flex-col gap-10">
            {groups.length === 0 && (
              <p className="m-0 text-ink-muted">
                {filter === "waiting" && !list.cleared
                  ? "Nothing waits on you."
                  : "No reviews on this page."}
              </p>
            )}
            {/* "Waiting on you" ranks by what needs a person, so a day can recur. */}
            {groups.map((group, index) => (
              <section
                key={`${index}:${group.label}`}
                aria-label={group.label}
                className="flex flex-col gap-4"
              >
                <h3 className="m-0 font-mono text-[11px] font-normal tracking-[0.07em] text-ink-muted uppercase">
                  {group.label}
                </h3>
                <div className="flex flex-col gap-8">
                  {group.reviews.map(({ review, time }) => (
                    <ReviewGroup
                      key={review.id}
                      review={review}
                      time={time}
                      whole={data.cycle !== undefined}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
          <div
            className={cn("flex flex-wrap items-center justify-between gap-3")}
          >
            <span className="font-mono text-[12.5px] text-ink-muted tabular-nums">
              {list.total === 0
                ? "No reviews"
                : `${first}–${last} of ${plural(list.total, "review", "reviews")}`}
            </span>
            <ReviewsPagination
              data={{
                filter,
                page: list.page,
                pageSize: data.pageSize,
                total: list.total,
              }}
            />
          </div>
        </section>
      </main>
      {conditions.length > 0 && (
        <div className="pointer-events-none fixed inset-0 z-40 [&>aside]:pointer-events-auto [&>div]:pointer-events-auto">
          <SourceSheet
            markers={conditionMarkers(conditions)}
            backLabel="Back to reviews"
          />
        </div>
      )}
    </div>
  )
}

/**
 * The home page — every review of the repository, newest run first, ten to
 * a page, each with its batches: a batch's digest, units by lane, what
 * waits on the reader and the ways into its overview and desk. Nothing is
 * opened for the reader; they pick a batch.
 */
export function HomeScreen(props: HomeScreenProps) {
  return (
    <Provider>
      <MotionConfig reducedMotion="user">
        <Home {...props} />
      </MotionConfig>
    </Provider>
  )
}

function startKey(start: ReviewStart | undefined): string {
  if (start === undefined) return "none"
  if (start.status === "running") return "running"
  if (start.status === "refused") return `refused:${start.message}`
  return `ready:${start.preview.headOid}:${start.preview.mergeBase}:${start.failure ?? ""}`
}

/**
 * `/`: the home page. With no review yet, "Start a review" as the empty
 * overview offers it, and the review it started while it runs.
 */
export function HomePage({
  load,
  start,
  onStartReview,
  focusTitle,
  ...screen
}: { load: HomeLoad; focusTitle?: boolean } & Omit<HomeScreenProps, "data">) {
  if (load.status === "empty")
    return (
      // Keyed by what it shows, so a new start view gets a fresh button state.
      <NoBatchEmpty
        key={startKey(start)}
        onStartReview={onStartReview}
        start={start}
        current="reviews"
        focusTitle={focusTitle}
      />
    )
  return (
    <HomeScreen
      data={load.data}
      start={start}
      onStartReview={onStartReview}
      {...screen}
    />
  )
}
