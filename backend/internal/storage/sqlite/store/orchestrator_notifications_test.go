package store_test

import (
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestOrchestratorNotificationsDefaultAndPartialUpdate(t *testing.T) {
	s := newTestStore(t)
	read := func() domain.OrchestratorNotifications {
		t.Helper()
		settings, err := s.GetAppSettings(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return settings.OrchestratorNotifications
	}
	if got := read(); got != domain.DefaultOrchestratorNotifications() {
		t.Fatalf("new install = %+v, want questions on and routines off", got)
	}
	on, off := true, false
	if err := s.SetOrchestratorNotifications(t.Context(), domain.OrchestratorNotificationsUpdate{Routines: &on}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got := read(); !got.NeedsYou || !got.Routines {
		t.Fatalf("after routines on = %+v, want questions left on", got)
	}
	if err := s.SetOrchestratorNotifications(t.Context(), domain.OrchestratorNotificationsUpdate{NeedsYou: &off}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got := read(); got.NeedsYou || !got.Routines {
		t.Fatalf("after questions off = %+v, want routines left on", got)
	}
}
