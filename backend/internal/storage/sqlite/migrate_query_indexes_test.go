//go:build !race

package sqlite

import (
	"database/sql"
	"strings"
	"testing"
)

func TestProjectDeleteAndUpsertForeignKeysUseIndexes(t *testing.T) {
	db := openMigratedTestDB(t)

	for _, stmt := range []string{
		`DELETE FROM projects WHERE id = ?`,
		`INSERT INTO projects (id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind)
		 VALUES (?, ?, '', '', '2026-01-01 00:00:00', NULL, NULL, 'single_repo')
		 ON CONFLICT (id) DO UPDATE SET path = excluded.path`,
	} {
		plan := queryPlan(t, db, stmt, func() []any {
			if strings.HasPrefix(stmt, "DELETE") {
				return []any{"proj-1"}
			}
			return []any{"proj-1", "/tmp/proj-1"}
		}()...)
		for _, line := range plan {
			if strings.Contains(line, "SCAN ") {
				t.Errorf("unexpected table scan in %q: %s\nfull plan:\n%s", stmt, line, strings.Join(plan, "\n"))
			}
		}
	}
}

func TestIndexedQueriesAvoidFullTableScans(t *testing.T) {
	db := openMigratedTestDB(t)

	cases := []struct {
		name      string
		query     string
		args      []any
		wantMatch string
		forbid    []string
	}{
		{
			name: "ListUsageReportEvents uses created_at index",
			query: `SELECT model_usage_events.id
				FROM model_usage_events
				JOIN usage_bindings ON usage_bindings.id = model_usage_events.binding_id
				JOIN sessions ON sessions.id = usage_bindings.session_id
				WHERE model_usage_events.created_at IS NOT NULL
				  AND model_usage_events.created_at >= ?1
				  AND model_usage_events.created_at < ?2
				ORDER BY model_usage_events.id`,
			args:      []any{"2026-01-01 00:00:00 +0000 UTC", "2026-01-02 00:00:00 +0000 UTC"},
			wantMatch: "SEARCH model_usage_events USING ",
			forbid:    []string{"SCAN model_usage_events"},
		},
		{
			name: "AgentAccountUsageSince uses created_at index",
			query: `SELECT e.model_id
				FROM model_usage_events e
				JOIN usage_bindings b ON b.id = e.binding_id
				WHERE e.created_at >= ?1 AND b.harness IN ('claude-code', 'codex')`,
			args:      []any{"2026-01-01 00:00:00"},
			wantMatch: "SEARCH e USING ",
			forbid:    []string{"SCAN e"},
		},
		{
			name: "DeletedSessionAccountUsageSince uses day index without temp sort",
			query: `SELECT account_id, day, model_id
				FROM deleted_session_account_usage
				WHERE day >= CAST(?1 AS TEXT)
				ORDER BY day, account_id, model_id`,
			args:      []any{"2026-01-01"},
			wantMatch: "SEARCH deleted_session_account_usage USING ",
			forbid:    []string{"SCAN deleted_session_account_usage", "USE TEMP B-TREE FOR ORDER BY"},
		},
		{
			name:      "ListPRStateTimes uses covering state index",
			query:     `SELECT session_id, state_changed_at, updated_at FROM pr WHERE pr_state = ?`,
			args:      []any{"open"},
			wantMatch: "SEARCH pr USING COVERING INDEX ",
			forbid:    []string{"SCAN pr"},
		},
		{
			name:      "CountActivePRsByNumber uses pr number index",
			query:     `SELECT COUNT(*) FROM pr WHERE number = ? AND pr_state NOT IN ('merged', 'closed')`,
			args:      []any{42},
			wantMatch: "SEARCH pr USING ",
			forbid:    []string{"SCAN pr"},
		},
		{
			name:      "DeletePRAliasReviewRuns uses pr_url index",
			query:     `DELETE FROM review_run WHERE pr_url = ?`,
			args:      []any{"https://github.com/o/r/pull/1"},
			wantMatch: "SEARCH review_run USING ",
			forbid:    []string{"SCAN review_run"},
		},
		{
			name: "ListReviewRunsBySession uses session_created index without temp sort",
			query: `SELECT id FROM review_run
				WHERE session_id = ?
				ORDER BY created_at DESC`,
			args:      []any{"s1"},
			wantMatch: "SEARCH review_run USING ",
			forbid:    []string{"SCAN review_run", "USE TEMP B-TREE FOR ORDER BY"},
		},
		{
			name:      "DeleteSessionReviewRuns stays indexed after dropping redundant idx_review_run_session",
			query:     `DELETE FROM review_run WHERE session_id = ?`,
			args:      []any{"s1"},
			wantMatch: "SEARCH review_run USING ",
			forbid:    []string{"SCAN review_run"},
		},
		{
			name:      "MovePRAliasReviewState uses review pr_url index",
			query:     `UPDATE review SET pr_url = ?1 WHERE pr_url = ?2`,
			args:      []any{"https://github.com/o/r/pull/2", "https://github.com/o/r/pull/1"},
			wantMatch: "SEARCH review USING ",
			forbid:    []string{"SCAN review"},
		},
		{
			name:      "MovePRAliasNotifications uses notifications pr_url index",
			query:     `UPDATE notifications SET pr_url = ?1 WHERE pr_url = ?2`,
			args:      []any{"https://github.com/o/r/pull/2", "https://github.com/o/r/pull/1"},
			wantMatch: "SEARCH notifications USING ",
			forbid:    []string{"SCAN notifications"},
		},
		{
			name:      "GetNotificationBySourceKey uses source dedupe index",
			query:     `SELECT id FROM notifications WHERE source_key = ? AND source_key <> '' LIMIT 1`,
			args:      []any{"key-1"},
			wantMatch: "SEARCH notifications USING ",
			forbid:    []string{"SCAN notifications"},
		},
		{
			name:      "GetClientRequestSession uses client request index",
			query:     `SELECT id FROM sessions WHERE client_request_id = ? AND client_request_id <> ''`,
			args:      []any{"req-1"},
			wantMatch: "SEARCH sessions USING ",
			forbid:    []string{"SCAN sessions"},
		},
		{
			name:      "HasAwakeAgentActivity uses live state index",
			query:     `SELECT EXISTS(SELECT 1 FROM sessions WHERE is_terminated = 0 AND activity_state = 'active')`,
			wantMatch: "SEARCH sessions USING ",
			forbid:    []string{"SCAN sessions"},
		},
		{
			name:      "FindProjectByPath uses path index",
			query:     `SELECT id FROM projects WHERE path = ? AND archived_at IS NULL`,
			args:      []any{"/tmp/repo"},
			wantMatch: "SEARCH projects USING ",
			forbid:    []string{"SCAN projects"},
		},
		{
			name:      "ListFinalizingUsageSourceIDs avoids scanning all usage_sources",
			query:     `SELECT us.id FROM usage_sources us JOIN usage_bindings ub ON ub.id = us.binding_id WHERE ub.state = 'finalizing' ORDER BY us.id`,
			wantMatch: "SEARCH ub USING ",
			forbid:    []string{"SCAN us"},
		},
		{
			name:      "PruneChatAttachmentTombstones uses reclaimed index",
			query:     `DELETE FROM chat_attachment_leases WHERE reclaimed_at_ms IS NOT NULL AND reclaimed_at_ms < ?`,
			args:      []any{int64(1000)},
			wantMatch: "SEARCH chat_attachment_leases USING ",
			forbid:    []string{"SCAN chat_attachment_leases"},
		},
		{
			name: "BrowseSessions order uses created_at index",
			query: `SELECT s.id FROM sessions s
				ORDER BY s.created_at DESC, s.id
				LIMIT ? OFFSET ?`,
			args:      []any{25, 0},
			wantMatch: "SCAN s USING ",
			forbid:    []string{"USE TEMP B-TREE FOR ORDER BY"},
		},
		{
			name: "AutomationSessionReadyToComplete active turn check uses active state partial index",
			query: `SELECT 1 FROM conversation_turns t
				JOIN conversations c ON c.id = t.conversation_id
				WHERE (t.handled_by_session_id = ?1 OR c.session_id = ?1 OR c.current_session_id = ?1)
				  AND t.state IN ('queued', 'running')`,
			args:      []any{"s1"},
			wantMatch: "SEARCH t USING ",
			forbid:    []string{"SCAN t\n", "SCAN t "},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			plan := queryPlan(t, db, tc.query, tc.args...)
			joined := strings.Join(plan, "\n")
			if tc.wantMatch != "" && !strings.Contains(joined, tc.wantMatch) {
				t.Errorf("expected query plan to use %q, got:\n%s", tc.wantMatch, joined)
			}
			for _, bad := range tc.forbid {
				if strings.Contains(joined, bad) {
					t.Errorf("unexpected %q in query plan:\n%s", bad, joined)
				}
			}
		})
	}
	var redundantCount int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_review_run_session'`).Scan(&redundantCount); err != nil {
		t.Fatal(err)
	}
	if redundantCount != 0 {
		t.Errorf("expected redundant idx_review_run_session to be dropped, got count=%d", redundantCount)
	}
}

func TestSearchDBEnsureIndexesOnReopen(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Simulate an existing v1 search.db created before the new indexes existed
	// (still carrying the legacy single-column idx_session_search_docs_session).
	sdb, err := sql.Open("sqlite", searchDatabaseURI(dir)+searchPragmas)
	if err != nil {
		t.Fatalf("open search.db: %v", err)
	}
	if _, err := sdb.Exec(`
		DROP INDEX IF EXISTS idx_session_search_sources_session;
		DROP INDEX IF EXISTS idx_session_search_docs_session_seq;
		CREATE INDEX IF NOT EXISTS idx_session_search_docs_session ON session_search_docs (session_id);
	`); err != nil {
		_ = sdb.Close()
		t.Fatalf("prepare legacy search indexes: %v", err)
	}
	_ = sdb.Close()

	st, err = Open(dir)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	sdb, err = sql.Open("sqlite", searchDatabaseURI(dir)+searchPragmas)
	if err != nil {
		t.Fatalf("open search.db after reopen: %v", err)
	}
	defer func() { _ = sdb.Close() }()

	for _, name := range []string{"idx_session_search_sources_session", "idx_session_search_docs_session_seq"} {
		var count int
		if err := sdb.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, name).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 1 {
			t.Errorf("expected search index %s to exist after reopen, got count=%d", name, count)
		}
	}
	var legacyCount int
	if err := sdb.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_session_search_docs_session'`).Scan(&legacyCount); err != nil {
		t.Fatal(err)
	}
	if legacyCount != 0 {
		t.Errorf("expected redundant idx_session_search_docs_session to be dropped after reopen, got count=%d", legacyCount)
	}

	plan := queryPlan(t, sdb, `DELETE FROM session_search_sources WHERE session_id = ?`, "s1")
	if joined := strings.Join(plan, "\n"); !strings.Contains(joined, "SEARCH session_search_sources USING ") || strings.Contains(joined, "SCAN session_search_sources") {
		t.Errorf("expected DELETE FROM session_search_sources to use an index, got:\n%s", joined)
	}
}

func TestSearchDBDefersMissingIndexesOnBusy(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Simulate an upgraded search.db missing the new indexes while another
	// connection holds search.db's write lock across busy_timeout.
	locker, err := sql.Open("sqlite", searchDatabaseURI(dir)+searchPragmas)
	if err != nil {
		t.Fatalf("open locker search.db: %v", err)
	}
	defer func() { _ = locker.Close() }()
	if _, err := locker.Exec(`DROP INDEX IF EXISTS idx_session_search_sources_session; DROP INDEX IF EXISTS idx_session_search_docs_session_seq;`); err != nil {
		t.Fatalf("drop new search indexes: %v", err)
	}
	var owner string
	if err := locker.QueryRow(`SELECT value FROM session_search_meta WHERE key = 'owner'`).Scan(&owner); err != nil {
		t.Fatalf("read search owner: %v", err)
	}

	tx, err := locker.Begin()
	if err != nil {
		t.Fatalf("begin lock tx: %v", err)
	}
	if _, err := tx.Exec(`UPDATE session_search_meta SET value = value WHERE key = 'owner'`); err != nil {
		_ = tx.Rollback()
		t.Fatalf("acquire write lock: %v", err)
	}

	shortBusyDB, err := sql.Open("sqlite", searchDatabaseURI(dir)+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(10)")
	if err != nil {
		_ = tx.Rollback()
		t.Fatalf("open contended search.db: %v", err)
	}
	if err := ensureSearchSchema(shortBusyDB, owner); err != nil {
		_ = shortBusyDB.Close()
		_ = tx.Rollback()
		t.Fatalf("ensureSearchSchema on busy db = %v, want nil (deferred)", err)
	}
	_ = shortBusyDB.Close()

	// Non-busy errors must still propagate rather than silently succeeding.
	roDB, err := sql.Open("sqlite", searchDatabaseURI(dir)+"?mode=ro&_pragma=busy_timeout(10)")
	if err != nil {
		_ = tx.Rollback()
		t.Fatalf("open read-only search.db: %v", err)
	}
	if err := ensureSearchSchema(roDB, owner); err == nil || !strings.Contains(err.Error(), "ensure session search index") {
		_ = roDB.Close()
		_ = tx.Rollback()
		t.Fatalf("ensureSearchSchema on read-only db = %v, want ensure session search index error", err)
	}
	_ = roDB.Close()

	if err := tx.Rollback(); err != nil {
		t.Fatalf("release lock tx: %v", err)
	}
	_ = locker.Close()

	// Once the lock is gone, reopening creates the deferred indexes.
	st, err = Open(dir)
	if err != nil {
		t.Fatalf("reopen after lock release: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.SessionSearchUnavailable(); err != nil {
		t.Fatalf("search unavailable after lock release: %v", err)
	}

	sdb, err := sql.Open("sqlite", searchDatabaseURI(dir)+searchPragmas)
	if err != nil {
		t.Fatalf("open search.db after reopen: %v", err)
	}
	defer func() { _ = sdb.Close() }()
	for _, name := range []string{"idx_session_search_sources_session", "idx_session_search_docs_session_seq"} {
		var count int
		if err := sdb.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, name).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 1 {
			t.Errorf("expected deferred index %s after reopen, got count=%d", name, count)
		}
	}
}
