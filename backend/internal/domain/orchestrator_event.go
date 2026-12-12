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
		CreatedAt: rec.CreatedAt,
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
	data, _ := json.Marshal(struct {
		Session SessionID
		State   ReportState
		Note    string
		Message string
		Outputs []ReportOutput
	}{rec.SessionID, rec.State, rec.Note, rec.Message, rec.Outputs})
	sum := sha256.Sum256(data)
	return string(OrchestratorEventSourceWorkerReport) + ":" + hex.EncodeToString(sum[:])
}
