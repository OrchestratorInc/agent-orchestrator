package controllers_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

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
