package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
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
	ListProject(context.Context, domain.ProjectID, ...domain.SessionID) ([]domain.ReportRecord, error)
}

type reportDeliveryDiagnosticsReader interface {
	ListStuckDeliveries(context.Context) ([]domain.StuckReportDeliveryGroup, domain.ReportDeliverySummary, error)
	ListDeliveryEvents(context.Context, domain.ReportDeliveryEventFilter) ([]domain.ReportDeliveryEvent, error)
}

// ReportsController owns the /reports routes.
type ReportsController struct{ Svc ReportService }

// Register mounts report routes on r.
func (c *ReportsController) Register(r chi.Router) {
	r.Post("/reports", c.create)
	r.Get("/reports", c.list)
	r.Get("/reports/deliveries/stuck", c.listStuckDeliveries)
	r.Get("/reports/deliveries/events", c.listDeliveryEvents)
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
	var sessions []domain.SessionID
	for _, id := range r.URL.Query()["sessionId"] {
		sessions = append(sessions, domain.SessionID(id))
	}
	records, err := reader.ListProject(r.Context(), projectID, sessions...)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "REPORT_LIST_FAILED", "Unable to list reports")
		return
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
		Note: req.Note, Message: req.Message, Outputs: outputs, FollowUpID: req.FollowUpID, WaitingFor: waitingFor,
	})
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "REPORT_CREATE_FAILED", "Unable to create report")
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, CreateReportResponse{ID: rec.ID})
}

func (c *ReportsController) listStuckDeliveries(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/reports/deliveries/stuck")
		return
	}
	reader, ok := c.Svc.(reportDeliveryDiagnosticsReader)
	if !ok {
		apispec.NotImplemented(w, r, "GET", "/api/v1/reports/deliveries/stuck")
		return
	}
	groups, summary, err := reader.ListStuckDeliveries(r.Context())
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "REPORT_STUCK_LIST_FAILED", "Unable to inspect stuck report deliveries")
		return
	}
	resp := ListStuckReportDeliveriesResponse{
		Groups: make([]StuckReportDeliveryGroupResponse, len(groups)),
		Summary: ReportDeliverySummaryResponse{
			WindowDays:   summary.WindowDays,
			Total:        summary.Total,
			Acknowledged: summary.Acknowledged,
			Pending:      summary.Pending,
			Claimed:      summary.Claimed,
			Failed:       summary.Failed,
			Abandoned:    summary.Abandoned,
		},
	}
	for i, group := range groups {
		sessionIDs := make([]string, len(group.SessionIDs))
		for j, id := range group.SessionIDs {
			sessionIDs[j] = string(id)
		}
		resp.Groups[i] = StuckReportDeliveryGroupResponse{
			ProjectID:      string(group.ProjectID),
			SessionID:      string(group.SessionID),
			SessionIDs:     sessionIDs,
			ReportID:       group.ReportID,
			Recipient:      group.Recipient,
			CauseClass:     group.CauseClass,
			Cause:          group.Cause,
			Attempts:       group.Attempts,
			AgeSeconds:     group.Age.Seconds(),
			OldestReportAt: group.OldestReportAt.UTC().Format(time.RFC3339),
			Deliveries:     group.Deliveries,
			Terminal:       group.Terminal,
		}
	}
	envelope.WriteJSON(w, http.StatusOK, resp)
}

func (c *ReportsController) listDeliveryEvents(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/reports/deliveries/events")
		return
	}
	reader, ok := c.Svc.(reportDeliveryDiagnosticsReader)
	if !ok {
		apispec.NotImplemented(w, r, "GET", "/api/v1/reports/deliveries/events")
		return
	}
	q := r.URL.Query()
	limit := 0
	if rawLimit := q.Get("limit"); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed <= 0 {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "REPORT_EVENTS_LIMIT_INVALID", "limit must be a positive integer", nil)
			return
		}
		limit = parsed
	}
	events, err := reader.ListDeliveryEvents(r.Context(), domain.ReportDeliveryEventFilter{
		ReportID:  q.Get("reportId"),
		SessionID: domain.SessionID(q.Get("sessionId")),
		ProjectID: domain.ProjectID(q.Get("projectId")),
		Limit:     limit,
	})
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "REPORT_EVENTS_LIST_FAILED", "Unable to list report delivery events")
		return
	}
	resp := ListReportDeliveryEventsResponse{Events: make([]ReportDeliveryEventResponse, len(events))}
	for i, event := range events {
		resp.Events[i] = ReportDeliveryEventResponse{
			ID:         event.ID,
			ReportID:   event.ReportID,
			SessionID:  string(event.SessionID),
			ProjectID:  string(event.ProjectID),
			FromState:  string(event.FromState),
			ToState:    string(event.ToState),
			Cause:      string(event.Cause),
			Reason:     event.Reason,
			OccurredAt: event.OccurredAt.UTC(),
		}
	}
	envelope.WriteJSON(w, http.StatusOK, resp)
}
