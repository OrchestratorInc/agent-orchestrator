package store_test

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type archivedEvent struct {
	method, payload string
}

func archiveTurnEvent(t *testing.T, s *sqlite.Store, conversation string, session domain.SessionID,
	eventID, method, turn, item string, at time.Time, project func(context.Context) error) bool {
	t.Helper()
	if project == nil {
		project = func(context.Context) error { return nil }
	}
	payload := fmt.Sprintf(`{"kind":%q,"providerTurnId":%q,"providerItemId":%q,"delta":"0123456789"}`, method, turn, item)
	applied, err := s.ProjectProviderEvent(context.Background(), conversation, session, "gen-1", eventID, method, payload, at, project)
	if err != nil {
		t.Fatalf("archive %s %s: %v", method, eventID, err)
	}
	return applied
}

func archiveByEventID(t *testing.T, s *sqlite.Store, conversation string) (map[string]archivedEvent, int) {
	t.Helper()
	rows, err := s.ProviderEventsSince(context.Background(), conversation, 0, 1000)
	if err != nil {
		t.Fatalf("read archive: %v", err)
	}
	out := map[string]archivedEvent{}
	for _, row := range rows {
		if row.ProviderEventID != "" {
			out[row.ProviderEventID] = archivedEvent{method: row.Method, payload: row.PayloadJson}
		}
	}
	return out, len(rows)
}

func TestSettledTurnDropsItsStreamedArchiveRows(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	at := histClock
	archiveTurnEvent(t, s, conversation, session, "start", "turn.started", "t1", "", at, nil)
	archiveTurnEvent(t, s, conversation, session, "", "message.delta", "t1", "m1", at, nil)
	archiveTurnEvent(t, s, conversation, session, "keyed-delta", "message.delta", "t1", "m1", at, nil)
	archiveTurnEvent(t, s, conversation, session, "other-turn-delta", "reasoning.delta", "t2", "r1", at, nil)
	archiveTurnEvent(t, s, conversation, session, "a1-first", "activity.started", "t1", "a1", at, nil)
	archiveTurnEvent(t, s, conversation, session, "", "activity.started", "t1", "a1", at, nil)
	archiveTurnEvent(t, s, conversation, session, "a1-done", "activity.completed", "t1", "a1", at, nil)
	archiveTurnEvent(t, s, conversation, session, "a2-open", "activity.started", "t1", "a2", at, nil)
	archiveTurnEvent(t, s, conversation, session, "m1-done", "message.completed", "t1", "m1", at, nil)
	archiveTurnEvent(t, s, conversation, session, "end", "turn.completed", "t1", "", at, nil)

	archive, total := archiveByEventID(t, s, conversation)
	kept := []string{"start", "other-turn-delta", "a1-done", "a2-open", "m1-done", "end"}
	if total != len(kept) {
		t.Fatalf("archive has %d rows %+v, want only %v", total, archive, kept)
	}
	for _, id := range kept {
		if archive[id].method == "" {
			t.Fatalf("%s was compacted", id)
		}
	}
	for _, id := range []string{"keyed-delta", "a1-first"} {
		if archiveTurnEvent(t, s, conversation, session, id, "message.delta", "t1", "m1", at, nil) {
			t.Fatalf("replayed %s was archived again after its row was compacted", id)
		}
	}
}

func TestReplayedDeltaAfterSettlementStaysDeduplicated(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	appendDelta := func(txCtx context.Context) error {
		return s.AppendAssistantDelta(txCtx, conversation, "m1", "t1", "hello", "message-1", histClock)
	}
	archiveTurnEvent(t, s, conversation, session, "start", "turn.started", "t1", "", histClock, nil)
	archiveTurnEvent(t, s, conversation, session, "delta-1", "message.delta", "t1", "m1", histClock, appendDelta)
	archiveTurnEvent(t, s, conversation, session, "end", "turn.completed", "t1", "", histClock, nil)
	if archive, _ := archiveByEventID(t, s, conversation); archive["delta-1"].method != "" {
		t.Fatalf("delta-1 = %+v, want it compacted", archive["delta-1"])
	}

	if archiveTurnEvent(t, s, conversation, session, "delta-1", "message.delta", "t1", "m1", histClock, appendDelta) {
		t.Fatal("a replayed delta was projected again after its turn settled")
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Messages) != 1 || snapshot.Messages[0].Text != "hello" {
		t.Fatalf("messages = %+v, want the delta applied once", snapshot.Messages)
	}
}

func TestProviderArchiveSweepCompactsSettledRows(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	old, recent := histClock, histClock.Add(48*time.Hour)
	archiveTurnEvent(t, s, conversation, session, "", "command.output.delta", "t1", "c1", old, nil)
	archiveTurnEvent(t, s, conversation, session, "keyed-delta", "message.delta", "t1", "m1", old, nil)
	archiveTurnEvent(t, s, conversation, session, "a1-first", "activity.started", "t1", "a1", old, nil)
	archiveTurnEvent(t, s, conversation, session, "a1-done", "activity.completed", "t1", "a1", old, nil)
	archiveTurnEvent(t, s, conversation, session, "recent-delta", "message.delta", "t2", "m2", recent, nil)
	for i := range 3 {
		archiveTurnEvent(t, s, conversation, session, "", "message.delta", "t2", "m2", recent.Add(time.Duration(i)), nil)
	}

	sweepAll := func() (deleted int64) {
		t.Helper()
		for range 10 {
			batch, err := s.SweepProviderArchive(ctx, histClock.Add(24*time.Hour))
			if err != nil {
				t.Fatalf("sweep: %v", err)
			}
			deleted += batch.Deleted
			if batch.Done {
				return deleted
			}
		}
		t.Fatal("sweep never finished")
		return 0
	}
	if deleted := sweepAll(); deleted != 3 {
		t.Fatalf("sweep deleted %d rows, want the 3 settled ones", deleted)
	}
	archive, total := archiveByEventID(t, s, conversation)
	if total != 5 || archive["a1-done"].method == "" || archive["recent-delta"].method == "" {
		t.Fatalf("archive after sweep = %d rows %+v", total, archive)
	}
	if deleted := sweepAll(); deleted != 0 {
		t.Fatalf("a second sweep revisited rows: deleted %d", deleted)
	}
	if archiveTurnEvent(t, s, conversation, session, "keyed-delta", "message.delta", "t1", "m1", old, nil) {
		t.Fatal("a swept event was archived again on replay")
	}
}

func TestFailedSessionDeleteKeepsReplayKeys(t *testing.T) {
	s, session, conversation, dbPath := guardedConversationFixture(t)
	ctx := context.Background()
	archiveTurnEvent(t, s, conversation, session, "start", "turn.started", "t1", "", histClock, nil)
	archiveTurnEvent(t, s, conversation, session, "delta-1", "message.delta", "t1", "m1", histClock, nil)
	archiveTurnEvent(t, s, conversation, session, "end", "turn.completed", "t1", "", histClock, nil)

	raw := openRawDB(t, filepath.Dir(dbPath))
	for _, query := range []string{
		`UPDATE sessions SET is_terminated = 1`,
		`CREATE TRIGGER refuse_session_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'refused'); END`,
	} {
		if _, err := raw.ExecContext(ctx, query); err != nil {
			t.Fatal(err)
		}
	}
	if deleted, err := s.DeleteTerminatedSession(ctx, session); err == nil || deleted {
		t.Fatalf("delete = %v, %v; want the refused delete to fail", deleted, err)
	}
	if archiveTurnEvent(t, s, conversation, session, "delta-1", "message.delta", "t1", "m1", histClock, nil) {
		t.Fatal("a failed session delete let a compacted delta replay")
	}

	if _, err := raw.ExecContext(ctx, `DROP TRIGGER refuse_session_delete`); err != nil {
		t.Fatal(err)
	}
	if deleted, err := s.DeleteTerminatedSession(ctx, session); err != nil || !deleted {
		t.Fatalf("delete = %v, %v; want deleted", deleted, err)
	}
	if n := countRows(t, raw, `SELECT COUNT(*) FROM conversation_provider_event_keys`); n != 0 {
		t.Fatalf("%d replay keys outlived their session", n)
	}
}

func TestProviderArchiveSweepCrossesCompactedGaps(t *testing.T) {
	s, session, conversation, dbPath := guardedConversationFixture(t)
	ctx := context.Background()
	archiveTurnEvent(t, s, conversation, session, "start", "turn.started", "t1", "", histClock, nil)
	raw := openRawDB(t, filepath.Dir(dbPath))
	if _, err := raw.ExecContext(ctx, `UPDATE sqlite_sequence SET seq = seq + ? WHERE name = 'conversation_provider_events'`,
		2*store.ProviderArchiveSweepBatch); err != nil {
		t.Fatal(err)
	}
	archiveTurnEvent(t, s, conversation, session, "after-gap", "message.delta", "t2", "m2", histClock, nil)

	var scanned int64
	for range 5 {
		batch, err := s.SweepProviderArchive(ctx, histClock.Add(time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		scanned += batch.Scanned
		if batch.Done {
			break
		}
	}
	if scanned != 2 {
		t.Fatalf("scanned = %d, want the 2 rows that exist, not the ids they span", scanned)
	}
	if archive, total := archiveByEventID(t, s, conversation); total != 1 || archive["after-gap"].method != "" {
		t.Fatalf("archive = %+v, want the row after the gap compacted", archive)
	}
}
