package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

type fakeCloudReport struct {
	days, offset int
	timeZone     string
	hours        []domain.CloudUsageHour
}

func (f *fakeCloudReport) Report(context.Context, int, int, string, domain.ProjectID) (domain.UsageReport, error) {
	return domain.UsageReport{}, nil
}

func (f *fakeCloudReport) CloudReport(days, offset int, timeZone string, hours []domain.CloudUsageHour) (domain.UsageReport, error) {
	f.days, f.offset, f.timeZone, f.hours = days, offset, timeZone, hours
	return domain.UsageReport{
		Days: days, TimeZone: timeZone, Resolution: "day", Periods: []string{"2026-12-03"},
		Rows:     []domain.UsageReportRow{{Period: "2026-12-03", Harness: domain.HarnessClaudeCode, ModelID: "claude-opus-5-5", Events: 3, CostNanos: 42}},
		Sessions: []domain.UsageReportSession{{SessionID: "s-1", Title: "Fix the build", Tokens: 10}},
	}, nil
}

func postCloudReport(t *testing.T, c *UsageController, body string) *httptest.ResponseRecorder {
	t.Helper()
	r := chi.NewRouter()
	c.Register(r)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/usage/report/cloud", strings.NewReader(body)))
	return rec
}

func TestCloudReportRouteHandsTheHoursToTheReader(t *testing.T) {
	report := &fakeCloudReport{}
	rec := postCloudReport(t, &UsageController{Report: report}, `{"offset":1,"timeZone":"Asia/Kolkata","hours":[
		{"hour":"2026-12-03T10:00:00Z","sessionId":"s-1","sessionTitle":"Fix the build","harness":"claude-code","projectId":"p-1",
		 "upstream":"anthropic","model":"claude-opus-5-5","requests":3,"inputTokens":10,"cacheCreationInputTokens":1000,
		 "cacheCreation1hInputTokens":800,"cacheReadInputTokens":2000,"outputTokens":100,
		 "serviceTier":"fast","requestInputAboveTokens":100000}]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", rec.Code, rec.Body)
	}
	want := domain.CloudUsageHour{
		Hour: time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC), SessionID: "s-1", SessionTitle: "Fix the build",
		Harness: domain.HarnessClaudeCode, ProjectID: "p-1", Upstream: "anthropic", Model: "claude-opus-5-5", Requests: 3,
		InputTokens: 10, CacheCreationInputTokens: 1000, CacheCreation1hInputTokens: 800, CacheReadInputTokens: 2000, OutputTokens: 100,
		ServiceTier: "fast", RequestInputAboveTokens: 100_000,
	}
	if report.days != 7 || report.offset != 1 || report.timeZone != "Asia/Kolkata" || len(report.hours) != 1 ||
		!report.hours[0].Hour.Equal(want.Hour) {
		t.Fatalf("read %d days, offset %d, in %q: %+v", report.days, report.offset, report.timeZone, report.hours)
	}
	got := report.hours[0]
	got.Hour = want.Hour
	if got != want {
		t.Fatalf("hour = %+v, want %+v", got, want)
	}
	var out UsageReportResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Rows) != 1 || out.Rows[0].Model != "claude-opus-5-5" || out.Rows[0].CostNanos != 42 ||
		len(out.Sessions) != 1 || out.Sessions[0].Title != "Fix the build" {
		t.Fatalf("response = %+v", out)
	}
}

func TestCloudReportRouteRefusesBadInput(t *testing.T) {
	if rec := postCloudReport(t, &UsageController{Report: &fakeCloudReport{}}, `{"hours":`); rec.Code != http.StatusBadRequest {
		t.Fatalf("bad JSON: status = %d", rec.Code)
	}
	if rec := postCloudReport(t, &UsageController{}, `{"hours":[]}`); rec.Code != http.StatusNotImplemented {
		t.Fatalf("no reader: status = %d", rec.Code)
	}
	report := &fakeCloudReport{}
	for _, row := range []string{
		`{"sessionId":"s-1","upstream":"anthropic","model":"m","requests":1,"inputTokens":5}`,
		`{"hour":"2026-12-03T10:00:00Z","upstream":"anthropic","model":"m","requests":1,"inputTokens":5}`,
	} {
		rec := postCloudReport(t, &UsageController{Report: report}, `{"hours":[`+row+`]}`)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "USAGE_CLOUD_HOUR_INVALID") {
			t.Fatalf("%s: status = %d, body %s", row, rec.Code, rec.Body)
		}
	}
	if report.hours != nil {
		t.Fatalf("an invalid row reached the reader: %+v", report.hours)
	}
	if rec := postCloudReport(t, &UsageController{Report: report}, `{"hours":[]}`); rec.Code != http.StatusOK {
		t.Fatalf("no hours: status = %d", rec.Code)
	}
}
