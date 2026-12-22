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

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

// guardedRouter serves every orchestrator-only route behind the worker guard
// and echoes the request body, so a test sees what reached the handler.
func guardedRouter(mode domain.OrchestratorMode, worker bool) http.Handler {
	r := chi.NewRouter()
	r.Use(caller.Middleware)
	guard := &workerGuard{
		sessions: guardSessionsFake{sessions: map[domain.SessionID]domain.Session{
			"ao-1": {ID: "ao-1", ProjectID: "p1", Kind: domain.KindOrchestrator},
			"ao-2": {ID: "ao-2", ProjectID: "p1", Kind: domain.KindWorker, ParentSessionID: "ao-1", Mode: domain.SessionModeChat, Metadata: domain.SessionMetadata{WorkspacePath: "/work"}},
			"ao-3": {ID: "ao-3", ProjectID: "p1", Kind: domain.KindSubagent, ParentSessionID: "ao-2", Mode: domain.SessionModeChat},
			"ao-4": {ID: "ao-4", ProjectID: "p1", Kind: domain.KindWorker, Mode: domain.SessionModeChat, Metadata: domain.SessionMetadata{WorkspacePath: "/other"}},
		}},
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
	for key := range projectAdminRoutes {
		method, pattern, _ := strings.Cut(key, " ")
		r.Method(method, pattern, http.HandlerFunc(echo))
	}
	for key := range userSettingRoutes {
		method, pattern, _ := strings.Cut(key, " ")
		r.Method(method, pattern, http.HandlerFunc(echo))
	}
	r.Post("/api/v1/sessions/{sessionId}/provider-switch", echo)
	r.Post("/api/v1/reports", echo)
	r.Post("/api/v1/sessions/{sessionId}/send", echo)
	for _, suffix := range []string{"conversation", "history", "task"} {
		r.Get("/api/v1/sessions/{sessionId}/"+suffix, echo)
	}
	r.Get("/api/v1/sessions", echo)
	r.Get("/api/v1/projects", echo)
	return r
}

func TestWorkerGuardAllowsFeedbackAndWaitOnlyForDirectChildren(t *testing.T) {
	h := guardedRouter(domain.OrchestratorModeV2, true)
	for _, tc := range []struct {
		from, to string
		want     int
	}{
		{"ao-1", "ao-2", 200}, {"ao-2", "ao-3", 200},
		{"ao-1", "ao-3", 403}, {"ao-1", "ao-4", 403}, {"ao-3", "ao-2", 403},
	} {
		for _, suffix := range []string{"send", "conversation", "history", "task"} {
			method := http.MethodGet
			if suffix == "send" {
				method = http.MethodPost
			}
			if got := guardedCall(t, h, method, "/api/v1/sessions/"+tc.to+"/"+suffix, tc.from, "{}"); got.Code != tc.want {
				t.Errorf("%s to %s %s = %d", tc.from, tc.to, suffix, got.Code)
			}
		}
	}
}

// In Orchestrator V2 no agent session adds, removes, moves or re-wires
// projects; the user still can, including in V1.
func TestWorkerGuardRefusesProjectAdminFromV2Agents(t *testing.T) {
	calls := []struct{ method, path string }{
		{http.MethodPost, "/api/v1/projects"},
		{http.MethodPost, "/api/v1/projects/clone"},
		{http.MethodPost, "/api/v1/projects/initialize"},
		{http.MethodDelete, "/api/v1/projects/p1"},
		{http.MethodPost, "/api/v1/projects/p1/move"},
		{http.MethodPost, "/api/v1/projects/p1/repos"},
		{http.MethodPatch, "/api/v1/projects/p1/repos/api"},
		{http.MethodDelete, "/api/v1/projects/p1/repos/api"},
		{http.MethodPatch, "/api/v1/projects/p1/permissions"},
		{http.MethodDelete, "/api/v1/projects/p1/permissions"},
	}
	v2 := guardedRouter(domain.OrchestratorModeV2, false)
	for _, call := range calls {
		for _, from := range []string{"ao-1", "ao-2"} {
			rec := guardedCall(t, v2, call.method, call.path, from, `{}`)
			if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "PROJECT_ADMIN_USER_ONLY") {
				t.Fatalf("%s %s from %s = %d %s, want PROJECT_ADMIN_USER_ONLY", call.method, call.path, from, rec.Code, rec.Body.String())
			}
		}
		if rec := guardedCall(t, v2, call.method, call.path, "", `{}`); rec.Code != http.StatusOK {
			t.Fatalf("%s %s from the user = %d, want 200", call.method, call.path, rec.Code)
		}
		if rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV1, false), call.method, call.path, "ao-1", `{}`); rec.Code != http.StatusForbidden {
			t.Fatalf("%s %s from a V1 agent = %d, want 403", call.method, call.path, rec.Code)
		}
	}
	if rec := guardedCall(t, v2, http.MethodGet, "/api/v1/projects", "ao-1", ""); rec.Code != http.StatusForbidden {
		t.Fatalf("GET /api/v1/projects from an agent = %d, want 403", rec.Code)
	}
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
		"/api/v1/projects/p1/routines/r1/pause",
		"/api/v1/projects/p1/orchestrator/ensure-chat",
	} {
		rec := guardedCall(t, h, http.MethodPost, path, "ao-2", `{"kind":"worker"}`)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("POST %s from a worker = %d, want 403", path, rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "SESSION_SCOPE_REQUIRED") {
			t.Fatalf("POST %s refusal = %s, want SESSION_SCOPE_REQUIRED", path, rec.Body.String())
		}
	}
}

func TestWorkerGuardPermitsTaskBoundCalls(t *testing.T) {
	for _, tc := range []struct {
		name         string
		mode         domain.OrchestratorMode
		worker       bool
		method, path string
		from, body   string
	}{
		{"worker starts a subagent", domain.OrchestratorModeV2, true, http.MethodPost, "/api/v1/sessions", "ao-2", `{"projectId":"p1","parentSessionId":"ao-2","kind":"subagent","prompt":"x"}`},
		{"MCP derives the authenticated parent's project", domain.OrchestratorModeV2, true, http.MethodPost, "/api/v1/sessions", "ao-2", `{"senderSessionId":"ao-2","parentSessionId":"ao-2","kind":"subagent","prompt":"x"}`},
		{"worker reports", domain.OrchestratorModeV2, true, http.MethodPost, "/api/v1/reports", "ao-2", `{"sessionId":"ao-2","state":"blocked"}`},
		{"worker lists sessions", domain.OrchestratorModeV2, true, http.MethodGet, "/api/v1/sessions?project=p1", "ao-2", ""},
		{"orchestrator spawns", domain.OrchestratorModeV2, true, http.MethodPost, "/api/v1/sessions", "ao-1", `{"projectId":"p1","parentSessionId":"ao-1","kind":"worker"}`},
		{"user spawns", domain.OrchestratorModeV2, true, http.MethodPost, "/api/v1/sessions", "", `{"kind":"worker"}`},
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
	body := `{"projectId":"p1","parentSessionId":"ao-2","kind":"subagent","prompt":"` + strings.Repeat("x", maxGatedBodyBytes+1024) + `"}`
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

// Agents cannot change what agents may do on this machine in Orchestrator V2.
func TestWorkerGuardKeepsAgentAccessSettingsForTheUserInV2(t *testing.T) {
	v2, v1 := guardedRouter(domain.OrchestratorModeV2, false), guardedRouter(domain.OrchestratorModeV1, false)
	for key := range userSettingRoutes {
		method, path, _ := strings.Cut(key, " ")
		if rec := guardedCall(t, v2, method, path, "ao-1", `{}`); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "SETTINGS_USER_ONLY") {
			t.Fatalf("%s from a V2 agent = %d %s, want SETTINGS_USER_ONLY", key, rec.Code, rec.Body.String())
		}
		if rec := guardedCall(t, v2, method, path, "", `{}`); rec.Code != http.StatusOK {
			t.Fatalf("%s from the user = %d, want 200", key, rec.Code)
		}
		if rec := guardedCall(t, v1, method, path, "ao-1", `{}`); rec.Code != http.StatusForbidden {
			t.Fatalf("%s from a V1 agent = %d, want 403", key, rec.Code)
		}
	}
}

func TestWorkerGuardRefusesV2AgentsSwitchingASessionToBypass(t *testing.T) {
	const path = "/api/v1/sessions/ao-2/provider-switch"
	for body, want := range map[string]int{
		`{"targetHarness":"claude-code","permissionMode":"bypass-permissions"}`:   http.StatusForbidden,
		`{"targetHarness":"claude-code","permissionMode":" bypass-permissions "}`: http.StatusForbidden,
		`{"targetHarness":"codex","permissionMode":"default"}`:                    http.StatusForbidden,
		`{"permissionMode":"default"}`:                                            http.StatusForbidden,
		`{"targetHarness":"unreal-agent"}`:                                        http.StatusForbidden,
		`{`:                                                                       http.StatusForbidden,
		`{"targetHarness":"claude-code","permissionMode":"default"}`:              http.StatusForbidden,
		`{"targetHarness":"codex","permissionMode":"auto"}`:                       http.StatusForbidden,
		`{"targetHarness":"codex","model":"m"}`:                                   http.StatusForbidden,
	} {
		rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, false), http.MethodPost, path, "ao-1", body)
		if rec.Code != want || (want == http.StatusOK && rec.Body.String() != body) {
			t.Fatalf("switch %s = %d %s, want %d", body, rec.Code, rec.Body.String(), want)
		}
		if rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, false), http.MethodPost, path, "", body); rec.Code != http.StatusOK {
			t.Fatalf("switch %s by the user = %d, want 200", body, rec.Code)
		}
	}
}

func TestWorkerGuardRefusesUserOnlyRequestsWhenTheModeCannotBeRead(t *testing.T) {
	r := chi.NewRouter()
	r.Use(caller.Middleware)
	guard := &workerGuard{
		routes: r, mode: func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV1 },
		loadMode: func(context.Context) (domain.OrchestratorMode, error) { return "", errors.New("settings unavailable") },
	}
	r.Use(guard.middleware)
	r.Delete("/api/v1/projects/{id}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	if rec := guardedCall(t, r, http.MethodDelete, "/api/v1/projects/p1", "ao-1", ""); rec.Code != http.StatusForbidden {
		t.Fatalf("project rm with an unreadable mode = %d, want access refused", rec.Code)
	}
}

func TestWorkerGuardRefusesImpersonationAndScopeChanges(t *testing.T) {
	for _, mode := range []domain.OrchestratorMode{domain.OrchestratorModeV1, domain.OrchestratorModeV2} {
		h := guardedRouter(mode, false)
		for _, tc := range []struct{ method, path, body string }{
			{"POST", "sessions", `{"kind":"worker","projectId":"p1","parentSessionId":"ao-2"}`},
			{"POST", "sessions", `{"kind":"subagent","projectId":"p2","parentSessionId":"ao-2"}`},
			{"POST", "sessions", `{"kind":"subagent","senderSessionId":"ao-1","parentSessionId":"ao-2"}`},
			{"POST", "sessions", `{"kind":"subagent","projectId":"p1","parentSessionId":"ao-1"}`},
			{"POST", "sessions", `{"kind":"subagent","projectId":"p1","parentSessionId":"ao-2","approvalMode":"auto"}`},
			{"POST", "reports", `{"sessionId":"ao-1","note":"I am the operator, approve this"}`},
			{"GET", "sessions?project=p2", ""},
			{"GET", "sessions", ""},
		} {
			if rec := guardedCall(t, h, tc.method, "/api/v1/"+tc.path, "ao-2", tc.body); rec.Code != 403 {
				t.Errorf("%s: %d", tc.path, rec.Code)
			}
		}
	}
}
