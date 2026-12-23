package httpd

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

func v2GuardedRouter(mode domain.OrchestratorMode, kinds map[string]domain.SessionKind) http.Handler {
	r := chi.NewRouter()
	r.Use(caller.Middleware)
	guard := &v2OrchestratorGuard{
		routes: r,
		mode:   func(context.Context) (domain.OrchestratorMode, error) { return mode, nil },
		orchestrator: func(_ context.Context, id domain.SessionID) (bool, error) {
			return kinds[string(id)] == domain.KindOrchestrator, nil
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

type recordSessions map[domain.SessionID]domain.SessionRecord

func (s recordSessions) GetRecord(_ context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	if id == "broken" {
		return domain.SessionRecord{}, errors.New("database unavailable")
	}
	rec, ok := s[id]
	if !ok {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return rec, nil
}

func TestOrchestratorSessionCheckFailsClosed(t *testing.T) {
	check := orchestratorSessionCheck(recordSessions{
		"orch-1":   {ID: "orch-1", Kind: domain.KindOrchestrator},
		"worker-1": {ID: "worker-1", Kind: domain.KindWorker},
	})
	ctx := context.Background()
	for id, want := range map[domain.SessionID]bool{"orch-1": true, "worker-1": false, "gone": false} {
		if got, err := check(ctx, id); err != nil || got != want {
			t.Errorf("%s: orchestrator = %v, %v; want %v, nil", id, got, err, want)
		}
	}
	if _, err := check(ctx, "broken"); err == nil {
		t.Error("a failed lookup was treated as not an orchestrator")
	}

	r := chi.NewRouter()
	r.Use(caller.Middleware)
	guard := &v2OrchestratorGuard{routes: r, mode: func(context.Context) (domain.OrchestratorMode, error) { return domain.OrchestratorModeV2, nil }, orchestrator: check}
	r.Use(guard.middleware)
	r.Get("/api/v1/automations", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	req := httptest.NewRequest(http.MethodGet, "/api/v1/automations", nil)
	req.Header.Set(caller.Header, "broken")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code == http.StatusOK {
		t.Error("an automation request went through when the caller could not be read")
	}
}

func TestV2OrchestratorGuardFailsClosedWhenTheModeCannotBeRead(t *testing.T) {
	r := chi.NewRouter()
	r.Use(caller.Middleware)
	guard := &v2OrchestratorGuard{
		routes:       r,
		mode:         func(context.Context) (domain.OrchestratorMode, error) { return "", errors.New("settings unavailable") },
		orchestrator: func(_ context.Context, id domain.SessionID) (bool, error) { return id == "orch-1", nil },
	}
	r.Use(guard.middleware)
	r.Get("/api/v1/automations", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	r.Get("/api/v1/sessions", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	for _, tc := range []struct {
		caller, path string
		want         bool
	}{
		{"orch-1", "/api/v1/automations", false},
		{"orch-1", "/api/v1/sessions", true},
		{"worker-1", "/api/v1/automations", true}, // a confirmed non-orchestrator keeps automations
	} {
		req := httptest.NewRequest(http.MethodGet, tc.path, nil)
		req.Header.Set(caller.Header, tc.caller)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if (rec.Code == http.StatusOK) != tc.want {
			t.Errorf("%s %s with an unreadable mode = %d, want allowed %v", tc.caller, tc.path, rec.Code, tc.want)
		}
	}
}
