package chat

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type observeSideFailureStore struct {
	SideStore
	onFailed func()
}

func (s observeSideFailureStore) SetSideFailed(context.Context, string, string, string, time.Time) error {
	s.onFailed()
	return nil
}

func TestSideRestoreFailureDoesNotExposeStaleRetryClaim(t *testing.T) {
	service := &Service{log: slog.New(slog.DiscardHandler), now: time.Now}
	const id = "side"
	var manager *sideManager
	failureRecorded := false
	manager = newSideManager(service, observeSideFailureStore{onFailed: func() {
		failureRecorded = true
		// If a retry can acquire the manager lock as the store publishes
		// failed, it must not encounter the completed restore's claim.
		if manager.mu.TryLock() {
			defer manager.mu.Unlock()
			if manager.restoring[id] != nil {
				t.Error("failure is visible while the finished restore can swallow a retry")
			}
		}
	}}, "run")
	t.Cleanup(manager.cancel)

	ctx, cancel := context.WithCancel(manager.ctx)
	cancel()
	manager.restoring[id] = cancel
	manager.restore(ctx, domain.SideConversation{ID: id})
	if !failureRecorded {
		t.Fatal("restore did not publish failure")
	}
	if manager.restoring[id] != nil {
		t.Fatal("finished restore is still claimed")
	}
}
