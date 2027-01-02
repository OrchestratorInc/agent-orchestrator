------------------------- MODULE InterfaceTransition -------------------------
(***************************************************************************)
(* A session switching from Chat to another controller, with cancel and an *)
(* immediate second switch.                                                *)
(*                                                                         *)
(* Code: backend/internal/session_manager/interface_transition.go          *)
(* (StartInterfaceTransition, launchInterfaceTransition,                   *)
(* runInterfaceTransition, CancelInterfaceTransition, abortSourceHandoff,  *)
(* recoverInterfaceTransitions) and service/chat/controller.go             *)
(* (ArmHandoff, BeginHandoff, AbortHandoff, sendLocked).                   *)
(*                                                                         *)
(* Each transition is a durable row and a worker goroutine. The database   *)
(* allows one active row per session. The fence that stops Chat accepting  *)
(* work is one in-memory value for the session: it does not say which      *)
(* transition set it. Cancelling settles the row first, then signals the   *)
(* worker, which clears the fence whenever it gets there.                  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Transitions,
    \* A new switch waits for the previous worker to finish before it arms.
    WaitForPreviousWorker,
    \* A switch is visible to that wait from before it arms, not from after.
    RegisterBeforeArming,
    MaxSends,
    MaxCrashes

VARIABLES
    policy,   \* drain or interrupt, chosen by the user for each switch
    phase,    \* durable phase
    worker,   \* where the worker goroutine is
    fence,    \* the Chat controller's handoff value
    source,   \* the Chat controller is running
    target,   \* the new controller is running
    busy,     \* Chat has accepted work it has not finished
    killed,   \* accepted work was destroyed by stopping the source
    refused,  \* a switch failed because another switch's fence was still up
    sends,
    crashes

vars == <<policy, phase, worker, fence, source, target, busy, killed, refused, sends, crashes>>

Policies    == {"drain", "interrupt"}
Settled     == {"none", "completed", "failed", "cancelled", "recovery_required"}
Active(t)   == phase[t] \notin Settled
Cancellable == {"requested", "draining"}

Init ==
    /\ policy \in [Transitions -> Policies]
    /\ phase = [t \in Transitions |-> "none"]
    /\ worker = [t \in Transitions |-> "none"]
    /\ fence = "open"
    /\ source = TRUE
    /\ target = FALSE
    /\ busy = FALSE
    /\ killed = FALSE
    /\ refused = FALSE
    /\ sends = 0
    /\ crashes = 0

(* The unique index admits one active row per session. *)
Start(t) ==
    /\ phase[t] = "none"
    /\ source
    /\ \A u \in Transitions : ~Active(u)
    /\ phase' = [phase EXCEPT ![t] = "requested"]
    /\ worker' = [worker EXCEPT ![t] = "arming"]
    /\ UNCHANGED <<policy, fence, source, target, busy, killed, refused, sends, crashes>>

(* The worker a new switch can see in the manager's map and wait for.      *)
Registered(u) ==
    \/ worker[u] \notin {"none", "arming", "checking", "fencing", "done"}
    \/ RegisterBeforeArming /\ worker[u] \in {"checking", "fencing"}

(* launchInterfaceTransition, before the fence: wait for the last worker.  *)
Claim(t) ==
    /\ worker[t] = "arming"
    /\ WaitForPreviousWorker => \A u \in Transitions \ {t} : ~Registered(u)
    /\ worker' = [worker EXCEPT ![t] = "checking"]
    /\ UNCHANGED <<policy, phase, fence, source, target, busy, killed, refused, sends, crashes>>

(* Give up if the switch was cancelled while it waited.                    *)
Check(t) ==
    /\ worker[t] = "checking"
    /\ worker' = [worker EXCEPT ![t] = IF Active(t) THEN "fencing" ELSE "done"]
    /\ UNCHANGED <<policy, phase, fence, source, target, busy, killed, refused, sends, crashes>>

(* ArmHandoff waits for a send in progress, so a cancel can land after the *)
(* check and before the fence. The worker then arms a cancelled switch.    *)
Arm(t) ==
    /\ worker[t] = "fencing"
    /\ IF fence \in {"open", policy[t]}
       THEN /\ fence' = policy[t]
            /\ worker' = [worker EXCEPT ![t] = "preflight"]
            /\ UNCHANGED <<phase, refused>>
       ELSE /\ phase' = [phase EXCEPT ![t] = IF Active(t) THEN "failed" ELSE @]
            /\ worker' = [worker EXCEPT ![t] = "done"]
            /\ refused' = (refused \/ Active(t))
            /\ UNCHANGED fence
    /\ UNCHANGED <<policy, source, target, busy, killed, sends, crashes>>

(* Preflight passes, fails, or notices that the switch was cancelled.      *)
Preflight(t) ==
    /\ worker[t] = "preflight"
    /\ \/ /\ Active(t)
          /\ phase' = [phase EXCEPT ![t] = "draining"]
          /\ worker' = [worker EXCEPT ![t] = "begin"]
       \/ /\ worker' = [worker EXCEPT ![t] = "abort"]
          /\ UNCHANGED phase
    /\ UNCHANGED <<policy, fence, source, target, busy, killed, refused, sends, crashes>>

(* BeginHandoff arms again. Interrupt stops the running turn on purpose.   *)
Begin(t) ==
    /\ worker[t] = "begin"
    /\ IF fence \in {"open", policy[t]}
       THEN /\ fence' = policy[t]
            /\ busy' = IF policy[t] = "interrupt" THEN FALSE ELSE busy
            /\ worker' = [worker EXCEPT ![t] = "quiesce"]
       ELSE /\ worker' = [worker EXCEPT ![t] = "abort"]
            /\ UNCHANGED <<fence, busy>>
    /\ UNCHANGED <<policy, phase, source, target, killed, refused, sends, crashes>>

(* A drain waits for accepted work; either policy can see a cancellation.  *)
Quiesce(t) ==
    /\ worker[t] = "quiesce"
    /\ \/ /\ policy[t] = "interrupt" \/ ~busy
          /\ worker' = [worker EXCEPT ![t] = "commit"]
       \/ /\ ~Active(t)
          /\ worker' = [worker EXCEPT ![t] = "abort"]
    /\ UNCHANGED <<policy, phase, fence, source, target, busy, killed, refused, sends, crashes>>

(* Compare-and-swap to source_stopping. A cancelled row loses.             *)
CommitStop(t) ==
    /\ worker[t] = "commit"
    /\ IF Active(t)
       THEN /\ phase' = [phase EXCEPT ![t] = "source_stopping"]
            /\ worker' = [worker EXCEPT ![t] = "stop"]
       ELSE /\ worker' = [worker EXCEPT ![t] = "abort"]
            /\ UNCHANGED phase
    /\ UNCHANGED <<policy, fence, source, target, busy, killed, refused, sends, crashes>>

StopSource(t) ==
    /\ worker[t] = "stop"
    /\ source' = FALSE
    /\ killed' = (killed \/ busy)
    /\ busy' = FALSE
    /\ fence' = "open"
    /\ worker' = [worker EXCEPT ![t] = "start"]
    /\ UNCHANGED <<policy, phase, target, refused, sends, crashes>>

(* The target starts, or fails and the source is resumed.                  *)
StartTarget(t) ==
    /\ worker[t] = "start"
    /\ worker' = [worker EXCEPT ![t] = "done"]
    /\ \/ /\ target' = TRUE
          /\ phase' = [phase EXCEPT ![t] = "completed"]
          /\ UNCHANGED source
       \/ /\ source' = TRUE
          /\ phase' = [phase EXCEPT ![t] = "failed"]
          /\ UNCHANGED target
    /\ UNCHANGED <<policy, fence, busy, killed, refused, sends, crashes>>

(* abortSourceHandoff clears whatever fence the session has now.           *)
Abort(t) ==
    /\ worker[t] = "abort"
    /\ fence' = "open"
    /\ phase' = [phase EXCEPT ![t] = IF Active(t) THEN "failed" ELSE @]
    /\ worker' = [worker EXCEPT ![t] = "done"]
    /\ UNCHANGED <<policy, source, target, busy, killed, refused, sends, crashes>>

Cancel(t) ==
    /\ phase[t] \in Cancellable
    /\ phase' = [phase EXCEPT ![t] = "cancelled"]
    /\ UNCHANGED <<policy, worker, fence, source, target, busy, killed, refused, sends, crashes>>

Send ==
    /\ source
    /\ fence = "open"
    /\ sends < MaxSends
    /\ sends' = sends + 1
    /\ busy' = TRUE
    /\ UNCHANGED <<policy, phase, worker, fence, source, target, killed, refused, crashes>>

TurnEnds ==
    /\ busy
    /\ busy' = FALSE
    /\ UNCHANGED <<policy, phase, worker, fence, source, target, killed, refused, sends, crashes>>

(* Boot marks the active row for recovery and starts one controller.       *)
(* Work running at the crash is lost with the daemon, not by the switch.   *)
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ phase' = [t \in Transitions |-> IF Active(t) THEN "recovery_required" ELSE phase[t]]
    /\ worker' = [t \in Transitions |-> IF worker[t] = "none" THEN "none" ELSE "done"]
    /\ fence' = "open"
    /\ busy' = FALSE
    /\ IF target THEN UNCHANGED <<source, target>>
       ELSE source' = TRUE /\ target' = FALSE
    /\ UNCHANGED <<policy, killed, refused, sends>>

Step(t) ==
    \/ Claim(t) \/ Check(t) \/ Arm(t) \/ Preflight(t) \/ Begin(t) \/ Quiesce(t) \/ CommitStop(t)
    \/ StopSource(t) \/ StartTarget(t) \/ Abort(t)

Next ==
    \/ \E t \in Transitions : Start(t) \/ Step(t) \/ Cancel(t)
    \/ Send \/ TurnEnds \/ Crash

Spec ==
    /\ Init
    /\ [][Next]_vars
    /\ \A t \in Transitions : WF_vars(Step(t))
    /\ WF_vars(TurnEnds)

TypeOK ==
    /\ fence \in {"open"} \cup Policies
    /\ worker \in [Transitions -> {"none", "arming", "checking", "fencing", "preflight",
                                   "begin", "quiesce", "commit", "stop", "start", "abort", "done"}]

OneActiveTransition == Cardinality({t \in Transitions : Active(t)}) <= 1

OneController == ~(source /\ target)

(* Work Chat accepted is never destroyed by the switch. *)
NoAcceptedWorkKilled == ~killed

(* From arming to stopping the source, Chat takes nothing new. *)
FenceCoversTransition ==
    \A t \in Transitions :
        Active(t) /\ worker[t] \in {"preflight", "begin", "quiesce", "commit", "stop"} => fence # "open"

(* A switch never fails because of a switch the user already cancelled. *)
NotRefusedByCancelledSwitch == ~refused

EverySwitchSettles == \A t \in Transitions : Active(t) ~> ~Active(t)
=============================================================================
