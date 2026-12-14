package controllers

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	teamsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/team"
	"github.com/aoagents/agent-orchestrator/backend/internal/teamcredential"
	"github.com/go-chi/chi/v5"
)

type teamFixture struct {
	project  domain.ProjectID
	request  teamsvc.Request
	session  domain.SessionID
	event    string
	launchID string
}

func TestTeamQueueRequiresLocalTransport(t *testing.T) {
	fixture := &teamFixture{}
	router := chi.NewRouter()
	(&TeamController{Svc: fixture}).Register(router)
	request := httptest.NewRequest("POST", "/projects/demo/team", strings.NewReader(`{"operation":"queue","sessionId":"worker-1","arguments":{"action":"next"}}`))
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request.WithContext(requestscope.WithLAN(request.Context())))
	if response.Code != 403 || fixture.project != "" || !strings.Contains(response.Body.String(), "TASK_LOCAL_ONLY") {
		t.Fatalf("remote queue call: %d %s", response.Code, response.Body.String())
	}
}

func (f *teamFixture) Execute(_ context.Context, project domain.ProjectID, request teamsvc.Request) (json.RawMessage, error) {
	f.project = project
	f.request = request
	return json.RawMessage(`{"enabled":true}`), nil
}
func (f *teamFixture) Hook(_ context.Context, session domain.SessionID, event string, launchID string) (json.RawMessage, error) {
	f.session = session
	f.event = event
	f.launchID = launchID
	return json.RawMessage(`{"decision":"block","reason":"Pending mail"}`), nil
}

func TestTeamControllerPreservesSessionIdentityAndHookOutput(t *testing.T) {
	fixture := &teamFixture{}
	router := chi.NewRouter()
	(&TeamController{Svc: fixture}).Register(router)
	request := httptest.NewRequest("POST", "/projects/project-one/team", strings.NewReader(`{"operation":"send","sessionId":"worker-1","arguments":{"recipient":"chief","subject":"Done","body":"Evidence"}}`))
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != 200 || fixture.project != "project-one" || fixture.request.SessionID != "worker-1" {
		t.Fatalf("request identity lost: %d %s", response.Code, response.Body.String())
	}
	request = httptest.NewRequest("POST", "/sessions/worker-1/team-hook", strings.NewReader(`{"event":"Stop"}`))
	response = httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != 200 || fixture.session != "worker-1" || fixture.event != "Stop" || !strings.Contains(response.Body.String(), `"decision":"block"`) {
		t.Fatalf("hook output lost: %s", response.Body.String())
	}
}

func TestTeamControllerForwardsHookLaunchIdentity(t *testing.T) {
	fixture := &teamFixture{}
	router := chi.NewRouter()
	(&TeamController{Svc: fixture}).Register(router)
	request := httptest.NewRequest("POST", "/sessions/worker-1/team-hook", strings.NewReader(`{"event":"Stop","launchId":"launch-9"}`))
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != 200 || fixture.launchID != "launch-9" {
		t.Fatalf("launch identity lost: %d %q", response.Code, fixture.launchID)
	}
	// Callbacks that predate fencing omit the field; they still route.
	request = httptest.NewRequest("POST", "/sessions/worker-1/team-hook", strings.NewReader(`{"event":"Stop"}`))
	response = httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != 200 || fixture.launchID != "" {
		t.Fatalf("legacy hook rejected: %d %q", response.Code, response.Body.String())
	}
}

func TestTeamControllerRejectsUnknownEventsAndRequestFields(t *testing.T) {
	router := chi.NewRouter()
	(&TeamController{Svc: &teamFixture{}}).Register(router)
	for _, test := range []struct{ path, body string }{{"/sessions/worker-1/team-hook", `{"event":"Unknown"}`}, {"/projects/project/team", `{"operation":"status","actor":"orchestrator"}`}} {
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest("POST", test.path, strings.NewReader(test.body)))
		if response.Code != 400 {
			t.Fatalf("accepted invalid input: %s", response.Body.String())
		}
	}
}

func TestTeamControllerEnforcesCredentialIdentity(t *testing.T) {
	dataDir := t.TempDir()
	credentials, err := teamcredential.LoadOrCreate(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	principal, err := teamcredential.ReadPrincipal(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name, path, body, token string
		remote                  requestscope.CredentialKind
		status                  int
	}{
		{"host Principal", "/projects/p/team", `{"operation":"status"}`, principal, "", 200},
		{"host agent", "/projects/p/team", `{"operation":"inbox","sessionId":"p-worker"}`, credentials.Session("p-worker"), "", 200},
		{"missing host credential", "/projects/p/team", `{"operation":"status"}`, "", "", 401},
		{"agent credential bound to session", "/projects/p/team", `{"operation":"inbox","sessionId":"p-worker"}`, credentials.Session("p-other"), "", 401},
		{"agent credential is not Principal", "/projects/p/team", `{"operation":"status"}`, credentials.Session("p-worker"), "", 401},
		{"host hook", "/sessions/p-worker/team-hook", `{"event":"Stop"}`, credentials.Session("p-worker"), "", 200},
		{"paired desktop", "/projects/p/team", `{"operation":"status"}`, "", requestscope.CredentialDevice, 200},
		{"paired desktop cannot assert agent", "/projects/p/team", `{"operation":"inbox","sessionId":"p-worker"}`, "", requestscope.CredentialDevice, 403},
		{"remote password cannot manage team", "/projects/p/team", `{"operation":"status"}`, "", requestscope.CredentialPassword, 403},
		{"remote device cannot post hooks", "/sessions/p-worker/team-hook", `{"event":"Stop"}`, "", requestscope.CredentialDevice, 403},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			router := chi.NewRouter()
			(&TeamController{Svc: &teamFixture{}, Credentials: credentials}).Register(router)
			req := httptest.NewRequest("POST", tt.path, strings.NewReader(tt.body))
			req.Header.Set(teamcredential.Header, tt.token)
			if tt.remote != "" {
				ctx := requestscope.WithCredential(requestscope.WithLAN(req.Context()), requestscope.Credential{Kind: tt.remote})
				req = req.WithContext(ctx)
			}
			response := httptest.NewRecorder()
			router.ServeHTTP(response, req)
			if response.Code != tt.status {
				t.Fatalf("status = %d, want %d: %s", response.Code, tt.status, response.Body.String())
			}
		})
	}
}
