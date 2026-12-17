package httpd

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func v2GuardedRouter(mode domain.OrchestratorMode, kinds map[string]domain.SessionKind) http.Handler {
	r := chi.NewRouter()
	r.Use(caller.Middleware)
	guard := &v2OrchestratorGuard{
		routes: r,
		mode:   func(context.Context) domain.OrchestratorMode { return mode },
		orchestrator: func(_ context.Context, id domain.SessionID) bool {
			return kinds[string(id)] == domain.KindOrchestrator
		},
	}
	r.Use(guard.middleware)
	ok := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }
	r.Route("/api/v1", func(r chi.Router) {
		r.Get("/automations", ok)
		r.Post("/automations", ok)
		r.Get("/automations/{automationId}", ok)
		r.Patch("/automations/{automationId}", ok)
		r.Delete("/automations/{automationId}", ok)
		r.Get("/automations/{automationId}/runs", ok)
		r.Post("/automations/{automationId}/run", ok)
		r.Get("/sessions", ok)
	})
	r.Post("/hooks/{hookKey}", ok)
	return r
}

func TestV2OrchestratorGuardRefusesAutomations(t *testing.T) {
	kinds := map[string]domain.SessionKind{"orch-1": domain.KindOrchestrator, "worker-1": domain.KindWorker}
	automationCalls := []struct{ method, path string }{
		{http.MethodGet, "/api/v1/automations"},
		{http.MethodPost, "/api/v1/automations"},
		{http.MethodGet, "/api/v1/automations/a1"},
		{http.MethodPatch, "/api/v1/automations/a1"},
		{http.MethodDelete, "/api/v1/automations/a1"},
		{http.MethodGet, "/api/v1/automations/a1/runs"},
		{http.MethodPost, "/api/v1/automations/a1/run"},
	}
	tests := []struct {
		name   string
		mode   domain.OrchestratorMode
		caller string
		want   int
	}{
		{"v2 orchestrator is refused", domain.OrchestratorModeV2, "orch-1", http.StatusForbidden},
		{"v1 orchestrator keeps automations", domain.OrchestratorModeV1, "orch-1", http.StatusOK},
		{"v2 worker keeps automations", domain.OrchestratorModeV2, "worker-1", http.StatusOK},
		{"user keeps automations", domain.OrchestratorModeV2, "", http.StatusOK},
	}
	for _, tc := range tests {
		router := v2GuardedRouter(tc.mode, kinds)
		for _, call := range automationCalls {
			req := httptest.NewRequest(call.method, call.path, nil)
			if tc.caller != "" {
				req.Header.Set(caller.Header, tc.caller)
			}
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Errorf("%s: %s %s = %d, want %d (%s)", tc.name, call.method, call.path, rec.Code, tc.want, rec.Body.String())
			}
		}
	}
}

func TestV2OrchestratorGuardLeavesOtherRoutes(t *testing.T) {
	router := v2GuardedRouter(domain.OrchestratorModeV2, map[string]domain.SessionKind{"orch-1": domain.KindOrchestrator})
	for _, call := range []struct{ method, path string }{
		{http.MethodGet, "/api/v1/sessions"},
		{http.MethodPost, "/hooks/abc"},
	} {
		req := httptest.NewRequest(call.method, call.path, nil)
		req.Header.Set(caller.Header, "orch-1")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Errorf("%s %s = %d, want 200", call.method, call.path, rec.Code)
		}
	}
}

func TestV2OrchestratorGuardMessageNamesRoutines(t *testing.T) {
	router := v2GuardedRouter(domain.OrchestratorModeV2, map[string]domain.SessionKind{"orch-1": domain.KindOrchestrator})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/automations", nil)
	req.Header.Set(caller.Header, "orch-1")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	body := rec.Body.String()
	for _, want := range []string{"AUTOMATIONS_NOT_FOR_ORCHESTRATOR", "routine add"} {
		if !strings.Contains(body, want) {
			t.Errorf("refusal body %q lacks %q", body, want)
		}
	}
}
