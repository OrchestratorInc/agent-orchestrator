package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	settingssvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/settings"
)

type notificationsRevampSettingsService struct {
	hibernationSettingsService
	revamp bool
}

func (s *notificationsRevampSettingsService) SetNotificationsRevamp(_ context.Context, enabled bool) (settingssvc.Snapshot, error) {
	s.revamp = enabled
	s.calls++
	return settingssvc.Snapshot{NotificationsRevamp: enabled}, nil
}

func TestSettingsNotificationsRevampRequiresBoolean(t *testing.T) {
	svc := &notificationsRevampSettingsService{}
	c := &SettingsController{Svc: svc}
	patch := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		c.setNotificationsRevamp(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/notifications-revamp", strings.NewReader(body)))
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
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || svc.revamp != enabled || got.NotificationsRevamp != enabled {
			t.Fatalf("enabled=%v status=%d stored=%v response=%+v err=%v", enabled, w.Code, svc.revamp, got, err)
		}
	}
}

func TestSettingsNotificationsRevampNotImplementedWithoutSetter(t *testing.T) {
	c := &SettingsController{Svc: &hibernationSettingsService{}}
	w := httptest.NewRecorder()
	c.setNotificationsRevamp(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/notifications-revamp", strings.NewReader(`{"enabled":true}`)))
	if w.Code != http.StatusNotImplemented {
		t.Fatalf("status = %d, want 501", w.Code)
	}
}

type unsupportedNotificationsRevampService struct{ hibernationSettingsService }

func (s *unsupportedNotificationsRevampService) SetNotificationsRevamp(context.Context, bool) (settingssvc.Snapshot, error) {
	return settingssvc.Snapshot{}, settingssvc.ErrNotificationsRevampUnsupported
}

func TestSettingsNotificationsRevampNotImplementedWhenStoreCannotSave(t *testing.T) {
	c := &SettingsController{Svc: &unsupportedNotificationsRevampService{}}
	w := httptest.NewRecorder()
	c.setNotificationsRevamp(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/notifications-revamp", strings.NewReader(`{"enabled":true}`)))
	if w.Code != http.StatusNotImplemented {
		t.Fatalf("status = %d, want 501", w.Code)
	}
}
