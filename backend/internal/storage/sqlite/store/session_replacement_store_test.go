package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestSessionReplacementRoundTrip(t *testing.T) {
	s := sqlitetest.MustOpen(t)
	ctx := context.Background()
	at := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	want := domain.SessionReplacement{NewSessionID: "p-2", OldSessionID: "p-1", CreatedAt: at}
	if err := s.RecordSessionReplacement(ctx, want); err != nil {
		t.Fatal(err)
	}
	// A repeated record is not an error and does not change the link.
	if err := s.RecordSessionReplacement(ctx, domain.SessionReplacement{NewSessionID: "p-2", OldSessionID: "p-9", CreatedAt: at}); err != nil {
		t.Fatal(err)
	}
	got, found, err := s.GetSessionReplacing(ctx, "p-2")
	if err != nil || !found {
		t.Fatalf("found=%v err=%v", found, err)
	}
	if got.OldSessionID != "p-1" || !got.CreatedAt.Equal(at) {
		t.Fatalf("got %+v", got)
	}
	if _, found, err := s.GetSessionReplacing(ctx, "p-1"); err != nil || found {
		t.Fatalf("the old session replaces none: found=%v err=%v", found, err)
	}
	list, err := s.ListSessionReplacedBy(ctx, "p-1")
	if err != nil || len(list) != 1 || list[0].NewSessionID != "p-2" {
		t.Fatalf("list=%+v err=%v", list, err)
	}
}

func TestSessionReplacementNeedsBothIDs(t *testing.T) {
	s := sqlitetest.MustOpen(t)
	if err := s.RecordSessionReplacement(context.Background(), domain.SessionReplacement{NewSessionID: "p-2"}); err == nil {
		t.Fatal("expected an error for a missing old session id")
	}
}
