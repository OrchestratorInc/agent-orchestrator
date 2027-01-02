package controllers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

type claudeInChromeStatusFunc func(context.Context) (domain.ClaudeInChromeStatus, error)

func (f claudeInChromeStatusFunc) ClaudeInChromeStatus(ctx context.Context) (domain.ClaudeInChromeStatus, error) {
	return f(ctx)
}

func TestSettingsClaudeInChromeStatus(t *testing.T) {
	get := func(c *SettingsController) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		c.getClaudeInChrome(w, httptest.NewRequest(http.MethodGet, "/api/v1/settings/claude-in-chrome", nil))
		return w
	}
	if w := get(&SettingsController{}); w.Code != http.StatusNotImplemented {
		t.Fatalf("status without a source = %d, want 501", w.Code)
	}

	status := domain.ClaudeInChromeStatus{
		Mode: domain.ClaudeInChromeFollow, ClaudeSetting: true, Enabled: true, SignIn: domain.ClaudeInChromeSignInClaude,
		Progress: domain.ClaudeInChromeProgress{Open: 3, Restarting: 1, Restarted: 2},
	}
	c := &SettingsController{ClaudeInChrome: claudeInChromeStatusFunc(func(context.Context) (domain.ClaudeInChromeStatus, error) {
		return status, nil
	})}
	w := get(c)
	body := w.Body.String()
	for _, want := range []string{`"mode":"follow"`, `"claudeSetting":true`, `"signIn":"claude"`, `"restarting":1`, `"restarted":2`, `"overrides":[]`} {
		if w.Code != http.StatusOK || !strings.Contains(body, want) {
			t.Fatalf("status = %d, body %s lacks %s", w.Code, body, want)
		}
	}

	status.Mode = domain.ClaudeInChromeOff
	status.Overrides = []domain.ClaudeInChromeOverride{{ProjectID: "landing", Name: "AO landing", On: true}}
	body = get(c).Body.String()
	if !strings.Contains(body, `"mode":"off"`) || !strings.Contains(body, `{"projectId":"landing","name":"AO landing","on":true}`) {
		t.Fatalf("body = %s, want off and the landing override", body)
	}
}
