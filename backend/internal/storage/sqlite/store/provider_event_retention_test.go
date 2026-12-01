package store_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

const retainedPayload = `{"text":"provider output"}`

type retentionFixture struct {
	t     *testing.T
	s     *sqlite.Store
	raw   *sql.DB
	ctx   context.Context
	ready map[string]domain.SessionID
}

func newRetentionFixture(t *testing.T) *retentionFixture {
	t.Helper()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	seedProject(t, s, "retention")
	raw, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "ao.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	return &retentionFixture{t: t, s: s, raw: raw, ctx: context.Background(), ready: map[string]domain.SessionID{}}
}

func (f *retentionFixture) conversation(id string) domain.SessionID {
	f.t.Helper()
	rec := sampleRecord("retention")
	rec.Mode = domain.SessionModeChat
	session, err := f.s.CreateSession(f.ctx, rec)
	if err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.s.CreateConversation(f.ctx, id, domain.ConversationScopeSession, "retention", session.ID, histClock); err != nil {
		f.t.Fatal(err)
	}
	if err := f.s.ClaimChatControllerGeneration(f.ctx, session.ID, "gen-1"); err != nil {
		f.t.Fatal(err)
	}
	f.ready[id] = session.ID
	return session.ID
}

func minute(m int) time.Time { return histClock.Add(time.Duration(m) * time.Minute) }

func (f *retentionFixture) startTurn(conversation, turn string, m int) {
	f.t.Helper()
	if err := f.s.AdoptProviderTurn(f.ctx, conversation, f.ready[conversation], "gen-1", turn, "provider-"+turn, minute(m)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *retentionFixture) finishTurn(conversation, turn string, m int) {
	f.t.Helper()
	if err := f.s.SettleTurn(f.ctx, conversation, "provider-"+turn, domain.TurnStateCompleted, "", minute(m)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *retentionFixture) archive(conversation, eventID, method string, m int) bool {
	f.t.Helper()
	projected := false
	inserted, err := f.s.ProjectProviderEvent(f.ctx, conversation, f.ready[conversation], "gen-1", eventID, method,
		retainedPayload, minute(m), func(context.Context) error { projected = true; return nil })
	if err != nil {
		f.t.Fatal(err)
	}
	if inserted != projected {
		f.t.Fatalf("event %q inserted=%v but projected=%v", eventID, inserted, projected)
	}
	return projected
}

func (f *retentionFixture) prune(before time.Time) {
	f.t.Helper()
	var cursor int64
	for {
		next, _, err := f.s.PruneProviderEvents(f.ctx, cursor, before, 2)
		if err != nil {
			f.t.Fatal(err)
		}
		if next == cursor {
			return
		}
		cursor = next
	}
}

func (f *retentionFixture) payloads(conversation string) map[string]string {
	f.t.Helper()
	rows, err := f.raw.Query(`SELECT method || ' ' || provider_event_id, payload_json
FROM conversation_provider_events WHERE conversation_id = ? ORDER BY id`, conversation)
	if err != nil {
		f.t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	got := map[string]string{}
	for rows.Next() {
		var key, payload string
		if err := rows.Scan(&key, &payload); err != nil {
			f.t.Fatal(err)
		}
		got[key] = payload
	}
	if err := rows.Err(); err != nil {
		f.t.Fatal(err)
	}
	return got
}

func assertPayloads(t *testing.T, got, want map[string]string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("archive rows = %v, want %v", got, want)
	}
	for key, payload := range want {
		if got[key] != payload {
			t.Fatalf("archive row %q = %q, want %q (all rows %v)", key, got[key], payload, got)
		}
	}
}

func TestPruneProviderEventsKeepsOnlyWhatReplayNeeds(t *testing.T) {
	f := newRetentionFixture(t)
	f.conversation("chat")
	f.conversation("busy")

	f.startTurn("chat", "turn-1", 0)
	f.archive("chat", "", "activity.completed", 1)
	f.archive("chat", "acp-host:host-1:1", "message", 2)
	f.archive("chat", "acp-history:item", "activity.started", 3)
	f.startTurn("busy", "turn-busy", 3)
	f.archive("busy", "", "message", 4)
	f.archive("chat", "", "turn.completed", 5)
	f.finishTurn("chat", "turn-1", 5)
	f.startTurn("chat", "turn-2", 10)
	f.archive("chat", "acp-host:host-1:2", "message", 11)
	f.finishTurn("chat", "turn-2", 12)
	f.archive("chat", "", "message", 120)
	f.archive("chat", "", "reasoning", 121)

	f.prune(minute(60))

	assertPayloads(t, f.payloads("chat"), map[string]string{
		"activity.started acp-history:item": "{}",
		"turn.completed ":                   retainedPayload,
		"message acp-host:host-1:2":         "{}",
		"message ":                          retainedPayload,
		"reasoning ":                        retainedPayload,
	})
	assertPayloads(t, f.payloads("busy"), map[string]string{"message ": retainedPayload})

	if f.archive("chat", "acp-history:item", "activity.started", 200) {
		t.Fatal("native history replay of an emptied row projected again")
	}
	if f.archive("chat", "acp-host:host-1:2", "message", 200) {
		t.Fatal("host journal replay of the latest turn projected again")
	}
}

func TestPruneProviderEventsKeepsHostRowsUntilALaterPromptCompletes(t *testing.T) {
	f := newRetentionFixture(t)
	f.conversation("chat")

	f.startTurn("chat", "turn-1", 0)
	f.archive("chat", "acp-host:host-1:1", "message", 1)
	f.archive("chat", "acp-host:host-1:2", "reasoning", 2)
	f.finishTurn("chat", "turn-1", 2)
	f.startTurn("chat", "steer", 3)
	f.finishTurn("chat", "steer", 4)
	if _, err := f.raw.Exec(`UPDATE conversation_turns SET batched_input = 1 WHERE id = 'steer'`); err != nil {
		t.Fatal(err)
	}
	f.startTurn("chat", "refused", 5)
	if err := f.s.SettleTurn(f.ctx, "chat", "provider-refused", domain.TurnStateFailed, "previous ACP prompt is active or not acknowledged", minute(6)); err != nil {
		t.Fatal(err)
	}
	f.archive("chat", "", "message", 120)
	f.archive("chat", "", "message", 121)

	f.prune(minute(60))

	assertPayloads(t, f.payloads("chat"), map[string]string{
		"message acp-host:host-1:1":   "{}",
		"reasoning acp-host:host-1:2": "{}",
		"message ":                    retainedPayload,
	})
}

func TestPruneProviderEventsSettlesAShortLastWindow(t *testing.T) {
	f := newRetentionFixture(t)
	f.conversation("chat")

	f.startTurn("chat", "turn-1", 0)
	f.archive("chat", "", "message", 1)
	f.finishTurn("chat", "turn-1", 2)

	f.prune(minute(60))

	assertPayloads(t, f.payloads("chat"), map[string]string{})
}

func TestPruneProviderEventsChecksTheAgeOfEveryRow(t *testing.T) {
	f := newRetentionFixture(t)
	f.conversation("chat")

	f.startTurn("chat", "turn-1", 0)
	f.finishTurn("chat", "turn-1", 1)
	f.archive("chat", "", "message", 120)
	f.archive("chat", "", "reasoning", 2)

	f.prune(minute(60))

	assertPayloads(t, f.payloads("chat"), map[string]string{"message ": retainedPayload})
}

func TestPruneProviderEventsSettlesABusyConversationOnALaterPass(t *testing.T) {
	f := newRetentionFixture(t)
	f.conversation("chat")

	f.startTurn("chat", "turn-1", 0)
	f.archive("chat", "", "message", 1)
	f.prune(minute(60))
	assertPayloads(t, f.payloads("chat"), map[string]string{"message ": retainedPayload})

	f.finishTurn("chat", "turn-1", 2)
	f.prune(minute(60))
	assertPayloads(t, f.payloads("chat"), map[string]string{})
}
