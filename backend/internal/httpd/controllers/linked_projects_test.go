package controllers_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/linkedproject"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
)

type fakeLinkedProjects struct {
	asked   domain.ProjectID
	out     []linkedproject.Outgoing
	sent    *linkedproject.Sent
	err     error
	nudges  int
	workers []domain.SessionRef
	offered bool
}

func (f *fakeLinkedProjects) List(_ context.Context, project domain.ProjectID) ([]linkedproject.Project, error) {
	f.asked = project
	return []linkedproject.Project{{ProjectID: "web", Places: []linkedproject.Place{}, Sessions: []domain.RemoteSession{
		{SessionCard: domain.SessionCard{ID: "s1", Place: "cloud"}, PlaceName: "Cloud"},
	}}}, nil
}

func (f *fakeLinkedProjects) Send(_ context.Context, out linkedproject.Outgoing) (*linkedproject.Sent, error) {
	f.out = append(f.out, out)
	return f.sent, f.err
}

func (f *fakeLinkedProjects) Suggest(_ context.Context, id string, refused error) error {
	return errors.Join(apierr.Conflict("SESSION_TERMINATED", "try Studio for "+id, nil), refused)
}

func (f *fakeLinkedProjects) Running(_ context.Context, project domain.ProjectID) (int, error) {
	if project == "web" {
		return 2, nil
	}
	return 0, nil
}

func (f *fakeLinkedProjects) StartedElsewhere(_ context.Context, project domain.ProjectID, session domain.SessionRef) error {
	f.workers = append(f.workers, session)
	return f.err
}

func (f *fakeLinkedProjects) Offered(context.Context) bool { return f.offered }

func (f *fakeLinkedProjects) Nudge() { f.nudges++ }

func TestSendWithAPlaceReachesOtherPlacesOnlyWhenTheSessionIsThere(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := access.NewGrant(access.LevelOperate, nil, time.Time{})
	_, token, err := registry.Create("api-bot", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	remote := &linkedproject.Sent{Place: "h_b", PlaceName: "Studio", State: "waiting"}
	for name, tc := range map[string]struct {
		body   string
		token  string
		remote bool
		sent   *linkedproject.Sent
		err    error
		status int
		out    []linkedproject.Outgoing
		here   bool
		answer string
	}{
		"the app means this computer":  {body: `{"message":"hi","userAuthored":true}`, sent: remote, status: 200, here: true},
		"runs in another place":        {body: `{"message":"hi","place":"Studio","senderSessionId":"web-2"}`, sent: remote, status: 200, answer: `"place":"h_b","placeName":"Studio","state":"waiting"`, out: []linkedproject.Outgoing{{To: "ao-1", Place: "Studio", Sender: "web-2", Text: "hi"}}},
		"an agent finds it anywhere":   {body: `{"message":"hi","senderSessionId":"web-2"}`, sent: remote, status: 200, answer: `"place":"h_b"`, out: []linkedproject.Outgoing{{To: "ao-1", Sender: "web-2", Text: "hi"}}},
		"runs here":                    {body: `{"message":"hi","senderName":"ao send"}`, status: 200, here: true, out: []linkedproject.Outgoing{{To: "ao-1", Text: "hi"}}},
		"refused":                      {body: `{"message":"hi","senderName":"ao send"}`, err: apierr.Conflict("SESSION_IN_SEVERAL_PLACES", "which?", nil), status: 409, answer: "SESSION_IN_SEVERAL_PLACES", out: []linkedproject.Outgoing{{To: "ao-1", Text: "hi"}}},
		"another computer means this":  {body: `{"message":"hi","senderName":"ao send on laptop"}`, remote: true, sent: remote, status: 200, here: true},
		"a token stays here":           {body: `{"message":"hi","senderName":"ao send"}`, token: token, sent: remote, status: 200, here: true},
		"a token cannot name a place":  {body: `{"message":"hi","place":"cloud"}`, token: token, sent: remote, status: 403, answer: "PLACE_NOT_ALLOWED"},
		"an attachment has no way out": {body: `{"message":"hi","place":"cloud","attachment":{"mimeType":"image/png","data":"aGk="}}`, sent: remote, status: 400, answer: "ATTACHMENT_NOT_ALLOWED"},
	} {
		t.Run(name, func(t *testing.T) {
			sessions, places := newFakeSessionService(), &fakeLinkedProjects{sent: tc.sent, err: tc.err}
			srv := linkedProjectsServer(t, httpd.APIDeps{Sessions: sessions, LinkedProjects: places, Access: registry})
			req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/sessions/ao-1/send", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			if tc.remote {
				req.Header.Set("X-Test-Remote", "1")
			}
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+tc.token)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resp.Body.Close() }()
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != tc.status || !strings.Contains(string(body), tc.answer) {
				t.Errorf("answer %d %s, want %d with %s", resp.StatusCode, body, tc.status, tc.answer)
			}
			if !reflect.DeepEqual(places.out, tc.out) {
				t.Errorf("sent elsewhere %+v, want %+v", places.out, tc.out)
			}
			if here := strings.HasSuffix(sessions.sent, "hi"); here != tc.here {
				t.Errorf("sent here = %q, want %v", sessions.sent, tc.here)
			}
		})
	}
}

func TestARefusedSendNamesTheOtherPlacesToAnAgentHere(t *testing.T) {
	for body, want := range map[string]bool{
		`{"message":"hi","senderSessionId":"web-2"}`:                true,
		`{"message":"hi","senderName":"ao send"}`:                   true,
		`{"message":"hi","senderSessionId":"web-2","place":"here"}`: false,
		`{"message":"hi","userAuthored":true}`:                      false,
	} {
		sessions := newFakeSessionService()
		sessions.sendErr = apierr.Conflict("SESSION_TERMINATED", "Session is terminated", nil)
		for _, places := range []controllers.LinkedProjectService{&fakeLinkedProjects{}, nil} {
			srv := linkedProjectsServer(t, httpd.APIDeps{Sessions: sessions, LinkedProjects: places})
			answer, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/send", body)
			if status != http.StatusConflict || strings.Contains(string(answer), "try Studio for ao-1") != (want && places != nil) {
				t.Errorf("%s: %d %s", body, status, answer)
			}
		}
	}
}

func TestLinkedProjectRoutes(t *testing.T) {
	places := &fakeLinkedProjects{}
	srv := linkedProjectsServer(t, httpd.APIDeps{LinkedProjects: places, HostID: "h_a"})
	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/linked-projects?project=web", "")
	var got struct {
		HostID   string
		Projects []struct{ Sessions []map[string]any }
	}
	if err := json.Unmarshal(body, &got); err != nil || status != http.StatusOK {
		t.Fatalf("%d %s: %v", status, body, err)
	}
	if places.asked != "web" || got.HostID != "h_a" || got.Projects[0].Sessions[0]["placeName"] != "Cloud" || got.Projects[0].Sessions[0]["id"] != "s1" {
		t.Fatalf("asked %q, got %s", places.asked, body)
	}
	if strings.Contains(string(body), "available") {
		t.Errorf("available without the feature: %s", body)
	}
	places.offered = true
	if body, _, _ := doRequest(t, srv, http.MethodGet, "/api/v1/linked-projects", ""); !strings.Contains(string(body), `"available":true`) {
		t.Errorf("not available with the feature: %s", body)
	}
	srv = linkedProjectsServer(t, httpd.APIDeps{Sessions: newFakeSessionService(), LinkedProjects: places})
	for query, want := range map[string]bool{"?project=web": true, "?project=docs": false} {
		if body, _, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions"+query, ""); strings.Contains(string(body), `"elsewhere":2`) != want || strings.Contains(string(body), "elsewhere") != want {
			t.Errorf("sessions%s = %s", query, body)
		}
	}
	if _, status, _ = doRequest(t, srv, http.MethodPost, "/api/v1/projects/sync-nudge", ""); status != http.StatusAccepted || places.nudges != 1 {
		t.Fatalf("nudge: %d, %d nudges", status, places.nudges)
	}
}

func TestAWorkerInAnotherPlaceIsRecorded(t *testing.T) {
	places := &fakeLinkedProjects{}
	srv := linkedProjectsServer(t, httpd.APIDeps{LinkedProjects: places})
	for range 2 {
		if body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/linked-projects/web/workers", `{"place":"cloud","sessionId":"c-7"}`); status != http.StatusOK && status != http.StatusNoContent {
			t.Fatalf("%d %s", status, body)
		}
	}
	if want := (domain.SessionRef{Place: "cloud", SessionID: "c-7"}); len(places.workers) != 2 || places.workers[0] != want {
		t.Errorf("recorded %v", places.workers)
	}
	places.err = apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	if body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/linked-projects/gone/workers", `{"place":"cloud","sessionId":"c-7"}`); status != http.StatusNotFound || !strings.Contains(string(body), "PROJECT_NOT_FOUND") {
		t.Errorf("%d %s", status, body)
	}
}

type fakeOrchestratorState struct {
	got domain.OrchestratorState
	err error
}

func (f *fakeOrchestratorState) State(context.Context, domain.ProjectID) (domain.OrchestratorState, []string, error) {
	return domain.OrchestratorState{Routines: []domain.CarriedRoutine{}, FollowUps: []domain.CarriedFollowUp{}}, nil, f.err
}

func (f *fakeOrchestratorState) Replace(_ context.Context, _ domain.ProjectID, state domain.OrchestratorState) (domain.OrchestratorState, []string, error) {
	f.got = state
	return state, []string{"Announce it."}, f.err
}

func TestOrchestratorStateRoutes(t *testing.T) {
	const path = "/api/v1/projects/web/orchestrator/state"
	state := &fakeOrchestratorState{}
	srv := linkedProjectsServer(t, httpd.APIDeps{OrchestratorState: state})
	if body, status, _ := doRequest(t, srv, http.MethodGet, path, ""); status != http.StatusOK || strings.TrimSpace(string(body)) != `{"routines":[],"followUps":[],"settings":{},"leftOut":[]}` {
		t.Errorf("GET: %d %s", status, body)
	}
	body, status, _ := doRequest(t, srv, http.MethodPut, path, `{"followUps":[],"settings":{"objective":"Keep CI green."}}`)
	if status != http.StatusOK || !strings.Contains(string(body), `"leftOut":["Announce it."]`) || state.got.Routines != nil || state.got.FollowUps == nil || *state.got.Settings.Objective != "Keep CI green." {
		t.Errorf("PUT: %d %s, got %+v", status, body, state.got)
	}
	state.err = apierr.Invalid(orchestratorevent.StateRefusedCode, "Bad schedule", nil)
	if body, status, _ := doRequest(t, srv, http.MethodPut, path, `{}`); status != http.StatusUnprocessableEntity || !strings.Contains(string(body), orchestratorevent.StateRefusedCode) {
		t.Errorf("a state that breaks a rule: %d %s", status, body)
	}
	state.err = apierr.Conflict("SESSION_MOVING", "It is moving", nil)
	if _, status, _ := doRequest(t, srv, http.MethodPut, path, `{}`); status != http.StatusConflict {
		t.Errorf("while it moves: %d", status)
	}
	if _, status, _ := doRequest(t, srv, http.MethodPut, path, `[]`); status != http.StatusBadRequest {
		t.Errorf("not an object: %d", status)
	}
}

func TestOnlyThePersonHereConnectsThisComputer(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := access.NewGrant(access.LevelManage, nil, time.Time{})
	_, token, err := registry.Create("agent", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	secret, path := strings.Repeat("a", 64), mobilebridge.Path(t.TempDir())
	if err := mobilebridge.Save(path, mobilebridge.State{AccountToken: secret, AccountTokenHash: mobilebridge.HashPassword(secret)}); err != nil {
		t.Fatal(err)
	}
	srv := linkedProjectsServer(t, httpd.APIDeps{Access: registry, Mobile: &controllers.MobileController{Bridge: &controllers.BridgeService{ConfigPath: path, HostID: "h_a"}}})
	connect := func(bearer string) (int, string) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/linked-projects/connect", strings.NewReader(`{"accountId":"user-a"}`))
		req.Header.Set("Content-Type", "application/json")
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(body)
	}
	if status, body := connect(token); status != http.StatusForbidden || strings.Contains(body, secret) {
		t.Errorf("a token: %d %s", status, body)
	}
	if status, body := connect(""); status != http.StatusOK || !strings.Contains(body, secret) || !strings.Contains(body, `"remoteAccess":false`) {
		t.Errorf("the person: %d %s", status, body)
	}
}

func linkedProjectsServer(t *testing.T, deps httpd.APIDeps) *httptest.Server {
	t.Helper()
	router := httpd.NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, deps, httpd.ControlDeps{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Test-Remote") != "" {
			r = r.WithContext(requestscope.WithCredential(r.Context(), requestscope.Credential{Kind: requestscope.CredentialAccount}))
		}
		router.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv
}
