import { Blobs } from "@neuve/records-core"
import type { Proofs, StoreLocation } from "@neuve/records-core"
import { mediaTypeFits } from "@neuve/records-schema"
import { Effect, Option } from "effect"

import { citedProof, conditionProof } from "./desk.server"
import { NoStore, readRecords } from "./records.server"

const missing = () => new Response("Not found", { status: 404 })
const gone = () =>
  new Response("This artefact is no longer kept.", { status: 410 })

export const artefactResponse = (
  location: StoreLocation,
  proof: Proofs.ProofRecordView | undefined,
  cacheControl = "private, max-age=31536000, immutable"
) =>
  Effect.gen(function* () {
    if (!proof || !mediaTypeFits(proof.kind, proof.artefact.mediaType))
      return missing()

    const { hash, mediaType } = proof.artefact
    const blobs = yield* Blobs.BlobStore
    const row = yield* blobs.inspect(hash)
    if (Option.isNone(row)) return missing()
    if (row.value.prunedAt !== null) return gone()
    let body: Blob
    if (row.value.placement === "file") {
      const file = Bun.file(Blobs.blobPath(location, hash))
      const digest = new Bun.CryptoHasher("sha256")
      yield* Effect.promise(async () => {
        for await (const chunk of file.stream()) digest.update(chunk)
      })
      if (digest.digest("hex") !== hash) return missing()
      body = file
    } else {
      const read = yield* blobs.get(hash)
      if (read._tag === "Pruned") return gone()
      body = new Blob([read.bytes.slice()])
    }
    return new Response(body, {
      headers: {
        "Content-Type": mediaType,
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        // A video opened in its own tab needs its origin for playback range requests.
        "Content-Security-Policy": mediaType.startsWith("video/")
          ? "default-src 'none'; media-src 'self'"
          : "sandbox; default-src 'none'",
        "Content-Disposition": "inline",
        "Cache-Control": cacheControl,
        Vary: "Sec-Fetch-Site",
      },
    })
  })

/** One artefact, for a reader on this origin alone. */
async function serveArtefact(
  request: Request,
  read: ReturnType<typeof citedProof> | ReturnType<typeof conditionProof>,
  cacheControl?: string
) {
  const site = request.headers.get("Sec-Fetch-Site")
  if (site !== null && site !== "same-origin" && site !== "none")
    return new Response("Forbidden", { status: 403 })
  try {
    return await readRecords("web.proof.artefact", (location) =>
      Effect.flatMap(read, (proof) =>
        artefactResponse(location, proof, cacheControl)
      )
    )
  } catch (error) {
    if (error instanceof NoStore) return missing()
    throw error
  }
}

export const proofArtefact = (
  request: Request,
  { unitId, hash }: { unitId: string; hash: string }
) => serveArtefact(request, citedProof(unitId, hash))

/**
 * An artefact a publication's conditions name. Attached proof no unit cites
 * still expires, so the browser keeps no copy that could outlive it.
 */
export const conditionArtefact = (
  request: Request,
  { packetId, hash }: { packetId: string; hash: string }
) => serveArtefact(request, conditionProof(packetId, hash), "private, no-store")
