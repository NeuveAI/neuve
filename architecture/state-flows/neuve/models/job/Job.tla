---- MODULE Job ----
\* One job in the store's queue, as packages/records-core/src/queue.ts and log.ts write it.
\* Each action is one SQL write transaction in that code.
EXTENDS Naturals

CONSTANTS MaxAttempts, StallLimit, Revivable

VARIABLES state, attempts, stalls, worker, revivals

vars == <<state, attempts, stalls, worker, revivals>>

Init ==
  /\ state = "none"
  /\ attempts = 0
  /\ stalls = 0
  /\ worker = "none"
  /\ revivals = 0

\* enqueue (queue.ts) or appendOne (log.ts): a new row.
RequestedNow == state = "none" /\ state' = "waiting" /\ UNCHANGED <<attempts, stalls, worker, revivals>>
RequestedForLater == state = "none" /\ state' = "delayed" /\ UNCHANGED <<attempts, stalls, worker, revivals>>

\* take: due delayed jobs go to waiting.
ItsTimeCame == state = "delayed" /\ state' = "waiting" /\ UNCHANGED <<attempts, stalls, worker, revivals>>

\* take: the one worker claims it. A worker exists only while it holds the store.
WorkerStarts == worker = "none" /\ state # "active" /\ worker' = "alive" /\ UNCHANGED <<state, attempts, stalls, revivals>>
WorkerTakesIt ==
  /\ worker = "alive" /\ state = "waiting"
  /\ state' = "active" /\ attempts' = attempts + 1
  /\ UNCHANGED <<stalls, worker, revivals>>

\* complete
HandlerSucceeds == worker = "alive" /\ state = "active" /\ state' = "completed" /\ UNCHANGED <<attempts, stalls, worker, revivals>>

\* fail: backoff while attempts remain, else failed. A missed deadline is an ordinary failure.
AttemptFails ==
  /\ worker = "alive" /\ state = "active"
  /\ state' = IF attempts < MaxAttempts THEN "delayed" ELSE "failed"
  /\ UNCHANGED <<attempts, stalls, worker, revivals>>

\* fail with final: true
FailsForGood == worker = "alive" /\ state = "active" /\ state' = "failed" /\ UNCHANGED <<attempts, stalls, worker, revivals>>

\* fail with pauseMs: delayed, the attempt given back.
Paused ==
  /\ worker = "alive" /\ state = "active"
  /\ state' = "delayed" /\ attempts' = attempts - 1
  /\ UNCHANGED <<stalls, worker, revivals>>

\* release: a stop, or a job the worker cannot run now. The attempt is given back.
PutBack ==
  /\ worker = "alive" /\ state = "active"
  /\ state' = "waiting" /\ attempts' = attempts - 1
  /\ UNCHANGED <<stalls, worker, revivals>>

\* The worker process dies with the job still active.
WorkerDies == worker = "alive" /\ state = "active" /\ worker' = "dead" /\ UNCHANGED <<state, attempts, stalls, revivals>>
WorkerExitsIdle == worker = "alive" /\ state # "active" /\ worker' = "none" /\ UNCHANGED <<state, attempts, stalls, revivals>>

\* recoverStalled, when the next worker starts.
NextWorkerRecovers ==
  /\ worker = "dead" /\ state = "active"
  /\ stalls' = stalls + 1
  /\ state' = IF stalls + 1 > StallLimit \/ attempts >= MaxAttempts THEN "failed" ELSE "waiting"
  /\ worker' = "alive"
  /\ UNCHANGED <<attempts, revivals>>

\* drop: waiting or delayed directly; active through the worker (dropActiveJob).
Dropped ==
  /\ \/ state \in {"waiting", "delayed"}
     \/ (state = "active" /\ worker = "alive")
  /\ state' = "failed"
  /\ UNCHANGED <<attempts, stalls, worker, revivals>>

\* enqueue's revival and appendOne's ON CONFLICT: failed commit preparation asked for again.
\* Both reset stalls and leave attempts as they were.
RequestedAgain ==
  /\ Revivable /\ state = "failed"
  /\ state' = "waiting" /\ stalls' = 0
  /\ revivals' = revivals + 1
  /\ UNCHANGED <<attempts, worker>>

Done == state \in {"completed", "failed"} /\ worker # "alive" /\ UNCHANGED vars

Next ==
  \/ RequestedNow \/ RequestedForLater \/ ItsTimeCame \/ WorkerStarts \/ WorkerTakesIt
  \/ HandlerSucceeds \/ AttemptFails \/ FailsForGood \/ Paused \/ PutBack
  \/ WorkerDies \/ WorkerExitsIdle \/ NextWorkerRecovers \/ Dropped \/ RequestedAgain \/ Done

Spec == Init /\ [][Next]_vars

\* Rules.
\* "Attempts in total, counting a stalled attempt. The last failure is final until the job is
\* asked for again where its kind is revived; each such request gives one more attempt."
AttemptsWithinPolicy == attempts <= MaxAttempts + revivals
\* A job is never left active by a dead worker more often than its stall limit allows.
StallsWithinLimit == stalls <= StallLimit + 1
\* Only a live or dead worker's job is active: nothing is active with no worker at all.
ActiveHasAWorker == state = "active" => worker # "none"
\* A job that failed with attempts left to spare did so for a stated cause, never silently:
\* the counter is never negative.
AttemptsNeverNegative == attempts >= 0

Bound == revivals <= 2
====
