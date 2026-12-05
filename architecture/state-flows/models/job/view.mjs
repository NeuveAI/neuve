export const title = "A job in the store's queue";
const names = { none: "Not requested", waiting: "Waiting", delayed: "Delayed", active: "Active", completed: "Completed", failed: "Failed" };
export const state = (v) => (v.state === "active" && v.worker === "dead" ? "Active, its worker dead" : names[v.state]);
const labels = {
  RequestedNow: "requested",
  RequestedForLater: "requested for a later time",
  ItsTimeCame: "its time came",
  WorkerTakesIt: "the worker takes it",
  HandlerSucceeds: "the handler succeeded",
  FailsForGood: "a failure that cannot be retried",
  Paused: "paused, the attempt not counted",
  PutBack: "the worker stopped or holds the job, the attempt not counted",
  WorkerDies: "the worker dies",
  Dropped: "dropped",
  WorkerStarts: "a worker starts",
  WorkerExitsIdle: "the worker exits with nothing to do",
  Done: "nothing more happens",
  RequestedAgain: "commit preparation requested again",
};
export const step = (action, from, to) => {
  if (action === "AttemptFails") return to.state === "failed" ? "the last attempt failed" : "an attempt failed with attempts left";
  if (action === "NextWorkerRecovers") return to.state === "failed" ? "the next worker finds it past its stall limit or last attempt" : "the next worker puts it back";
  return labels[action] ?? null;
};
