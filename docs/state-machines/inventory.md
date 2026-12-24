# State machine inventory

Most lifecycles in the daemon are state machines that nothing declares as one: a
status column, a claim token, an in-memory flag, and the goroutines that move them.
This page lists them with their states, transitions, triggers and code, ranked by
risk. Symbols are named instead of line numbers so the page survives edits. Paths
are relative to `backend/internal/` unless they start with `backend/`.

Read against `main` at `3de35e8ca8`. [README.md](README.md) says which machines have
a TLA+ model and what the model found.

## How risk is ranked

Each machine is judged on three questions:

1. **Consequence.** Is a wrong state lost or repeated work, two agents writing one
   conversation, or only a stale label?
2. **Interleaving.** How many independent actors (HTTP requests, loops, provider
   events, boot recovery, another host) move it at once?
3. **Durability gap.** Does a transition span SQLite and something SQLite cannot
   roll back, such as a provider call, a process, or a file?

**High** means all three. **Medium** means two. **Low** means one or none.

| #   | Machine                                                   | Consequence of a wrong state             | Risk   | Model                    |
| --- | --------------------------------------------------------- | ---------------------------------------- | ------ | ------------------------ |
| 1   | [Worker report delivery](#1-worker-report-delivery)       | Orchestrator never hears about a worker  | High   | `ReportDelivery.tla`     |
| 2   | [Chat turn dispatch and queue](#2-chat-turn-dispatch-and-queue) | Prompt runs twice, or never         | High   | `ChatTurnDispatch.tla`   |
| 3   | [Interface and account transitions](#3-interface-and-account-transitions) | Accepted work killed; two controllers | High | `InterfaceTransition.tla` |
| 4   | [Session transfer between hosts](#4-session-transfer-between-hosts) | Same session live on two hosts   | High   | `SessionTransfer.tla`    |
| 5   | [Review runs](#5-review-runs)                             | Stuck or doubled reviewer                | Medium |                          |
| 6   | [Automation runs](#6-automation-runs)                     | Skipped or overlapping scheduled run     | Medium |                          |
| 7   | [Session operations and input leases](#7-session-operations-and-input-leases) | Input lands in a dying agent | Medium |                     |
| 8   | [Provider switch](#8-provider-switch)                     | Queue lost, or session with no agent     | Medium |                          |
| 9   | [Session start](#9-session-start)                         | Session stuck on "starting"              | Medium |                          |
| 10  | [Session liveness and activity](#10-session-liveness-and-activity) | Live session marked dead        | Medium |                          |
| 11  | [Chat hibernation and wake](#11-chat-hibernation-and-wake) | Queued message with no agent            | Medium |                          |
| 12  | [PR, CI and review nudges](#12-pr-ci-and-review-nudges)   | Repeated or missing nudge                | Medium |                          |
| 13  | [Usage-limit auto-resume](#13-usage-limit-auto-resume)    | Retry runs twice                         | Medium |                          |
| 14  | [Steers and edits](#14-steers-and-edits)                  | Steer delivered twice                    | Medium |                          |
| 15  | [Version moves](#15-version-moves)                        | Terminal not restarted after an update   | Medium |                          |
| 16  | [Orchestrator follow-ups](#16-orchestrator-follow-ups)    | Reminder missed or repeated              | Medium |                          |
| 17+ | [Smaller machines](#smaller-machines)                     | Stale label, retried work                | Low    |                          |

## 1. Worker report delivery

`service/report/coordinator.go`, `storage/sqlite/store/report_store.go`,
`storage/sqlite/queries/reports.sql`, `domain.ReportDeliveryState`.

States: `pending`, `claimed` (with a claim token), `acknowledged`, `failed`,
`abandoned`. A report also joins a batch (`delivery_batch_id`), whose id is the
delivery key that Chat and terminals deduplicate on.

| Transition              | Trigger                                                                        | Code                                                                     |
| ----------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| → pending               | Worker runs `ao report`, or the daemon writes a silent/routine report          | `Store.CreateReport`                                                     |
| pending → claimed       | Delivery loop, an event wake, or a user's message to a Chat orchestrator       | `Coordinator.claim`, `Store.ClaimPendingReportBatch`                     |
| claimed → acknowledged  | The orchestrator accepted the message                                          | `deliverTo`, `DeliverWake`, `AcceptPiggyback`                            |
| claimed → pending       | Refused, busy, or no orchestrator; released now or deferred with backoff       | `release`, `retryLater`, `awaitRecipient`, `ReleasePiggyback`            |
| claimed → pending       | Daemon boot                                                                    | `Store.RequeueClaimedReports`, called from `daemon/daemon.go`            |
| claimed → failed        | 24 hours old, or ten submissions nobody acknowledged                           | `Coordinator.fail`, `Store.RetryUnacknowledgedReportBatch`               |
| pending → pending, held | Project paused; clears the batch id                                            | `holdLane`, `Store.HoldPendingProjectReports`                            |
| pending → acknowledged  | Retired without a message: a newer checkpoint or done report from its worker replaced it, a repeat was counted on another report, or it was a checkpoint, waiting or silent report still riding along after 23 hours (`RideAlongLimit`). The sweep skips reports held for a pause and projects that are paused or being unpaused | `Store.RetireFilteredReport`, from `Filter.retireSuperseded` (called by `hold` and `applyDefault`) and `HealthLoop.sweepRideAlong`; `Store.AbsorbRepeatReport`, `Store.HoldRepeatReport` |
| pending → abandoned     | Subagent or its parent ended                                                   | `Store.AbandonSubagentReports`, `Store.AbandonReportsFrom`               |

So `acknowledged` does not always mean delivered. A report retired without a message
has a `filter:` claim token and no `delivered_turn_id`.

Actors: one delivery loop, the report filter, the health loop, HTTP sends, daemon boot.
Durability gap: accepting the message and acknowledging the claim are two commits,
so a crash between them relies on the receiver recognising the delivery key. Chat
recognises it even when the turn it recorded failed before the provider took it.

## 2. Chat turn dispatch and queue

`service/chat/controller.go`, `service/chat/queue.go`,
`storage/sqlite/store/conversation_store.go`, `domain.TurnState`.

States: `queued`, `running` unbound, `running` bound to a provider turn id, then
`completed`, `recovered`, `interrupted`, `failed` or `cancelled`. In memory the
controller holds `dispatchingTurnID`, `pendingTurnID`, `ackedTurnID` and a `handoff`
fence. A queue can also be held after a usage limit or a failed turn.

| Transition                | Trigger                                                         | Code                                                                       |
| ------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------- |
| → queued                  | A send, deduplicated by client message id and payload hash      | `Controller.sendLocked`, `Store.appendUserMessage`                         |
| queued → running unbound  | Direct dispatch, or a drain claiming a batch                    | `Controller.dispatch`, `Store.MarkTurnDispatching`, `Store.ClaimQueuedBatch` |
| unbound → bound           | The provider returned a turn id                                 | `Store.BindTurnToProvider`                                                 |
| bound → terminal          | Provider event                                                  | `Controller.projectUnit`, `applyCommittedTurnLifecycle`                    |
| running → failed          | Send failed, so acceptance is unknown; never resent             | `SettleRefusedBatchLead`, `Store.SettleTurnByID`                           |
| queued → cancelled        | User, a stale PR nudge, or an interrupting handoff              | `Store.CancelAllQueuedTurns`, `service/chat/queued_revalidate.go`                       |
| running → terminal        | Boot or live reconnect finds no owner                           | `Store.SettleOrphanedTurns`, `Store.SettleUnboundRunningTurn`, `Store.FailReservedQueuedBatch` |
| queued → failed           | Chat starts again after its controller died, unless the same conversation resumes and keeps its queue | `Store.SettleOrphanedTurns`                                              |

Two driver shapes matter. A normal driver runs the turn inside `SendTurn`, before
the bind. A deferred driver (ACP) prepares in `SendTurn` and runs only after the bind.

## 3. Interface and account transitions

`session_manager/interface_transition.go`, `domain/session_interface_transition.go`,
`storage/sqlite/queries/session_interface_transitions.sql`, and the Chat fence in
`service/chat/controller.go`.

Phases: `requested` → `preflighting` → `draining` → `source_stopping` →
`source_stopped` → `target_starting` → `activating` → `completed`, or `failed`,
`cancelled`, `recovery_required`. Each move is a compare-and-swap on the phase, and one
active row per session is allowed.

| Transition              | Trigger                                            | Code                                                          |
| ----------------------- | -------------------------------------------------- | ------------------------------------------------------------- |
| → requested, Chat fenced | User or an account move                           | `StartInterfaceTransition`, `launchInterfaceTransition`, `Controller.ArmHandoff` |
| phase to phase          | The transition's own worker goroutine              | `runInterfaceTransition`, `moveInterfaceTransition`            |
| → cancelled             | User, only before `source_stopping`                | `CancelInterfaceTransition`                                    |
| fence cleared           | The worker failed or was cancelled                 | `abortSourceHandoff`, `Controller.AbortHandoff`                |
| → failed with rollback  | Target did not start; the source is resumed        | `rollbackInterfaceTransition`                                  |
| → recovery_required     | Source liveness unproven, or the rollback could not restore the source | `runInterfaceTransition`, `rollbackInterfaceTransition`        |
| stays target_starting   | The target could not be confirmed stopped (`TARGET_STOP_UNCONFIRMED`); the next boot tries again | `retainUnconfirmedTransitionTarget` |
| → recovery_required     | Daemon boot                                        | `recoverInterfaceTransitions`                                  |

Messages sent meanwhile wait in `session_interface_transition_messages` and are
delivered by `startTransitionMessageDispatcher`. The Chat fence is in memory and is
keyed by session, not by transition.

## 4. Session transfer between hosts

`session_manager/transfer.go`, `storage/sqlite/queries/session_transfers.sql`,
`domain/session_transfer.go`.

Source: none → `pending` (no destination recorded) → `moved` (destination recorded).
`pending` is saved before the source agent stops and lasts until the commit, so the
agent may still be stopping, or the destination may already have the session.
Destination: a receive is keyed by `transfer-<id>` as the spawn's client request id,
with `cancelled-receives/<id>` as a tombstone file.

| Transition                | Trigger                                    | Code                                      |
| ------------------------- | ------------------------------------------ | ----------------------------------------- |
| none → pending            | Move started; the source agent stops next  | `PrepareTransfer`, `RecordPendingTransfer` |
| pending → none            | Prepare failed, or "Keep it here"          | `CancelTransfer`                          |
| destination spawned       | Client forwards the payload                | `ReceiveTransfer`, `receivedSession`      |
| destination refused       | Client cancels before giving up            | `CancelReceive`                           |
| pending → moved           | Client confirms the destination's session  | `CommitTransfer`, `FinishPendingTransfer`  |
| cleanup finished          | Commit, or the next boot                   | `retryTransferCleanup`                    |

The two hosts share no database. The client that drives the move can disappear at
any step, so every call must be repeatable.

## 5. Review runs

`review/run_lifecycle.go`, `storage/sqlite/queries/review.sql`,
`lifecycle/review_done.go`, `autoreview/coordinator.go`.

States: `queued` → `launching` → `running` → `completed`, `failed`, `cancelled` or
`superseded`, and `cancelling` → `cancelled` or `failed`. Every move goes through the
guarded `TransitionReviewRun`. Triggers are the review engine, the reviewer's own
submission, the runtime reaper's probe (`ApplyReviewerObservations`), time limits for
launch, first activity, idle and total time, cancellation, and `bootSweep`. Stops still
owed to a reviewer (`pendingStops`) are in memory and rebuilt by the boot sweep.

The "review done" notice is a second machine on the same row: none, `pending`, `sent`,
with an attempt count and backoff. After five failed sends it reads as `failed`
(`ReviewWorkerNoticeFailed`), although the row still says `pending`.
`DeliverReviewDoneNotices` reads the Chat turn of every earlier attempt before sending
again.

## 6. Automation runs

`service/automation/{service,scheduler,hook}.go`, `storage/sqlite/store/automation_store.go`.

States: `pending` → `spawning` (two-minute lease) → `running` → `completed` or `failed`.
`spawning` returns to `pending` on a retryable refusal. `Tick` creates one occurrence
per `(automation_id, scheduled_for)`, `ClaimNextAutomationRun` enforces no overlap in one
transaction, and `Reconcile` adopts or rolls back unfinished launches at boot. Manual
and webhook runs enter from HTTP; one goroutine dispatches.

## 7. Session operations and input leases

`session_manager/session_input.go`.

In memory only. At most one operation per session out of exit, resume, hibernate,
kill, restore, retire, reconcile, interface recovery and provider switch. Senders take
an input lease (`AcquireSessionInput`); an operation first refuses new leases, then
waits for the held ones. A kill waits for a running resume (`waitForResumeToEnd`). The
state disappears on restart, which is safe because its owners do too.

## 8. Provider switch

`service/chat/provider_switch.go`, `service/chat/provider_switch_cold.go`,
`session_manager/provider_switch_tui.go`.

Idle → source fenced (`BeginIdleProviderSwitchHandoff` or `BeginForcedBranchHandoff`) →
target opened → branch committed (`commitProviderSwitch`) → source closed, or the source
is reopened or restored. A message sent to another agent waits as a queued turn with
`ProviderSwitchJSON` and starts the switch when it reaches the head of the queue. The
commit is one SQLite transaction; opening and closing providers sit outside it.

## 9. Session start

`session_manager/chat_spawn_async.go`, `session_manager/manager.go`,
`domain.SessionProvisionState`.

States: `provisioning` → `ready` or `failed`; `failed` → `provisioning` on retry. The
opening prompt is queued before the background start, which prepares the worktree,
starts the controller, drains the queue and marks the row ready. The start has a
budget (`asyncChatSpawnBudget`), kill cancels it and waits (`cancelAsyncChatSpawn`), and
boot fails whatever was left (`FailInterruptedProvisioning`). A send that finds the row
no longer provisioning re-reads it and goes to the controller.

## 10. Session liveness and activity

`lifecycle/manager.go`, `observe/reaper/reaper.go`, `domain/activity.go`.

Activity: `active`, `idle`, `waiting_input`, `blocked`, `exited`, plus `is_terminated`.
Agent hooks move it through `ApplyActivitySignal`; the reaper through
`ApplyRuntimeObservation`; teardown through `MarkTerminated`. Writes are guarded by the
row revision and the runtime launch id, so a late signal from an earlier launch is
dropped. A failed or unknown probe never ends a session.

## 11. Chat hibernation and wake

`service/chat/hibernate.go`.

Awake → hibernated after ten idle minutes with no view lease; hibernated → waking →
awake on a message, a view, or a provider that must restart. `hibernateChat` takes the
controller gate and the send lock, then commits `SetSessionHibernated` against the row
revision. A failed wake settles the queued turns (`failQueuedTurns`).

## 12. PR, CI and review nudges

`lifecycle/reactions.go`, `lifecycle/nudge_revalidate.go`, `observe/scm/observer.go`.

Per PR and reaction key (`ci:`, `merge-conflict:`, `review:`, `comment:`): unseen → sent
with signature S → re-armed when the condition clears or Chat drops the queued message
(`QueuedNudgeDropped`). State is a map saved as JSON in `pr.last_nudge_signature`. One
lock per key covers check, send and record. The order is send, then record, so a crash
between them repeats a nudge once; that is a documented choice. Chat asks
`QueuedNudgeStale` before it dispatches a queued nudge.

## 13. Usage-limit auto-resume

`service/chat/usage_limit.go`.

A failed turn with a usage limit is armed → due → in flight → consumed, or disarmed with
a reason. `autoResumeInFlight` stops two scans from taking one turn, and
`retryUsageLimitTurn` rechecks consent under the controller's send lock. Consent is spent
in the same transaction that records the retry.

## 14. Steers and edits

`service/chat/steer.go`, `domain.ConversationSteerDeliveryState`,
`domain.ConversationEditDeliveryState`.

`reserved` → `accepted` or `rejected`, keyed by client message id. `reserved` is final for
automatic retry: once provider I/O may have begun, a repeat returns "uncertain" instead
of sending again.

## 15. Version moves

`session_manager/version_recovery.go`, `storage/sqlite/queries/session_version_moves.sql`.

A row exists while a terminal is being restarted on a new agent version, with a stage and
an attempt count. `recoverVersionMoves` finishes or undoes it at boot.

## 16. Orchestrator follow-ups

`service/orchestratorevent/{followups,health,unpause}.go`,
`storage/sqlite/queries/orchestrator_follow_ups.sql`.

`open` → `fired`, `canceled`, `timed_out` or `satisfied`. Every close is guarded by
`status = 'open'`, and firing a watch and marking its report is one transaction
(`FireReportWatches`). The health loop is the only timer.

## Smaller machines

| Machine                   | States                                                                  | Code                                                             |
| ------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Codex credential switch   | requested, checkpointing_source, activating_target, completed, failed   | `domain/codex_account_switch.go`, `queries/codex_account_management.sql` |
| Usage bindings            | discovering, active, finalizing, complete, partial                      | `observe/usage/coordinator.go`, `queries/usage.sql`              |
| Usage sources             | pending, active, complete, error                                        | `observe/usage/ingestor.go`                                      |
| Session search sources    | pending, active, unavailable, unsupported, no_transcript                | `domain/session_search.go`, `service/sessionsearch`              |
| Agent install jobs        | waiting_for_idle, installing, verifying, then succeeded, failed, unsupported or interrupted                    | `service/systeminstall`, `queries/agent_install_jobs.sql`        |
| Notifications             | unread, read; open, resolved, dismissed                                 | `notify/manager.go`, `queries/notifications.sql`                 |
| Merge queue entry         | queued, awaiting_checks, mergeable, unmergeable, locked                 | `domain/pr.go`; owned by the provider, AO only mirrors it        |
| Local PR facts            | open, merged, closed; merged never reverts                              | `queries/pr_actions.sql`                                         |
| Change feed               | last sequence sent                                                      | `cdc/poller.go`; database triggers write, one goroutine reads    |
| Subagent results          | due, reported                                                           | `service/subagent/watcher.go`                                    |
| Host update               | idle, updating, failed                                                  | `hostupdate/hostupdate.go`                                       |
