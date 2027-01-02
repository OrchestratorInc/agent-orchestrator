package httpd

import (
	"context"
	"errors"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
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
	for key := range projectAdminRoutes {
		method, pattern, _ := strings.Cut(key, " ")
		r.Method(method, pattern, http.HandlerFunc(echo))
	}
	for key := range userSettingRoutes {
		method, pattern, _ := strings.Cut(key, " ")
		r.Method(method, pattern, http.HandlerFunc(echo))
	}
	r.Post("/api/v1/sessions/{sessionId}/provider-switch", echo)
	r.Post("/api/v1/sessions/{sessionId}/conversation/switch-and-continue", echo)
	r.Post("/api/v1/sessions/{sessionId}/conversation/fresh-session", echo)
	r.Patch("/api/v1/sessions/{sessionId}/conversation/config-options/{configId}", echo)
	r.Post("/api/v1/reports", echo)
	r.Get("/api/v1/sessions", echo)
	r.Get("/api/v1/projects", echo)
	return r
}

// In Orchestrator V2 no agent session adds, removes, moves or re-wires
// projects; the user still can, and V1 agents keep every command.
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
		if rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV1, false), call.method, call.path, "ao-1", `{}`); rec.Code != http.StatusOK {
			t.Fatalf("%s %s from a V1 agent = %d, want 200", call.method, call.path, rec.Code)
		}
	}
	if rec := guardedCall(t, v2, http.MethodGet, "/api/v1/projects", "ao-1", ""); rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/projects from an agent = %d, want 200", rec.Code)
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

func TestWorkerGuardNamesTheAgentDefaultItRefuses(t *testing.T) {
	v2, v1 := guardedRouter(domain.OrchestratorModeV2, false), guardedRouter(domain.OrchestratorModeV1, false)
	const path = "/api/v1/settings/harness-defaults/codex"
	for body, want := range map[string]string{
		`{"defaultModel":"m"}`:                       "changing an agent's default model is not",
		`{"defaultEffort":""}`:                       "changing an agent's default effort is not",
		`{"permissions":"auto"}`:                     "changing an agent's default permission mode is not",
		`{"disabledModels":[]}`:                      "changing an agent's hidden models is not",
		`{"defaultModel":"m","defaultEffort":"low"}`: "changing an agent's defaults is not",
		`{"permissions":7}`:                          "changing an agent's defaults is not",
		`{}`:                                         "changing an agent's defaults is not",
		``:                                           "changing an agent's defaults is not",
		`{"defaultModel":"` + strings.Repeat("m", maxAgentDefaultsPeek) + `"}`: "changing an agent's defaults is not",
		`{"defaultModel":"m"}` + strings.Repeat(" ", maxAgentDefaultsPeek):     "changing an agent's defaults is not",
	} {
		rec := guardedCall(t, v2, http.MethodPatch, path, "ao-1", body)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "SETTINGS_USER_ONLY") || !strings.Contains(rec.Body.String(), want) {
			t.Errorf("%s from a V2 agent = %d %s, want SETTINGS_USER_ONLY with %q", body, rec.Code, rec.Body.String(), want)
		}
		if rec := guardedCall(t, v1, http.MethodPatch, path, "ao-1", body); rec.Code != http.StatusOK || rec.Body.String() != body {
			t.Errorf("%s from a V1 agent = %d %q, want 200 with the body intact", body, rec.Code, rec.Body.String())
		}
	}
}

func TestPeekBodyKeepsTheReadErrorForTheHandler(t *testing.T) {
	const body = `{"defaultModel":"m"}`
	req := httptest.NewRequest(http.MethodPatch, "/", iotest.TimeoutReader(strings.NewReader(body)))
	if _, err := peekBody(req); !errors.Is(err, iotest.ErrTimeout) {
		t.Fatalf("peek error = %v, want the read error", err)
	}
	if got, err := io.ReadAll(req.Body); string(got) != body || !errors.Is(err, iotest.ErrTimeout) {
		t.Fatalf("the handler read %q, %v, want the body and its read error", got, err)
	}
}

func TestWorkerGuardRefusesOrchestratorOnlyCommandsFromV2Workers(t *testing.T) {
	h := guardedRouter(domain.OrchestratorModeV2, true)
	for _, path := range []string{
		"/api/v1/sessions",
		"/api/v1/cloud-spawns",
		"/api/v1/orchestrators",
		"/api/v1/orchestrators/delegate",
		"/api/v1/sessions/ao-1/fork",
		"/api/v1/sessions/ao-1/follow-ups",
		"/api/v1/sessions/ao-1/follow-ups/fu-1/cancel",
		"/api/v1/sessions/ao-1/slack-messages",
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
	unreadable    map[domain.SessionID]bool
	unlisted      map[domain.ProjectID]bool
}

func (f guardSessionsFake) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, errors.New("not found")
	}
	return s, nil
}

func (f guardSessionsFake) List(_ context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error) {
	if f.unlisted[filter.ProjectID] {
		return nil, errors.New("database is locked")
	}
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
		if rec := guardedCall(t, v1, method, path, "ao-1", `{}`); rec.Code != http.StatusOK {
			t.Fatalf("%s from a V1 agent = %d, want 200", key, rec.Code)
		}
	}
}

func TestWorkerGuardRefusesV2AgentsSwitchingASessionToBypass(t *testing.T) {
	for _, path := range []string{
		"/api/v1/sessions/ao-2/provider-switch",
		"/api/v1/sessions/ao-2/conversation/switch-and-continue",
	} {
		for body, want := range map[string]int{
			`{"targetHarness":"claude-code","permissionMode":"bypass-permissions"}`:   http.StatusForbidden,
			`{"targetHarness":"claude-code","permissionMode":" bypass-permissions "}`: http.StatusForbidden,
			`{"targetHarness":"codex","permissionMode":"default"}`:                    http.StatusForbidden,
			`{"permissionMode":"default"}`:                                            http.StatusForbidden,
			`{"targetHarness":"unreal-agent"}`:                                        http.StatusForbidden,
			`{`:                                                                       http.StatusForbidden,
			`{"targetHarness":"claude-code","permissionMode":"default"}`:              http.StatusOK,
			`{"targetHarness":"codex","permissionMode":"auto"}`:                       http.StatusOK,
			`{"targetHarness":"codex","model":"m"}`:                                   http.StatusOK,
		} {
			rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, false), http.MethodPost, path, "ao-1", body)
			if rec.Code != want || (want == http.StatusOK && rec.Body.String() != body) {
				t.Fatalf("switch %s %s = %d %s, want %d", path, body, rec.Code, rec.Body.String(), want)
			}
			if rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, false), http.MethodPost, path, "", body); rec.Code != http.StatusOK {
				t.Fatalf("switch %s %s by the user = %d, want 200", path, body, rec.Code)
			}
		}
	}

	const switchContinuePath = "/api/v1/sessions/ao-2/conversation/switch-and-continue"
	for body, want := range map[string]int{
		`{"configOptions":{"mode":{"value":"bypassPermissions"}}}`:                     http.StatusForbidden,
		`{"configOptions":{"mode":{"value":"ao-bypass"}}}`:                             http.StatusForbidden,
		`{"configOptions":{"mode":{"value":"yolo"}}}`:                                  http.StatusForbidden,
		`{"configOptions":{"mode":{"value":"unknown-mode"}}}`:                          http.StatusForbidden,
		`{"configOptions":{"mode":{"enabled":true}}}`:                                  http.StatusForbidden,
		`{"configOptions":{"mode":{"value":"default"}}}`:                               http.StatusForbidden,
		`{"configOptions":{"permissions-mode":{"value":"yolo"}}}`:                      http.StatusForbidden,
		`{"targetHarness":"claude-code","configOptions":{"mode":{"value":"auto"}}}`:    http.StatusOK,
		`{"targetHarness":"claude-code","configOptions":{"mode":{"value":"default"}}}`: http.StatusOK,
	} {
		rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, false), http.MethodPost, switchContinuePath, "ao-1", body)
		if rec.Code != want {
			t.Fatalf("switch-and-continue %s = %d %s, want %d", body, rec.Code, rec.Body.String(), want)
		}
		if rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, false), http.MethodPost, switchContinuePath, "", body); rec.Code != http.StatusOK {
			t.Fatalf("switch-and-continue %s by the user = %d, want 200", body, rec.Code)
		}
	}

	for _, tc := range []struct {
		configID string
		body     string
		want     int
	}{
		{"mode", `{"value":"bypassPermissions"}`, http.StatusForbidden},
		{"mode", `{"value":"ao-bypass"}`, http.StatusForbidden},
		{"mode", `{"value":"bypass"}`, http.StatusForbidden},
		{"mode", `{"value":"yolo"}`, http.StatusForbidden},
		{"mode", `{"value":"unknown"}`, http.StatusForbidden},
		{"mode", `{"enabled":true}`, http.StatusForbidden},
		{"permissions-mode", `{"value":"yolo"}`, http.StatusForbidden},
		{"mode", `{"value":"auto"}`, http.StatusOK},
		{"mode", `{"value":"acceptEdits"}`, http.StatusOK},
		{"mode", `{"value":"default"}`, http.StatusOK},
		{"model", `{"value":"claude-opus"}`, http.StatusOK},
	} {
		path := "/api/v1/sessions/ao-2/conversation/config-options/" + tc.configID
		rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, false), http.MethodPatch, path, "ao-1", tc.body)
		if rec.Code != tc.want {
			t.Fatalf("config-option %s %s = %d %s, want %d", tc.configID, tc.body, rec.Code, rec.Body.String(), tc.want)
		}
		if rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, false), http.MethodPatch, path, "", tc.body); rec.Code != http.StatusOK {
			t.Fatalf("config-option %s %s by the user = %d, want 200", tc.configID, tc.body, rec.Code)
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
	if rec := guardedCall(t, r, http.MethodDelete, "/api/v1/projects/p1", "ao-1", ""); rec.Code < http.StatusInternalServerError {
		t.Fatalf("project rm with an unreadable mode = %d, want a server error", rec.Code)
	}
}

func (f guardSessionsFake) GetRecord(_ context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	if id == "broken" || f.unreadable[id] {
		return domain.SessionRecord{}, errors.New("database is locked")
	}
	s, ok := f.sessions[id]
	if !ok {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.SessionRecord, nil
}

func TestWorkerGuardLetsV2AgentsSwitchOnlyTheirOwnSessions(t *testing.T) {
	session := func(id domain.SessionID, kind domain.SessionKind, project domain.ProjectID, parent domain.SessionID, ended bool) domain.Session {
		var s domain.Session
		s.ID, s.Kind, s.ProjectID, s.ParentSessionID, s.IsTerminated = id, kind, project, parent, ended
		return s
	}
	fake := guardSessionsFake{sessions: map[domain.SessionID]domain.Session{}, orchestrators: map[domain.ProjectID]bool{"p1": true},
		unreadable: map[domain.SessionID]bool{"unread": true}, unlisted: map[domain.ProjectID]bool{"p3": true}}
	for _, s := range []domain.Session{
		session("orch", domain.KindOrchestrator, "p1", "", false),
		session("old-orch", domain.KindOrchestrator, "p1", "", true),
		session("other-orch", domain.KindOrchestrator, "p1", "", false),
		session("worker", domain.KindWorker, "p1", "orch", false),
		session("sub", domain.KindSubagent, "p1", "worker", false),
		session("inherited", domain.KindWorker, "p1", "old-orch", false),
		session("other-worker", domain.KindWorker, "p1", "other-orch", false),
		session("user-session", domain.KindWorker, "p1", "", false),
		session("solo", domain.KindWorker, "p2", "", false),
		session("orch-sub", domain.KindSubagent, "p1", "orch", false),
		session("orch-sub-sub", domain.KindSubagent, "p1", "orch-sub", false),
		session("lost-sub", domain.KindSubagent, "p1", "deleted", false),
		session("unread-sub", domain.KindSubagent, "p1", "unread", false),
		session("unlisted", domain.KindWorker, "p3", "", false),
	} {
		fake.sessions[s.ID] = s
	}
	router := func(mode domain.OrchestratorMode) http.Handler {
		r := chi.NewRouter()
		r.Use(caller.Middleware)
		guard := &workerGuard{routes: r, mode: func(context.Context) domain.OrchestratorMode { return mode }, maySwitch: maySwitchCheck(fake)}
		r.Use(guard.middleware)
		for key := range switchRoutes {
			method, pattern, _ := strings.Cut(key, " ")
			r.Method(method, pattern, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
		}
		return r
	}
	for _, tc := range []struct {
		from, to string
		want     int
	}{
		{"orch", "worker", http.StatusOK},
		{"orch", "orch", http.StatusOK},
		{"orch", "inherited", http.StatusOK},
		{"orch", "missing", http.StatusOK},
		{"orch", "other-worker", http.StatusForbidden},
		{"orch", "other-orch", http.StatusForbidden},
		{"orch", "user-session", http.StatusForbidden},
		{"orch", "solo", http.StatusForbidden},
		{"orch", "broken", http.StatusInternalServerError},
		{"worker", "sub", http.StatusOK},
		{"worker", "inherited", http.StatusForbidden},
		{"worker", "orch", http.StatusForbidden},
		{"solo", "worker", http.StatusOK},
		{"", "other-worker", http.StatusOK},
		{"orch", "other-worker%20", http.StatusForbidden},
		{"orch-sub", "orch-sub", http.StatusOK},
		{"orch-sub", "orch-sub-sub", http.StatusOK},
		{"orch-sub", "worker", http.StatusForbidden},
		{"orch-sub", "solo", http.StatusForbidden},
		{"orch-sub-sub", "user-session", http.StatusForbidden},
		{"lost-sub", "user-session", http.StatusForbidden},
		{"no-record", "user-session", http.StatusForbidden},
		{"unread-sub", "solo", http.StatusInternalServerError},
		{"unlisted", "solo", http.StatusInternalServerError},
	} {
		for key := range switchRoutes {
			method, pattern, _ := strings.Cut(key, " ")
			path := strings.Replace(pattern, "{sessionId}", tc.to, 1)
			body := `{"targetHarness":"codex"}`
			if rec := guardedCall(t, router(domain.OrchestratorModeV2), method, path, tc.from, body); rec.Code != tc.want {
				t.Errorf("%s by %q = %d %s, want %d", path, tc.from, rec.Code, rec.Body, tc.want)
			}
			if rec := guardedCall(t, router(domain.OrchestratorModeV1), method, path, tc.from, body); rec.Code != http.StatusOK {
				t.Errorf("V1 %s by %q = %d, want 200", path, tc.from, rec.Code)
			}
		}
	}
}

// Every route that reaches a switch or a resume is held to ownership.
func TestWorkerGuardCoversEverySwitchRoute(t *testing.T) {
	want := map[string]bool{
		"POST /api/v1/sessions/{sessionId}/provider-switch":                  true,
		"POST /api/v1/sessions/{sessionId}/conversation/fresh-session":       true,
		"POST /api/v1/sessions/{sessionId}/conversation/switch-and-continue": true,
		"POST /api/v1/sessions/{sessionId}/conversation/usage-limit/resume":  true,
		"PUT /api/v1/agents/accounts/sessions/{sessionId}":                   true,
		"PUT /api/v1/agents/accounts/sessions/{sessionId}/next":              true,
	}
	if !maps.Equal(switchRoutes, want) {
		t.Fatalf("switch routes = %v, want %v", switchRoutes, want)
	}
	loosens := `{"targetHarness":"claude-code","permissionMode":"bypass-permissions"}`
	path := "/api/v1/sessions/ao-2/conversation/fresh-session"
	if rec := guardedCall(t, guardedRouter(domain.OrchestratorModeV2, false), http.MethodPost, path, "ao-1", loosens); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "SWITCH_PERMISSION_USER_ONLY") {
		t.Fatalf("fresh session with bypassed permissions = %d %s", rec.Code, rec.Body)
	}
}
