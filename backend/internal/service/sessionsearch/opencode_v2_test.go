package sessionsearch_test

import (
	"context"
	"crypto/sha256"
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
	dbPath := filepath.Join(dir, "opencode.db")
	db, err := sql.Open("sqlite", dbPath)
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
	exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`)
	exec(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
		type TEXT NOT NULL, data TEXT NOT NULL, time_created INTEGER, time_updated INTEGER)`)
	exec(`CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
		type TEXT NOT NULL, data TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, PRIMARY KEY (message_id, ordinal))`)
	exec(`INSERT INTO session_v2 VALUES ('exact', '/tmp/proj', 1, 1), ('newer', '/tmp/proj', 2, 20)`)
	exec(`INSERT INTO session_message VALUES
		('user', 'exact', 4, 'user', '{"text":"quartzneedletext","files":[]}', 4, 4),
		('reply', 'exact', 7, 'assistant', '{"content":[{"type":"text","text":"distinctinlinepartneedle"}]}', 7, 7),
		('partial', 'exact', 9, 'assistant', '{"content":[{"type":"text","text":"malformedpartfallbackneedle"}]}', 7, 7),
		('duplicate', 'exact', 10, 'assistant', '{"content":[{"type":"text","text":"duplicateassistantneedle"},{"type":"text","text":"uniqueassistantneedle"}]}', 7, 7),
		('shell', 'exact', 11, 'shell', '{"command":"printf nativecommandneedle","status":"running"}', 7, 7),
		('idle', 'exact', 13, 'idle', '{"outcome":"succeeded"}', 8, 8),
		('other', 'newer', 4, 'user', '{"text":"fallbackneedletext"}', 4, 4)`)
	exec(`INSERT INTO session_part VALUES
		('reply', 'exact', 3, 'tool', '{"type":"tool","name":"shell","state":{"input":{"command":"printf toolneedle"},"content":[{"type":"text","text":"toolneedle"}]}}', 7, 7),
		('reply', 'exact', 2, 'text', '{"type":"text","text":"secondpartneedle"}', 7, 7),
		('reply', 'exact', 1, 'text', '{"type":"text","text":"firstpartneedle"}', 7, 7),
		('reply', 'exact', 0, 'reasoning', '{"type":"reasoning","text":"hiddenreasoningneedle"}', 7, 7),
		('partial', 'exact', 0, 'text', '{"type":"text","text":', 7, 7),
		('partial', 'exact', 1, 'text', '{"type":"text"}', 7, 7),
		('duplicate', 'exact', 0, 'text', '{"type":"text","text":"duplicateassistantneedle"}', 7, 7),
		('other', 'newer', 0, 'text', '{"type":"text","text":"fallbackneedletext"}', 4, 4)`)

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
		got := searchWith(t, f.svc, query, domain.SessionSearchParams{Group: domain.SessionSearchGroupMessage}).Results
		if want == "" {
			if len(got) != 0 {
				t.Fatalf("search %q got %+v, want no matches", query, got)
			}
		} else if len(got) != 1 || got[0].SessionID != ids[want] {
			t.Errorf("search %q got %+v, want only %s", query, got, want)
		}
	}
	checksum := func() [sha256.Size]byte {
		t.Helper()
		data, err := os.ReadFile(dbPath)
		if err != nil {
			t.Fatal(err)
		}
		return sha256.Sum256(data)
	}
	before := checksum()
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatal(err)
	}
	if after := checksum(); after != before {
		t.Fatalf("indexing changed provider database from %x to %x", before, after)
	}
	assert("quartzneedletext", "v2-exact")
	assert("firstpartneedle", "v2-exact")
	assert("secondpartneedle", "v2-exact")
	assert("fallbackneedletext", "v2-fallback")
	assert("hiddenreasoningneedle", "")
	assert("distinctinlinepartneedle", "v2-exact")
	assert("duplicateassistantneedle", "v2-exact")
	assert("uniqueassistantneedle", "v2-exact")
	assert("malformedpartfallbackneedle", "v2-exact")
	assert("nativecommandneedle", "v2-exact")
	assert("toolneedle", "v2-exact")

	// An index from the earlier v2 reader can have a cursor past a
	// zero-sequence message and retained text from an obsolete row.
	source, found, err := f.store.GetSessionSearchSource(ctx, sessionsearch.NativeSourceKey(domain.HarnessOpenCodeV2, ids["v2-exact"]))
	if err != nil || !found {
		t.Fatalf("read prior index state: found=%v err=%v", found, err)
	}
	source.Fingerprint = "native-v6+opencode-v2-parts3:exact"
	if err := f.store.UpsertSessionSearchSource(ctx, source); err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO session_message VALUES ('zero', 'exact', 0, 'user', '{"text":"zerosequenceneedle"}', NULL, NULL);
		UPDATE session_message SET data = '{"text":"replacementneedle"}' WHERE id = 'user'`)
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	assert("zerosequenceneedle", "v2-exact")
	assert("quartzneedletext", "")
	assert("replacementneedle", "v2-exact")
	if got := search(t, f.svc, "toolneedle").Results[0].Kind; got != domain.SessionSearchKindCommand {
		t.Fatalf("tool result kind = %q, want command", got)
	}

	// Only the part changes, after the parent message and the seq cursor.
	exec(`UPDATE session_part SET data = '{"type":"text","text":"finishedpartneedle"}', time_updated = 9
		WHERE message_id = 'reply' AND ordinal = 1;
		UPDATE session_message SET data = '{"command":"printf nativecommandneedle","status":"exited","output":{"output":"nativeoutputneedle","cursor":18,"size":18,"truncated":false}}',
			time_updated = 9 WHERE id = 'shell'`)
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	assert("firstpartneedle", "")
	assert("finishedpartneedle", "v2-exact")
	assert("secondpartneedle", "v2-exact")
	assert("nativeoutputneedle", "v2-exact")
	if got := search(t, f.svc, "nativeoutputneedle").Results; len(got) == 1 && got[0].Kind != domain.SessionSearchKindCommand {
		t.Errorf("native shell result kind = %q, want command", got[0].Kind)
	}

	// Changes at the high-water timestamp also have to be picked up.
	exec(`UPDATE session_part SET data = '{"type":"text","text":"sametickneedle"}' WHERE message_id = 'reply' AND ordinal = 1`)
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	assert("finishedpartneedle", "")
	assert("sametickneedle", "v2-exact")

	// OpenCode's committed revert removes message rows from the boundary
	// onward. New rows may already have been appended before the next sweep,
	// so neither the largest sequence nor the total row count need drop.
	exec(`DELETE FROM session_part WHERE message_id IN ('reply', 'partial');
		DELETE FROM session_message WHERE session_id = 'exact' AND seq >= 7;
		UPDATE session_v2 SET time_updated = 10 WHERE id = 'exact';
		INSERT INTO session_message VALUES
		('fresh', 'exact', 15, 'user', '{"text":"postrevertneedle"}', 11, 11),
		('fresh-idle', 'exact', 16, 'idle', '{}', 12, 12),
		('fresh-user', 'exact', 17, 'user', '{"text":"newturnneedle"}', 12, 12),
		('fresh-done', 'exact', 18, 'idle', '{}', 12, 12)`)
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	assert("sametickneedle", "")
	assert("secondpartneedle", "")
	assert("toolneedle", "")
	assert("distinctinlinepartneedle", "")
	assert("malformedpartfallbackneedle", "")
	assert("nativeoutputneedle", "")
	assert("replacementneedle", "v2-exact")
	assert("zerosequenceneedle", "v2-exact")
	assert("postrevertneedle", "v2-exact")
	assert("fallbackneedletext", "v2-fallback")

	// Reverting to the first message can leave the transcript empty.
	exec(`DELETE FROM session_message WHERE session_id = 'exact';
		UPDATE session_v2 SET time_updated = 13 WHERE id = 'exact'`)
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	assert("replacementneedle", "")
	assert("postrevertneedle", "")
	assert("fallbackneedletext", "v2-fallback")
}

func TestOpenCodeMixedStoreKeepsTranscriptsWithTheirRecordedSessions(t *testing.T) {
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
	exec := func(stmt string) {
		t.Helper()
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER);
		CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
		CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
		INSERT INTO session_v2 VALUES ('migrated', '/tmp/shared', 1, 1);
		INSERT INTO session_message VALUES ('v2-msg', 'migrated', 1, 'user', '{"text":"mixedv2promptneedle"}', 1, 1),
			('v2-later', 'migrated', 2, 'user', '{"text":"mixedv2laterneedle"}', 2, 2);`)

	f := newFixture(t, sessionsearch.TranscriptRoots{OpenCodeV2Data: home})
	seedTUIProject(t, f.store, "proj")
	ids := make(map[string]string)
	for _, row := range []struct{ key, id, cwd, title string }{
		{"actual-v2", "migrated", "/tmp/shared", ""},
		{"actual-v1", "legacy-only", "/tmp/shared", "mixedlegacytitle"},
		{"seq-v1", "legacy-seq", "/tmp/shared", ""},
		{"missing", "deleted", "/tmp/shared", ""},
	} {
		rec, err := f.store.CreateSession(ctx, domain.SessionRecord{
			ID: domain.SessionID(row.key), ProjectID: "proj", Kind: domain.KindWorker,
			Harness: domain.HarnessOpenCodeV2, Mode: domain.SessionModeTUI,
			Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: testNow},
			Metadata: domain.SessionMetadata{WorkspacePath: row.cwd, AgentSessionID: row.id}, DisplayName: row.title,
			CreatedAt: testNow, UpdatedAt: testNow,
		})
		if err != nil {
			t.Fatal(err)
		}
		ids[row.key] = string(rec.ID)
	}
	index := func() {
		t.Helper()
		if _, err := f.svc.IndexAll(ctx); err != nil {
			t.Fatal(err)
		}
	}
	index()
	// Seed previously indexed directory matches, as the old reader would.
	if got := search(t, f.svc, "mixedv2promptneedle"); len(got.Results) != 4 {
		t.Fatalf("expected stale matches in the existing index, got %+v", got.Results)
	}
	assert := func(query, key string) {
		t.Helper()
		got := search(t, f.svc, query).Results
		if key == "" {
			if len(got) != 0 {
				t.Fatalf("%q got %+v; want no results", query, got)
			}
		} else if len(got) != 1 || got[0].SessionID != ids[key] {
			t.Fatalf("%q got %+v; want only %s", query, got, ids[key])
		}
	}
	// Mixed layouts may have no old message/part tables at all.
	exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER);
		INSERT INTO session VALUES ('legacy-only', '/tmp/shared', 2, 2), ('migrated', '/tmp/shared', 3, 3), ('legacy-seq', '/tmp/shared', 4, 4);
		INSERT INTO session_message VALUES ('legacy-seq-msg', 'legacy-seq', 0, 'user', '{"text":"mixedlegacyseqneedle"}', NULL, NULL);`)
	index()
	assert("mixedv2promptneedle", "actual-v2")
	assert("mixedlegacyseqneedle", "seq-v1")

	// A legacy session can still use session_message even when an unrelated
	// legacy session uses message/part in the same database.
	exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
		CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT);
		INSERT INTO message VALUES
			('legacy-msg', 'legacy-only', '{"role":"user"}', 1),
			('legacy-reply', 'legacy-only', '{"role":"assistant","content":[{"type":"text","text":"mixedlegacyinline"}]}', 2),
			('stale-copy', 'migrated', '{"role":"user","content":[{"type":"text","text":"mixedstalev1"}]}', 3);
		INSERT INTO part VALUES ('part-a', 'legacy-only', 'legacy-msg', '{"type":"text","text":"mixedlegacypart"}'),
			('part-b', 'legacy-only', 'legacy-reply', '{"type":"text","text":'),
			('part-c', 'legacy-only', 'legacy-reply', '{"type":"text"}');`)
	index()
	assert("mixedv2promptneedle", "actual-v2")
	assert("mixedlegacyseqneedle", "seq-v1")
	assert("mixedlegacypart", "actual-v1")
	assert("mixedlegacyinline", "actual-v1")
	assert("mixedstalev1", "")

	// The legacy source is read in full, but v2's older row is not part
	// of the incremental read. Pruning must apply only to the full read.
	exec(`DELETE FROM part WHERE id = 'part-a'`)
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	assert("mixedlegacypart", "")
	assert("mixedlegacyinline", "actual-v1")
	assert("mixedlegacytitle", "actual-v1")
	assert("mixedv2promptneedle", "actual-v2")

	exec(`DELETE FROM message WHERE id = 'legacy-reply'; DELETE FROM session_message WHERE id = 'legacy-seq-msg'`)
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	assert("mixedlegacyinline", "")
	assert("mixedlegacyseqneedle", "")
	assert("mixedlegacytitle", "actual-v1")
	assert("mixedv2promptneedle", "actual-v2")
}
