package daemon

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func TestPersistentChatHostKeepSetUsesDurableOwnership(t *testing.T) {
	before := time.Now().UTC()
	records := []domain.SessionRecord{
		{ID: "live-chat", Mode: domain.SessionModeChat, Harness: domain.HarnessCodex},
		{ID: "terminated-chat", Mode: domain.SessionModeChat, Harness: domain.HarnessCodex, IsTerminated: true},
		{ID: "tui", Mode: domain.SessionModeTUI, Harness: domain.HarnessCodex},
		{ID: "other-provider", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode},
		{ID: "hibernated-chat", Mode: domain.SessionModeChat, Harness: domain.HarnessCodex, HibernatedAt: &before},
	}
	keep := persistentChatHostKeepSet(records, []domain.Review{{ID: "recoverable-review"}})
	if len(keep) != 3 {
		t.Fatalf("keep = %v, want both live Chat providers and the reviewer", keep)
	}
	if _, ok := keep["live-chat"]; !ok {
		t.Fatalf("keep = %v, missing live-chat", keep)
	}
	if _, ok := keep["other-provider"]; !ok {
		t.Fatalf("keep = %v, missing other-provider", keep)
	}
	if _, ok := keep["review-recoverable-review"]; !ok {
		t.Fatalf("keep = %v, missing recoverable reviewer host", keep)
	}
}

type keepSetStore struct {
	records []domain.SessionRecord
	reviews []domain.Review
	busy    map[string]bool
	busyErr error
}

func (s keepSetStore) ListAllSessions(context.Context) ([]domain.SessionRecord, error) {
	return s.records, nil
}

func (s keepSetStore) ListRecoverableChatReviews(context.Context) ([]domain.Review, error) {
	return s.reviews, nil
}

func (s keepSetStore) ReviewChatBusy(_ context.Context, id string) (bool, error) {
	return s.busy[id], s.busyErr
}

func TestPersistentChatHostKeepSetKeepsOnlyWorkingReviewers(t *testing.T) {
	now := time.Now().UTC()
	store := keepSetStore{
		records: []domain.SessionRecord{
			{ID: "awake", Mode: domain.SessionModeChat},
			{ID: "hibernated", Mode: domain.SessionModeChat, HibernatedAt: &now},
			{ID: "terminated", Mode: domain.SessionModeChat, IsTerminated: true},
		},
		reviews: []domain.Review{
			{ID: "awake-idle", SessionID: "awake"},
			{ID: "awake-running", SessionID: "awake"},
			{ID: "hibernated-idle", SessionID: "hibernated"},
			{ID: "hibernated-running", SessionID: "hibernated"},
			{ID: "terminated-running", SessionID: "terminated"},
		},
		busy: map[string]bool{"awake-running": true, "hibernated-running": true, "terminated-running": true},
	}
	keep, err := persistentChatHosts(context.Background(), store)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]struct{}{"awake": {}, "review-awake-running": {}, "review-hibernated-running": {}}
	if !maps.Equal(keep, want) {
		t.Fatalf("keep = %v, want %v", keep, want)
	}

	store.busyErr = errors.New("database unavailable")
	if err := reconcilePersistentChatHosts(context.Background(), t.TempDir(), store); !errors.Is(err, store.busyErr) {
		t.Fatalf("reconcile with unreadable review work = %v, want %v", err, store.busyErr)
	}
}

func TestSideHostsSurviveOnlyTheirDesktopLaunch(t *testing.T) {
	dir := t.TempDir()
	for _, id := range []string{"btw-current-one", "btw-current-two", "btw-previous-one", "main"} {
		if err := os.MkdirAll(filepath.Join(dir, "chat-hosts", id), 0700); err != nil {
			t.Fatal(err)
		}
	}
	keep := map[string]struct{}{}
	keepLaunchSideHosts(dir, "current", keep)
	if len(keep) != 2 {
		t.Fatalf("kept side hosts: %v", keep)
	}
	if _, ok := keep["btw-previous-one"]; ok {
		t.Fatal("kept a previous desktop launch")
	}
}
