package controllers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	agentcaller "github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudsuggest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
)

type recordingBudget struct{ asked []domain.BudgetRequest }

func (s *recordingBudget) Budget(_ context.Context, req domain.BudgetRequest) (orchestratorbudget.Budget, error) {
	s.asked = append(s.asked, req)
	if req.ProjectID == "gone" {
		return orchestratorbudget.Budget{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	return orchestratorbudget.Budget{ProjectID: string(req.ProjectID)}, nil
}

func TestBudgetRoute(t *testing.T) {
	post := func(svc controllers.BudgetService, body string, caller access.Caller) *httptest.ResponseRecorder {
		r := chi.NewRouter()
		(&controllers.BudgetController{Svc: svc}).Register(r)
		req := httptest.NewRequest(http.MethodPost, "/budget", strings.NewReader(body))
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req.WithContext(agentcaller.With(access.WithCaller(req.Context(), caller), "mer-7")))
		return rec
	}
	if rec := post(nil, `{}`, access.Caller{}); rec.Code != http.StatusNotImplemented {
		t.Errorf("no service: %d", rec.Code)
	}
	held := access.Caller{Kind: access.CallerToken, Grant: &access.Grant{Level: access.LevelRead, Projects: []string{"mer"}}}
	wide := access.Caller{Kind: access.CallerToken, Grant: &access.Grant{Level: access.LevelRead}}
	for _, tc := range []struct {
		name, body  string
		caller      access.Caller
		status      int
		projectOnly bool
	}{
		{"every project", `{}`, access.Caller{}, http.StatusOK, false},
		{"a plan and a field from a newer CLI", `{"projectId":"mer","later":1,"cloudBilling":{"readAt":"2026-12-24T10:00:00Z","summary":{"plan":"pro","new":{}}}}`, access.Caller{}, http.StatusOK, false},
		{"a token held to a project", `{"projectId":"mer"}`, held, http.StatusOK, true},
		{"a token for every project", `{"projectId":"mer"}`, wide, http.StatusOK, false},
		{"the body cannot say who asks", `{"projectOnly":true,"ProjectOnly":true,"caller":"mer-1","Caller":"mer-1"}`, access.Caller{}, http.StatusOK, false},
		{"unknown project", `{"projectId":"gone"}`, access.Caller{}, http.StatusNotFound, false},
	} {
		svc := &recordingBudget{}
		if rec := post(svc, tc.body, tc.caller); rec.Code != tc.status || len(svc.asked) != 1 || svc.asked[0].ProjectOnly != tc.projectOnly || svc.asked[0].Caller != "mer-7" {
			t.Errorf("%s: %d %s, asked %+v", tc.name, rec.Code, rec.Body, svc.asked)
		}
	}
	for name, body := range map[string]string{
		"not JSON": `{`, "unknown problem": `{"cloudBillingProblem":"<b>x</b>"}`, "a bad time": `{"cloudBilling":{"readAt":"yesterday"}}`, "too large": `{"projectId":"` + strings.Repeat("x", 70<<10) + `"}`,
	} {
		svc := &recordingBudget{}
		if rec := post(svc, body, access.Caller{}); rec.Code != http.StatusBadRequest || len(svc.asked) != 0 {
			t.Errorf("%s: %d, asked %d times", name, rec.Code, len(svc.asked))
		}
	}
}

func TestCloudSuggestionStateKeepsThePlanForTheBudget(t *testing.T) {
	broker := cloudsuggest.NewBroker()
	if _, _, ok := broker.LastReport(); ok {
		t.Error("a new broker has a report")
	}
	withBilling := strings.Replace(cloudStateBody, `"sessions":`, `"cloudBilling":{"readAt":"2026-12-24T10:00:00Z","summary":{"plan":"pro","from":"a newer Cloud"},
"machinesRead":true,"machines":[{"sessionId":"c-1","idleSince":"2026-12-24T07:00:00Z"}]},"sessions":`, 1)
	for _, tc := range []struct {
		body    string
		billing bool
	}{{withBilling, true}, {cloudStateBody, false}} {
		if rec := serveCloud(t, broker, http.MethodPut, "/desktop/cloud-suggestions/state", tc.body, ""); rec.Code != http.StatusNoContent {
			t.Fatalf("report: %d %s", rec.Code, rec.Body)
		}
		report, at, ok := broker.LastReport()
		if !ok || time.Since(at) > time.Minute || !report.Signals.SignedIn || (report.Billing != nil) != tc.billing {
			t.Fatalf("last report = %+v at %v, billing wanted %v", report, at, tc.billing)
		}
		if tc.billing && (!strings.Contains(string(report.Billing.Summary), `"plan":"pro"`) || len(report.Billing.Machines) != 1) {
			t.Errorf("billing = %+v", report.Billing)
		}
	}
}
