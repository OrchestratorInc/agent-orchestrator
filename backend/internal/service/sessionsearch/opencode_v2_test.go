package sessionsearch_test

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionsearch"
)

func TestOpenCodeV2SearchReadsSessionParts(t *testing.T) {
	ctx := context.Background()
	home := t.TempDir()
	dir := filepath.Join(home, "opencode")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(dir, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	exec := func(query string) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query); err != nil {
			t.Fatal(err)
		}
	}
	// OpenCode 2.4.3 uses session_v2 and stores assistant text in separately
	// ordered parts, not in session_message.data.content.
	exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`)
	exec(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
		type TEXT NOT NULL, data TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`)
	exec(`CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
		type TEXT NOT NULL, data TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, PRIMARY KEY (message_id, ordinal))`)
	exec(`INSERT INTO session_v2 VALUES ('exact', '/tmp/proj', 1, 1), ('newer', '/tmp/proj', 2, 2)`)
	exec(`INSERT INTO session_message VALUES
		('user', 'exact', 4, 'user', '{"text":"quartzneedletext","files":[]}', 4, 4),
		('reply', 'exact', 7, 'assistant', '{"content":[{"type":"text","text":"staleinlinepartneedle"}]}', 7, 7),
		('idle', 'exact', 13, 'idle', '{"outcome":"succeeded"}', 8, 8),
		('other', 'newer', 4, 'user', '{"text":"fallbackneedletext"}', 4, 4)`)
	exec(`INSERT INTO session_part VALUES
		('reply', 'exact', 3, 'tool', '{"type":"tool","name":"shell","state":{"input":{"command":"printf toolneedle"},"content":[{"type":"text","text":"toolneedle"}]}}', 7, 7),
		('reply', 'exact', 2, 'text', '{"type":"text","text":"secondpartneedle"}', 7, 7),
		('reply', 'exact', 1, 'text', '{"type":"text","text":"firstpartneedle"}', 7, 7),
		('reply', 'exact', 0, 'reasoning', '{"type":"reasoning","text":"hiddenreasoningneedle"}', 7, 7)`)

	f := newFixture(t, sessionsearch.TranscriptRoots{OpenCodeV2Data: home})
	seedTUIProject(t, f.store, "proj")
	ids := map[string]string{}
	for _, row := range []struct{ id, native string }{{"v2-exact", "exact"}, {"v2-fallback", ""}} {
		created, err := f.store.CreateSession(ctx, domain.SessionRecord{
			ID: domain.SessionID(row.id), ProjectID: "proj", Kind: domain.KindWorker,
			Harness: domain.HarnessOpenCodeV2, Mode: domain.SessionModeTUI,
			Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: testNow},
			Metadata:  domain.SessionMetadata{WorkspacePath: "/tmp/proj", AgentSessionID: row.native},
			CreatedAt: testNow, UpdatedAt: testNow,
		})
		if err != nil {
			t.Fatal(err)
		}
		ids[row.id] = string(created.ID)
	}
	assert := func(query, want string) {
		t.Helper()
		got := search(t, f.svc, query).Results
		if want == "" {
			if len(got) != 0 {
				t.Fatalf("search %q got %+v, want no matches", query, got)
			}
		} else if len(got) != 1 || got[0].SessionID != ids[want] {
			t.Fatalf("search %q got %+v, want only %s", query, got, want)
		}
	}
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatal(err)
	}
	assert("quartzneedletext", "v2-exact")
	assert("firstpartneedle", "v2-exact")
	assert("secondpartneedle", "v2-exact")
	assert("fallbackneedletext", "v2-fallback")
	assert("hiddenreasoningneedle", "")
	assert("staleinlinepartneedle", "")
	assert("toolneedle", "v2-exact")
	if got := search(t, f.svc, "toolneedle").Results[0].Kind; got != domain.SessionSearchKindCommand {
		t.Fatalf("tool result kind = %q, want command", got)
	}

	// Only the part changes, after the parent message and the seq cursor.
	exec(`UPDATE session_part SET data = '{"type":"text","text":"finishedpartneedle"}', time_updated = 9
		WHERE message_id = 'reply' AND ordinal = 1`)
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	assert("firstpartneedle", "")
	assert("finishedpartneedle", "v2-exact")
	assert("secondpartneedle", "v2-exact")

	// Changes at the high-water timestamp also have to be picked up.
	exec(`UPDATE session_part SET data = '{"type":"text","text":"sametickneedle"}' WHERE message_id = 'reply' AND ordinal = 1`)
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	assert("finishedpartneedle", "")
	assert("sametickneedle", "v2-exact")
}
