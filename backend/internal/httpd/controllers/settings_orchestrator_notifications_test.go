package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	settingssvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/settings"
)

type orchestratorNotificationsSettingsService struct {
	hibernationSettingsService
	saved []domain.OrchestratorNotificationsUpdate
}

func (s *orchestratorNotificationsSettingsService) SetOrchestratorNotifications(_ context.Context, update domain.OrchestratorNotificationsUpdate) (settingssvc.Snapshot, error) {
	s.saved = append(s.saved, update)
	return settingssvc.Snapshot{OrchestratorNotifications: domain.OrchestratorNotifications{NeedsYou: true, Routines: true}}, nil
}

func TestSettingsOrchestratorNotifications(t *testing.T) {
	svc := &orchestratorNotificationsSettingsService{}
	patch := func(c *SettingsController, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		c.setOrchestratorNotifications(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/orchestrator-notifications", strings.NewReader(body)))
		return w
	}
	for _, body := range []string{`{}`, `{"routines":null}`, `{"routines":"true"}`} {
		if w := patch(&SettingsController{Svc: svc}, body); w.Code != http.StatusBadRequest || len(svc.saved) != 0 {
			t.Fatalf("body=%s status=%d saved=%v", body, w.Code, svc.saved)
		}
	}
	w := patch(&SettingsController{Svc: svc}, `{"routines":true}`)
	var got SettingsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || !got.OrchestratorNotifications.NeedsYou || !got.OrchestratorNotifications.Routines {
		t.Fatalf("status=%d response=%+v err=%v", w.Code, got.OrchestratorNotifications, err)
	}
	if len(svc.saved) != 1 || svc.saved[0].NeedsYou != nil || svc.saved[0].Routines == nil || !*svc.saved[0].Routines {
		t.Fatalf("saved = %+v, want only routines changed", svc.saved)
	}
	if w := patch(&SettingsController{Svc: &hibernationSettingsService{}}, `{"routines":true}`); w.Code != http.StatusNotImplemented {
		t.Fatalf("without a setter: status = %d, want 501", w.Code)
	}
}
