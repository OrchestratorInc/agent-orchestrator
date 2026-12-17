package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
)

type botsExperienceSettingsService struct {
	hibernationSettingsService
	bots bool
}

func (s *botsExperienceSettingsService) SetBotsExperience(_ context.Context, enabled bool) (settingssvc.Snapshot, error) {
	s.bots = enabled
	s.calls++
	return settingssvc.Snapshot{BotsExperience: enabled}, nil
}

func TestSettingsBotsExperienceRequiresBoolean(t *testing.T) {
	svc := &botsExperienceSettingsService{}
	c := &SettingsController{Svc: svc}
	patch := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		c.setBotsExperience(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/bots-experience", strings.NewReader(body)))
		return w
	}
	for _, body := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`} {
		if w := patch(body); w.Code != http.StatusBadRequest || svc.calls != 0 {
			t.Fatalf("body=%s status=%d calls=%d", body, w.Code, svc.calls)
		}
	}
	for _, enabled := range []bool{true, false} {
		w := patch(`{"enabled":` + strconv.FormatBool(enabled) + `}`)
		var got SettingsResponse
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || svc.bots != enabled || got.BotsExperience != enabled {
			t.Fatalf("enabled=%v status=%d stored=%v response=%+v err=%v", enabled, w.Code, svc.bots, got, err)
		}
	}
}

func TestSettingsBotsExperienceNotImplementedWithoutSetter(t *testing.T) {
	c := &SettingsController{Svc: &hibernationSettingsService{}}
	w := httptest.NewRecorder()
	c.setBotsExperience(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/bots-experience", strings.NewReader(`{"enabled":true}`)))
	if w.Code != http.StatusNotImplemented {
		t.Fatalf("status = %d, want 501", w.Code)
	}
}

type unsupportedBotsExperienceService struct{ hibernationSettingsService }

func (s *unsupportedBotsExperienceService) SetBotsExperience(context.Context, bool) (settingssvc.Snapshot, error) {
	return settingssvc.Snapshot{}, settingssvc.ErrBotsExperienceUnsupported
}

func TestSettingsBotsExperienceNotImplementedWhenStoreCannotSave(t *testing.T) {
	c := &SettingsController{Svc: &unsupportedBotsExperienceService{}}
	w := httptest.NewRecorder()
	c.setBotsExperience(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/bots-experience", strings.NewReader(`{"enabled":true}`)))
	if w.Code != http.StatusNotImplemented {
		t.Fatalf("status = %d, want 501", w.Code)
	}
}

type deprecatedBotsExperienceService struct{ hibernationSettingsService }

func (s *deprecatedBotsExperienceService) SetBotsExperience(context.Context, bool) (settingssvc.Snapshot, error) {
	return settingssvc.Snapshot{}, settingssvc.ErrBotsExperienceDeprecated
}

func TestSettingsBotsExperienceForbiddenWhenDeprecated(t *testing.T) {
	c := &SettingsController{Svc: &deprecatedBotsExperienceService{}}
	w := httptest.NewRecorder()
	c.setBotsExperience(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/bots-experience", strings.NewReader(`{"enabled":true}`)))
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "BOTS_EXPERIENCE_DEPRECATED") {
		t.Fatalf("status = %d body = %s, want 403 BOTS_EXPERIENCE_DEPRECATED", w.Code, w.Body.String())
	}
}
