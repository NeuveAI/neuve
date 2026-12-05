---- MODULE ReviewRun ----
\* One review, from its request to its last published batch, across follow-on runs.
\* Sources: architecture/decisions/0005-harness-pipeline.md (the run's clock and Publish),
\* publishEnding in packages/harness/src/pi/review-task.ts, FOLLOW_ON_CAP and followOn in
\* packages/harness/src/pi/stages/batch-waiter-task.ts.
EXTENDS Naturals, FiniteSets

CONSTANTS Batches, Cap

VARIABLES batch, run, followOns, startedWork, waits

vars == <<batch, run, followOns, startedWork, waits>>

\* waits: what the gap in the newest packet says the batches not reached wait for when no
\* follow-on starts. The ending call writes it at the cut-off, before the follow-on is asked for.
\* batch: "unread" (its readings are not done), "refused" (a provider quota refusal),
\* "settled" (decided, not yet published), "published", "published-undecided" (published as
\* human-required because no run reached it).
Init ==
  /\ batch = [b \in Batches |-> "unread"]
  /\ run = "running"
  /\ followOns = 0
  /\ startedWork = FALSE
  /\ waits = "nothing"

Unread == {b \in Batches : batch[b] = "unread"}
Refused == {b \in Batches : batch[b] = "refused"}
Left == Unread \cup Refused

ReadingsSettle(b) ==
  /\ run = "running" /\ batch[b] = "unread"
  /\ batch' = [batch EXCEPT ![b] = "settled"]
  /\ startedWork' = TRUE
  /\ UNCHANGED <<run, followOns, waits>>

QuotaRefuses(b) ==
  /\ run = "running" /\ batch[b] = "unread"
  /\ batch' = [batch EXCEPT ![b] = "refused"]
  /\ UNCHANGED <<run, followOns, startedWork, waits>>

\* The waiter publishes a batch as it settles; ready batches do not wait for others.
BatchPublishes(b) ==
  /\ run = "running" /\ batch[b] = "settled"
  /\ batch' = [batch EXCEPT ![b] = "published"]
  /\ UNCHANGED <<run, followOns, startedWork, waits>>

PublishSettled == [b \in Batches |-> IF batch[b] = "settled" THEN "published" ELSE batch[b]]

\* Every batch is published and nothing is left: the review completes.
Completes ==
  /\ run = "running" /\ \A b \in Batches : batch[b] = "published"
  /\ run' = "completed"
  /\ UNCHANGED <<batch, followOns, startedWork, waits>>

\* The cut-off with nothing left unread: what settled publishes.
CutOffNothingLeft ==
  /\ run = "running" /\ Left = {} /\ \E b \in Batches : batch[b] = "settled"
  /\ batch' = PublishSettled
  /\ run' = "completed"
  /\ UNCHANGED <<followOns, startedWork, waits>>

\* The cut-off with batches not reached, and a follow-on allowed: one is asked for.
CutOffAsksFollowOn ==
  /\ run = "running" /\ Unread # {} /\ Refused = {} /\ followOns < Cap
  /\ batch' = PublishSettled
  /\ run' = "asked"
  /\ waits' = "the next request"
  /\ UNCHANGED <<followOns, startedWork>>

\* The last run the review is allowed (the cap, or a quota refusal): batches not reached settle
\* as human-required. Refused batches stay as they are.
CutOffLastRun ==
  /\ run = "running" /\ Unread # {} /\ (Refused # {} \/ followOns >= Cap)
  /\ batch' = [b \in Batches |-> IF batch[b] = "settled" THEN "published"
                                 ELSE IF batch[b] = "unread" THEN "published-undecided"
                                 ELSE batch[b]]
  /\ run' = "timed-out"
  /\ UNCHANGED <<followOns, startedWork, waits>>

\* A quota refusal with nothing else unread: no follow-on is asked.
CutOffOnlyRefused ==
  /\ run = "running" /\ Unread = {} /\ Refused # {}
  /\ batch' = PublishSettled
  /\ run' = "timed-out"
  /\ UNCHANGED <<followOns, startedWork, waits>>

\* requestFollowOn answers "requested" only under the cap.
FollowOnStarts ==
  /\ run = "asked" /\ followOns < Cap
  /\ run' = "running" /\ followOns' = followOns + 1 /\ startedWork' = FALSE
  /\ UNCHANGED <<batch, waits>>

\* The ask comes after the ending call is stored. Refused, answered "cap-reached" or thrown, it
\* is a logged outcome that writes nothing to the packet (the Publish phase in review-task.ts).
FollowOnAskFails ==
  /\ run = "asked"
  /\ run' = "timed-out"
  /\ UNCHANGED <<batch, followOns, startedWork, waits>>

\* A follow-on run cut off before it made any batch asks for the next one, as a per-batch
\* ending does (ask: past, in the no-batches ending of review-task.ts).
FollowOnCutOffWithNoBatches ==
  /\ run = "running" /\ followOns > 0 /\ ~startedWork /\ Unread # {}
  /\ run' = "asked"
  /\ waits' = "the next request"
  /\ UNCHANGED <<batch, followOns, startedWork>>

\* A follow-on run that ends before its cut-off with no batches to publish asks for none.
FollowOnMakesNoBatches ==
  /\ run = "running" /\ followOns > 0 /\ ~startedWork /\ Unread # {}
  /\ run' = "timed-out"
  /\ waits' = IF Unread # {} THEN "the next request" ELSE waits
  /\ UNCHANGED <<batch, followOns, startedWork>>

OwnerStops ==
  /\ run \in {"running", "asked"}
  /\ run' = "aborted"
  /\ UNCHANGED <<batch, followOns, startedWork, waits>>

Done == run \in {"completed", "timed-out", "aborted"} /\ UNCHANGED vars

Next ==
  \/ \E b \in Batches : ReadingsSettle(b) \/ QuotaRefuses(b) \/ BatchPublishes(b)
  \/ Completes \/ CutOffNothingLeft \/ CutOffAsksFollowOn \/ CutOffLastRun \/ CutOffOnlyRefused
  \/ FollowOnStarts \/ FollowOnAskFails \/ FollowOnCutOffWithNoBatches \/ FollowOnMakesNoBatches \/ OwnerStops \/ Done

Spec == Init /\ [][Next]_vars

\* Rules, each from the pipeline record.
\* "up to eight follow-ons"
FollowOnsWithinCap == followOns <= Cap
\* "A batch with sections the run did not reach waits for a follow-on run, up to eight
\* follow-ons, or for the next review request when no follow-on starts": a review that has ended
\* on its own with a batch unread has told its reader the batch waits for the next request.
NotReachedWaitsForARun ==
  /\ run = "completed" => Unread = {}
  /\ (run = "timed-out" /\ Unread # {}) => waits = "the next request"
\* "A provider quota refusal leaves its batches pending": a refused batch is never published.
\* (Holds by the model's shape; kept so the chart marks it if the model changes.)
RefusedStaysPending == \A b \in Batches : batch[b] = "refused" => run # "completed"
\* "Its publication chain tells the harness which batches are frozen."
PublishedIsFrozen ==
  [][\A b \in Batches : batch[b] \in {"published", "published-undecided"} => batch'[b] = batch[b]]_vars
\* An owner's stop publishes nothing more.
NothingPublishedAfterAStop == [][run = "aborted" => batch' = batch]_vars
====
