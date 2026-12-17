package httpd

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	sessionsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/session"
)

// guardedRouter serves every orchestrator-only route behind the worker guard
// and echoes the request body, so a test sees what reached the handler.
func guardedRouter(mode domain.OrchestratorMode, worker bool) http.Handler {
	r := chi.NewRouter()
	r.Use(caller.Middleware)
	guard := &workerGuard{
		routes: r,
		mode:   func(context.Context) domain.OrchestratorMode { return mode },
		orchestratedWorker: func(_ context.Context, id domain.SessionID) bool {
			return worker && id == "ao-2"
		},
	}
	r.Use(guard.middleware)
	echo := func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		_, _ = w.Write(body)
	}
	for key := range orchestratorOnlyRoutes {
		_, pattern, _ := strings.Cut(key, " ")
		r.Post(pattern, echo)
	}
	r.Post("/api/v1/reports", echo)
	r.Get("/api/v1/sessions", echo)
	return r
}

func guardedCall(t *testing.T, h http.Handler, method, path, from, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if from != "" {
		req.Header.Set(caller.Header, from)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestWorkerGuardRefusesOrchestratorOnlyCommandsFromV2Workers(t *testing.T) {
	h := guardedRouter(domain.OrchestratorModeV2, true)
	for _, path := range []string{
		"/api/v1/sessions",
		"/api/v1/orchestrators",
		"/api/v1/orchestrators/delegate",
		"/api/v1/sessions/ao-1/fork",
		"/api/v1/sessions/ao-1/follow-ups",
		"/api/v1/sessions/ao-1/follow-ups/fu-1/cancel",
		"/api/v1/sessions/ao-1/wake/done",
		"/api/v1/projects/p1/routines/r1/pause",
		"/api/v1/projects/p1/orchestrator/ensure-chat",
	} {
		rec := guardedCall(t, h, http.MethodPost, path, "ao-2", `{"kind":"worker"}`)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("POST %s from a worker = %d, want 403", path, rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "ORCHESTRATOR_ONLY") || !strings.Contains(rec.Body.String(), "--blocked") {
			t.Fatalf("POST %s refusal = %s, want ORCHESTRATOR_ONLY pointing at --blocked", path, rec.Body.String())
		}
	}
}

func TestWorkerGuardLetsEverythingElseThrough(t *testing.T) {
	for _, tc := range []struct {
		name         string
		mode         domain.OrchestratorMode
		worker       bool
		method, path string
		from, body   string
	}{
		{"worker starts a subagent", domain.OrchestratorModeV2, true, http.MethodPost, "/api/v1/sessions", "ao-2", `{"kind":"subagent","prompt":"x"}`},
		{"worker reports", domain.OrchestratorModeV2, true, http.MethodPost, "/api/v1/reports", "ao-2", `{"state":"blocked"}`},
		{"worker lists sessions", domain.OrchestratorModeV2, true, http.MethodGet, "/api/v1/sessions", "ao-2", ""},
		{"orchestrator spawns", domain.OrchestratorModeV2, true, http.MethodPost, "/api/v1/sessions", "ao-1", `{"kind":"worker"}`},
		{"user spawns", domain.OrchestratorModeV2, true, http.MethodPost, "/api/v1/sessions", "", `{"kind":"worker"}`},
		{"standalone worker spawns", domain.OrchestratorModeV2, false, http.MethodPost, "/api/v1/sessions", "ao-2", `{"kind":"worker"}`},
		{"V1 worker spawns", domain.OrchestratorModeV1, true, http.MethodPost, "/api/v1/sessions", "ao-2", `{"kind":"worker"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := guardedCall(t, guardedRouter(tc.mode, tc.worker), tc.method, tc.path, tc.from, tc.body)
			if rec.Code != http.StatusOK || rec.Body.String() != tc.body {
				t.Fatalf("%s %s = %d %q, want 200 with the body intact", tc.method, tc.path, rec.Code, rec.Body.String())
			}
		})
	}
}

// A subagent start the session controller accepts reaches it whole, even past the
// gate's usual 16 MiB body peek.
func TestWorkerGuardKeepsALargeSubagentBodyIntact(t *testing.T) {
	body := `{"kind":"subagent","prompt":"` + strings.Repeat("x", maxGatedBodyBytes+1024) + `"}`
	rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, true), http.MethodPost, "/api/v1/sessions", "ao-2", body)
	if rec.Code != http.StatusOK || rec.Body.Len() != len(body) {
		t.Fatalf("large subagent start = %d with %d bytes, want 200 with %d", rec.Code, rec.Body.Len(), len(body))
	}
}

type guardSessionsFake struct {
	sessions      map[domain.SessionID]domain.Session
	orchestrators map[domain.ProjectID]bool
}

func (f guardSessionsFake) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, errors.New("not found")
	}
	return s, nil
}

func (f guardSessionsFake) List(_ context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error) {
	if f.orchestrators[filter.ProjectID] && filter.OrchestratorOnly && filter.Active != nil && *filter.Active {
		return []domain.Session{{}}, nil
	}
	return nil, nil
}

func TestOrchestratedWorkerCheckCoversAWorkersSubagents(t *testing.T) {
	session := func(id domain.SessionID, kind domain.SessionKind, project domain.ProjectID, parent domain.SessionID) domain.Session {
		var s domain.Session
		s.ID, s.Kind, s.ProjectID, s.ParentSessionID = id, kind, project, parent
		return s
	}
	check := orchestratedWorkerCheck(guardSessionsFake{
		sessions: map[domain.SessionID]domain.Session{
			"orch":     session("orch", domain.KindOrchestrator, "p1", ""),
			"worker":   session("worker", domain.KindWorker, "p1", "orch"),
			"sub":      session("sub", domain.KindSubagent, "p1", "worker"),
			"orchsub":  session("orchsub", domain.KindSubagent, "p1", "orch"),
			"solo":     session("solo", domain.KindWorker, "p2", ""),
			"solo-sub": session("solo-sub", domain.KindSubagent, "p2", "solo"),
			"subsub":   session("subsub", domain.KindSubagent, "p1", "sub"),
			"orchsub2": session("orchsub2", domain.KindSubagent, "p1", "orchsub"),
			"loop-a":   session("loop-a", domain.KindSubagent, "p1", "loop-b"),
			"loop-b":   session("loop-b", domain.KindSubagent, "p1", "loop-a"),
		},
		orchestrators: map[domain.ProjectID]bool{"p1": true},
	})
	for id, want := range map[domain.SessionID]bool{
		"worker": true, "sub": true, "orch": false, "orchsub": false, "solo": false, "solo-sub": false, "missing": false,
		"subsub": true, "orchsub2": false, "loop-a": false,
	} {
		if got := check(context.Background(), id); got != want {
			t.Errorf("%s: orchestrated worker = %v, want %v", id, got, want)
		}
	}
}
