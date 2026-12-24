--------------------------- MODULE ReportDelivery ---------------------------
(***************************************************************************)
(* Delivery of worker reports to one Chat orchestrator.                    *)
(*                                                                         *)
(* Code: backend/internal/service/report/coordinator.go (claim, deliverTo, *)
(* DeliverWake, PreparePiggyback, AcceptPiggyback, ReleasePiggyback),      *)
(* store/report_store.go (ClaimPendingReportBatch,                         *)
(* HoldPendingProjectReports, RequeueClaimedReports), and                  *)
(* service/chat/service.go (Send).                                         *)
(*                                                                         *)
(* Two actors claim reports. The delivery loop holds the coordinator mutex *)
(* from claim to acknowledgement. A user's message to the orchestrator     *)
(* claims under the mutex, drops it while Chat records the message, then   *)
(* acknowledges or releases. A crash ends both and requeues every claim.   *)
(*                                                                         *)
(* Chat deduplicates on the delivery key. The same key with the same text  *)
(* is a replay; the same key with other text is a conflict. A turn that    *)
(* the provider refused keeps its key, though nobody heard it.             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Reports,
    NoReport,
    \* The wake text differs on every attempt, as an Orchestrator V2 wake does.
    VaryingText,
    \* A conflict on the coordinator's own key counts as accepted.
    ConflictIsReplay,
    \* A retry of a message the provider refused is sent again.
    RefusedTurnIsRetried,
    \* A report that is 24 hours old fails only if the orchestrator never got it.
    ExpiryChecksHeard,
    \* Reports an unpause event does not name, such as checkpoints.
    Unnamed,
    \* A pause keeps the batch of a report that may already be delivered.
    UnsureBatchIsKept,
    \* Settling a user's claim outlives the user's request.
    SettleOutlivesRequest,
    MaxCrashes,
    MaxPauses

VARIABLES
    state,    \* delivery_state of each report
    batch,    \* delivery_batch_id, named after the batch's first report
    held,     \* reports held for a pause
    unsure,   \* reports whose claim a crash ended, so they may be delivered
    paused,
    loop,     \* the delivery loop: pc, claimed reports, delivery key
    user,     \* a user's message: pc, claimed reports, request still alive
    inbox,    \* messages Chat recorded: delivery key and the reports inside
    crashes,
    pauses

vars == <<state, batch, held, unsure, paused, loop, user, inbox, crashes, pauses>>

IdleLoop == [pc |-> "idle", reports |-> {}, key |-> <<>>]
IdleUser == [pc |-> "idle", reports |-> {}, alive |-> TRUE]

Pending  == {r \in Reports : state[r] = "pending"}
Heard(r) == \E m \in inbox : m.taken /\ r \in m.reports
Recorded(key) == \E m \in inbox : m.key = key
Taken(key) == \E m \in inbox : m.taken /\ m.key = key

(* Chat may still send this key: it is new, or the provider refused it.    *)
Sendable(key) == ~Recorded(key) \/ (RefusedTurnIsRetried /\ ~Taken(key))

(* A report waits for a retry, or fails once it is 24 hours old.           *)
AfterRefusal(reports) ==
    {"pending"} \cup
    (IF ExpiryChecksHeard /\ \E r \in reports : Heard(r) THEN {} ELSE {"failed"})

Init ==
    /\ state = [r \in Reports |-> "none"]
    /\ batch = [r \in Reports |-> NoReport]
    /\ held = {}
    /\ unsure = {}
    /\ paused = FALSE
    /\ loop = IdleLoop
    /\ user = IdleUser
    /\ inbox = {}
    /\ crashes = 0
    /\ pauses = 0

Report(r) ==
    /\ state[r] = "none"
    /\ state' = [state EXCEPT ![r] = "pending"]
    /\ UNCHANGED <<batch, held, unsure, paused, loop, user, inbox, crashes, pauses>>

(***************************************************************************)
(* ClaimPendingReportBatch: take the batch of the first pending report. If *)
(* it has none, name a batch after it and put every unbatched report in.   *)
(***************************************************************************)
Claim(first, claimed) ==
    LET id    == IF batch[first] = NoReport THEN first ELSE batch[first]
        joins == IF batch[first] = NoReport
                 THEN {r \in Pending : batch[r] = NoReport}
                 ELSE {}
        named == [r \in Reports |-> IF r \in joins THEN id ELSE batch[r]]
    IN  /\ batch' = named
        /\ claimed = {r \in Pending : named[r] = id}
        /\ state' = [r \in Reports |-> IF r \in claimed THEN "claimed" ELSE state[r]]

Settle(reports, to) ==
    state' = [r \in Reports |->
        IF r \in reports /\ state[r] = "claimed" THEN to ELSE state[r]]

(* Reports held for a pause leave on the unpause wake, whose delivery key  *)
(* also covers the reports the unpause event names.                        *)
LoopClaim(first) ==
    /\ loop.pc = "idle"
    /\ ~paused
    /\ first \in Pending
    /\ first \in held => Pending \subseteq held
    /\ \E claimed \in SUBSET Reports :
        /\ Claim(first, claimed)
        /\ loop' = [pc      |-> "claimed",
                    reports |-> claimed,
                    key     |-> <<batch'[first], (claimed \cap held) \ Unnamed>>]
    /\ UNCHANGED <<held, unsure, paused, user, inbox, crashes, pauses>>

(* Chat records the message and the provider takes it. *)
LoopAccepted ==
    /\ loop.pc = "claimed"
    /\ Sendable(loop.key)
    /\ inbox' = inbox \cup {[key |-> loop.key, reports |-> loop.reports, taken |-> TRUE]}
    /\ loop' = [loop EXCEPT !.pc = "accepted"]
    /\ UNCHANGED <<state, batch, held, unsure, paused, user, crashes, pauses>>

(* Chat records the message, the provider refuses it and the turn fails.   *)
(* If it can be sent again it changes nothing, so it is not kept.          *)
LoopRecordedThenFailed ==
    /\ loop.pc = "claimed"
    /\ Sendable(loop.key)
    /\ inbox' = IF RefusedTurnIsRetried THEN inbox
                ELSE inbox \cup {[key |-> loop.key, reports |-> loop.reports, taken |-> FALSE]}
    /\ \E to \in AfterRefusal(loop.reports) : Settle(loop.reports, to)
    /\ loop' = IdleLoop
    /\ UNCHANGED <<batch, held, unsure, paused, user, crashes, pauses>>

(* Chat refuses before it looks at the key, for example during a handoff. *)
LoopRefused ==
    /\ loop.pc = "claimed"
    /\ \E to \in AfterRefusal(loop.reports) : Settle(loop.reports, to)
    /\ loop' = IdleLoop
    /\ UNCHANGED <<batch, held, unsure, paused, user, inbox, crashes, pauses>>

(* An earlier attempt already recorded this key. *)
LoopReplayed ==
    /\ loop.pc = "claimed"
    /\ ~Sendable(loop.key)
    /\ ~VaryingText \/ (ConflictIsReplay /\ Taken(loop.key))
    /\ loop' = [loop EXCEPT !.pc = "accepted"]
    /\ UNCHANGED <<state, batch, held, unsure, paused, user, inbox, crashes, pauses>>

(* ErrClientMessageConflict: retried with backoff, failed after 24 hours. *)
LoopConflict ==
    /\ loop.pc = "claimed"
    /\ ~Sendable(loop.key)
    /\ VaryingText
    /\ ~(ConflictIsReplay /\ Taken(loop.key))
    /\ \E to \in {"pending", "failed"} : Settle(loop.reports, to)
    /\ loop' = IdleLoop
    /\ UNCHANGED <<batch, held, unsure, paused, user, inbox, crashes, pauses>>

LoopAcknowledge ==
    /\ loop.pc = "accepted"
    /\ Settle(loop.reports, "acknowledged")
    /\ loop' = IdleLoop
    /\ UNCHANGED <<batch, held, unsure, paused, user, inbox, crashes, pauses>>

(* PreparePiggyback needs the mutex, so the loop must be idle. *)
UserPrepare(first) ==
    /\ loop.pc = "idle"
    /\ user.pc = "idle"
    /\ first \in Pending
    /\ \E claimed \in SUBSET Reports :
        /\ Claim(first, claimed)
        /\ user' = [user EXCEPT !.pc = "claimed", !.reports = claimed]
    /\ UNCHANGED <<held, unsure, paused, loop, inbox, crashes, pauses>>

(* The client disconnects or the request reaches its time limit. *)
UserRequestEnds ==
    /\ user.pc \in {"claimed", "recorded", "refused"}
    /\ user.alive
    /\ user' = [user EXCEPT !.alive = FALSE]
    /\ UNCHANGED <<state, batch, held, unsure, paused, loop, inbox, crashes, pauses>>

(* A user's message has its own client id, so it never meets another key. *)
UserRecorded ==
    /\ user.pc = "claimed"
    /\ user.alive
    /\ inbox' = inbox \cup {[key |-> <<"user", user.reports>>, reports |-> user.reports, taken |-> TRUE]}
    /\ user' = [user EXCEPT !.pc = "recorded"]
    /\ UNCHANGED <<state, batch, held, unsure, paused, loop, crashes, pauses>>

UserRefused ==
    /\ user.pc = "claimed"
    /\ user' = [user EXCEPT !.pc = "refused"]
    /\ UNCHANGED <<state, batch, held, unsure, paused, loop, inbox, crashes, pauses>>

(* AcceptPiggyback or ReleasePiggyback. On a dead request the statement    *)
(* fails, and Send returns with the claim still in the database.           *)
UserSettle ==
    /\ user.pc \in {"recorded", "refused"}
    /\ IF user.alive \/ SettleOutlivesRequest
       THEN \E to \in IF user.pc = "recorded" THEN {"acknowledged"} ELSE AfterRefusal(user.reports) :
                Settle(user.reports, to)
       ELSE UNCHANGED state
    /\ user' = IdleUser
    /\ UNCHANGED <<batch, held, unsure, paused, loop, inbox, crashes, pauses>>

(* Pausing holds what is pending and clears its batch id, except where an  *)
(* earlier attempt may have delivered the batch. Claimed reports are left  *)
(* alone.                                                                  *)
Unbatched ==
    [r \in Reports |->
        IF r \in Pending /\ ~(UnsureBatchIsKept /\ r \in unsure)
        THEN NoReport ELSE batch[r]]

Pause ==
    /\ ~paused
    /\ pauses < MaxPauses
    /\ loop.pc = "idle"
    /\ paused' = TRUE
    /\ pauses' = pauses + 1
    /\ UNCHANGED <<state, batch, held, unsure, loop, user, inbox, crashes>>

Hold ==
    /\ paused
    /\ loop.pc = "idle"
    /\ ~(Pending \subseteq held) \/ Unbatched # batch
    /\ held' = held \cup Pending
    /\ batch' = Unbatched
    /\ UNCHANGED <<state, unsure, paused, loop, user, inbox, crashes, pauses>>

Unpause ==
    /\ paused
    /\ paused' = FALSE
    /\ held' = held \cup Pending
    /\ batch' = Unbatched
    /\ UNCHANGED <<state, unsure, loop, user, inbox, crashes, pauses>>

(* The daemon dies and RequeueClaimedReports runs at the next boot. *)
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ state' = [r \in Reports |-> IF state[r] = "claimed" THEN "pending" ELSE state[r]]
    /\ unsure' = unsure \cup {r \in Reports : state[r] = "claimed"}
    /\ loop' = IdleLoop
    /\ user' = IdleUser
    /\ UNCHANGED <<batch, held, paused, inbox, pauses>>

LoopSubmit == LoopAccepted \/ LoopRecordedThenFailed \/ LoopRefused \/ LoopReplayed \/ LoopConflict
UserStep   == UserRecorded \/ UserRefused \/ UserSettle

Next ==
    \/ \E r \in Reports : Report(r) \/ LoopClaim(r) \/ UserPrepare(r)
    \/ LoopSubmit
    \/ LoopAcknowledge
    \/ UserRequestEnds
    \/ UserStep
    \/ Pause \/ Hold \/ Unpause
    \/ Crash

Spec ==
    /\ Init
    /\ [][Next]_vars
    /\ \A r \in Reports : SF_vars(LoopClaim(r))
    /\ SF_vars(LoopAccepted \/ LoopReplayed)
    /\ WF_vars(LoopSubmit)
    /\ WF_vars(LoopAcknowledge)
    /\ WF_vars(UserStep)
    /\ WF_vars(Unpause)

TypeOK ==
    /\ state \in [Reports -> {"none", "pending", "claimed", "acknowledged", "failed"}]
    /\ batch \in [Reports -> Reports \cup {NoReport}]
    /\ held \subseteq Reports
    /\ loop.pc \in {"idle", "claimed", "accepted"}
    /\ user.pc \in {"idle", "claimed", "recorded", "refused"}

(* No claimed report is acknowledged that the orchestrator never received. *)
(* The filter and the health sweep also acknowledge pending reports without *)
(* delivering them (RetireFilteredReport); that is not modelled.            *)
AcknowledgedWasHeard == \A r \in Reports : state[r] = "acknowledged" => Heard(r)

(* Every claim has a live owner that will settle it. *)
ClaimHasOwner ==
    \A r \in Reports : state[r] = "claimed" => r \in loop.reports \cup user.reports

(* AO never tells the user a report failed that the orchestrator received. *)
FailedWasNotHeard == \A r \in Reports : state[r] = "failed" => ~Heard(r)

(* Every report is settled in the end. *)
EveryReportSettles ==
    \A r \in Reports : state[r] = "pending" ~> state[r] \in {"acknowledged", "failed"}
=============================================================================
