export const title = "A review, from its request to its last published batch";
const has = (v, kind) => Object.values(v.batch).includes(kind);
const runs = { asked: "Cut off, a follow-on run asked for", completed: "Completed", aborted: "Stopped by the owner" };
export const state = (v) => {
  if (v.run === "running") return v.followOns > 0 ? "A follow-on run is going" : "The first run is going";
  if (v.run !== "timed-out") return runs[v.run];
  if (has(v, "unread")) return "Ended, batches not reached wait for the next request";
  if (has(v, "refused")) return "Ended, batches a quota refusal stopped stay pending";
  return "Ended at the last run allowed, every batch published";
};
const labels = {
  ReadingsSettle: "a batch's readings settle",
  QuotaRefuses: "a provider quota refusal on a batch",
  BatchPublishes: "a settled batch publishes",
  Done: "nothing more happens",
  Completes: "every batch published",
  CutOffNothingLeft: "the cut-off, nothing left unread",
  CutOffAsksFollowOn: "the cut-off, batches not reached",
  CutOffLastRun: "the cut-off of the last run allowed, batches not reached go to a person",
  CutOffOnlyRefused: "the cut-off, only refused batches left",
  FollowOnStarts: "the follow-on run starts",
  FollowOnAskFails: "the ask for a follow-on is refused or fails",
  FollowOnCutOffWithNoBatches: "the cut-off, before the follow-on made any batch",
  FollowOnMakesNoBatches: "the follow-on ends early with no batches to publish",
  OwnerStops: "the owner stops the review",
};
export const step = (action) => labels[action.replace(/\(.*$/, "")] ?? null;
