package controllers_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/webhook"
)

func TestRemoteAccessCanSaveOnlyAnHTTPSWebhook(t *testing.T) {
	hooks := webhook.NewDispatcher(t.TempDir(), "", nil)
	router := chi.NewRouter()
	(&controllers.WebhookController{Svc: hooks}).Register(router)
	put := func(url string, remote bool) int {
		req := httptest.NewRequest(http.MethodPut, "/webhook", strings.NewReader(`{"url":"`+url+`"}`))
		if remote {
			req = req.WithContext(requestscope.WithLAN(req.Context()))
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w.Code
	}
	for _, url := range []string{"http://127.0.0.1:3001/shutdown", "http://localhost:3001/api/v1/awake", "HTTP://[::1]:3001/x"} {
		if code := put(url, true); code != http.StatusBadRequest {
			t.Errorf("remote %s: %d, want 400", url, code)
		}
	}
	if _, set, _ := hooks.Config(); set {
		t.Fatal("a remote caller saved a loopback webhook")
	}
	if code := put("https://x.example/hook", true); code != http.StatusOK {
		t.Errorf("remote https: %d, want 200", code)
	}
	if code := put("http://127.0.0.1:9/hook", false); code != http.StatusOK {
		t.Errorf("local loopback http: %d, want 200", code)
	}
}

type ownerCall struct{ session, id, name string }

type fakeOwners struct{ calls []ownerCall }

func (f *fakeOwners) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	if id == "gone" {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s := domain.Session{SessionRecord: domain.SessionRecord{ID: id}}
	for _, c := range f.calls {
		if c.session == string(id) {
			s.OwnerID, s.OwnerName = c.id, c.name
		}
	}
	return s, nil
}

func (f *fakeOwners) SetOwner(_ context.Context, id domain.SessionID, ownerID, ownerName string) error {
	if id == "gone" {
		return apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	f.calls = append(f.calls, ownerCall{string(id), ownerID, ownerName})
	return nil
}

func TestOwnerRouteRecordsTheBotAndKeepsItsWebhook(t *testing.T) {
	dir := t.TempDir()
	owners := &fakeOwners{}
	router := chi.NewRouter()
	(&controllers.WebhookController{Svc: webhook.NewDispatcher(dir, "", nil), Owners: owners}).Register(router)
	target := "/sessions/s-1/owner"
	send := func(method, body string, remote, agent bool) int {
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		if remote {
			req = req.WithContext(requestscope.WithLAN(req.Context()))
		}
		if agent {
			req.Header.Set(caller.Header, "s-9")
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w.Code
	}
	if code := send(http.MethodPut, `{"id":"key-1","name":"Grok"}`, false, true); code != http.StatusForbidden {
		t.Fatalf("agent caller: %d, want 403", code)
	}
	if code := send(http.MethodPut, `{"name":"Grok"}`, false, false); code != http.StatusBadRequest {
		t.Fatalf("no owner id: %d, want 400", code)
	}
	if code := send(http.MethodPut, `{"id":"key-1","name":"Grok","webhookUrl":"http://127.0.0.1:3001/shutdown"}`, true, false); code != http.StatusBadRequest {
		t.Fatalf("remote loopback webhook: %d, want 400", code)
	}
	target = "/sessions/gone/owner"
	if code := send(http.MethodPut, `{"id":"key-1","name":"Grok","webhookUrl":"https://x.example/hook","webhookKey":"k"}`, true, false); code != http.StatusNotFound {
		t.Fatalf("unknown session: %d, want 404", code)
	}
	if raw, _ := os.ReadFile(filepath.Join(dir, "bot-webhooks.json")); strings.Contains(string(raw), "key-1") {
		t.Fatalf("a failed claim saved the webhook: %s", raw)
	}
	target = "/sessions/s-1/owner"
	if len(owners.calls) != 0 {
		t.Fatalf("refused calls set an owner: %+v", owners.calls)
	}
	if code := send(http.MethodPut, `{"id":"key-1","name":" Grok\n Bot ","webhookUrl":"https://x.example/hook","webhookKey":"k"}`, true, false); code != http.StatusOK {
		t.Fatalf("remote https: %d, want 200", code)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "bot-webhooks.json"))
	if err != nil || !strings.Contains(string(raw), "https://x.example/hook") || !strings.Contains(string(raw), "key-1") {
		t.Fatalf("bot webhook file = %s, %v", raw, err)
	}
	target = "/sessions/gone/owner"
	if code := send(http.MethodPut, `{"id":"key-1","name":"Grok","webhookUrl":"https://y.example/hook","webhookKey":"k2"}`, true, false); code != http.StatusNotFound {
		t.Fatalf("unknown session: %d, want 404", code)
	}
	if raw, err = os.ReadFile(filepath.Join(dir, "bot-webhooks.json")); err != nil || !strings.Contains(string(raw), "x.example") || strings.Contains(string(raw), "y.example") {
		t.Fatalf("a failed claim replaced the webhook: %s, %v", raw, err)
	}
	target = "/sessions/s-1/owner"
	if code := send(http.MethodDelete, ``, true, false); code != http.StatusOK {
		t.Fatalf("release: %d, want 200", code)
	}
	want := []ownerCall{{"s-1", "key-1", "Grok Bot"}, {"s-1", "", ""}}
	if len(owners.calls) != 2 || owners.calls[0] != want[0] || owners.calls[1] != want[1] {
		t.Fatalf("calls = %+v, want %+v", owners.calls, want)
	}
}

func TestAClaimWhoseWebhookCannotBeSavedGivesTheSessionBack(t *testing.T) {
	dir := t.TempDir()
	owners := &fakeOwners{calls: []ownerCall{{"s-1", "key-0", "Old Bot"}}}
	router := chi.NewRouter()
	(&controllers.WebhookController{Svc: webhook.NewDispatcher(dir, "", nil), Owners: owners}).Register(router)
	if err := os.WriteFile(filepath.Join(dir, "bot-webhooks.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodPut, "/sessions/s-1/owner", strings.NewReader(`{"id":"key-1","name":"Grok","webhookUrl":"https://x.example/hook","webhookKey":"k"}`)))
	if w.Code == http.StatusOK {
		t.Fatal("claim succeeded without its webhook")
	}
	want := []ownerCall{{"s-1", "key-0", "Old Bot"}, {"s-1", "key-1", "Grok"}, {"s-1", "key-0", "Old Bot"}}
	if len(owners.calls) != len(want) || owners.calls[1] != want[1] || owners.calls[2] != want[2] {
		t.Fatalf("calls = %+v, want claim then give back: %+v", owners.calls, want)
	}
}

type slowFailingBots struct {
	*webhook.Dispatcher
	started, release chan struct{}
}

func (b slowFailingBots) SaveBot(string, webhook.Config) error {
	close(b.started)
	<-b.release
	return errors.New("disk full")
}

func TestAReleaseDuringAFailingClaimStaysReleased(t *testing.T) {
	owners := &fakeOwners{calls: []ownerCall{{"s-1", "key-0", "Old Bot"}}}
	bots := slowFailingBots{webhook.NewDispatcher(t.TempDir(), "", nil), make(chan struct{}), make(chan struct{})}
	router := chi.NewRouter()
	(&controllers.WebhookController{Svc: bots, Owners: owners}).Register(router)
	serve := func(method, body string) <-chan int {
		done := make(chan int, 1)
		go func() {
			w := httptest.NewRecorder()
			router.ServeHTTP(w, httptest.NewRequest(method, "/sessions/s-1/owner", strings.NewReader(body)))
			done <- w.Code
		}()
		return done
	}
	claim := serve(http.MethodPut, `{"id":"key-1","name":"Grok","webhookUrl":"https://x.example/hook","webhookKey":"k"}`)
	<-bots.started
	release := serve(http.MethodDelete, "")
	time.Sleep(100 * time.Millisecond)
	close(bots.release)
	if code := <-claim; code == http.StatusOK {
		t.Fatal("claim succeeded without its webhook")
	}
	if code := <-release; code != http.StatusOK {
		t.Fatalf("release: %d", code)
	}
	if last := owners.calls[len(owners.calls)-1]; last != (ownerCall{"s-1", "", ""}) {
		t.Fatalf("calls = %+v, want the release last", owners.calls)
	}
}
