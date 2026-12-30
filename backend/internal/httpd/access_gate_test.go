package httpd

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	previewutil "github.com/aoagents/agent-orchestrator/backend/internal/preview"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionfolder"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
	"github.com/aoagents/agent-orchestrator/backend/internal/webhook"
	"github.com/aoagents/agent-orchestrator/backend/pkg/messagefiles"
)

type gateFixture struct {
	t        *testing.T
	registry *access.Registry
	router   chi.Router
	bodies   []string
}

func newGateFixture(t *testing.T) *gateFixture {
	t.Helper()
	f := &gateFixture{t: t}
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	f.registry = registry
	r := chi.NewRouter()
	gate := &accessGate{
		registry: registry, routes: r, now: time.Now,
		sessionProject: func(_ context.Context, sessionID string) (string, bool) {
			project, ok := map[string]string{"api-1": "api", "web-1": "web"}[sessionID]
			return project, ok
		},
	}
	r.Use(caller.Middleware)
	r.Use(gate.middleware)
	ok := func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		f.bodies = append(f.bodies, string(body))
		w.WriteHeader(http.StatusOK)
	}
	r.Get("/healthz", ok)
	r.Get("/api/v1/sessions", ok)
	r.Post("/api/v1/sessions", ok)
	r.Post("/api/v1/orchestrators", ok)
	r.Post("/api/v1/orchestrators/delegate", ok)
	r.Post("/api/v1/sessions/{sessionId}/fork", ok)
	r.Get("/api/v1/projects/{id}", ok)
	r.Get("/api/v1/sessions/{sessionId}", ok)
	r.Delete("/api/v1/sessions/{sessionId}", ok)
	r.Get("/api/v1/sessions/{sessionId}/share-links", ok)
	r.Get("/api/v1/share-links", ok)
	r.Delete("/api/v1/share-links/{shareId}", ok)
	r.Post("/api/v1/sessions/{sessionId}/send", ok)
	r.Post("/api/v1/sessions/{sessionId}/conversation/fresh-session", ok)
	r.Post("/api/v1/sessions/{sessionId}/provider-switch", ok)
	r.Post("/api/v1/sessions/{sessionId}/conversation/usage-limit/resume", ok)
	r.Put("/api/v1/agents/accounts/sessions/{sessionId}", ok)
	r.Get("/api/v1/projects", ok)
	r.Delete("/api/v1/projects/{id}", ok)
	r.Get("/api/v1/settings", ok)
	r.Post("/api/v1/access/tokens", ok)
	r.Get("/api/v1/access/whoami", ok)
	r.Get("/api/v1/mobile/status", ok)
	r.Put("/api/v1/received-skills/{device}/{folder}", ok)
	r.Post("/api/v1/sessions/{sessionId}/activity", ok)
	r.Post("/api/v1/access/check", gate.check)
	f.router = r
	return f
}

func (f *gateFixture) token(name, level string, projects ...string) string {
	f.t.Helper()
	grant, err := access.NewGrant(level, projects, time.Time{})
	if err != nil {
		f.t.Fatal(err)
	}
	_, secret, err := f.registry.Create(name, grant, time.Now())
	if err != nil {
		f.t.Fatal(err)
	}
	return secret
}

type gateCall struct {
	method, path, body, token, session, authorization string
}

func (f *gateFixture) do(call gateCall) (status int, code, reason string) {
	f.t.Helper()
	req := httptest.NewRequest(call.method, call.path, strings.NewReader(call.body))
	if call.token != "" {
		req.Header.Set("Authorization", "Bearer "+call.token)
	}
	if call.authorization != "" {
		req.Header.Set("Authorization", call.authorization)
	}
	if call.session != "" {
		req.Header.Set(caller.Header, call.session)
	}
	w := httptest.NewRecorder()
	f.router.ServeHTTP(w, req)
	var envelope struct {
		Code    string         `json:"code"`
		Details map[string]any `json:"details"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &envelope)
	reason, _ = envelope.Details["reason"].(string)
	return w.Code, envelope.Code, reason
}

func TestGateLeavesCallersWithNoGrantAlone(t *testing.T) {
	f := newGateFixture(t)
	for _, call := range []gateCall{
		{method: http.MethodGet, path: "/api/v1/mobile/status"},
		{method: http.MethodPost, path: "/api/v1/access/tokens"},
		{method: http.MethodDelete, path: "/api/v1/projects/api", session: "api-1"},
		{method: http.MethodPost, path: "/api/v1/sessions/api-1/fork", session: "api-1"},
		{method: http.MethodPost, path: "/api/v1/sessions/api-1/activity", session: "api-1"},
	} {
		if status, _, _ := f.do(call); status != http.StatusOK {
			t.Errorf("%s %s: status %d, want 200", call.method, call.path, status)
		}
	}
}

func TestGateHoldsATokenToItsGrant(t *testing.T) {
	f := newGateFixture(t)
	read := f.token("reader", access.LevelRead)
	operateAPI := f.token("api-bot", access.LevelOperate, "api")
	manage := f.token("admin", access.LevelManage)
	manageAPI := f.token("api-admin", access.LevelManage, "api")
	operateA := f.token("a-bot", access.LevelOperate, "A")
	spawn := func(project string) string { return `{"projectId":"` + project + `","prompt":"hi"}` }

	for name, tc := range map[string]struct {
		call   gateCall
		status int
		code   string
		reason string
	}{
		"read lists sessions":                    {gateCall{method: http.MethodGet, path: "/api/v1/sessions", token: read}, 200, "", ""},
		"read cannot send":                       {gateCall{method: http.MethodPost, path: "/api/v1/sessions/api-1/send", token: read}, 403, "GRANT_REFUSED", access.ReasonLevel},
		"read cannot reset context":              {gateCall{method: http.MethodPost, path: "/api/v1/sessions/api-1/conversation/fresh-session", token: read}, 403, "GRANT_REFUSED", access.ReasonLevel},
		"probe is open":                          {gateCall{method: http.MethodGet, path: "/healthz", token: read}, 200, "", ""},
		"whoami is open":                         {gateCall{method: http.MethodGet, path: "/api/v1/access/whoami", token: read}, 200, "", ""},
		"route outside the catalog":              {gateCall{method: http.MethodGet, path: "/api/v1/mobile/status", token: manage}, 403, "GRANT_REFUSED", access.ReasonCatalog},
		"token cannot push skills":               {gateCall{method: http.MethodPut, path: "/api/v1/received-skills/0123456789abcdef0123456789abcdef/deploy", token: manage}, 403, "GRANT_REFUSED", access.ReasonCatalog},
		"token cannot make tokens":               {gateCall{method: http.MethodPost, path: "/api/v1/access/tokens", token: manage}, 403, "GRANT_REFUSED", access.ReasonCatalog},
		"unknown route":                          {gateCall{method: http.MethodGet, path: "/api/v1/nope", token: manage}, 404, "ROUTE_NOT_FOUND", ""},
		"unknown token":                          {gateCall{method: http.MethodGet, path: "/api/v1/sessions", token: access.TokenPrefix + "ff"}, 401, "AGENT_TOKEN_INVALID", ""},
		"limited: session in its project":        {gateCall{method: http.MethodPost, path: "/api/v1/sessions/api-1/send", token: operateAPI}, 200, "", ""},
		"limited: session elsewhere":             {gateCall{method: http.MethodPost, path: "/api/v1/sessions/web-1/send", token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"limited: unknown session":               {gateCall{method: http.MethodGet, path: "/api/v1/sessions/ghost", token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"limited: list needs a project":          {gateCall{method: http.MethodGet, path: "/api/v1/sessions", token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"limited: list in its project":           {gateCall{method: http.MethodGet, path: "/api/v1/sessions?project=api", token: operateAPI}, 200, "", ""},
		"limited: every project":                 {gateCall{method: http.MethodGet, path: "/api/v1/projects", token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"limited: machine data":                  {gateCall{method: http.MethodGet, path: "/api/v1/settings", token: operateAPI}, 200, "", ""},
		"limited: spawn in its project":          {gateCall{method: http.MethodPost, path: "/api/v1/sessions", body: spawn("api"), token: operateAPI}, 200, "", ""},
		"limited: spawn elsewhere":               {gateCall{method: http.MethodPost, path: "/api/v1/sessions", body: spawn("web"), token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"limited: spawn with no project":         {gateCall{method: http.MethodPost, path: "/api/v1/sessions", body: `{"prompt":"hi"}`, token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"manage removes a project":               {gateCall{method: http.MethodDelete, path: "/api/v1/projects/api", token: manage}, 200, "", ""},
		"limited: second spelling of key":        {gateCall{method: http.MethodPost, path: "/api/v1/sessions", body: `{"projectId":"api","ProjectId":"web"}`, token: operateAPI}, 400, "GRANT_TARGET_UNREADABLE", ""},
		"limited: other spelling of key":         {gateCall{method: http.MethodPost, path: "/api/v1/sessions", body: `{"PROJECTID":"api"}`, token: operateAPI}, 400, "GRANT_TARGET_UNREADABLE", ""},
		"limited: first of two values":           {gateCall{method: http.MethodPost, path: "/api/v1/sessions", body: spawn("api") + spawn("web"), token: operateAPI}, 200, "", ""},
		"limited: first value elsewhere":         {gateCall{method: http.MethodPost, path: "/api/v1/sessions", body: spawn("web") + spawn("api"), token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"limited: its own project":               {gateCall{method: http.MethodGet, path: "/api/v1/projects/api", token: operateAPI}, 200, "", ""},
		"limited: escaped slash in an id":        {gateCall{method: http.MethodGet, path: "/api/v1/projects/api%2Fconfig", token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"limited: an id that only looks escaped": {gateCall{method: http.MethodGet, path: "/api/v1/projects/%2541", token: operateA}, 403, "GRANT_REFUSED", access.ReasonProject},
		"limited: a body that is not JSON":       {gateCall{method: http.MethodPost, path: "/api/v1/sessions", body: `{"projectId":"api"`, token: operateAPI}, 400, "GRANT_TARGET_UNREADABLE", ""},
		"a lower-case scheme is still the token": {gateCall{method: http.MethodDelete, path: "/api/v1/projects/api", authorization: "bearer " + read}, 403, "GRANT_REFUSED", access.ReasonLevel},
		"spaces around the token":                {gateCall{method: http.MethodDelete, path: "/api/v1/projects/api", authorization: "Bearer  " + read + " "}, 403, "GRANT_REFUSED", access.ReasonLevel},
		"operate starts an orchestrator":         {gateCall{method: http.MethodPost, path: "/api/v1/orchestrators", body: spawn("api"), token: operateAPI}, 200, "", ""},
		"orchestrator elsewhere":                 {gateCall{method: http.MethodPost, path: "/api/v1/orchestrators", body: spawn("web"), token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"operate starts a worker":                {gateCall{method: http.MethodPost, path: "/api/v1/orchestrators/delegate", body: spawn("api"), token: operateAPI}, 200, "", ""},
		"worker elsewhere":                       {gateCall{method: http.MethodPost, path: "/api/v1/orchestrators/delegate", body: spawn("web"), token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"read starts no worker":                  {gateCall{method: http.MethodPost, path: "/api/v1/orchestrators/delegate", body: spawn("api"), token: read}, 403, "GRANT_REFUSED", access.ReasonLevel},
		"a session's own hook":                   {gateCall{method: http.MethodPost, path: "/api/v1/sessions/api-1/activity", token: manage}, 403, "GRANT_REFUSED", access.ReasonCatalog},
		"operate reads no share links":           {gateCall{method: http.MethodGet, path: "/api/v1/sessions/api-1/share-links", token: operateAPI}, 403, "GRANT_REFUSED", access.ReasonLevel},
		"limited: its session's share links":     {gateCall{method: http.MethodGet, path: "/api/v1/sessions/api-1/share-links", token: manageAPI}, 200, "", ""},
		"limited: another's share links":         {gateCall{method: http.MethodGet, path: "/api/v1/sessions/web-1/share-links", token: manageAPI}, 403, "GRANT_REFUSED", access.ReasonProject},
		"manage forgets no share link":           {gateCall{method: http.MethodDelete, path: "/api/v1/share-links/s-1", token: manage}, 403, "GRANT_REFUSED", access.ReasonCatalog},
		"every session's share links":            {gateCall{method: http.MethodGet, path: "/api/v1/share-links", token: manage}, 403, "GRANT_REFUSED", access.ReasonCatalog},
		"token that names a session":             {gateCall{method: http.MethodDelete, path: "/api/v1/projects/api", token: read, session: "api-1"}, 403, "GRANT_REFUSED", access.ReasonLevel},
	} {
		status, code, reason := f.do(tc.call)
		if status != tc.status || (tc.code != "" && code != tc.code) || reason != tc.reason {
			t.Errorf("%s: got %d %q %q, want %d %q %q", name, status, code, reason, tc.status, tc.code, tc.reason)
		}
	}
	if !slices.Contains(f.bodies, spawn("api")) {
		t.Errorf("the spawn handler must still read the whole body, got %q", f.bodies)
	}
}

func TestGateHoldsAResumeToItsGrant(t *testing.T) {
	const (
		agent   = "/api/v1/sessions/%s/provider-switch"
		resume  = "/api/v1/sessions/%s/conversation/usage-limit/resume"
		account = "/api/v1/agents/accounts/sessions/%s"
	)
	f := newGateFixture(t)
	for _, tc := range []struct {
		level, session, path string
		status               int
		reason               string
	}{
		{access.LevelRead, "api-1", agent, 403, access.ReasonLevel},
		{access.LevelRead, "api-1", resume, 403, access.ReasonLevel},
		{access.LevelRead, "api-1", account, 403, access.ReasonLevel},
		{access.LevelOperate, "api-1", agent, 200, ""},
		{access.LevelOperate, "api-1", resume, 200, ""},
		{access.LevelOperate, "api-1", account, 403, access.ReasonLevel},
		{access.LevelManage, "api-1", account, 200, ""},
		{access.LevelManage, "web-1", agent, 403, access.ReasonProject},
		{access.LevelManage, "web-1", resume, 403, access.ReasonProject},
		{access.LevelManage, "web-1", account, 403, access.ReasonProject},
	} {
		name := tc.level + tc.session + tc.path
		method := http.MethodPost
		if tc.path == account {
			method = http.MethodPut
		}
		call := gateCall{method: method, path: fmt.Sprintf(tc.path, tc.session), body: "{}", token: f.token(name, tc.level, "api")}
		if status, _, reason := f.do(call); status != tc.status || reason != tc.reason {
			t.Errorf("%s = %d %q, want %d %q", name, status, reason, tc.status, tc.reason)
		}
		if _, _, err := f.registry.Revoke(name); err != nil {
			t.Fatal(err)
		}
		if status, code, _ := f.do(call); status != http.StatusUnauthorized || code != "AGENT_TOKEN_INVALID" {
			t.Errorf("%s once revoked = %d %q", name, status, code)
		}
	}
}

func TestRevokedTokenIsRefusedAndASessionHasNoLimit(t *testing.T) {
	f := newGateFixture(t)
	operateAPI := f.token("api-bot", access.LevelOperate, "api")
	if status, _, _ := f.do(gateCall{method: http.MethodPost, path: "/api/v1/sessions", body: `{"projectId":"api"}`, token: operateAPI}); status != 200 {
		t.Fatalf("spawn: status %d", status)
	}
	if _, found, err := f.registry.Revoke("api-bot"); err != nil || !found {
		t.Fatalf("revoke: %v %v", found, err)
	}
	if status, code, _ := f.do(gateCall{method: http.MethodGet, path: "/api/v1/sessions", token: operateAPI}); status != 401 || code != "AGENT_TOKEN_INVALID" {
		t.Errorf("a revoked token: %d %q", status, code)
	}
	if status, _, _ := f.do(gateCall{method: http.MethodDelete, path: "/api/v1/projects/api", session: "api-1"}); status != 200 {
		t.Errorf("a session is a caller with no grant, whoever started it: status %d", status)
	}
}

func TestTokenCannotReachAPreviewOrigin(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := access.NewGrant(access.LevelManage, nil, time.Time{})
	_, secret, err := registry.Create("bot", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	router := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{Access: registry}, ControlDeps{})
	for name, build := range map[string]func(string, domain.SessionID, string) (string, error){
		"preview": previewutil.FileURL, "artifact": previewutil.ArtifactFileURL, "inline artifact": previewutil.InlineArtifactFileURL,
	} {
		raw, err := build("http://127.0.0.1:3001", "web-1", "index.html")
		if err != nil {
			t.Fatal(err)
		}
		origin, _ := url.Parse(raw)
		for _, token := range []string{secret, ""} {
			req := httptest.NewRequest(http.MethodGet, "/api/v1/access/whoami", http.NoBody)
			req.Host = origin.Host
			if token != "" {
				req.Header.Set("Authorization", "Bearer "+token)
			}
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)
			if refused := strings.Contains(w.Body.String(), "GRANT_REFUSED"); refused != (token != "") {
				t.Errorf("%s origin, token=%v: got %d %s; the origin serves a session's files by host, whatever the path, so a token must be refused there and a caller with no token must not be", name, token != "", w.Code, w.Body)
			}
		}
	}
}

func TestRealRouterHoldsEveryActionToItsLevel(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	tokens := map[string]string{}
	for _, level := range access.Levels() {
		grant, _ := access.NewGrant(level, nil, time.Time{})
		if _, tokens[level], err = registry.Create(level, grant, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	router := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{Access: registry}, ControlDeps{})
	parameter := regexp.MustCompile(`\{[^}]+\}`)
	for _, action := range access.Catalog() {
		need := slices.Index(access.Levels(), action.Level)
		for have, level := range access.Levels() {
			req := httptest.NewRequest(action.Method, parameter.ReplaceAllString(action.Path, "x"), strings.NewReader("{}"))
			req.Header.Set("Authorization", "Bearer "+tokens[level])
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)
			body := w.Body.String()
			if refused := strings.Contains(body, "GRANT_REFUSED"); refused != (have < need) {
				t.Errorf("%s needs %s: a %s token got %d %s", action.ID, action.Level, level, w.Code, body)
			}
			if strings.Contains(body, "ROUTE_NOT_FOUND") {
				t.Errorf("%s: the router serves no %s %s", action.ID, action.Method, action.Path)
			}
		}
	}
}

func TestRealRouterGatesTokensAndServesWhoami(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := access.NewGrant(access.LevelRead, []string{"api"}, time.Time{})
	_, secret, err := registry.Create("reader", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	router := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{Access: registry}, ControlDeps{})
	call := func(method, path, token string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, http.NoBody)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}

	var who struct {
		Kind  string
		Name  string
		Grant *struct {
			Level    string
			Projects []string
		}
	}
	if w := call(http.MethodGet, "/api/v1/access/whoami", secret); w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &who) != nil ||
		who.Kind != access.CallerToken || who.Name != "reader" || who.Grant == nil || who.Grant.Level != access.LevelRead || len(who.Grant.Projects) != 1 {
		t.Errorf("whoami with a token: %d %s", w.Code, w.Body)
	}
	who.Grant = nil
	if w := call(http.MethodGet, "/api/v1/access/whoami", ""); w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &who) != nil || who.Kind != access.CallerUser || who.Grant != nil {
		t.Errorf("whoami with no token: %d %s", w.Code, w.Body)
	}
	if w := call(http.MethodGet, "/api/v1/sessions/x/workspace/file?path=.env", secret); w.Code != 403 {
		t.Errorf("a route outside the catalog: status %d, want 403", w.Code)
	}
	for _, route := range [][2]string{{http.MethodGet, "/api/v1/computer-use/lent/tools"}, {http.MethodPost, "/api/v1/computer-use/lent/call?hostId=h"}} {
		if w := call(route[0], route[1], secret); w.Code != 403 {
			t.Errorf("a token on %s %s: status %d, want 403", route[0], route[1], w.Code)
		}
	}
	if w := call(http.MethodGet, "/mux", secret); w.Code != 403 && w.Code != 404 {
		t.Errorf("the terminal socket: status %d, want 403 or 404", w.Code)
	}
	if w := call(http.MethodPost, "/shutdown", secret); w.Code != 403 && w.Code != 404 {
		t.Errorf("shutdown: status %d, want 403 or 404", w.Code)
	}
	if w := call(http.MethodGet, "/api/v1/access/tokens", secret); w.Code != 403 {
		t.Errorf("token list with a token: status %d, want 403", w.Code)
	}
	check := httptest.NewRequest(http.MethodPost, "/api/v1/access/check", strings.NewReader(`{"method":"POST","path":"/api/v1/sessions/x/send"}`))
	check.Header.Set("Authorization", "Bearer "+secret)
	checked := httptest.NewRecorder()
	router.ServeHTTP(checked, check)
	var verdict struct {
		Action  string
		Allowed bool
		Reason  string
	}
	if checked.Code != 200 || json.Unmarshal(checked.Body.Bytes(), &verdict) != nil || verdict.Action != "session.send" || verdict.Allowed || verdict.Reason != access.ReasonLevel {
		t.Errorf("a check with a read token: %d %s", checked.Code, checked.Body)
	}

	var actions struct {
		Actions []struct {
			ID      string
			Summary string
			Allowed bool
		}
	}
	if w := call(http.MethodGet, "/api/v1/access/actions", secret); w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &actions) != nil || len(actions.Actions) != len(access.Catalog()) {
		t.Fatalf("actions: %d %s", w.Code, w.Body)
	}
	for i, action := range actions.Actions {
		if action.Summary == "" {
			t.Errorf("%s has no summary: its route is not in the API spec", action.ID)
		}
		entry := access.Catalog()[i]
		if want := entry.Level == access.LevelRead && entry.Project != access.ProjectAll; action.Allowed != want {
			t.Errorf("%s: allowed = %v for a read grant limited to one project, want %v", action.ID, action.Allowed, want)
		}
	}
	var detail struct {
		Action struct {
			Parameters []map[string]any
			Body       map[string]any
		}
	}
	if w := call(http.MethodGet, "/api/v1/access/actions/session.spawn", secret); w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &detail) != nil {
		t.Fatalf("action detail: %d %s", w.Code, w.Body)
	}
	properties, _ := detail.Action.Body["properties"].(map[string]any)
	if _, ok := properties["projectId"]; !ok {
		t.Errorf("session.spawn body schema has no projectId: %v", detail.Action.Body)
	}
}

type connectSink struct{ events int }

func (s *connectSink) Emit(context.Context, ports.TelemetryEvent) { s.events++ }
func (s *connectSink) Close(context.Context) error                { return nil }

func TestRemoteListenerAcceptsAnAgentTokenAndKeepsItGated(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := access.NewGrant(access.LevelRead, nil, time.Time{})
	_, secret, err := registry.Create("remote-bot", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	router := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{Access: registry}, ControlDeps{})
	state := &authState{agents: registry}
	state.setHash(mobilebridge.HashPassword("secret12"))
	connects := &connectSink{}
	lan := NewLANManager(router, state, 0, slog.Default(), connects)
	call := func(method, path, token string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, http.NoBody)
		req.RemoteAddr = "192.168.1.50:5555"
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		lan.dispatch().ServeHTTP(w, req)
		return w
	}
	if w := call(http.MethodGet, "/api/v1/access/whoami", secret); w.Code != 200 || !strings.Contains(w.Body.String(), `"kind":"token"`) {
		t.Errorf("whoami over the remote listener: %d %s", w.Code, w.Body)
	}
	if w := call(http.MethodGet, "/api/v1/sessions/x/workspace/file?path=.env", secret); w.Code != 403 {
		t.Errorf("a token off the catalog over the remote listener: status %d, want 403", w.Code)
	}
	if connects.events != 0 {
		t.Errorf("an agent token was reported as a connected device %d time(s)", connects.events)
	}
	if w := call(http.MethodGet, "/api/v1/sessions/x/workspace/file?path=.env", "secret12"); w.Code == 403 || w.Code == 401 {
		t.Errorf("the pairing password must keep its reach: status %d", w.Code)
	}
	if w := call(http.MethodPost, "/api/v1/access/tokens", "secret12"); w.Code != 404 {
		t.Errorf("token management over the remote listener: status %d, want 404", w.Code)
	}
	guess := func(token string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/access/whoami", http.NoBody)
		req.RemoteAddr = "192.168.1.77:4444"
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		lan.dispatch().ServeHTTP(w, req)
		return w
	}
	for range 8 {
		guess("wrong-password")
		guess(secret)
	}
	if w := guess("wrong-password"); !strings.Contains(w.Body.String(), "LOCKED_OUT") {
		t.Errorf("a valid agent token must not clear the count of failed attempts from its address, or its holder can guess the pairing password without limit: %d %s", w.Code, w.Body)
	}
	if w := call(http.MethodGet, loopbackTunnelPath+"?port=1", secret); w.Code != 403 || !strings.Contains(w.Body.String(), "GRANT_REFUSED") {
		t.Errorf("an agent token on the loopback tunnel: %d %s, want 403 GRANT_REFUSED", w.Code, w.Body)
	}
	if _, _, err := registry.Revoke("remote-bot"); err != nil {
		t.Fatal(err)
	}
	for range 6 {
		if w := call(http.MethodGet, "/api/v1/access/whoami", secret); w.Code != 401 || !strings.Contains(w.Body.String(), "AGENT_TOKEN_INVALID") {
			t.Fatalf("a revoked token over the remote listener: %d %s", w.Code, w.Body)
		}
	}
	if w := call(http.MethodGet, "/api/v1/access/whoami", "secret12"); w.Code != 200 {
		t.Errorf("an ended token must not lock out its address: status %d", w.Code)
	}
}

type checkVerdict struct {
	Action, Level, Grant, Reason, Message, Code string
	Allowed                                     bool
	Target                                      struct{ Session, Project string }
}

func (f *gateFixture) check(token, body string) (int, checkVerdict) {
	f.t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/access/check", strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	f.router.ServeHTTP(w, req)
	var out checkVerdict
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func TestCheckSaysWhatTheGateWouldDoAndRunsNothing(t *testing.T) {
	f := newGateFixture(t)
	operate := f.token("operator", access.LevelOperate)
	read := f.token("reader", access.LevelRead)
	apiOnly := f.token("api-bot", access.LevelOperate, "api")
	send := func(session string) string {
		return `{"method":"post","path":"/api/v1/sessions/` + session + `/send","body":{"message":"hi"}}`
	}

	status, got := f.check(operate, send("api-1"))
	if status != 200 || !got.Allowed || got.Action != "session.send" || got.Level != access.LevelOperate ||
		got.Grant != access.LevelOperate || got.Target.Session != "api-1" || got.Target.Project != "api" {
		t.Errorf("an allowed send: %d %+v", status, got)
	}
	status, got = f.check(read, send("api-1"))
	if status != 200 || got.Allowed || got.Reason != access.ReasonLevel || got.Grant != access.LevelRead ||
		got.Message != "this grant is read, and session.send needs operate" {
		t.Errorf("a send above the grant's level: %d %+v", status, got)
	}
	status, got = f.check(apiOnly, send("web-1"))
	if status != 200 || got.Allowed || got.Reason != access.ReasonProject || got.Target.Session != "web-1" || got.Target.Project != "" {
		t.Errorf("a send outside the grant's projects: %d %+v", status, got)
	}
	if status, got = f.check(apiOnly, send("api-1")); status != 200 || !got.Allowed || got.Target.Project != "api" {
		t.Errorf("a send inside the grant's projects: %d %+v", status, got)
	}
	if status, got = f.check(apiOnly, `{"method":"POST","path":"/api/v1/sessions","body":{"projectId":"web"}}`); status != 200 || got.Allowed || got.Reason != access.ReasonProject {
		t.Errorf("a spawn outside the grant's projects: %d %+v", status, got)
	}
	if status, got = f.check("", send("api-1")); status != 200 || !got.Allowed || got.Grant != "" || got.Action != "session.send" || got.Target.Project != "api" {
		t.Errorf("a send from a caller with no grant: %d %+v", status, got)
	}

	activity := `{"method":"POST","path":"/api/v1/sessions/api-1/activity"}`
	if status, got = f.check(operate, activity); status != 200 || got.Allowed || got.Reason != access.ReasonCatalog || got.Action != "" {
		t.Errorf("a route outside the catalog, with a grant: %d %+v", status, got)
	}
	if status, got = f.check("", activity); status != 200 || !got.Allowed || got.Action != "" {
		t.Errorf("a route outside the catalog, with no grant: %d %+v", status, got)
	}

	mobile := `{"method":"GET","path":"/api/v1/mobile/status"}`
	remote := httptest.NewRequest(http.MethodPost, "/api/v1/access/check", strings.NewReader(mobile))
	remoteReply := httptest.NewRecorder()
	f.router.ServeHTTP(remoteReply, remote.WithContext(requestscope.WithLAN(remote.Context())))
	if status, got = f.check("", mobile); status != 200 || !got.Allowed || remoteReply.Code != 404 || !strings.Contains(remoteReply.Body.String(), "CHECK_ROUTE_NOT_FOUND") {
		t.Errorf("a route closed to remote callers: local %d %+v, remote %d %s", status, got, remoteReply.Code, remoteReply.Body)
	}

	for body, want := range map[string]string{
		`{"method":"POST","path":"/api/v1/nowhere"}`:         "CHECK_ROUTE_NOT_FOUND",
		`{"method":"","path":"/api/v1/sessions"}`:            "INVALID_CHECK",
		`{"method":"POST","path":"api/v1/sessions"}`:         "INVALID_CHECK",
		`{"method":"PO ST","path":"/api/v1/sessions"}`:       "INVALID_CHECK",
		`{"method":"POST","path":"/api/v1/sessions","body":`: "INVALID_JSON",
	} {
		if status, got = f.check(read, body); status < 400 || got.Code != want {
			t.Errorf("%s: %d %q, want %s", body, status, got.Code, want)
		}
	}
	if len(f.bodies) != 0 {
		t.Errorf("a check reached a handler: %q", f.bodies)
	}
}

type fakeWebhooks struct{ saved webhook.Config }

func (f *fakeWebhooks) Config() (webhook.Config, bool, error) { return f.saved, f.saved.URL != "", nil }
func (f *fakeWebhooks) Save(c webhook.Config) error           { f.saved = c; return nil }
func (f *fakeWebhooks) Remove() error                         { f.saved = webhook.Config{}; return nil }
func (f *fakeWebhooks) Test(context.Context) (int, error)     { return http.StatusOK, nil }
func (f *fakeWebhooks) SaveBot(string, webhook.Config) error  { return nil }

func TestWebhookRoutesServeTheUserAndAManageToken(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	secrets := map[string]string{}
	for _, level := range []string{access.LevelOperate, access.LevelManage} {
		grant, _ := access.NewGrant(level, nil, time.Time{})
		if _, secrets[level], err = registry.Create(level, grant, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	hooks := &fakeWebhooks{}
	router := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{Access: registry, Webhook: hooks}, ControlDeps{})
	put := func(header, value string, hookURL ...string) *httptest.ResponseRecorder {
		target := "https://x.example/hook"
		if len(hookURL) > 0 {
			target = hookURL[0]
		}
		req := httptest.NewRequest(http.MethodPut, "/api/v1/webhook", strings.NewReader(`{"url":"`+target+`","key":"secret-key"}`))
		if header != "" {
			req.Header.Set(header, value)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}
	if w := put("Authorization", "Bearer "+secrets[access.LevelOperate]); w.Code != 403 || !strings.Contains(w.Body.String(), "GRANT_REFUSED") {
		t.Errorf("an operate token: %d %s, want 403 GRANT_REFUSED", w.Code, w.Body)
	}
	if w := put(caller.Header, "api-1"); w.Code != 403 || !strings.Contains(w.Body.String(), "WEBHOOK_REQUIRES_USER") {
		t.Errorf("an agent's CLI: %d %s, want 403 WEBHOOK_REQUIRES_USER", w.Code, w.Body)
	}
	if w := put("Authorization", "Bearer "+secrets[access.LevelManage], "http://127.0.0.1:3001/api/v1/control/shutdown"); w.Code != 400 || !strings.Contains(w.Body.String(), "INVALID_WEBHOOK") {
		t.Errorf("a manage token with a loopback http URL: %d %s, want 400 INVALID_WEBHOOK", w.Code, w.Body)
	}
	if hooks.saved.URL != "" {
		t.Fatalf("an agent saved the webhook: %+v", hooks.saved)
	}
	if w := put("", "", "http://127.0.0.1:3938/hook"); w.Code != 200 || hooks.saved.URL != "http://127.0.0.1:3938/hook" {
		t.Errorf("the user with a loopback http URL: %d %s, saved %+v", w.Code, w.Body, hooks.saved)
	}
	for _, who := range []struct{ header, value string }{{"", ""}, {"Authorization", "Bearer " + secrets[access.LevelManage]}} {
		hooks.saved = webhook.Config{}
		if w := put(who.header, who.value); w.Code != 200 || strings.Contains(w.Body.String(), "secret-key") || hooks.saved.Key != "secret-key" {
			t.Errorf("%q: %d %s, saved %+v", who.header, w.Code, w.Body, hooks.saved)
		}
	}
}

func TestAOMCPHTTPEndpointAuthAndAgentTokenRefusal(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	manageGrant, _ := access.NewGrant(access.LevelManage, nil, time.Time{})
	_, manageSecret, err := registry.Create("manage", manageGrant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	aoMCP := mcpserver.NewHTTPService(mcpserver.HTTPServiceOptions{
		DataDir:      t.TempDir(),
		Version:      "test",
		OnToolCalled: func(string, bool) {},
		SessionLookup: func(_ context.Context, sessionID string) (mcpserver.SessionConfig, bool) {
			switch sessionID {
			case "ao-1", "btw-1":
				return mcpserver.SessionConfig{SessionID: sessionID}, true
			default:
				return mcpserver.SessionConfig{}, false
			}
		},
		SideLookup: func(_ context.Context, hostID string) (mcpserver.SessionConfig, bool) {
			switch hostID {
			case "btw-run1-side-1":
				return mcpserver.SessionConfig{SessionID: "btw-run1-side-1", SideConversationID: "side-1"}, true
			default:
				return mcpserver.SessionConfig{}, false
			}
		},
	})
	router := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{
		Access: registry,
		AOMCP:  aoMCP,
	}, ControlDeps{})
	srv := httptest.NewServer(router)
	defer srv.Close()
	aoMCP.SetBaseURL(srv.URL)

	endpoint, headers, ok := aoMCP.ForSession("ao-1")
	if !ok {
		t.Fatal("ForSession(ao-1) returned ok=false")
	}
	btwSessionEndpoint, btwSessionHeaders, ok := aoMCP.ForSession("btw-1")
	if !ok {
		t.Fatal("ForSession(btw-1) returned ok=false")
	}
	sideEndpoint, sideHeaders, ok := aoMCP.ForSide("btw-run1-side-1")
	if !ok {
		t.Fatal("ForSide(btw-run1-side-1) returned ok=false")
	}
	otherToken, err := aoMCP.Token("ao-2")
	if err != nil {
		t.Fatal(err)
	}

	post := func(targetURL, authHeader, browserCap, body string) *http.Response {
		req, reqErr := http.NewRequest(http.MethodPost, targetURL, strings.NewReader(body))
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if authHeader != "" {
			req.Header.Set("Authorization", authHeader)
		}
		if browserCap != "" {
			req.Header.Set(mcpserver.HeaderBrowserCapability, browserCap)
		}
		resp, doErr := srv.Client().Do(req)
		if doErr != nil {
			t.Fatal(doErr)
		}
		return resp
	}

	const listBody = `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`
	for name, tc := range map[string]struct {
		target string
		auth   string
		status int
	}{
		"missing token":               {endpoint, "", http.StatusUnauthorized},
		"bad token":                   {endpoint, "Bearer nope", http.StatusUnauthorized},
		"mismatched session":          {endpoint, "Bearer " + otherToken, http.StatusUnauthorized},
		"main token on side endpoint": {sideEndpoint, headers["Authorization"], http.StatusUnauthorized},
		"side token on main endpoint": {endpoint, sideHeaders["Authorization"], http.StatusUnauthorized},
		"unknown agent token":         {endpoint, "Bearer aoa_unknown", http.StatusUnauthorized},
		"valid agent token":           {endpoint, "Bearer " + manageSecret, http.StatusForbidden},
		"valid agent token on side":   {sideEndpoint, "Bearer " + manageSecret, http.StatusForbidden},
	} {
		resp := post(tc.target, tc.auth, "", listBody)
		_ = resp.Body.Close()
		if resp.StatusCode != tc.status {
			t.Fatalf("%s: status = %d, want %d", name, resp.StatusCode, tc.status)
		}
	}

	for name, tc := range map[string]struct {
		target      string
		auth        string
		wantBrowser bool
	}{
		"valid main HMAC token":  {endpoint, headers["Authorization"], true},
		"ordinary btw-1 session": {btwSessionEndpoint, btwSessionHeaders["Authorization"], true},
		"valid side HMAC token":  {sideEndpoint, sideHeaders["Authorization"], false},
	} {
		resp := post(tc.target, tc.auth, "browser-cap", listBody)
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "html_render") {
			t.Fatalf("%s: status = %d, body = %s", name, resp.StatusCode, body)
		}
		if hasBrowser := strings.Contains(string(body), `"name":"browser"`); hasBrowser != tc.wantBrowser {
			t.Fatalf("%s: hasBrowser = %v, want %v (body=%s)", name, hasBrowser, tc.wantBrowser, body)
		}
	}
}

func TestMessageFilesUseTextGrants(t *testing.T) {
	f := newGateFixture(t)
	token := f.token("scoped", access.LevelOperate, "api")
	read := f.token("read", access.LevelRead)
	router := NewRouterWithControl(config.Config{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{Access: f.registry}, ControlDeps{})
	for _, tc := range []struct{ path, token string }{
		{"/sessions", token}, {"/sessions/web-1/send", read}, {"/sessions/web-1/conversation/steer-or-send", read},
	} {
		body, typ, _, err := messagefiles.Encode(json.RawMessage(`{"projectId":"web","message":"hi","clientMessageId":"test"}`), []messagefiles.File{{Name: "notes.txt", Size: 1, SHA256: strings.Repeat("0", 64)}}, []io.Reader{strings.NewReader("a")})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/api/v1"+tc.path, body)
		req.Header.Set("Content-Type", typ)
		req.Header.Set("X-AO-Attachment-Upload", "1")
		req.Header.Set("Authorization", "Bearer "+tc.token)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "GRANT_REFUSED") {
			t.Fatalf("%s: %d %s", tc.path, w.Code, w.Body.String())
		}
	}
}

func TestMessageFilesRejectInvalidCallerBeforeReadingManifest(t *testing.T) {
	f := newGateFixture(t)
	read := f.token("scoped", access.LevelRead, "api")
	router := NewRouterWithControl(config.Config{DataDir: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{Access: f.registry}, ControlDeps{})
	for _, tc := range []struct {
		path, token string
		status      int
	}{
		{"/sessions", access.TokenPrefix + "invalid", http.StatusUnauthorized},
		{"/sessions", read, http.StatusForbidden},
		{"/sessions/api-1/send", read, http.StatusForbidden},
		{"/sessions/api-1/conversation/steer-or-send", read, http.StatusForbidden},
	} {
		const invalid = "invalid multipart request"
		body := strings.NewReader(invalid)
		req := httptest.NewRequest(http.MethodPost, "/api/v1"+tc.path, body)
		req.Header.Set("Content-Type", "multipart/form-data; boundary=example")
		req.Header.Set(attachmentUploadHeader, "1")
		req.Header.Set("Authorization", "Bearer "+tc.token)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != tc.status || body.Len() != len(invalid) {
			t.Fatalf("%s: %d, unread %d: %s", tc.path, w.Code, body.Len(), w.Body.String())
		}
	}
}

// readOnlySessions answers what the caller rules read; any other session call panics into a 500.
type readOnlySessions struct {
	controllers.SessionService
	reads *sessionsvc.Service
}

func (s readOnlySessions) Get(ctx context.Context, id domain.SessionID) (domain.Session, error) {
	return s.reads.Get(ctx, id)
}

func (s readOnlySessions) GetRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	return s.reads.GetRecord(ctx, id)
}

func (s readOnlySessions) List(ctx context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error) {
	return s.reads.List(ctx, filter)
}

func (s readOnlySessions) CheckFolder(ctx context.Context, cfg ports.SpawnConfig) error {
	return s.reads.CheckFolder(ctx, cfg)
}

func (s readOnlySessions) Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	if cfg.Folder == "" {
		return s.SessionService.Spawn(ctx, cfg)
	}
	return s.reads.Spawn(ctx, cfg)
}

func (s readOnlySessions) DelegateTask(ctx context.Context, in sessionsvc.DelegateTaskInput) (sessionsvc.DelegateTaskOutcome, error) {
	if in.Folder == "" {
		return s.SessionService.DelegateTask(ctx, in)
	}
	return s.reads.DelegateTask(ctx, in)
}

func callerRulesRouter(t *testing.T, mode domain.OrchestratorMode) (http.Handler, *store.Store) {
	t.Helper()
	db, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	ctx, now := context.Background(), time.Now().UTC()
	for _, id := range []string{"alpha", "beta"} {
		if err := db.UpsertProject(ctx, domain.ProjectRecord{ID: id, Path: filepath.Join(t.TempDir(), id), DisplayName: id, RegisteredAt: now}); err != nil {
			t.Fatal(err)
		}
	}
	for _, rec := range []domain.SessionRecord{
		{ID: "alpha-1", ProjectID: "alpha", Kind: domain.KindOrchestrator},
		{ID: "alpha-2", ProjectID: "alpha", Kind: domain.KindWorker, ParentSessionID: "alpha-1"},
		{ID: "beta-1", ProjectID: "beta", Kind: domain.KindWorker},
	} {
		rec.Harness, rec.CreatedAt, rec.UpdatedAt = domain.HarnessClaudeCode, now, now
		rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}
		if made, err := db.CreateSession(ctx, rec); err != nil || made.ID != rec.ID {
			t.Fatalf("create session %s: %q %v", rec.ID, made.ID, err)
		}
	}
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	load := func(context.Context) (domain.OrchestratorMode, error) { return mode, nil }
	sessions := sessionsvc.New(&sessionmanager.Manager{}, db)
	sessions.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return mode })
	return NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{
		Access: registry, Sessions: readOnlySessions{reads: sessions}, SessionFolders: sessionfolder.New(db), Webhook: &fakeWebhooks{},
		Projects:         projectsvc.NewWithDeps(projectsvc.Deps{Store: db, OrchestratorMode: load}),
		OrchestratorMode: func(context.Context) domain.OrchestratorMode { return mode }, LoadOrchestratorMode: load,
		Conversations: struct {
			controllers.ConversationService
		}{}, BotMentions: struct{ controllers.BotMentioner }{},
	}, ControlDeps{}), db
}

type callerVerdict struct {
	Allowed               bool
	Reason, Code, Message string
}

func callAs(h http.Handler, method, path, session, body string) (int, callerVerdict) {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if session != "" {
		req.Header.Set(caller.Header, session)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	var out callerVerdict
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func checkAs(t *testing.T, h http.Handler, method, path, session, body string) callerVerdict {
	t.Helper()
	status, out := callAs(h, http.MethodPost, "/api/v1/access/check", session, fmt.Sprintf(`{"method":%q,"path":%q,"body":%s}`, method, path, body))
	if status != http.StatusOK {
		t.Fatalf("check %s %s as %q: %d %+v", method, path, session, status, out)
	}
	return out
}

func TestCheckAndActionListAgreeWithTheRealAnswerForEveryCaller(t *testing.T) {
	parameter := regexp.MustCompile(`\{[^}]+\}`)
	for _, mode := range []domain.OrchestratorMode{domain.OrchestratorModeV1, domain.OrchestratorModeV2} {
		for name, session := range map[string]string{"orchestrator": "alpha-1", "worker": "alpha-2", "standalone": "beta-1"} {
			router, _ := callerRulesRouter(t, mode)
			w := httptest.NewRecorder()
			list := httptest.NewRequest(http.MethodGet, "/api/v1/access/actions", http.NoBody)
			list.Header.Set(caller.Header, session)
			router.ServeHTTP(w, list)
			var listed struct {
				Actions []struct {
					ID      string
					Allowed bool
				}
			}
			if json.Unmarshal(w.Body.Bytes(), &listed) != nil || len(listed.Actions) != len(access.Catalog()) {
				t.Fatalf("%s %s: action list: %d %s", mode, name, w.Code, w.Body)
			}
			refused := 0
			for i, action := range access.Catalog() {
				path := parameter.ReplaceAllString(action.Path, "x")
				verdict := checkAs(t, router, action.Method, path, session, "{}")
				status, actual := callAs(router, action.Method, path, session, "{}")
				if verdict.Allowed == (status == http.StatusForbidden) || !verdict.Allowed && (verdict.Reason != access.ReasonCaller || verdict.Code != actual.Code || verdict.Message != actual.Message) {
					t.Errorf("%s %s %s: check says %+v, the call got %d %+v", mode, name, action.ID, verdict, status, actual)
				}
				if !verdict.Allowed {
					refused++
				}
				if !listed.Actions[i].Allowed && verdict.Allowed {
					t.Errorf("%s %s %s: the list says no and the check says yes", mode, name, action.ID)
				}
				if listed.Actions[i].Allowed && !verdict.Allowed && action.ID != "session.spawn" {
					t.Errorf("%s %s %s: the list says yes and every call is refused", mode, name, action.ID)
				}
			}
			if refused == 0 {
				t.Errorf("%s %s: no action was refused, so nothing was compared", mode, name)
			}
		}
		router, _ := callerRulesRouter(t, mode)
		for _, action := range access.Catalog() {
			if verdict := checkAs(t, router, action.Method, parameter.ReplaceAllString(action.Path, "x"), "", "{}"); !verdict.Allowed {
				t.Errorf("%s user %s: %+v", mode, action.ID, verdict)
			}
		}
	}
}

func TestCheckReadsWhatACallAsksForAndChangesNothing(t *testing.T) {
	router, db := callerRulesRouter(t, domain.OrchestratorModeV2)
	for _, tc := range []struct{ session, method, path, body, code string }{
		{"alpha-2", "POST", "/api/v1/sessions", `{"projectId":"alpha","kind":"worker"}`, "ORCHESTRATOR_ONLY"},
		{"alpha-2", "POST", "/api/v1/sessions/alpha-2/provider-switch", `{"targetHarness":"claude-code","permissionMode":"bypass-permissions"}`, "SWITCH_PERMISSION_USER_ONLY"},
		{"alpha-2", "POST", "/api/v1/sessions/beta-1/provider-switch", `{"targetHarness":"claude-code"}`, "NOT_YOUR_WORKER"},
		{"alpha-2", "PUT", "/api/v1/projects/alpha/config", `{"config":{"env":{"A":"b"}}}`, "ORCHESTRATOR_ACCESS_USER_ONLY"},
		{"alpha-2", "PUT", "/api/v1/projects/alpha", `{"displayName":"alpha","config":{"postCreate":["true"]}}`, "ORCHESTRATOR_ACCESS_USER_ONLY"},
		{"alpha-2", "PATCH", "/api/v1/projects/alpha/reviews", `{"reviewer":{"harness":"claude-code","agentConfig":{"permissions":"bypass-permissions"}}}`, "ORCHESTRATOR_ACCESS_USER_ONLY"},
		{"alpha-2", "POST", "/api/v1/projects/beta/session-folders", `{"name":"mine"}`, "SESSION_FOLDER_OTHER_PROJECT"},
		{"beta-1", "POST", "/api/v1/sessions", `{"projectId":"alpha","folder":"mine"}`, "SESSION_FOLDER_OTHER_PROJECT"},
		{"beta-1", "POST", "/api/v1/orchestrators/delegate", `{"projectId":"alpha","brief":"hi","folder":"mine"}`, "SESSION_FOLDER_OTHER_PROJECT"},
		{"alpha-2", "POST", "/api/v1/sessions/alpha-1/conversation/messages", `{"clientMessageId":"m1","text":"hi","botMentions":[{"projectId":"beta"}]}`, "BOT_MENTIONS_USER_ONLY"},
	} {
		verdict := checkAs(t, router, tc.method, tc.path, tc.session, tc.body)
		status, actual := callAs(router, tc.method, tc.path, tc.session, tc.body)
		if verdict.Allowed || verdict.Code != tc.code || status != http.StatusForbidden || actual.Code != tc.code || verdict.Message != actual.Message {
			t.Errorf("%s %s %s: check says %+v, the call got %d %+v, want %s", tc.method, tc.path, tc.body, verdict, status, actual, tc.code)
		}
	}
	for _, tc := range []struct{ session, method, path, body string }{
		{"alpha-2", "POST", "/api/v1/sessions", `{"projectId":"alpha","kind":"subagent"}`},
		{"alpha-2", "POST", "/api/v1/sessions/alpha-2/provider-switch", `{"targetHarness":"claude-code","permissionMode":"auto"}`},
		{"alpha-2", "PUT", "/api/v1/projects/alpha/config", `{"config":{"defaultBranch":"main"}}`},
		{"alpha-2", "POST", "/api/v1/projects/alpha/session-folders", `{"name":"mine"}`},
		{"beta-1", "POST", "/api/v1/sessions", `{"projectId":"beta","folder":"mine"}`},
		{"alpha-1", "POST", "/api/v1/sessions", `{"projectId":"beta","folder":"mine"}`},
		{"", "POST", "/api/v1/sessions", `{"projectId":"beta","folder":"mine"}`},
		{"", "PUT", "/api/v1/projects/alpha/config", `{"config":{"env":{"A":"b"}}}`},
		{"", "POST", "/api/v1/projects", `{"path":"/tmp/x"}`},
	} {
		if verdict := checkAs(t, router, tc.method, tc.path, tc.session, tc.body); !verdict.Allowed {
			t.Errorf("%s %s %s as %q: %+v, want allowed", tc.method, tc.path, tc.body, tc.session, verdict)
		}
	}
	project, _, err := db.GetProject(context.Background(), "alpha")
	if err != nil || project.Config.DefaultBranch != "" || len(project.Config.Env) != 0 {
		t.Errorf("a check changed the project config: %+v %v", project.Config, err)
	}
	if folders, err := db.ListSessionFolders(context.Background(), ""); err != nil || len(folders) != 0 {
		t.Errorf("a check made a folder: %+v %v", folders, err)
	}
}

func TestCheckFailsWhenACallerRuleCannotBeRead(t *testing.T) {
	r := chi.NewRouter()
	gate := &accessGate{routes: r, now: time.Now, sessionProject: func(context.Context, string) (string, bool) { return "", false },
		callerRules: []func(*http.Request) error{func(*http.Request) error { return apierr.Internal("MODE_UNREADABLE", "no") }}}
	r.Use(caller.Middleware, gate.middleware)
	r.Post("/api/v1/access/check", gate.check)
	if status, got := callAs(r, http.MethodPost, "/api/v1/access/check", "alpha-2", `{"method":"POST","path":"/api/v1/access/check"}`); status != http.StatusInternalServerError || got.Allowed {
		t.Errorf("an unreadable rule: %d %+v, want 500 and no answer", status, got)
	}
}
