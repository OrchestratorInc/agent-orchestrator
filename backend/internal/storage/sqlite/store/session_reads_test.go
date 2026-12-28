package store_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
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
	if err := s.MarkSessionViewed(ctx, id, t2); err != nil {
		t.Fatalf("mark viewed: %v", err)
	}
	if err := s.RecordSessionReply(ctx, id, t1); err != nil {
		t.Fatalf("record reply: %v", err)
	}
	if state, _ := readState(t, s, id); !state.Unread() || !state.ViewedAt.Equal(t2) {
		t.Fatalf("a reply nobody read is unread and keeps the view time: %+v", state)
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
	if err := s.RecordSessionReply(ctx, id, t2); err != nil {
		t.Fatalf("record reply: %v", err)
	}
	if err := s.MarkSessionRead(ctx, id, t2); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if err := s.MarkSessionRead(ctx, id, t1); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	state, _ := readState(t, s, id)
	if !state.ReadAt.Equal(t2) || state.Unread() {
		t.Fatalf("read position stays at the later read: %+v", state)
	}
}

func TestReadPositionStopsAtTheLatestReply(t *testing.T) {
	s, id := seedReadSession(t)
	ctx := context.Background()
	t1 := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	if err := s.RecordSessionReply(ctx, id, t1); err != nil {
		t.Fatalf("record reply: %v", err)
	}
	if err := s.MarkSessionRead(ctx, id, time.Date(2099, 1, 1, 0, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if state, _ := readState(t, s, id); !state.ReadAt.Equal(t1) {
		t.Fatalf("read position = %v, want the latest reply %v", state.ReadAt, t1)
	}
	if err := s.RecordSessionReply(ctx, id, t1.Add(time.Minute)); err != nil {
		t.Fatalf("record reply: %v", err)
	}
	if state, _ := readState(t, s, id); !state.Unread() {
		t.Fatalf("a reply after a future-dated read is still unread: %+v", state)
	}
}

// A reply or a read is a session change every client hears about, with the
// same payload a session update carries, so a refetch sees the new state.
func TestReplyAndReadPublishSessionUpdated(t *testing.T) {
	s, id := seedReadSession(t)
	ctx := context.Background()
	at := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	for _, step := range []struct {
		name  string
		write func() error
	}{
		{"reply", func() error { return s.RecordSessionReply(ctx, id, at) }},
		{"read", func() error { return s.MarkSessionRead(ctx, id, at) }},
		{"unread", func() error { return s.MarkSessionUnread(ctx, id) }},
	} {
		base, err := s.LatestSeq(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if err := step.write(); err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		got, err := s.EventsAfter(ctx, base, 10)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 || got[0].Type != "session_updated" || got[0].SessionID != string(id) {
			t.Fatalf("%s events = %+v, want one session_updated naming %s", step.name, got, id)
		}
		var payload struct {
			ID           string `json:"id"`
			Activity     string `json:"activity"`
			IsTerminated *bool  `json:"isTerminated"`
		}
		if err := json.Unmarshal(got[0].Payload, &payload); err != nil {
			t.Fatal(err)
		}
		if payload.ID != string(id) || payload.Activity == "" || payload.IsTerminated == nil {
			t.Fatalf("%s payload = %s, want the session's own update fields", step.name, got[0].Payload)
		}
	}
}

func TestReadStateStoresCanonicalUTC(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dataDir)
	seedProject(t, s, "reads")
	rec, err := s.CreateSession(ctx, sampleRecord("reads"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	ist, err := time.LoadLocation("Asia/Kolkata")
	if err != nil {
		t.Fatalf("load zone: %v", err)
	}
	at := time.Date(2026, 12, 15, 15, 30, 0, 0, ist)
	if err := s.RecordSessionReply(ctx, rec.ID, at); err != nil {
		t.Fatalf("record reply: %v", err)
	}
	if err := s.MarkSessionRead(ctx, rec.ID, at); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	raw, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "ao.db"))
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	var replyAt, readAt string
	if err := raw.QueryRowContext(ctx, `SELECT CAST(reply_at AS TEXT), CAST(read_at AS TEXT) FROM session_reads WHERE session_id = ?`, string(rec.ID)).Scan(&replyAt, &readAt); err != nil {
		t.Fatalf("read raw columns: %v", err)
	}
	want := at.UTC().String()
	if replyAt != want || readAt != want {
		t.Fatalf("stored reply_at %q, read_at %q; want canonical UTC %q", replyAt, readAt, want)
	}
}

func TestHasClaimingSession(t *testing.T) {
	ctx := context.Background()
	s := sqlitetest.MustOpen(t)
	seedProject(t, s, "claim")

	has, err := s.HasClaimingSession(ctx)
	if err != nil || has {
		t.Fatalf("empty = %v, %v; want false", has, err)
	}

	prep := sampleRecord("claim")
	prep.IsTaskPreparation = true
	if _, err := s.CreateSession(ctx, prep); err != nil {
		t.Fatal(err)
	}
	for _, exempt := range []domain.RequestedOutput{domain.RequestedOutputLegacyOnboarding, domain.RequestedOutputRoutine} {
		rec := sampleRecord("claim")
		rec.RequestedOutput = exempt
		if _, err := s.CreateSession(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	has, err = s.HasClaimingSession(ctx)
	if err != nil || has {
		t.Fatalf("with only prep/exempt = %v, %v; want false", has, err)
	}

	if _, err := s.CreateSession(ctx, sampleRecord("claim")); err != nil {
		t.Fatal(err)
	}
	has, err = s.HasClaimingSession(ctx)
	if err != nil || !has {
		t.Fatalf("with real session = %v, %v; want true", has, err)
	}
}
