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
	"github.com/aoagents/agent-orchestrator/backend/internal/service/linkedproject"
)

type fakeLinkedProjects struct {
	asked  domain.ProjectID
	out    []linkedproject.Outgoing
	sent   *linkedproject.Sent
	err    error
	nudges int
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
