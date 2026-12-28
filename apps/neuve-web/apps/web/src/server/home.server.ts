import { Effect, Option } from "effect"
import { HumanCommands, Log, PublishedPackets } from "@neuve/records-core"
import type { ReviewList } from "@neuve/records-core"
import type {
  HomeBatch,
  HomeList,
  HomeLoad,
  HomeReview,
} from "@workspace/ui/neuve/home/home-data"
import type {
  ProofUnlisted,
  ReviewConditions,
  ReviewLane,
  ReviewSummary,
} from "@workspace/ui/neuve/types"

import { LANE_FACTS } from "./lane-facts"
import type { DeskPacket, LaneFacts } from "./lane-facts"
import {
  proofUnlisted,
  reviewConditionsOf,
  withoutLocalIds,
} from "./projection"
import { conditionProofsOf } from "./desk.server"
import { gitPerson } from "./feedback.server"
import { sharedRecordsRead, writeRecords } from "./records.server"
import { ClientClosed } from "./client-closed"
import {
  LANE_ORDER,
  asks,
  entryUnitOf,
  laneOf,
  markOf,
  reviewsLists,
} from "./reviews.server"
import type { UnitStanding } from "./reviews.server"

/**
 * The home page's load (`/`): the Reviews load's page of both lists' reviews, newest run
 * first, with each batch as a reader picks one: its batch digest, its units
 * by lane, what waits on the reader and the unit its desk opens on. What
 * waits counts as the Reviews load counts it: a human-required unit
 * until a person decides it, a human-suggested one until anyone does, and
 * nothing a newer review took over.
 *
 * Digests and removal summaries use the same publications as the list.
 * A packet that cannot be read leaves its batches without a digest.
 */

type Listed = ReviewList.ListedReview

/** `[phrase](id)`, the digest's phrase link. */
const PHRASE_LINK = /\[([^\]\n]+)\]\(([^()\s]+)\)/g

/**
 * Digest text as a reader reads it in a list: each phrase link as its
 * phrase, bare local IDs dropped (`withoutLocalIds`), runs of space joined.
 * Empty text reads as none.
 */
export const plainDigest = (text: string | undefined): string | undefined => {
  if (text === undefined) return undefined
  const plain = withoutLocalIds(text.replace(PHRASE_LINK, "$1"))
    .replace(/[ \t]+/g, " ")
    .trim()
  return plain === "" ? undefined : plain
}

/** What the page reads of a packet: its digests, and its gaps for proof that wasn't all listed. */
interface HomePacket extends Pick<DeskPacket, "gaps"> {
  readonly batches: ReadonlyArray<PublishedPackets.DigestBatch>
}

/** One listed batch with what its packet says of it. */
export const homeBatchOf = (
  listed: ReviewList.ListedBatch,
  summary: ReviewSummary["batches"][number],
  packet: PublishedPackets.DigestBatch | undefined,
  standing: UnitStanding,
  newer: boolean,
  facts: LaneFacts = LANE_FACTS,
  /** How the batch's proof went unlisted (`proofUnlisted`). */
  unlisted?: ProofUnlisted
): HomeBatch => {
  const counts = new Map<ReviewLane, number>()
  for (const unit of listed.units) {
    const lane = laneOf(unit.lane)
    counts.set(lane, (counts.get(lane) ?? 0) + 1)
  }
  const asked = newer ? [] : listed.units.filter(asks(standing))
  const digest = plainDigest(packet?.digest?.digest)
  const toCheck = plainDigest(packet?.digest?.verification)
  const removes = packet
    ? facts
        .removedSegments(packet)
        .map((entry) => withoutLocalIds(entry.text).trim())
        .filter((text) => text !== "")
    : []
  const deskUnitId =
    (newer ? undefined : entryUnitOf(listed.units, standing)) ??
    listed.units.at(0)?.unitId
  return {
    ...summary,
    // An older review asks for nothing: a newer one holds its units.
    needYou: newer ? 0 : summary.needYou,
    lanes: LANE_ORDER.flatMap((lane) => {
      const count = counts.get(lane) ?? 0
      return count > 0 ? [{ lane, count }] : []
    }),
    ...(digest ? { digest } : {}),
    ...(toCheck ? { toCheck } : {}),
    ...(toCheck && unlisted ? { toCheckUnlisted: unlisted } : {}),
    ...(removes.length > 0 ? { removes } : {}),
    asked: asked.length,
    ...(deskUnitId ? { deskUnitId } : {}),
  }
}

/** A review's gaps for proof that wasn't all listed, by its manifest; only the gap itself says whose run it is. */
const listingGaps = ({ publication }: Listed) =>
  Effect.forEach(
    (publication?.manifest?.gaps ?? []).filter((gap) =>
      PublishedPackets.proofListingIssue(gap.kind)
    ),
    (gap) => Log.get(gap.id)
  ).pipe(
    Effect.map((held) =>
      held
        .flatMap(Option.toArray)
        .flatMap(({ event }) =>
          event.kind === "gap.disclosed@1" ? [event] : []
        )
    )
  )

const readDigests = sharedRecordsRead(
  "web.load.home.digests",
  (reviews: ReadonlyArray<Listed>) =>
    PublishedPackets.digests(reviews.map((review) => review.publication)).pipe(
      Effect.flatMap((held) =>
        Effect.forEach(reviews, (review, at) =>
          Effect.map(listingGaps(review), (gaps): HomePacket | undefined => {
            const digests = held[at]
            return digests && { ...digests, gaps }
          })
        )
      ),
      // Isolate a failed packet so the other reviews keep their digests.
      Effect.catch(() =>
        Effect.forEach(reviews, (review) =>
          review.publication === undefined
            ? Effect.succeed(undefined)
            : PublishedPackets.readExact(review.publication.packetId).pipe(
                Effect.orElseSucceed(() => undefined)
              )
        )
      ),
      Effect.withSpan("web.home.digests", {
        attributes: { "neuve.home.reviews": reviews.length },
      })
    )
)

/** The page's publications, in order, identify one digest read. */
const packetsOf = (reviews: ReadonlyArray<Listed>) =>
  readDigests(
    reviews,
    reviews.map((review) => review.publication?.packetId)
  ).catch((error: unknown) => {
    if (error instanceof ClientClosed) throw error
    console.warn("the home page could not read the batch digests", error)
    return reviews.map(() => undefined)
  })

/** A review whose publication names conditions and holds no batch: no overview opens to say them. */
const saysConditions = ({
  batches,
  publication,
}: Pick<Listed, "batches" | "publication">) =>
  batches.length === 0 && publication?.manifest?.conditions !== undefined

/** The conditions the home page says for a review; undefined when it says none (`saysConditions`). */
export const batchlessConditions = (
  review: Pick<Listed, "batches" | "publication" | "state">
) =>
  Effect.gen(function* () {
    if (!review.publication || !saysConditions(review)) return undefined
    const packet = yield* PublishedPackets.readExact(
      review.publication.packetId
    )
    if (!packet) return undefined
    return reviewConditionsOf({
      packet,
      runGoing: review.state === "running",
      conditionProofs: yield* conditionProofsOf(packet),
    })
  })

const readConditions = sharedRecordsRead(
  "web.load.home.conditions",
  (reviews: ReadonlyArray<Listed>) =>
    Effect.forEach(reviews, (review) =>
      batchlessConditions(review).pipe(
        // As with digests: one unreadable packet leaves the others their conditions.
        Effect.orElseSucceed(() => undefined),
        Effect.map((held) => [review.cycleId, held] as const)
      )
    )
)

/**
 * The conditions of the reviews that say them on the page, by cycle. Their
 * publications and run states, in order, identify one read; a read that
 * fails leaves the list without conditions.
 */
const conditionsOf = async (
  reviews: ReadonlyArray<Listed>
): Promise<ReadonlyMap<string, ReviewConditions | undefined>> => {
  const saying = reviews.filter(saysConditions)
  if (saying.length === 0) return new Map()
  try {
    return new Map(
      await readConditions(
        saying,
        saying.map(({ publication, state }) => [publication?.packetId, state])
      )
    )
  } catch (error) {
    if (error instanceof ClientClosed) throw error
    console.warn("the home page could not read the conditions", error)
    return new Map()
  }
}

/**
 * A review's batches as the home page shows them, in packet order; at a
 * cycle's own address (`requiredFirst`), the batches with a human-required
 * unit that waits come first, each group keeping that order.
 */
export const homeBatchesOf = (
  summary: ReviewSummary,
  listed: Listed | undefined,
  packet: HomePacket | undefined,
  standing: UnitStanding,
  requiredFirst: boolean
): Array<HomeBatch> => {
  const listings = PublishedPackets.proofListingsByRun(packet?.gaps ?? [])
  const byId = new Map(
    (packet?.batches ?? []).map((batch) => [batch.batchId, batch])
  )
  const newer = summary.newer === true
  const batches = summary.batches.map((batch, at) => {
    const own = listed?.batches.at(at)
    // Listed batches keep the manifest's order.
    const published = listed?.publication?.manifest?.batches.at(at)
    return {
      shown: own
        ? homeBatchOf(
            own,
            batch,
            byId.get(batch.id),
            standing,
            newer,
            LANE_FACTS,
            published && proofUnlisted(published, listings)
          )
        : { ...batch, lanes: [], asked: 0 },
      required:
        !newer &&
        (own?.units ?? []).some(
          (unit) =>
            laneOf(unit.lane) === "human-required" &&
            asks(standing)(unit) &&
            markOf(standing, unit.unitId) === "waiting"
        ),
    }
  })
  if (requiredFirst)
    batches.sort((a, b) => Number(b.required) - Number(a.required))
  return batches.map(({ shown }) => shown)
}

/**
 * The same page of both lists, All and "Waiting on you" (`reviewsLists`):
 * the page shows the one its address names and switches to the other with
 * no load. Each review's digests are read once, whichever lists hold it.
 */
export async function homeLoad(options: {
  readonly page: number
  /** A cycle's own address: the list scoped to that one review. */
  readonly cycle?: string | undefined
}): Promise<HomeLoad> {
  const read = await reviewsLists(options)
  if (read.status === "empty") return read
  const { all, waiting } = read.lists
  const onEither = [
    ...new Map(
      [...all.onPage, ...waiting.onPage].map((review) => [
        review.cycleId,
        review,
      ])
    ).values(),
  ]
  const packets = await packetsOf(onEither)
  const packetOf = new Map(
    onEither.map((review, index) => [review.cycleId, packets.at(index)])
  )
  const conditions = await conditionsOf(onEither)
  const listOf = ({ data, onPage }: typeof all): HomeList => ({
    page: data.page,
    total: data.total,
    ...(data.cleared ? { cleared: data.cleared } : {}),
    reviews: data.reviews.map((summary, index): HomeReview => {
      const held = conditions.get(summary.id)
      return {
        ...summary,
        batches: homeBatchesOf(
          summary,
          onPage.at(index),
          packetOf.get(summary.id),
          read.standing,
          options.cycle !== undefined
        ),
        ...(held ? { conditions: held } : {}),
      }
    }),
  })
  // What both lists share: the repository, the counts and what waits.
  const { cycle, repo, pageSize, counts, newestHead } = all.data
  return {
    status: "ready",
    data: {
      ...(cycle ? { cycle } : {}),
      repo,
      pageSize,
      counts,
      waiting: all.data.waiting,
      newestHead,
      lists: { all: listOf(all), waiting: listOf(waiting) },
    },
  }
}

/**
 * "Clear" on the default list, or its undo (`restore`), as the person git
 * names in the repository, through `HumanCommands.clearReviewList`.
 */
export async function clearList(restore: boolean): Promise<void> {
  const person = await gitPerson()
  if (!person)
    throw new Error(
      "git names no email here (git config user.email), so Neuve cannot record who cleared the list"
    )
  await writeRecords("web.command.clear-list", () =>
    HumanCommands.clearReviewList({ person, restore })
  )
}
