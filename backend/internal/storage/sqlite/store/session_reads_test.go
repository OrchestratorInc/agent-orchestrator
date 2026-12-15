package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func seedReadSession(t *testing.T) (*sqlite.Store, domain.SessionID) {
	t.Helper()
	s := newTestStore(t)
	seedProject(t, s, "reads")
	rec, err := s.CreateSession(context.Background(), sampleRecord("reads"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	return s, rec.ID
}

func readState(t *testing.T, s *sqlite.Store, id domain.SessionID) (domain.SessionReadState, bool) {
	t.Helper()
	states, err := s.SessionReadStates(context.Background(), []domain.SessionID{id})
	if err != nil {
		t.Fatalf("read states: %v", err)
	}
	state, ok := states[id]
	return state, ok
}

func TestSessionReadStateLifecycle(t *testing.T) {
	s, id := seedReadSession(t)
	ctx := context.Background()
	t1 := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	t2 := t1.Add(time.Minute)

	if _, ok := readState(t, s, id); ok {
		t.Fatal("a session that never replied has no read state")
	}
	if err := s.RecordSessionReply(ctx, id, t1); err != nil {
		t.Fatalf("record reply: %v", err)
	}
	if state, _ := readState(t, s, id); !state.Unread() {
		t.Fatalf("a reply nobody read is unread: %+v", state)
	}
	if err := s.MarkSessionRead(ctx, id, t1); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if state, _ := readState(t, s, id); state.Unread() {
		t.Fatalf("reading up to the reply reads it: %+v", state)
	}
	if err := s.RecordSessionReply(ctx, id, t2); err != nil {
		t.Fatalf("record reply: %v", err)
	}
	if state, _ := readState(t, s, id); !state.Unread() || !state.ReplyAt.Equal(t2) {
		t.Fatalf("a newer reply is unread: %+v", state)
	}
	if err := s.MarkSessionRead(ctx, id, t2); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if err := s.MarkSessionUnread(ctx, id); err != nil {
		t.Fatalf("mark unread: %v", err)
	}
	if state, _ := readState(t, s, id); !state.Unread() {
		t.Fatalf("mark unread brings the reply back: %+v", state)
	}
}

func TestMarkReadUpToOlderReplyStaysUnread(t *testing.T) {
	s, id := seedReadSession(t)
	ctx := context.Background()
	t1 := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	if err := s.RecordSessionReply(ctx, id, t1.Add(time.Second)); err != nil {
		t.Fatalf("record reply: %v", err)
	}
	if err := s.MarkSessionRead(ctx, id, t1); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if state, _ := readState(t, s, id); !state.Unread() {
		t.Fatalf("a reply newer than what the client saw stays unread: %+v", state)
	}
}

func TestReadAtNeverMovesBackward(t *testing.T) {
	s, id := seedReadSession(t)
	ctx := context.Background()
	t1 := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	t2 := t1.Add(time.Minute)
	if err := s.MarkSessionRead(ctx, id, t2); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if err := s.MarkSessionRead(ctx, id, t1); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if err := s.RecordSessionReply(ctx, id, t1); err != nil {
		t.Fatalf("record reply: %v", err)
	}
	state, _ := readState(t, s, id)
	if !state.ReadAt.Equal(t2) || state.Unread() {
		t.Fatalf("read position stays at the later read: %+v", state)
	}
}
