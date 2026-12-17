package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// ReportService is the controller-facing report creation contract.
type ReportService interface {
	Create(context.Context, reportsvc.CreateInput) (domain.ReportRecord, error)
}

type reportProjectReader interface {
	ListProject(context.Context, domain.ProjectID) ([]domain.ReportRecord, error)
}

type reportEscalator interface {
	Escalate(context.Context, domain.SessionID) error
}

// ReportsController owns the /reports routes.
type ReportsController struct{ Svc ReportService }

// Register mounts report routes on r.
func (c *ReportsController) Register(r chi.Router) {
	r.Post("/reports", c.create)
	r.Get("/reports", c.list)
	r.Post("/sessions/{sessionId}/escalate", c.escalate)
}

// escalate hands a worker's open question from its orchestrator to the user.
func (c *ReportsController) escalate(w http.ResponseWriter, r *http.Request) {
	escalator, ok := c.Svc.(reportEscalator)
	if !ok {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/escalate")
		return
	}
	if err := escalator.Escalate(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId"))); err != nil {
		envelope.WriteErrorWithCode(w, r, err, "REPORT_ESCALATE_FAILED", "Unable to escalate the question")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ReportsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/reports")
		return
	}
	reader, ok := c.Svc.(reportProjectReader)
	if !ok {
		apispec.NotImplemented(w, r, "GET", "/api/v1/reports")
		return
	}
	projectID := domain.ProjectID(r.URL.Query().Get("projectId"))
	if projectID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "REPORT_PROJECT_REQUIRED", "Project id is required", nil)
		return
	}
	records, err := reader.ListProject(r.Context(), projectID)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "REPORT_LIST_FAILED", "Unable to list reports")
		return
	}
	if sessions := r.URL.Query()["sessionId"]; len(sessions) > 0 {
		records = slices.DeleteFunc(records, func(rec domain.ReportRecord) bool {
			return !slices.Contains(sessions, string(rec.SessionID))
		})
	}
	response := ListReportsResponse{Reports: make([]ReportResponse, len(records)), RecordsDeliveredTurn: true}
	for i, record := range records {
		outputs := make([]ReportOutputResponse, len(record.Outputs))
		for j, output := range record.Outputs {
			outputs[j] = ReportOutputResponse{Kind: string(output.Kind), Reference: output.Reference, Label: output.Label}
		}
		response.Reports[i] = ReportResponse{
			ID: record.ID, SessionID: string(record.SessionID), ProjectID: string(record.ProjectID),
			State: string(record.State), Note: record.Note, Message: record.Message,
			Outputs: outputs, CreatedAt: record.CreatedAt, RepeatCount: record.RepeatCount,
			DeliveryState: string(record.DeliveryState), DeliveredTurnID: record.DeliveredTurnID,
		}
	}
	envelope.WriteJSON(w, http.StatusOK, response)
}

func (c *ReportsController) create(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/reports")
		return
	}
	var req CreateReportRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	outputs := make([]domain.ReportOutput, len(req.Outputs))
	for i, output := range req.Outputs {
		outputs[i] = domain.ReportOutput{Kind: domain.ReportOutputKind(output.Kind), Reference: output.Reference, Label: output.Label}
	}
	var waitingFor time.Duration
	if req.WaitingFor != "" {
		d, err := time.ParseDuration(req.WaitingFor)
		if err != nil || d <= 0 {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "REPORT_WAITING_FOR_INVALID", "waitingFor must be a duration such as 30m", nil)
			return
		}
		waitingFor = d
	}
	rec, err := c.Svc.Create(r.Context(), reportsvc.CreateInput{
		SessionID: domain.SessionID(req.SessionID), State: domain.ReportState(req.State),
		Note: req.Note, Message: req.Message, Outputs: outputs, FollowUpID: req.FollowUpID, WaitingFor: waitingFor, For: domain.ReportAudience(req.For),
	})
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "REPORT_CREATE_FAILED", "Unable to create report")
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, CreateReportResponse{ID: rec.ID})
}
