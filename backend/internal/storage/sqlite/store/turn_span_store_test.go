package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestListTurnSpansReadsBothTurnTablesForTheNamedSessions(t *testing.T) {
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	ctx := context.Background()
	seedProject(t, s, "spans")
	session := func() domain.SessionRecord {
		t.Helper()
		rec, err := s.CreateSession(ctx, sampleRecord("spans"))
		mustNoError(t, err)
		return rec
	}
	chat, terminal, other := session(), session(), session()
	since := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	raw := openRawDB(t, dir)
	for _, rec := range []domain.SessionRecord{chat, other} {
		conversation := "conv-" + string(rec.ID)
		_, err := s.CreateConversation(ctx, conversation, domain.ConversationScopeSession, "spans", rec.ID, since)
		mustNoError(t, err)
		for _, turn := range []struct {
			id, state  string
			start, end any
		}{
			{"old", "completed", since.Add(-3 * time.Hour), since.Add(-2 * time.Hour)},
			{"across", "completed", since.Add(-time.Hour), since.Add(time.Hour)},
			{"queued", "queued", nil, nil},
			{"lost", "failed", since.Add(time.Hour), nil},
			{"running", "running", since.Add(2 * time.Hour), nil},
		} {
			_, err := raw.ExecContext(ctx, `INSERT INTO conversation_turns (id, conversation_id, handled_by_session_id, state, requested_at, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				conversation+turn.id, conversation, rec.ID, turn.state, since, turn.start, turn.end)
			mustNoError(t, err)
		}
	}
	for i, end := range []time.Duration{-time.Hour, 30 * time.Minute} {
		mustNoError(t, s.RecordTerminalTurnRequest(ctx, domain.TerminalTurn{
			SessionID: terminal.ID, Harness: domain.HarnessClaudeCode, NativeSessionID: "n", UserRequest: "ask", RequestedAt: since.Add(time.Duration(i-2) * time.Hour),
		}))
		mustNoError(t, s.RecordTerminalTurnResponse(ctx, terminal.ID, "answer", since.Add(end)))
	}

	spans, err := s.ListTurnSpans(ctx, []domain.SessionID{chat.ID, terminal.ID}, since)
	mustNoError(t, err)
	got := map[domain.TurnSpan]bool{}
	for _, span := range spans {
		got[domain.TurnSpan{SessionID: span.SessionID, StartedAt: span.StartedAt.UTC(), EndedAt: span.EndedAt.UTC()}] = true
	}
	want := []domain.TurnSpan{
		{SessionID: chat.ID, StartedAt: since.Add(-time.Hour), EndedAt: since.Add(time.Hour)},
		{SessionID: chat.ID, StartedAt: since.Add(2 * time.Hour)},
		{SessionID: terminal.ID, StartedAt: since.Add(-time.Hour), EndedAt: since.Add(30 * time.Minute)},
	}
	if len(spans) != len(want) {
		t.Fatalf("spans = %+v, want %+v", spans, want)
	}
	for _, span := range want {
		if !got[span] {
			t.Errorf("missing %+v in %+v", span, spans)
		}
	}
	if none, err := s.ListTurnSpans(ctx, nil, since); err != nil || len(none) != 0 {
		t.Errorf("no sessions: %+v, %v", none, err)
	}
}
