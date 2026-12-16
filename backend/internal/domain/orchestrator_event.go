package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"
)

// OrchestratorEvent is one V2 input that may wake an orchestrator, whatever produced it.
type OrchestratorEvent struct {
	Source    OrchestratorEventSource
	Kind      OrchestratorEventKind
	ProjectID ProjectID
	// DedupeKey is equal for exact repeats of the same input.
	DedupeKey  string
	Payload    json.RawMessage
	OccurredAt time.Time
}

// OrchestratorEventSource is what produced an event.
type OrchestratorEventSource string

// Event sources.
const (
	OrchestratorEventSourceWorkerReport OrchestratorEventSource = "worker_report"
	OrchestratorEventSourceHealth       OrchestratorEventSource = "health"
	OrchestratorEventSourceFollowUp     OrchestratorEventSource = "follow_up"
	OrchestratorEventSourceRoutine      OrchestratorEventSource = "routine"
	OrchestratorEventSourceExternal     OrchestratorEventSource = "external"
)

// OrchestratorEventKind is what happened; the wake filter decides on it.
type OrchestratorEventKind string

// Event kinds.
const (
	OrchestratorEventCheckpoint    OrchestratorEventKind = "checkpoint"
	OrchestratorEventNeedsInput    OrchestratorEventKind = "needs_input"
	OrchestratorEventStuck         OrchestratorEventKind = "stuck"
	OrchestratorEventDone          OrchestratorEventKind = "done"
	OrchestratorEventWaiting       OrchestratorEventKind = "waiting"
	OrchestratorEventSilent        OrchestratorEventKind = "silent"
	OrchestratorEventWorkersIdle   OrchestratorEventKind = "workers.idle"
	OrchestratorEventFollowUpDue   OrchestratorEventKind = "follow_up.due"
	OrchestratorEventScheduledTick OrchestratorEventKind = "scheduled.tick"
	OrchestratorEventRoutineWorker OrchestratorEventKind = "routine.worker"
	OrchestratorEventUnpaused      OrchestratorEventKind = "orchestrator.unpaused"
	OrchestratorEventObjective     OrchestratorEventKind = "orchestrator.objective_changed"
)

// ReportEventPayload is the payload of a worker report's event.
type ReportEventPayload struct {
	ReportID        string              `json:"reportId"`
	SessionID       SessionID           `json:"sessionId"`
	TargetSessionID SessionID           `json:"targetSessionId,omitempty"`
	State           ReportState         `json:"state,omitempty"`
	Note            string              `json:"note,omitempty"`
	Message         string              `json:"message,omitempty"`
	Outputs         []ReportEventOutput `json:"outputs,omitempty"`
	FollowUpID      string              `json:"followUpId,omitempty"`
	CreatedAt       time.Time           `json:"createdAt"`
}

// ReportEventOutput is one report output in an event payload.
type ReportEventOutput struct {
	Kind      ReportOutputKind `json:"kind"`
	Reference string           `json:"reference"`
	Label     string           `json:"label,omitempty"`
}

// ReportEventKind is a report's event kind: its state, or checkpoint when it has none.
func ReportEventKind(state ReportState) OrchestratorEventKind {
	switch state {
	case ReportNeedsInput:
		return OrchestratorEventNeedsInput
	case ReportStuck:
		return OrchestratorEventStuck
	case ReportDone:
		return OrchestratorEventDone
	case ReportWaiting:
		return OrchestratorEventWaiting
	case ReportSilent:
		return OrchestratorEventSilent
	default:
		return OrchestratorEventCheckpoint
	}
}

// EventFromReport is the event of a stored worker report.
func EventFromReport(rec ReportRecord) (OrchestratorEvent, error) {
	outputs := make([]ReportEventOutput, 0, len(rec.Outputs))
	for _, o := range rec.Outputs {
		outputs = append(outputs, ReportEventOutput(o))
	}
	payload, err := json.Marshal(ReportEventPayload{
		ReportID: rec.ID, SessionID: rec.SessionID, TargetSessionID: rec.TargetSessionID,
		State: rec.State, Note: rec.Note, Message: rec.Message, Outputs: outputs,
		FollowUpID: rec.FollowUpID, CreatedAt: rec.CreatedAt,
	})
	if err != nil {
		return OrchestratorEvent{}, err
	}
	return OrchestratorEvent{
		Source:     OrchestratorEventSourceWorkerReport,
		Kind:       ReportEventKind(rec.State),
		ProjectID:  rec.ProjectID,
		DedupeKey:  reportDedupeKey(rec),
		Payload:    payload,
		OccurredAt: rec.CreatedAt,
	}, nil
}

func reportDedupeKey(rec ReportRecord) string {
	if len(rec.Outputs) == 0 {
		rec.Outputs = nil
	}
	data, _ := json.Marshal(struct {
		Session SessionID
		State   ReportState
		Note    string
		Message string
		Outputs []ReportOutput
		Watch   string `json:",omitempty"`
	}{rec.SessionID, rec.State, rec.Note, rec.Message, rec.Outputs, rec.FollowUpID})
	sum := sha256.Sum256(data)
	return string(OrchestratorEventSourceWorkerReport) + ":" + hex.EncodeToString(sum[:])
}

// FollowUpDuePayload is the payload of a follow_up.due event.
type FollowUpDuePayload struct {
	FollowUpID      string    `json:"followUpId"`
	TargetSessionID SessionID `json:"targetSessionId,omitempty"`
	Instruction     string    `json:"instruction"`
	CreatedAt       time.Time `json:"createdAt"`
	// WatchState is set when a watch timed out: the state it waited for, or the external kinds.
	WatchState string `json:"watchState,omitempty"`
	// Subject is set when an external watch timed out: the item it watched.
	Subject string    `json:"subject,omitempty"`
	DueAt   time.Time `json:"dueAt,omitzero"`
	// User is set on a follow-up with the user; Event is the event it waited for.
	User        bool          `json:"user,omitempty"`
	Event       FollowUpEvent `json:"event,omitempty"`
	Unless      bool          `json:"unless,omitempty"`
	Attempt     int           `json:"attempt,omitempty"`
	MaxAttempts int           `json:"maxAttempts,omitempty"`
}

// FollowUpDueEvent is the event of a timer follow-up that is due.
func FollowUpDueEvent(f OrchestratorFollowUp, now time.Time) OrchestratorEvent {
	payload, _ := json.Marshal(FollowUpDuePayloadOf(f))
	return OrchestratorEvent{
		Source: OrchestratorEventSourceFollowUp, Kind: OrchestratorEventFollowUpDue, ProjectID: f.ProjectID,
		DedupeKey: "follow_up:" + f.ID, Payload: payload, OccurredAt: now,
	}
}

// WorkersIdlePayload is the payload of a workers.idle event.
type WorkersIdlePayload struct {
	LastReportID string `json:"lastReportId"`
	DoneReports  int    `json:"doneReports"`
}

// WorkersIdleEvent is the event of a project with no worker running and done reports waiting.
func WorkersIdleEvent(projectID ProjectID, lastReportID string, doneReports int, now time.Time) OrchestratorEvent {
	payload, _ := json.Marshal(WorkersIdlePayload{LastReportID: lastReportID, DoneReports: doneReports})
	return OrchestratorEvent{
		Source: OrchestratorEventSourceHealth, Kind: OrchestratorEventWorkersIdle, ProjectID: projectID,
		DedupeKey: "health:idle:" + lastReportID, Payload: payload, OccurredAt: now,
	}
}

// Filter reasons of a V2 done report.
const (
	ReportReasonWatchFired     = "watch fired"
	ReportReasonTimerSatisfied = "timer satisfied early"
	ReportReasonNoWatch        = "no watch, ride along"
	ReportReasonDigest         = "sent to the digest"
)

// ReportHeldPaused is the filter reason of a report held while its orchestrator is paused.
const ReportHeldPaused = "held: paused"

// ReportStuckCooldownPrefix starts the filter reason of a stuck repeat waiting out its cooldown; a pause holds it like a wake.
const ReportStuckCooldownPrefix = "cooldown: "

// ReportHeldUntil is the available_at of a held report, so the report coordinator never finds it due.
var ReportHeldUntil = time.Date(2200, 1, 1, 0, 0, 0, 0, time.UTC)

// RoutineDue is one routine that came due.
type RoutineDue struct {
	RoutineID   string    `json:"routineId"`
	Name        string    `json:"name"`
	Instruction string    `json:"instruction"`
	DueAt       time.Time `json:"dueAt"`
	// ScheduledFor is DueAt as the user reads it, in the machine's time zone.
	ScheduledFor string `json:"scheduledFor,omitempty"`
	// LateBecause is set on a run that starts well after its time: RoutineLateNotRunning or RoutineLatePaused.
	LateBecause string `json:"lateBecause,omitempty"`
}

// Why a routine run is late.
const (
	RoutineLateNotRunning = "not_running"
	RoutineLatePaused     = "paused"
)

// LateText says why a run is late, or "" when it is on time.
func (r RoutineDue) LateText() string {
	switch r.LateBecause {
	case RoutineLatePaused:
		return "it was due at " + r.ScheduledFor + " and runs late because you were paused"
	case RoutineLateNotRunning:
		return "it was due at " + r.ScheduledFor + " and runs late because Orchestrator wasn't running then"
	}
	return ""
}

// ScheduledTickPayload is the payload of a scheduled.tick event: every routine of the project due on one tick.
type ScheduledTickPayload struct {
	Routines []RoutineDue `json:"routines"`
}

// ScheduledTickEvent is the event of routines due together; each routine's key is its id and due time.
func ScheduledTickEvent(projectID ProjectID, routines []RoutineDue, now time.Time) OrchestratorEvent {
	payload, _ := json.Marshal(ScheduledTickPayload{Routines: routines})
	keys := make([]string, len(routines))
	for i, r := range routines {
		keys[i] = routineDueKey(r)
	}
	return OrchestratorEvent{
		Source: OrchestratorEventSourceRoutine, Kind: OrchestratorEventScheduledTick, ProjectID: projectID,
		DedupeKey: "routine:" + strings.Join(keys, ","), Payload: payload, OccurredAt: now,
	}
}

func routineDueKey(r RoutineDue) string {
	return r.RoutineID + "@" + r.DueAt.UTC().Format(time.RFC3339)
}

// HeldReportSummary counts one worker's held reports in one state.
type HeldReportSummary struct {
	SessionID SessionID   `json:"sessionId"`
	State     ReportState `json:"state"`
	Count     int         `json:"count"`
}

// FiredWatch is an event watch a held report matched.
type FiredWatch struct {
	FollowUpID  string      `json:"followUpId"`
	SessionID   SessionID   `json:"sessionId"`
	ReportID    string      `json:"reportId"`
	ReportState ReportState `json:"reportState"`
	Instruction string      `json:"instruction"`
	Conditional bool        `json:"conditional,omitempty"`
}

// HeldExternalSummary counts the external events held for one subject.
type HeldExternalSummary struct {
	Subject string `json:"subject"`
	Count   int    `json:"count"`
}

// UnpausedPayload is everything held while an orchestrator was paused.
type UnpausedPayload struct {
	Reports   []HeldReportSummary   `json:"reports,omitempty"`
	Watches   []FiredWatch          `json:"watches,omitempty"`
	FollowUps []FollowUpDuePayload  `json:"followUps,omitempty"`
	Routines  []RoutineDue          `json:"routines,omitempty"`
	External  []HeldExternalSummary `json:"external,omitempty"`
}

// Empty reports that nothing was held.
func (p UnpausedPayload) Empty() bool {
	return len(p.Reports) == 0 && len(p.Watches) == 0 && len(p.FollowUps) == 0 && len(p.Routines) == 0 && len(p.External) == 0
}

// UnpausedEvent is the one wake that delivers what was held while paused.
func UnpausedEvent(projectID ProjectID, p UnpausedPayload, now time.Time) OrchestratorEvent {
	payload, _ := json.Marshal(p)
	sum := sha256.Sum256(payload)
	return OrchestratorEvent{
		Source: OrchestratorEventSourceHealth, Kind: OrchestratorEventUnpaused, ProjectID: projectID,
		DedupeKey: "unpaused:" + string(projectID) + ":" + hex.EncodeToString(sum[:8]), Payload: payload, OccurredAt: now,
	}
}

// FollowUpDuePayloadOf is the payload a due timer or timed-out watch wakes with.
func FollowUpDuePayloadOf(f OrchestratorFollowUp) FollowUpDuePayload {
	p := FollowUpDuePayload{
		FollowUpID: f.ID, TargetSessionID: f.TargetSessionID, Instruction: f.Instruction, CreatedAt: f.CreatedAt,
		DueAt: f.DueAt,
	}
	if f.Kind == FollowUpEventWatch {
		p.WatchState = f.MatchState
		if f.External() {
			p.WatchState, p.Subject = f.MatchKind, f.MatchSubject
		}
	}
	if f.ForUser() {
		p.User, p.Event, p.Unless = true, f.MatchEvent, f.FireMode == FollowUpUnlessEventBy
		p.Attempt, p.MaxAttempts = f.Attempts+1, f.MaxAttempts
	}
	return p
}

// Reasons a routine.worker event wakes the orchestrator.
const (
	RoutineWorkerWaiting  = "waiting"
	RoutineWorkerTimedOut = "timed_out"
)

// RoutineWorkerPayload is the payload of a routine.worker event: a hidden routine worker needs the orchestrator.
type RoutineWorkerPayload struct {
	SessionID SessionID `json:"sessionId"`
	Name      string    `json:"name"`
	Reason    string    `json:"reason"`
	Since     time.Time `json:"since"`
}

// RoutineWorkerEvent is the event of a hidden routine worker waiting on an answer, or running too long.
func RoutineWorkerEvent(projectID ProjectID, p RoutineWorkerPayload, now time.Time) OrchestratorEvent {
	payload, _ := json.Marshal(p)
	return OrchestratorEvent{
		Source: OrchestratorEventSourceRoutine, Kind: OrchestratorEventRoutineWorker, ProjectID: projectID,
		DedupeKey: "routine_worker:" + string(p.SessionID) + ":" + p.Reason + ":" + p.Since.UTC().Format(time.RFC3339Nano),
		Payload:   payload, OccurredAt: now,
	}
}

// ObjectiveID names one version of an objective, so what was set up for it can be told apart from what came later; "" when there is none.
func ObjectiveID(objective string) string {
	objective = strings.TrimSpace(objective)
	if objective == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(objective))
	return "obj_" + hex.EncodeToString(sum[:6])
}

// ObjectiveSubscription is a subscription set up for an earlier objective.
type ObjectiveSubscription struct {
	ID        string `json:"id"`
	Connector string `json:"connector"`
	Target    string `json:"target"`
}

// ObjectiveChangedPayload is the payload of an orchestrator.objective_changed event.
type ObjectiveChangedPayload struct {
	Previous    string `json:"previous,omitempty"`
	Objective   string `json:"objective,omitempty"`
	ObjectiveID string `json:"objectiveId,omitempty"`
	// Earlier lists open subscriptions set up for another objective.
	Earlier []ObjectiveSubscription `json:"earlier,omitempty"`
}

// ObjectiveChangedEvent is the wake that tells an orchestrator its objective changed.
func ObjectiveChangedEvent(projectID ProjectID, p ObjectiveChangedPayload, now time.Time) OrchestratorEvent {
	payload, _ := json.Marshal(p)
	return OrchestratorEvent{
		Source: OrchestratorEventSourceHealth, Kind: OrchestratorEventObjective, ProjectID: projectID,
		DedupeKey: "objective:" + string(projectID) + ":" + ObjectiveID(p.Previous) + ">" + p.ObjectiveID, Payload: payload, OccurredAt: now,
	}
}
