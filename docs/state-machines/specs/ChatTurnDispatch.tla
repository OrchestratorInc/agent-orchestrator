-------------------------- MODULE ChatTurnDispatch --------------------------
(***************************************************************************)
(* One Chat conversation: durable turn rows, one controller, one provider. *)
(*                                                                         *)
(* Code: backend/internal/service/chat/controller.go (sendLocked, dispatch,*)
(* drainLockedWithOptions, projectUnit), service/chat/service.go (boot and *)
(* live reconnect repair) and store/conversation_store.go                  *)
(* (MarkTurnDispatching, BindTurnToProvider, ClaimQueuedBatch,             *)
(* SettleOrphanedTurns, SettleUnboundRunningTurn).                         *)
(*                                                                         *)
(* One dispatch runs at a time because it holds sendMu; provider events    *)
(* that start or end a turn take the same lock. A dispatch uses either the *)
(* sender's request context, which can end at any step, or a background    *)
(* context when a finished turn drains the queue.                          *)
(*                                                                         *)
(* A deferred driver (ACP) runs the prompt only after the row is bound.    *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Messages,
    NoMessage,
    \* The driver runs the prompt in StartDeferredTurn, not in SendTurn.
    Deferred,
    \* The provider survives a daemon crash and is reattached.
    Persistent,
    \* Mark and bind writes outlive the sender's request.
    WritesOutliveRequest,
    MaxCrashes

VARIABLES
    row,      \* durable state of each message's turn
    runs,     \* how many times the provider ran each message
    op,       \* the dispatch holding sendMu
    provider, \* the message the provider is running, and whether its row is bound
    pending,  \* the controller believes a turn is running (pendingTurnID)
    drainDue, \* a finished turn owes the queue a drain
    crashes

vars == <<row, runs, op, provider, pending, drainDue, crashes>>

NoOp      == [pc |-> "idle", lead |-> NoMessage, followers |-> {}, claimed |-> FALSE,
              request |-> FALSE, alive |-> FALSE]
NoTurn    == [lead |-> NoMessage, bound |-> FALSE]
Queued    == {m \in Messages : row[m] = "queued"}
Batch     == {op.lead} \cup op.followers
CanWrite  == op.alive \/ ~op.request \/ WritesOutliveRequest

Rows(set, to) == [m \in Messages |-> IF m \in set THEN to ELSE row[m]]
Ran(set)      == [m \in Messages |-> IF m \in set THEN runs[m] + 1 ELSE runs[m]]

Init ==
    /\ row = [m \in Messages |-> "none"]
    /\ runs = [m \in Messages |-> 0]
    /\ op = NoOp
    /\ provider = NoTurn
    /\ pending = FALSE
    /\ drainDue = FALSE
    /\ crashes = 0

(* sendLocked: record the message, then queue it, drain, or dispatch it.   *)
(* Repeating a recorded client message id changes nothing.                 *)
Send(m) ==
    /\ op.pc = "idle"
    /\ row[m] = "none"
    /\ row' = [row EXCEPT ![m] = "queued"]
    /\ op' = IF pending THEN NoOp
             ELSE [NoOp EXCEPT !.pc = IF Queued = {} THEN "recorded" ELSE "drain",
                               !.lead = IF Queued = {} THEN m ELSE NoMessage,
                               !.request = TRUE, !.alive = TRUE]
    /\ UNCHANGED <<runs, provider, pending, drainDue, crashes>>

RequestEnds ==
    /\ op.request
    /\ op.alive
    /\ op' = [op EXCEPT !.alive = FALSE]
    /\ UNCHANGED <<row, runs, provider, pending, drainDue, crashes>>

StartDrain ==
    /\ op.pc = "idle"
    /\ drainDue
    /\ drainDue' = FALSE
    /\ op' = IF pending \/ Queued = {} THEN NoOp ELSE [NoOp EXCEPT !.pc = "drain"]
    /\ UNCHANGED <<row, runs, provider, pending, crashes>>

(* ClaimQueuedBatch: one transaction starts the lead and reserves the rest. *)
(* A dead request fails the read before it, and nothing changes.           *)
ClaimBatch ==
    /\ op.pc = "drain"
    /\ IF op.request /\ ~op.alive
       THEN /\ op' = NoOp
            /\ UNCHANGED row
       ELSE \E lead \in Queued :
            /\ row' = [m \in Messages |->
                 IF m = lead THEN "running"
                 ELSE IF m \in Queued THEN "reserved" ELSE row[m]]
            /\ op' = [op EXCEPT !.pc = "recorded", !.lead = lead,
                                !.followers = Queued \ {lead}, !.claimed = TRUE]
    /\ UNCHANGED <<runs, provider, pending, drainDue, crashes>>

(* RecordProviderInput: on failure the batch is settled as failed. *)
RecordInput ==
    /\ op.pc = "recorded"
    /\ IF op.request /\ ~op.alive
       THEN /\ row' = Rows(Batch, "failed")
            /\ op' = NoOp
       ELSE /\ op' = [op EXCEPT !.pc = "mark"]
            /\ UNCHANGED row
    /\ UNCHANGED <<runs, provider, pending, drainDue, crashes>>

(* MarkTurnDispatching takes the row out of the queue before provider I/O. *)
(* A claimed batch is already out; a deferred driver waits for the bind.   *)
Mark ==
    /\ op.pc = "mark"
    /\ IF op.claimed \/ Deferred
       THEN /\ op' = [op EXCEPT !.pc = "send"]
            /\ UNCHANGED row
       ELSE IF CanWrite
       THEN /\ row' = Rows({op.lead}, "running")
            /\ op' = [op EXCEPT !.pc = "send"]
       ELSE /\ op' = NoOp
            /\ UNCHANGED row
    /\ UNCHANGED <<runs, provider, pending, drainDue, crashes>>

ProviderIdle == provider.lead = NoMessage

SendAccepted ==
    /\ op.pc = "send"
    /\ ProviderIdle
    /\ op' = [op EXCEPT !.pc = "bind"]
    /\ IF Deferred
       THEN UNCHANGED <<runs, provider>>
       ELSE /\ runs' = Ran(Batch)
            /\ provider' = [lead |-> op.lead, bound |-> FALSE]
    /\ UNCHANGED <<row, pending, drainDue, crashes>>

(* SendTurn returned an error. The provider may have taken the prompt, so  *)
(* the turn is failed and never sent again.                                *)
SendFailed ==
    /\ op.pc = "send"
    /\ row' = Rows(Batch, "failed")
    /\ op' = NoOp
    /\ \/ UNCHANGED <<runs, provider>>
       \/ /\ ~Deferred
          /\ ProviderIdle
          /\ runs' = Ran(Batch)
          /\ provider' = [lead |-> op.lead, bound |-> FALSE]
    /\ UNCHANGED <<pending, drainDue, crashes>>

(* BindTurnToProvider. On failure dispatch fails the followers, forgets    *)
(* the turn it was dispatching, and discards a deferred prompt.            *)
Bind ==
    /\ op.pc = "bind"
    /\ IF CanWrite
       THEN /\ row' = Rows({op.lead}, "bound")
            /\ provider' = [provider EXCEPT !.bound = ~Deferred]
            /\ pending' = TRUE
            /\ op' = [op EXCEPT !.pc = "start"]
       ELSE /\ row' = Rows(op.followers, "failed")
            /\ op' = NoOp
            /\ UNCHANGED <<provider, pending>>
    /\ UNCHANGED <<runs, drainDue, crashes>>

StartDeferred ==
    /\ op.pc = "start"
    /\ IF Deferred
       THEN /\ provider' = [lead |-> op.lead, bound |-> TRUE]
            /\ runs' = Ran(Batch)
       ELSE UNCHANGED <<provider, runs>>
    /\ row' = Rows(op.followers, "completed")
    /\ op' = NoOp
    /\ UNCHANGED <<pending, drainDue, crashes>>

(* turn.started for a turn no dispatch claims: AdoptProviderTurn writes a  *)
(* new row for it and the controller becomes busy. The old row is left.    *)
AdoptStarted ==
    /\ op.pc = "idle"
    /\ ~ProviderIdle
    /\ ~provider.bound
    /\ ~pending
    /\ pending' = TRUE
    /\ UNCHANGED <<row, runs, op, provider, drainDue, crashes>>

(* turn.completed settles the row that carries the provider's turn id.     *)
ProviderCompletes ==
    /\ op.pc = "idle"
    /\ ~ProviderIdle
    /\ pending
    /\ row' = IF provider.bound /\ row[provider.lead] = "bound"
              THEN Rows({provider.lead}, "completed") ELSE row
    /\ provider' = NoTurn
    /\ pending' = FALSE
    /\ drainDue' = TRUE
    /\ UNCHANGED <<runs, op, crashes>>

(* The daemon dies and starts again.                                       *)
(* Ordinary provider: it died too, and SettleOrphanedTurns fails the work. *)
(* Persistent provider: live reconnect fails unbound running rows and      *)
(* reserved rows, keeps bound work, and drains the queue when idle.        *)
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ op' = NoOp
    /\ IF Persistent
       THEN /\ row' = [m \in Messages |->
                 IF row[m] \in {"running", "reserved"} THEN "failed" ELSE
                 IF row[m] = "bound" /\ provider.lead # m THEN "failed" ELSE row[m]]
            /\ pending' = (~ProviderIdle /\ provider.bound)
            /\ drainDue' = TRUE
            /\ UNCHANGED provider
       ELSE /\ row' = [m \in Messages |->
                 IF row[m] \in {"queued", "running", "reserved", "bound"} THEN "failed" ELSE row[m]]
            /\ provider' = NoTurn
            /\ pending' = FALSE
            /\ drainDue' = FALSE
    /\ UNCHANGED runs

Next ==
    \/ \E m \in Messages : Send(m)
    \/ RequestEnds
    \/ StartDrain \/ ClaimBatch \/ RecordInput \/ Mark
    \/ SendAccepted \/ SendFailed \/ Bind \/ StartDeferred
    \/ AdoptStarted \/ ProviderCompletes
    \/ Crash

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ row \in [Messages -> {"none", "queued", "reserved", "running", "bound", "completed", "failed"}]
    /\ op.pc \in {"idle", "drain", "recorded", "mark", "send", "bind", "start"}

(* A prompt never runs twice, whatever fails. *)
RunsAtMostOnce == \A m \in Messages : runs[m] <= 1

CompletedWasRun == \A m \in Messages : row[m] = "completed" => runs[m] = 1

(* A running row belongs to a dispatch in progress or to a live turn.      *)
(* Otherwise the message shows a spinner that nothing will ever stop.      *)
RunningHasOwner ==
    \A m \in Messages :
        /\ row[m] \in {"running", "reserved"} => m \in Batch
        /\ row[m] = "bound" => m \in Batch \/ provider.lead = m

(* A queued message has something that will send it.                       *)
QueuedHasTrigger ==
    Queued # {} => op.pc # "idle" \/ pending \/ drainDue \/ ~ProviderIdle
=============================================================================
