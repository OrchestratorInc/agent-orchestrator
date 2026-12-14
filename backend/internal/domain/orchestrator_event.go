package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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
)

// OrchestratorEventKind is what happened; the wake filter decides on it.
type OrchestratorEventKind string

// Event kinds.
const (
	OrchestratorEventCheckpoint   OrchestratorEventKind = "checkpoint"
	OrchestratorEventNeedsInput   OrchestratorEventKind = "needs_input"
	OrchestratorEventStuck        OrchestratorEventKind = "stuck"
	OrchestratorEventDone         OrchestratorEventKind = "done"
	OrchestratorEventWorkerSilent OrchestratorEventKind = "worker.silent"
	OrchestratorEventWorkersIdle  OrchestratorEventKind = "workers.idle"
	OrchestratorEventFollowUpDue  OrchestratorEventKind = "follow_up.due"
	OrchestratorEventRoutineDue   OrchestratorEventKind = "routine.due"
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

// WorkerSilentPayload is the payload of a worker.silent event.
type WorkerSilentPayload struct {
	SessionID      SessionID `json:"sessionId"`
	LastActivityAt time.Time `json:"lastActivityAt"`
}

// FollowUpDuePayload is the payload of a follow_up.due event.
type FollowUpDuePayload struct {
	FollowUpID      string    `json:"followUpId"`
	TargetSessionID SessionID `json:"targetSessionId,omitempty"`
	Instruction     string    `json:"instruction"`
	CreatedAt       time.Time `json:"createdAt"`
	// WatchState is set when a watch timed out: the state it waited for.
	WatchState string    `json:"watchState,omitempty"`
	DueAt      time.Time `json:"dueAt,omitzero"`
}

// WorkerSilentEvent is the event of a worker quiet since lastActivity.
func WorkerSilentEvent(projectID ProjectID, sessionID SessionID, lastActivity, now time.Time) OrchestratorEvent {
	payload, _ := json.Marshal(WorkerSilentPayload{SessionID: sessionID, LastActivityAt: lastActivity})
	return OrchestratorEvent{
		Source: OrchestratorEventSourceHealth, Kind: OrchestratorEventWorkerSilent, ProjectID: projectID,
		DedupeKey: "health:silent:" + string(sessionID) + ":" + lastActivity.UTC().Format(time.RFC3339Nano),
		Payload:   payload, OccurredAt: now,
	}
}

// FollowUpDueEvent is the event of a timer follow-up that is due.
func FollowUpDueEvent(f OrchestratorFollowUp, now time.Time) OrchestratorEvent {
	payload, _ := json.Marshal(FollowUpDuePayload{
		FollowUpID: f.ID, TargetSessionID: f.TargetSessionID, Instruction: f.Instruction, CreatedAt: f.CreatedAt,
		WatchState: f.MatchState, DueAt: f.DueAt,
	})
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
