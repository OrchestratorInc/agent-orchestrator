package controllers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	settingssvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/settings"
)

type harnessDefaultSettingsService struct {
	hibernationSettingsService
	defaults map[string]domain.HarnessDefault
}

func (s *harnessDefaultSettingsService) Get(context.Context) (settingssvc.Snapshot, error) {
	return settingssvc.Snapshot{HarnessDefaults: s.defaults}, nil
}

func (s *harnessDefaultSettingsService) SetHarnessDefault(_ context.Context, agent domain.AgentHarness, patch settingssvc.HarnessDefaultPatch) (settingssvc.Snapshot, error) {
	if agent != domain.HarnessCodex {
		return settingssvc.Snapshot{}, settingssvc.ErrUnknownHarness
	}
	value := s.defaults[string(agent)]
	if patch.DisabledModels != nil {
		value.DisabledModels = *patch.DisabledModels
	}
	if patch.Permissions != nil {
		value.Permissions = *patch.Permissions
	}
	if patch.DefaultModel != nil {
		value.DefaultModel = *patch.DefaultModel
	}
	if patch.DefaultEffort != nil {
		value.DefaultEffort = *patch.DefaultEffort
	}
	s.defaults[string(agent)] = value
	return settingssvc.Snapshot{HarnessDefaults: s.defaults}, nil
}

func TestSettingsHarnessDefaultPatchRequiresAPreference(t *testing.T) {
	svc := &harnessDefaultSettingsService{defaults: map[string]domain.HarnessDefault{}}
	c := &SettingsController{Svc: svc}
	patch := func(agent, body string) int {
		router := chi.NewRouter()
		router.Patch("/api/v1/settings/harness-defaults/{agent}", c.setHarnessDefault)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/harness-defaults/"+agent, strings.NewReader(body)))
		return w.Code
	}
	for _, body := range []string{`{}`, `{"model":"gpt-5","effort":"low"}`} {
		if code := patch("codex", body); code != http.StatusBadRequest {
			t.Fatalf("body=%s status=%d", body, code)
		}
	}
	if code := patch("not-an-agent", `{"disabledModels":[]}`); code != http.StatusNotFound {
		t.Fatalf("unknown harness status=%d", code)
	}
	if code := patch("codex", `{"disabledModels":["gpt-5","gpt-5-mini"]}`); code != http.StatusOK {
		t.Fatalf("disabled models status=%d", code)
	}
	if code := patch("codex", `{"permissions":"bypass-permissions"}`); code != http.StatusOK {
		t.Fatalf("permissions status=%d", code)
	}
	want := domain.HarnessDefault{DisabledModels: []string{"gpt-5", "gpt-5-mini"}, Permissions: domain.PermissionModeBypassPermissions}
	if got := svc.defaults["codex"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("after both = %+v", got)
	}
	if code := patch("codex", `{"defaultModel":"gpt-5","defaultEffort":"high"}`); code != http.StatusOK {
		t.Fatalf("default model status=%d", code)
	}
	want = domain.HarnessDefault{DisabledModels: []string{"gpt-5", "gpt-5-mini"}, Permissions: domain.PermissionModeBypassPermissions, DefaultModel: "gpt-5", DefaultEffort: "high"}
	if got := svc.defaults["codex"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("a default model patch must keep disabled models and permissions: %+v", got)
	}
}
