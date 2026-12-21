--------------------------- MODULE SessionTransfer ---------------------------
(***************************************************************************)
(* Moving one session to another computer.                                 *)
(*                                                                         *)
(* Code: backend/internal/session_manager/transfer.go (PrepareTransfer,    *)
(* ReceiveTransfer, CancelReceive, CancelTransfer, CommitTransfer) and     *)
(* backend/internal/service/session/host_move.go (hostMover.move,          *)
(* blockReceive, cancelAndResume, CancelHostMove).                         *)
(*                                                                         *)
(* The two hosts share nothing. The mover calls both and may stop at any   *)
(* step. A receive can arrive late or twice. The source's pending mark and *)
(* the destination's session and refusal file survive restarts.            *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    \* A repeated move whose prepare fails asks the destination to refuse the
    \* transfer before the source resumes.
    AskWhenPrepareFails,
    MaxAttempts,
    MaxCrashes

VARIABLES
    mark,       \* source: none, pending or moved
    running,    \* the agent runs on the source
    payload,    \* the prepared files are still on the source
    dest,       \* destination session: none, live or ended
    refusing,   \* the destination refuses this transfer from now on
    inflight,   \* a receive was sent and may still arrive
    mover,      \* what the mover does next
    attempts,
    crashes

vars == <<mark, running, payload, dest, refusing, inflight, mover, attempts, crashes>>

Init ==
    /\ mark = "none"
    /\ running = TRUE
    /\ payload = FALSE
    /\ dest = "none"
    /\ refusing = FALSE
    /\ inflight = FALSE
    /\ mover = "idle"
    /\ attempts = 0
    /\ crashes = 0

(* A new move, or the same one repeated with its transfer id.              *)
StartMove ==
    /\ mover = "idle"
    /\ mark # "moved"
    /\ attempts < MaxAttempts
    /\ attempts' = attempts + 1
    /\ mover' = "prepare"
    /\ UNCHANGED <<mark, running, payload, dest, refusing, inflight, crashes>>

Prepare ==
    /\ mover = "prepare"
    /\ \/ /\ mark' = "pending"
          /\ running' = FALSE
          /\ payload' = TRUE
          /\ mover' = "receive"
       \/ /\ mark = "none"          \* a first failure releases its own mark
          /\ running' = FALSE
          /\ mover' = "cancel"
          /\ UNCHANGED <<mark, payload>>
       \/ /\ mark = "pending"       \* a repeated export keeps it
          /\ ~payload
          /\ mover' = IF AskWhenPrepareFails THEN "block" ELSE "cancel"
          /\ UNCHANGED <<mark, running, payload>>
    /\ UNCHANGED <<dest, refusing, inflight, attempts, crashes>>

SendReceive ==
    /\ mover = "receive"
    /\ inflight' = TRUE
    /\ mover' = "answer"
    /\ UNCHANGED <<mark, running, payload, dest, refusing, attempts, crashes>>

(* The transfer id makes a repeat return the first session.                *)
ReceiveArrives ==
    /\ inflight
    /\ \/ inflight' = FALSE
       \/ UNCHANGED inflight
    /\ dest' = IF dest = "none" /\ ~refusing THEN "live" ELSE dest
    /\ UNCHANGED <<mark, running, payload, refusing, mover, attempts, crashes>>

Answer ==
    /\ mover = "answer"
    /\ \/ /\ dest = "live"
          /\ mover' = "commit"
       \/ /\ dest = "none"          \* refused, nothing started there
          /\ mover' = "block"
       \/ mover' = "idle"           \* no answer: the move stays pending
    /\ UNCHANGED <<mark, running, payload, dest, refusing, inflight, attempts, crashes>>

(* CancelReceive refuses while a session lives there. No answer is a no.   *)
Block ==
    /\ mover = "block"
    /\ \/ /\ dest # "live"
          /\ refusing' = TRUE
          /\ mover' = "cancel"
       \/ /\ mover' = "idle"
          /\ UNCHANGED refusing
    /\ UNCHANGED <<mark, running, payload, dest, inflight, attempts, crashes>>

CancelAndResume ==
    /\ mover = "cancel"
    /\ mark' = "none"
    /\ payload' = FALSE
    /\ running' = TRUE
    /\ mover' = "idle"
    /\ UNCHANGED <<dest, refusing, inflight, attempts, crashes>>

Commit ==
    /\ mover = "commit"
    /\ mark = "pending"
    /\ mark' = "moved"
    /\ payload' = FALSE
    /\ mover' = "idle"
    /\ UNCHANGED <<running, dest, refusing, inflight, attempts, crashes>>

KeepItHere ==
    /\ mover = "idle"
    /\ mark = "pending"
    /\ mover' = "block"
    /\ UNCHANGED <<mark, running, payload, dest, refusing, inflight, attempts, crashes>>

(* Resuming is refused while the session is moving or has moved.           *)
UserResumes ==
    /\ mark = "none"
    /\ mover = "idle"
    /\ running' = TRUE
    /\ UNCHANGED <<mark, payload, dest, refusing, inflight, mover, attempts, crashes>>

FilesExpire ==
    /\ payload
    /\ mover = "idle"
    /\ payload' = FALSE
    /\ UNCHANGED <<mark, running, dest, refusing, inflight, mover, attempts, crashes>>

DestinationEnds ==
    /\ dest = "live"
    /\ dest' = "ended"
    /\ UNCHANGED <<mark, running, payload, refusing, inflight, mover, attempts, crashes>>

SourceCrash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ mover' = "idle"
    /\ running' = FALSE
    /\ UNCHANGED <<mark, payload, dest, refusing, inflight, attempts>>

Next ==
    \/ StartMove \/ Prepare \/ SendReceive \/ ReceiveArrives \/ Answer \/ Block
    \/ CancelAndResume \/ Commit \/ KeepItHere \/ UserResumes \/ FilesExpire
    \/ DestinationEnds \/ SourceCrash

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ mark \in {"none", "pending", "moved"}
    /\ dest \in {"none", "live", "ended"}
    /\ mover \in {"idle", "prepare", "receive", "answer", "block", "cancel", "commit"}

NeverLiveOnBothHosts == ~(running /\ dest = "live")

MovedMeansReceived == mark = "moved" => dest # "none"
=============================================================================
