import type {
  ContextualMarker,
  ReviewConditions,
} from "@workspace/ui/neuve/types"

/** The sheets that conditions' attached proof opens in: the records, and no proof state. */
export const conditionMarkers = (
  reviews: ReadonlyArray<ReviewConditions>
): Record<string, ContextualMarker> => {
  const markers: Record<string, ContextualMarker> = {}
  for (const { text, proof } of reviews.flatMap(({ rows }) => rows)) {
    if (!proof) continue
    markers[proof.markerKey] = {
      key: proof.markerKey,
      tone: "checkpoint",
      short: "Proof",
      peek: text,
      kindLabel: "Proof",
      title: text,
      meta: "",
      quote: text,
      applies: "",
      source: {
        kind: "Proof",
        chips: [],
        title: text,
        subtitle: "Attached proof",
        actions: [],
        facts: [],
        records: proof.records,
        blocks: [],
        citedBy: [],
      },
    }
  }
  return markers
}
