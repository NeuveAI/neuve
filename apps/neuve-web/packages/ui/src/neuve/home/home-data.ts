import type {
  ProofUnlisted,
  ReviewBatch,
  ReviewConditions,
  ReviewLane,
  ReviewSummary,
  ReviewsData,
  ReviewsFilter,
} from "@workspace/ui/neuve/types"

/*
 * What the home page (`/`) shows: every review's batches, newest review
 * first, each with its batch digest, its units by lane, what waits on the
 * reader and where its review stands.
 */

/** One batch as the home page shows it. */
export interface HomeBatch extends ReviewBatch {
  /** Its units by lane, in lane order; lanes with none are left out. */
  lanes: Array<{ lane: ReviewLane; count: number }>
  /**
   * The batch digest's account of what changed, as plain text: phrase links
   * read as their phrase, and `**Label:**` stays for the page to bold.
   * Absent when the batch has no digest, or it couldn't be read.
   */
  digest?: string
  /** The digest's account of what was verified, as plain text. */
  toCheck?: string
  /** How the batch's proof went unlisted when `toCheck` was written. */
  toCheckUnlisted?: ProofUnlisted
  /** What the batch removes, disables or narrows, one sentence each. */
  removes?: Array<string>
  /** Human units it asks a person about, decided or not (`needYou` waits). */
  asked: number
  /** The unit its desk opens on: the first human-required unit waiting on the reader, else the first waiting, else its first. */
  deskUnitId?: string
}

/** A review with its batches as the home page shows them. */
export interface HomeReview extends Omit<ReviewSummary, "batches"> {
  batches: Array<HomeBatch>
  /** Its conditions, when it published no batch whose overview would say them. */
  conditions?: ReviewConditions
}

/** One list's page: its reviews, which page it is and how many it lists. */
export interface HomeList extends Pick<
  ReviewsData,
  "page" | "total" | "cleared"
> {
  /** This page's reviews, in the list's order. */
  reviews: Array<HomeReview>
}

/**
 * The same page of both lists, All and "Waiting on you": the page shows the
 * one its address names and switches to the other with no load.
 */
export interface HomeData extends Omit<
  ReviewsData,
  "reviews" | "filter" | "page" | "total" | "cleared"
> {
  lists: Record<ReviewsFilter, HomeList>
}

export type HomeLoad =
  | { status: "ready"; data: HomeData }
  /** No review was ever started here. */
  | { status: "empty" }
