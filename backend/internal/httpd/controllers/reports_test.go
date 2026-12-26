package controllers_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

type fakeReportService struct {
	input   reportsvc.CreateInput
	err     error
	reports []domain.ReportRecord
	groups  []domain.StuckReportDeliveryGroup
	summary domain.ReportDeliverySummary
	events  []domain.ReportDeliveryEvent
	filter  domain.ReportDeliveryEventFilter
}

func (f *fakeReportService) ListStuckDeliveries(context.Context) ([]domain.StuckReportDeliveryGroup, domain.ReportDeliverySummary, error) {
	if f.err != nil {
		return nil, domain.ReportDeliverySummary{}, f.err
	}
	return f.groups, f.summary, nil
}

func (f *fakeReportService) ListDeliveryEvents(_ context.Context, filter domain.ReportDeliveryEventFilter) ([]domain.ReportDeliveryEvent, error) {
	f.filter = filter
	if f.err != nil {
		return nil, f.err
	}
	return f.events, nil
}

func (f *fakeReportService) ListProject(_ context.Context, projectID domain.ProjectID, sessions ...domain.SessionID) ([]domain.ReportRecord, error) {
	if f.err != nil {
		return nil, f.err
	}
	return slices.DeleteFunc(slices.Clone(f.reports), func(r domain.ReportRecord) bool {
		return len(sessions) > 0 && !slices.Contains(sessions, r.SessionID)
	}), nil
}

func (f *fakeReportService) Create(_ context.Context, input reportsvc.CreateInput) (domain.ReportRecord, error) {
	f.input = input
	if f.err != nil {
		return domain.ReportRecord{}, f.err
	}
	return domain.ReportRecord{ID: "rpt_1", SessionID: input.SessionID, ProjectID: "ao", State: input.State, Note: input.Note, Message: input.Message, Outputs: input.Outputs, CreatedAt: time.Unix(1, 0).UTC(), DeliveryState: domain.ReportPending}, nil
}

func TestReportsAPI_CreateAndEnvelope(t *testing.T) {
	svc := &fakeReportService{}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Reports: svc}, httpd.ControlDeps{}))
	defer srv.Close()
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/reports", `{"sessionId":"ao-7","state":"done","note":"finished","outputs":[{"kind":"artifact","reference":"result","label":"Result"},{"kind":"pr_reviewed","reference":"https://github.com/o/r/pull/7"}]}`)
	if status != http.StatusCreated || svc.input.SessionID != "ao-7" || svc.input.State != domain.ReportDone || svc.input.Note != "finished" || len(svc.input.Outputs) != 2 || svc.input.Outputs[0].Label != "Result" || svc.input.Outputs[1].Kind != domain.ReportOutputPRReviewed {
		t.Fatalf("status=%d body=%s svc=%+v", status, body, svc)
	}
	if string(body) != `{"id":"rpt_1"}`+"\n" {
		t.Fatalf("response body = %s", body)
	}
	svc.err = apierr.Invalid("INVALID_REPORT", "bad report", nil)
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/reports", `{"sessionId":"ao-7","state":"done","note":"x"}`)
	if status != http.StatusBadRequest || !reportContainsAll(string(body), "INVALID_REPORT", "requestId") {
		t.Fatalf("status=%d body=%s", status, body)
	}
}

func TestReportsAPI_InvalidJSON(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Reports: &fakeReportService{}}, httpd.ControlDeps{}))
	defer srv.Close()
	_, status, _ := doRequest(t, srv, "POST", "/api/v1/reports", `{"unknown":true}`)
	if status != http.StatusBadRequest {
		t.Fatalf("status=%d", status)
	}
}

func TestReportsAPI_ListIsReadOnlyProjection(t *testing.T) {
	created := time.Date(2026, 9, 14, 10, 0, 0, 0, time.UTC)
	svc := &fakeReportService{reports: []domain.ReportRecord{{
		ID: "rpt_1", SessionID: "worker", ProjectID: "ao", State: domain.ReportDone,
		Note: "finished", CreatedAt: created, RepeatCount: 2,
		Outputs: []domain.ReportOutput{{Kind: domain.ReportOutputArtifact, Reference: "opaque"}},
	}}}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Reports: svc}, httpd.ControlDeps{}))
	defer srv.Close()
	body, status, _ := doRequest(t, srv, "GET", "/api/v1/reports?projectId=ao", "")
	if status != http.StatusOK || !reportContainsAll(string(body), `"id":"rpt_1"`, `"sessionId":"worker"`, `"reference":"opaque"`, `"repeatCount":2`) {
		t.Fatalf("status=%d body=%s", status, body)
	}
	_, status, _ = doRequest(t, srv, "GET", "/api/v1/reports", "")
	if status != http.StatusBadRequest {
		t.Fatalf("missing project status=%d", status)
	}
}

func TestReportsAPI_ListFiltersBySessionAndShowsDelivery(t *testing.T) {
	svc := &fakeReportService{reports: []domain.ReportRecord{
		{ID: "rpt_1", SessionID: "w1", ProjectID: "ao", DeliveryState: domain.ReportAcknowledged, DeliveredTurnID: "turn-9"},
		{ID: "rpt_2", SessionID: "w2", ProjectID: "ao", DeliveryState: domain.ReportClaimed},
		{ID: "rpt_3", SessionID: "other", ProjectID: "ao", DeliveryState: domain.ReportPending},
	}}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Reports: svc}, httpd.ControlDeps{}))
	defer srv.Close()
	body, status, _ := doRequest(t, srv, "GET", "/api/v1/reports?projectId=ao&sessionId=w1&sessionId=w2", "")
	if status != http.StatusOK || strings.Contains(string(body), "rpt_3") || !reportContainsAll(string(body),
		`"recordsDeliveredTurn":true`, `"deliveryState":"acknowledged"`, `"deliveredTurnId":"turn-9"`, `"id":"rpt_2"`, `"deliveryState":"claimed"`) {
		t.Fatalf("status=%d body=%s", status, body)
	}
	body, _, _ = doRequest(t, srv, "GET", "/api/v1/reports?projectId=ao", "")
	if !reportContainsAll(string(body), "rpt_1", "rpt_2", "rpt_3") {
		t.Fatalf("unfiltered body=%s", body)
	}
}

func reportContainsAll(s string, values ...string) bool {
	for _, v := range values {
		if !strings.Contains(s, v) {
			return false
		}
	}
	return true
}

func TestReportsAPI_StuckDeliveriesAndEvents(t *testing.T) {
	ts := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	svc := &fakeReportService{
		groups: []domain.StuckReportDeliveryGroup{{
			ProjectID: "ao", SessionID: "ao-7", SessionIDs: []domain.SessionID{"ao-7"},
			ReportID: "rpt_1", Recipient: "no active orchestrator", CauseClass: "no_active_orchestrator",
			Cause: "project ao has no active orchestrator", Attempts: 12, Age: 2 * time.Hour,
			OldestReportAt: ts, Deliveries: 1,
		}},
		summary: domain.ReportDeliverySummary{WindowDays: 7, Total: 3, Acknowledged: 2, Pending: 1},
		events: []domain.ReportDeliveryEvent{{
			ID: 5, ReportID: "rpt_1", SessionID: "ao-7", ProjectID: "ao",
			FromState: domain.ReportClaimed, ToState: domain.ReportPending,
			Cause: domain.DeliveryCauseDeferred, Reason: "project ao has no active orchestrator",
			OccurredAt: ts,
		}},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Reports: svc}, httpd.ControlDeps{}))
	defer srv.Close()

	body, status, _ := doRequest(t, srv, "GET", "/api/v1/reports/deliveries/stuck", "")
	if status != http.StatusOK || !reportContainsAll(string(body), `"reportId":"rpt_1"`, `"causeClass":"no_active_orchestrator"`, `"acknowledged":2`) {
		t.Fatalf("stuck status=%d body=%s", status, body)
	}

	body, status, _ = doRequest(t, srv, "GET", "/api/v1/reports/deliveries/events?reportId=rpt_1&limit=25", "")
	if status != http.StatusOK || svc.filter.ReportID != "rpt_1" || svc.filter.Limit != 25 || !reportContainsAll(string(body), `"cause":"deferred"`, `"fromState":"claimed"`, `"toState":"pending"`) {
		t.Fatalf("events status=%d filter=%+v body=%s", status, svc.filter, body)
	}

	_, status, _ = doRequest(t, srv, "GET", "/api/v1/reports/deliveries/events?limit=0", "")
	if status != http.StatusBadRequest {
		t.Fatalf("invalid limit status=%d, want 400", status)
	}
}
