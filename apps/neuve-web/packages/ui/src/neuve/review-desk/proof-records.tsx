import * as React from "react"
import { atom, useAtom, useAtomValue, useSetAtom } from "jotai"
import {
  ActivityIcon,
  ClapperboardIcon,
  ClockAlertIcon,
  ExternalLinkIcon,
  FlaskConicalIcon,
  ImageIcon,
  ScanSearchIcon,
  ScrollTextIcon,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { relativeTime } from "@neuve/review-rules/comment-thread"

import { cn } from "@workspace/ui/lib/utils"
import {
  openProofAtom,
  sheetRecordAtom,
} from "@workspace/ui/neuve/review-desk/atoms"
import { FAMILY_STYLE } from "@workspace/ui/neuve/shared/marker-kind"
import type {
  CheckpointRecord,
  ClaimRejection,
  InspectionStatus,
  ProofKind,
  ProofUnlisted,
} from "@workspace/ui/neuve/types"

/**
 * The proof records a checkpoint rests on: in its card, one row each that
 * opens the checkpoint's source sheet on that record; in the sheet, each
 * record's facts and its artefact.
 */

const KIND: Record<ProofKind, { label: string; icon: LucideIcon }> = {
  "static-analysis": { label: "Static check", icon: ScanSearchIcon },
  "test-run": { label: "Test run", icon: FlaskConicalIcon },
  telemetry: { label: "Telemetry", icon: ActivityIcon },
  log: { label: "Log", icon: ScrollTextIcon },
  screenshot: { label: "Screenshot", icon: ImageIcon },
  video: { label: "Video", icon: ClapperboardIcon },
}

/** Most characters of a text artefact the sheet shows; "Open" has it whole. */
const TEXT_SHOWN = 100_000

/** Room above a record the sheet lands on. */
const LANDING_GAP = 16

const shortRevision = (revision: string) => revision.slice(0, 7)

function KindLabel({ kind }: { kind: ProofKind }) {
  const { label, icon: Icon } = KIND[kind]
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-ink">
      <Icon aria-hidden="true" strokeWidth={2} className="size-3 shrink-0" />
      {label}
    </span>
  )
}

/** Whether the record counts for the unit now: never colour alone. */
function Currency({ current }: { current: boolean | null }) {
  if (current === null)
    return (
      <span className="font-mono text-[11px] text-ink">
        Couldn&rsquo;t be checked
      </span>
    )
  if (current)
    return <span className="font-mono text-[11px] text-ink">Current</span>
  const style = FAMILY_STYLE.sug
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 font-mono text-[11px]",
        style.label
      )}
    >
      <ClockAlertIcon
        aria-hidden="true"
        strokeWidth={2.2}
        className={cn("size-3 shrink-0", style.icon)}
      />
      Out of date
    </span>
  )
}

/** Says how proof went unlisted, so what is missing isn't known. */
export const unlistedWords = (unlisted: ProofUnlisted) =>
  unlisted === "partly"
    ? "Recorded proof was listed only in part"
    : "Recorded proof couldn’t be listed"
/** Leads a digest's recorded verification where that was so (`toCheckUnlisted`). */
export const writtenUnlisted = (unlisted: ProofUnlisted) =>
  `${unlistedWords(unlisted)} when this was written:`

/** Why a claim on recorded proof did not stand, as a sentence about the proof. */
export const REJECTION_WORDS: Record<ClaimRejection, string> = {
  refuted: "didn’t show this",
  unconfirmed: "wasn’t confirmed",
  uninspected: "couldn’t be inspected in full",
  "not-reached": "wasn’t checked",
}

const INSPECTION_WORDS: Record<InspectionStatus, string> = {
  inspected: "Contents inspected",
  truncated: "Contents inspected only in part",
  unsupported: "Contents not inspected: the check can’t read this kind",
  pruned: "Contents not inspected: no longer kept",
  missing: "Contents not inspected: not found",
  unreadable: "Contents not inspected: couldn’t be read",
}

/** What the check was given: said once where every unit's agrees, else for each. */
function inspectionWords(
  inspections: NonNullable<CheckpointRecord["inspections"]>
) {
  const agreed = new Set(inspections.map(({ status }) => status)).size === 1
  return (agreed ? inspections.slice(0, 1) : inspections)
    .map(
      ({ status, unit }) =>
        `${INSPECTION_WORDS[status]}${agreed ? "" : `, for ${unit}`}`
    )
    .join("; ")
}

const capitalised = (words: string) =>
  `${words.charAt(0).toUpperCase()}${words.slice(1)}`

/**
 * The review's claims on a record that did not stand. A refuted one is said
 * of the record only where its contents were read in full or no check
 * reported on them. Elsewhere it is said of the condition: nobody judged the
 * record, nor the recorder's own claim shown with it.
 */
const rejectionWords = ({
  inspections,
  rejections = [],
}: Pick<CheckpointRecord, "inspections" | "rejections">) =>
  rejections
    .map(({ reason, unitId, unit }) => {
      const unread = inspections?.some(
        (given) => given.unitId === unitId && given.status !== "inspected"
      )
      const words =
        reason === "refuted" && unread
          ? "The condition wasn’t established"
          : capitalised(REJECTION_WORDS[reason])
      return `${words} for ${unit}`
    })
    .join("; ")

/** What the claim check was given of a record, then the claims on it that did not stand. */
function ClaimChecks({ record }: { record: CheckpointRecord }) {
  const lines = [
    ...(record.inspections ? [inspectionWords(record.inspections)] : []),
    ...(record.rejections ? [rejectionWords(record)] : []),
  ]
  return lines.map((line) => (
    <span
      key={line}
      className="text-[12.5px] leading-[18px] wrap-anywhere text-ink"
    >
      {line}
    </span>
  ))
}

/** The commit it observed, and whether the recorder's files differed from it. */
const revisionWords = (record: CheckpointRecord) =>
  `${shortRevision(record.revision)}${record.dirty ? " with uncommitted changes" : ""}`

/**
 * A checkpoint's records in its card, in the order it names them. Each
 * row opens the checkpoint's sheet on that record.
 */
export function ProofRecordList({
  records,
  markerKey,
}: {
  records: ReadonlyArray<CheckpointRecord>
  /** The checkpoint's marker, whose sheet the rows open. */
  markerKey: string
}) {
  const openProof = useSetAtom(openProofAtom)
  return (
    <ul
      aria-label="Proof"
      className="m-0 -mx-1.5 mt-1 flex list-none flex-col p-0"
    >
      {records.map((record, index) => (
        <li key={index}>
          <button
            type="button"
            aria-haspopup="dialog"
            data-source-trigger=""
            onClick={() => openProof({ markerKey, record: index })}
            className="flex w-full cursor-pointer flex-col gap-0.5 rounded-lg border-0 bg-transparent px-1.5 py-1.5 text-left transition-colors duration-surface-tone ease-standard hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus focus-visible:outline-solid motion-reduce:transition-none"
          >
            <span className="flex items-center justify-between gap-2">
              <KindLabel kind={record.kind} />
              {record.current !== undefined && (
                <Currency current={record.current} />
              )}
            </span>
            <span className="line-clamp-3 text-[12.5px] leading-[18px] wrap-anywhere text-ink">
              {record.claim}
            </span>
            <ClaimChecks record={record} />
            <span className="font-mono text-[11px] leading-4 wrap-anywhere text-ink">
              {record.recordedBy} · {relativeTime(record.recordedAt)} ·{" "}
              {revisionWords(record)}
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}

const WHEN = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
})

/**
 * A checkpoint's records in its source sheet, each with its facts and its
 * artefact. The sheet lands on the record its row opened.
 */
export function ProofRecordsSheet({
  records,
}: {
  records: ReadonlyArray<CheckpointRecord>
}) {
  const landing = useAtomValue(sheetRecordAtom)
  const list = React.useRef<HTMLOListElement | null>(null)
  const landed = React.useRef<HTMLLIElement | null>(null)
  // Only the sheet scrolls, never the desk under it. Artefacts above the
  // record load after it opens and push it down, so the sheet lands again
  // as they do, until the reader scrolls it themselves.
  // Effect: follows the sheet's size and the reader's scrolling in the DOM.
  React.useEffect(() => {
    const node = landed.current
    const sheet = node?.closest("aside")
    if (!node || !sheet || !list.current) return
    const land = () => sheet.scrollTo({ top: node.offsetTop - LANDING_GAP })
    const resized = new ResizeObserver(land)
    const release = () => resized.disconnect()
    land()
    resized.observe(list.current)
    for (const event of ["wheel", "touchmove", "keydown", "pointerdown"])
      sheet.addEventListener(event, release, { once: true })
    return () => {
      release()
      for (const event of ["wheel", "touchmove", "keydown", "pointerdown"])
        sheet.removeEventListener(event, release)
    }
  }, [])
  return (
    <ol
      ref={list}
      aria-label="Proof"
      className="m-0 flex list-none flex-col gap-6 p-0"
    >
      {records.map((record, index) => (
        <li
          key={index}
          ref={index === landing && index > 0 ? landed : undefined}
          className="flex flex-col gap-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <KindLabel kind={record.kind} />
            {record.current !== undefined && (
              <Currency current={record.current} />
            )}
          </div>
          <p className="m-0 max-w-[62ch] text-[15px] leading-[22px] wrap-anywhere text-ink">
            {record.claim}
          </p>
          <ClaimChecks record={record} />
          <dl className="m-0 grid grid-cols-3 gap-x-[18px] gap-y-2.5 @max-[28rem]:grid-cols-1">
            {[
              { label: "Recorded by", value: record.recordedBy, mono: false },
              {
                label: "Recorded",
                value: WHEN.format(new Date(record.recordedAt)),
                mono: false,
              },
              { label: "Revision", value: revisionWords(record), mono: true },
            ].map((fact) => (
              <div key={fact.label} className="flex min-w-0 flex-col gap-0.5">
                <dt className="text-[11.5px] text-ink">{fact.label}</dt>
                <dd
                  className={cn(
                    "m-0 wrap-anywhere text-ink",
                    fact.mono ? "font-mono text-xs" : "text-[13px]"
                  )}
                >
                  {fact.value}
                </dd>
              </div>
            ))}
          </dl>
          <Artefact record={record} />
        </li>
      ))}
    </ol>
  )
}

const OPEN_LINK =
  "inline-flex h-7 items-center gap-1.5 self-start rounded-[7px] bg-raised px-[9px] text-xs text-ink no-underline transition-colors duration-surface-tone ease-standard hover:bg-raised-2 motion-reduce:transition-none"

/** The artefact as its kind is read: an image, a video, or text. */
function Artefact({ record }: { record: CheckpointRecord }) {
  const artefact = record.artefact
  if (!artefact)
    return (
      <p className="m-0 rounded-lg bg-raised px-3 py-2.5 text-[13px] text-ink">
        The artefact is no longer kept.
      </p>
    )
  const open = (
    <a
      href={artefact.href}
      target="_blank"
      rel="noreferrer"
      className={OPEN_LINK}
    >
      Open
      <ExternalLinkIcon
        aria-hidden="true"
        className="size-3"
        strokeWidth={1.9}
      />
    </a>
  )
  if (record.kind === "screenshot")
    return (
      <div className="flex flex-col gap-2">
        <img
          src={artefact.href}
          alt={record.claim}
          className="block max-h-[480px] w-full rounded-lg bg-raised object-contain shadow-[inset_0_0_0_1px_var(--nv-line-2)]"
        />
        {open}
      </div>
    )
  if (record.kind === "video")
    return (
      <div className="flex flex-col gap-2">
        <video
          src={artefact.href}
          controls
          preload="metadata"
          aria-label={record.claim}
          className="block max-h-[480px] w-full rounded-lg bg-ink"
        />
        {open}
      </div>
    )
  return (
    <div className="flex flex-col gap-2">
      <TextArtefact href={artefact.href} />
      {open}
    </div>
  )
}

type TextLoad =
  | { state: "loading" }
  | { state: "read"; text: string; cut: boolean }
  | { state: "failed"; why: string }

/** A text artefact, read when the sheet shows it. */
function TextArtefact({ href }: { href: string }) {
  const [load, setLoad] = useAtom(
    React.useMemo(() => atom<TextLoad>({ state: "loading" }), [])
  )
  // Effect: reads the artefact over the network, and stops when it changes.
  React.useEffect(() => {
    const abort = new AbortController()
    setLoad({ state: "loading" })
    fetch(href, { signal: abort.signal })
      .then(async (response) => {
        const text = await response.text()
        setLoad(
          response.ok
            ? {
                state: "read",
                text: text.slice(0, TEXT_SHOWN),
                cut: text.length > TEXT_SHOWN,
              }
            : {
                state: "failed",
                why:
                  response.status === 410
                    ? "The artefact is no longer kept."
                    : "The artefact could not be read.",
              }
        )
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setLoad({ state: "failed", why: "The artefact could not be read." })
      })
    return () => abort.abort()
  }, [href])
  if (load.state === "failed")
    return (
      <p className="m-0 rounded-lg bg-raised px-3 py-2.5 text-[13px] text-ink">
        {load.why}
      </p>
    )
  return (
    <pre
      tabIndex={0}
      aria-busy={load.state === "loading"}
      className="m-0 max-h-[360px] min-h-[72px] overflow-auto rounded-lg bg-paper px-3 py-2.5 font-mono text-[11.5px] leading-[17px] whitespace-pre text-ink shadow-[inset_0_0_0_1px_var(--nv-line-2)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus focus-visible:outline-solid"
    >
      {load.state === "read" ? load.text : ""}
      {load.state === "read" && load.cut ? "\n…" : ""}
    </pre>
  )
}
