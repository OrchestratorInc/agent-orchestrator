//go:build sqlite_bench

package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// BenchmarkQueryIndexes measures the hot SQLite queries targeted by
// migration 20261201214435151 and search.db indexes against a populated database.
// Run with: go test -tags=sqlite_bench -bench=BenchmarkQueryIndexes -benchmem -benchtime=500ms -run=^$ ./internal/storage/sqlite
func BenchmarkQueryIndexes(b *testing.B) {
	ctx := context.Background()
	dir := b.TempDir()

	stInit, err := Open(dir)
	if err != nil {
		b.Fatalf("Open(init): %v", err)
	}
	if err := stInit.Close(); err != nil {
		b.Fatalf("Close(init): %v", err)
	}

	baseTime := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	seedBenchmarkAppDB(b, dir, baseTime)
	seedBenchmarkSearchDB(b, dir, baseTime)

	st, err := Open(dir)
	if err != nil {
		b.Fatalf("Open(bench): %v", err)
	}
	b.Cleanup(func() { _ = st.Close() })

	readDB, err := sql.Open("sqlite", databaseURI(dir)+readOnlyPragmas)
	if err != nil {
		b.Fatalf("open readOnly DB: %v", err)
	}
	b.Cleanup(func() { _ = readDB.Close() })
	qr := gen.New(readDB)

	writeDB, err := sql.Open("sqlite", databaseURI(dir)+pragmas)
	if err != nil {
		b.Fatalf("open write DB: %v", err)
	}
	b.Cleanup(func() { _ = writeDB.Close() })

	dayStart := baseTime.Add(99 * 24 * time.Hour)
	dayEnd := dayStart.Add(24 * time.Hour)

	b.Run("ListUsageReportEvents_50k", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			events, err := st.ListUsageReportEvents(ctx, dayStart, dayEnd)
			if err != nil || len(events) == 0 {
				b.Fatalf("ListUsageReportEvents: len=%d err=%v", len(events), err)
			}
		}
	})

	b.Run("AgentAccountUsageSince_50k_plus_5k_deleted", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			rows, err := st.AgentAccountUsageSince(ctx, dayStart)
			if err != nil || len(rows) == 0 {
				b.Fatalf("AgentAccountUsageSince: len=%d err=%v", len(rows), err)
			}
		}
	})

	b.Run("DeletedSessionAccountUsageSince_5k", func(b *testing.B) {
		since := dayStart.Format(time.DateOnly)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			rows, err := qr.DeletedSessionAccountUsageSince(ctx, since)
			if err != nil || len(rows) == 0 {
				b.Fatalf("DeletedSessionAccountUsageSince: len=%d err=%v", len(rows), err)
			}
		}
	})

	b.Run("ListPRStateTimes_3k", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			got, err := st.ListPRStateTimes(ctx, domain.PRStateOpen)
			if err != nil || len(got) == 0 {
				b.Fatalf("ListPRStateTimes: len=%d err=%v", len(got), err)
			}
		}
	})

	b.Run("CountActivePRsByNumber_3k", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, err := st.CountActivePRsByNumber(ctx, 999999); err != nil {
				b.Fatalf("CountActivePRsByNumber: %v", err)
			}
		}
	})

	b.Run("ListReviewRunsBySession_10k", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			runs, err := st.ListReviewRunsBySession(ctx, "s-00001")
			if err != nil || len(runs) == 0 {
				b.Fatalf("ListReviewRunsBySession: len=%d err=%v", len(runs), err)
			}
		}
	})

	b.Run("MovePRAlias_review_review_run_notifications", func(b *testing.B) {
		stmtReviewRun, err := writeDB.PrepareContext(ctx, `DELETE FROM review_run WHERE pr_url = ?`)
		if err != nil {
			b.Fatal(err)
		}
		defer func() { _ = stmtReviewRun.Close() }()
		stmtReview, err := writeDB.PrepareContext(ctx, `UPDATE review SET pr_url = ? WHERE pr_url = ?`)
		if err != nil {
			b.Fatal(err)
		}
		defer func() { _ = stmtReview.Close() }()
		stmtNotif, err := writeDB.PrepareContext(ctx, `UPDATE notifications SET pr_url = ? WHERE pr_url = ?`)
		if err != nil {
			b.Fatal(err)
		}
		defer func() { _ = stmtNotif.Close() }()

		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, err := stmtReviewRun.ExecContext(ctx, "https://github.com/o/r/pull/999999"); err != nil {
				b.Fatal(err)
			}
			if _, err := stmtReview.ExecContext(ctx, "https://github.com/o/r/pull/999998", "https://github.com/o/r/pull/999999"); err != nil {
				b.Fatal(err)
			}
			if _, err := stmtNotif.ExecContext(ctx, "https://github.com/o/r/pull/999998", "https://github.com/o/r/pull/999999"); err != nil {
				b.Fatal(err)
			}
		}
	})

	b.Run("DeleteProject_5_fk_tables", func(b *testing.B) {
		tx, err := writeDB.BeginTx(ctx, nil)
		if err != nil {
			b.Fatal(err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO projects (id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind)
			 VALUES ('p-empty', '/tmp/bench/p-empty', '', 'empty', ?, NULL, NULL, 'single_repo')`,
			baseTime,
		); err != nil {
			b.Fatal(err)
		}
		delStmt, err := tx.PrepareContext(ctx, `DELETE FROM projects WHERE id = 'p-empty'`)
		if err != nil {
			b.Fatal(err)
		}
		defer func() { _ = delStmt.Close() }()

		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, err := tx.ExecContext(ctx, `SAVEPOINT sp_del_proj`); err != nil {
				b.Fatal(err)
			}
			if _, err := delStmt.ExecContext(ctx); err != nil {
				b.Fatal(err)
			}
			if _, err := tx.ExecContext(ctx, `ROLLBACK TO sp_del_proj`); err != nil {
				b.Fatal(err)
			}
			if _, err := tx.ExecContext(ctx, `RELEASE sp_del_proj`); err != nil {
				b.Fatal(err)
			}
		}
	})

	b.Run("GetClientRequestSession_3k", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			_, err := qr.GetClientRequestSession(ctx, "req-missing")
			if !errors.Is(err, sql.ErrNoRows) {
				b.Fatalf("GetClientRequestSession: %v", err)
			}
		}
	})

	b.Run("GetNotificationBySourceKey_10k", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			_, err := qr.GetNotificationBySourceKey(ctx, "source-missing")
			if !errors.Is(err, sql.ErrNoRows) {
				b.Fatalf("GetNotificationBySourceKey: %v", err)
			}
		}
	})

	b.Run("BrowseSessionSearchDocs_2k_sessions_20k_docs", func(b *testing.B) {
		params := domain.SessionSearchParams{Limit: 25}
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			hits, err := st.BrowseSessionSearchDocs(ctx, params)
			if err != nil || len(hits) == 0 {
				b.Fatalf("BrowseSessionSearchDocs: len=%d err=%v", len(hits), err)
			}
		}
	})

	b.Run("DeleteSessionSearchSession_2k_sources_20k_docs", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if err := st.DeleteSessionSearchSession(ctx, "s-missing"); err != nil {
				b.Fatalf("DeleteSessionSearchSession: %v", err)
			}
		}
	})

	b.Run("HasAwakeAgentActivity_3k", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			active, err := st.HasAwakeAgentActivity(ctx)
			if err != nil || active {
				b.Fatalf("HasAwakeAgentActivity: active=%v err=%v", active, err)
			}
		}
	})

	b.Run("FindProjectByPath_1k", func(b *testing.B) {
		targetPath := filepath.Join(dir, "repo-0500")
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			_, found, err := st.FindProjectByPath(ctx, targetPath)
			if err != nil || !found {
				b.Fatalf("FindProjectByPath: found=%v err=%v", found, err)
			}
		}
	})

	b.Run("ListFinalizingUsageSourceIDs_3k_bindings_6k_sources", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			ids, err := st.ListFinalizingUsageSourceIDs(ctx)
			if err != nil || len(ids) == 0 {
				b.Fatalf("ListFinalizingUsageSourceIDs: len=%d err=%v", len(ids), err)
			}
		}
	})

	b.Run("AutomationSessionReadyToComplete_active_turns_20k", func(b *testing.B) {
		stmt, err := readDB.PrepareContext(ctx, `SELECT 1 FROM conversation_turns t
			JOIN conversations c ON c.id = t.conversation_id
			WHERE (t.handled_by_session_id = ?1 OR c.session_id = ?1 OR c.current_session_id = ?1)
			  AND t.state IN ('queued', 'running')
			LIMIT 1`)
		if err != nil {
			b.Fatal(err)
		}
		defer func() { _ = stmt.Close() }()

		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			var one int
			err := stmt.QueryRowContext(ctx, "s-00001").Scan(&one)
			if !errors.Is(err, sql.ErrNoRows) {
				b.Fatalf("active turn check: %v", err)
			}
		}
	})

	b.Run("PruneChatAttachmentTombstones_10k", func(b *testing.B) {
		// Each iteration prunes 10 expired tombstones out of 10,000 leases
		// (reclaimed_at_ms in [baseMs, baseMs+10) < cutoff) and restores them
		// with the timer stopped so every iteration performs a real delete.
		const expiredCount = 10
		baseMs := baseTime.UnixMilli()
		cutoff := baseTime.Add(expiredCount * time.Millisecond)

		reseedExpired := func(b *testing.B) {
			b.Helper()
			tx, err := writeDB.BeginTx(ctx, nil)
			if err != nil {
				b.Fatal(err)
			}
			defer func() { _ = tx.Rollback() }()
			seedPrepared(b, tx,
				`INSERT OR REPLACE INTO chat_attachment_leases (session_id, name, created_at_ms, renewed_at_ms, reclaimed_at_ms, accepting)
				 VALUES (?, ?, ?, ?, ?, 0)`,
				expiredCount,
				func(i int) []any {
					return []any{fmt.Sprintf("s-%05d", i%3000), fmt.Sprintf("att-%05d.png", i), baseMs, baseMs, baseMs + int64(i)}
				},
			)
			if err := tx.Commit(); err != nil {
				b.Fatal(err)
			}
		}

		// Verify a single prune deletes the 10 expired rows and leaves the rest.
		if err := st.PruneChatAttachmentTombstones(ctx, cutoff); err != nil {
			b.Fatalf("PruneChatAttachmentTombstones(check): %v", err)
		}
		var remaining int
		if err := readDB.QueryRowContext(ctx, `SELECT COUNT(*) FROM chat_attachment_leases`).Scan(&remaining); err != nil {
			b.Fatal(err)
		}
		if remaining != 10000-expiredCount {
			b.Fatalf("remaining chat_attachment_leases = %d, want %d", remaining, 10000-expiredCount)
		}

		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			b.StopTimer()
			reseedExpired(b)
			b.StartTimer()
			if err := st.PruneChatAttachmentTombstones(ctx, cutoff); err != nil {
				b.Fatalf("PruneChatAttachmentTombstones: %v", err)
			}
		}
	})
}

func seedPrepared(b *testing.B, tx *sql.Tx, query string, count int, argsFn func(i int) []any) {
	b.Helper()
	stmt, err := tx.Prepare(query)
	if err != nil {
		b.Fatal(err)
	}
	defer func() { _ = stmt.Close() }()
	for i := 0; i < count; i++ {
		if _, err := stmt.Exec(argsFn(i)...); err != nil {
			b.Fatalf("seed row %d: %v", i, err)
		}
	}
}

func seedBenchmarkAppDB(b *testing.B, dir string, baseTime time.Time) {
	b.Helper()
	db, err := sql.Open("sqlite", databaseURI(dir)+pragmas)
	if err != nil {
		b.Fatalf("open app DB for seed: %v", err)
	}
	defer func() { _ = db.Close() }()

	tx, err := db.Begin()
	if err != nil {
		b.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()

	seedPrepared(b, tx,
		`INSERT INTO projects (id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind)
		 VALUES (?, ?, '', ?, ?, NULL, NULL, 'single_repo')`,
		1000,
		func(i int) []any {
			id := fmt.Sprintf("p-%04d", i)
			return []any{id, filepath.Join(dir, fmt.Sprintf("repo-%04d", i)), id, baseTime}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO sessions (id, project_id, num, issue_id, kind, harness, activity_state, activity_last_at, is_terminated, created_at, updated_at)
		 VALUES (?, ?, ?, '', 'worker', 'claude-code', 'idle', ?, 1, ?, ?)`,
		3000,
		func(i int) []any {
			ts := baseTime.Add(time.Duration(i) * time.Minute)
			return []any{fmt.Sprintf("s-%05d", i), fmt.Sprintf("p-%04d", i%1000), i/1000 + 1, ts, ts, ts}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO pr (url, session_id, number, pr_state, review_decision, ci_state, mergeability, updated_at, state_changed_at)
		 VALUES (?, ?, ?, ?, 'none', 'passing', 'mergeable', ?, ?)`,
		3000,
		func(i int) []any {
			state := "merged"
			if i < 10 {
				state = "open"
			}
			ts := baseTime.Add(time.Duration(i) * time.Minute)
			return []any{fmt.Sprintf("https://github.com/o/r/pull/%d", i+1), fmt.Sprintf("s-%05d", i), i + 1, state, ts, ts}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO review (id, session_id, project_id, harness, pr_url, reviewer_handle_id, agent_session_id, reviewer_activity_state, reviewer_launch_id, interface_mode, provider_conversation_id, controller_generation, controller_error, is_archived, created_at, updated_at)
		 VALUES (?, ?, ?, 'claude-code', ?, '', '', 'idle', '', 'chat', '', '', '', 0, ?, ?)`,
		3000,
		func(i int) []any {
			ts := baseTime.Add(time.Duration(i) * time.Minute)
			return []any{fmt.Sprintf("rev-%05d", i), fmt.Sprintf("s-%05d", i), fmt.Sprintf("p-%04d", i%1000), fmt.Sprintf("https://github.com/o/r/pull/%d", i+1), ts, ts}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO review_run (id, review_id, session_id, batch_id, harness, trigger_source, pr_url, target_sha, status, verdict, body, github_review_id, created_at, auto_inject_review, reviewer_model, requester_session_id)
		 VALUES (?, ?, ?, 'b-1', 'claude-code', 'manual', ?, 'abc123', 'completed', 'approve', '', '', ?, 1, '', '')`,
		10000,
		func(i int) []any {
			idx := i % 3000
			if idx == 0 {
				idx = 1
			}
			ts := baseTime.Add(time.Duration(i) * time.Minute)
			return []any{fmt.Sprintf("rr-%05d", i), fmt.Sprintf("rev-%05d", idx), fmt.Sprintf("s-%05d", idx), fmt.Sprintf("https://github.com/o/r/pull/%d", idx+1), ts}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO notifications (id, session_id, project_id, pr_url, type, title, body, status, created_at, source_key)
		 VALUES (?, ?, ?, ?, 'ready_to_merge', 'title', 'body', 'read', ?, ?)`,
		10000,
		func(i int) []any {
			idx := i % 3000
			ts := baseTime.Add(time.Duration(i) * time.Second)
			return []any{fmt.Sprintf("n-%05d", i), fmt.Sprintf("s-%05d", idx), fmt.Sprintf("p-%04d", idx%1000), fmt.Sprintf("https://github.com/o/r/pull/%d", idx+1), ts, fmt.Sprintf("src-%05d", i)}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO shell_terminals (handle_id, project_id, working_dir, title, app_run_id, created_at)
		 VALUES (?, ?, '/tmp', 'sh', 'run-1', ?)`,
		3000,
		func(i int) []any {
			return []any{fmt.Sprintf("sh-%05d", i), fmt.Sprintf("p-%04d", i%1000), baseTime}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO usage_pr_measurement (pr_key, project_id, historical, historical_merged, associated_reported, merged_reported)
		 VALUES (?, ?, 1, 1, 1, 1)`,
		3000,
		func(i int) []any {
			return []any{fmt.Sprintf("gh:github.com:%d", i+1), fmt.Sprintf("p-%04d", i%1000)}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO conversations (id, scope, project_id, session_id, current_session_id, latest_sequence, active_branch_id, created_at, updated_at)
		 VALUES (?, 'session', ?, ?, ?, 0, 'branch-1', ?, ?)`,
		3000,
		func(i int) []any {
			sid := fmt.Sprintf("s-%05d", i)
			return []any{fmt.Sprintf("c-%05d", i), fmt.Sprintf("p-%04d", i%1000), sid, sid, baseTime, baseTime}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO conversation_turns (id, conversation_id, handled_by_session_id, provider_turn_id, controller_generation, retry_of_turn_id, state, requested_at)
		 VALUES (?, ?, ?, '', '', NULL, 'completed', ?)`,
		20000,
		func(i int) []any {
			idx := i % 3000
			return []any{fmt.Sprintf("t-%05d", i), fmt.Sprintf("c-%05d", idx), fmt.Sprintf("s-%05d", idx), baseTime}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO usage_bindings (session_id, harness, native_root_id, initial_model_id, state, last_error_code, updated_at, provider_hint)
		 VALUES (?, 'claude-code', ?, 'claude-sonnet-4-5', ?, '', ?, 'anthropic')`,
		3000,
		func(i int) []any {
			state := "complete"
			if i < 2 {
				state = "finalizing"
			}
			return []any{fmt.Sprintf("s-%05d", i), fmt.Sprintf("root-%05d", i), state, baseTime}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO usage_sources (binding_id, kind, native_session_id, subagent_id, artifact_path, file_identity, generation, byte_offset, parser_state_json, state, failure_count, anomaly_count, next_retry_at, last_error_code, updated_at)
		 VALUES (?, 'claude_main', ?, '', ?, 'f1', 1, 100, '{}', 'complete', 0, 0, NULL, '', ?)`,
		6000,
		func(i int) []any {
			return []any{(i % 3000) + 1, fmt.Sprintf("ns-%05d", i), fmt.Sprintf("/tmp/u-%05d.jsonl", i), baseTime}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO model_usage_events (
			binding_id, usage_source_id, provider_id, billing_provider_id, billing_provider_source,
			model_id, usage_measurement_kind, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens,
			provider_usage_json, service_tier, provider_message_id, input_cost_nanos, cached_input_cost_nanos,
			output_cost_nanos, estimated_cost_nanos, pricing_version, source_event_key, created_at
		) VALUES (?, ?, 'anthropic', 'anthropic', 'observed', 'claude-sonnet-4-5', 'native_reported', 100, 20, 80, 50, '{}', NULL, ?, 1000, 100, 500, 1600, 'v1', ?, ?)`,
		50000,
		func(i int) []any {
			ts := baseTime.Add(time.Duration(i%100)*24*time.Hour + time.Duration(i%3600)*time.Second)
			return []any{(i % 3000) + 1, (i % 6000) + 1, fmt.Sprintf("msg-%06d", i), fmt.Sprintf("ev-%06d", i), ts}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO deleted_session_account_usage (account_id, day, model_id, input_tokens, cached_input_tokens, output_tokens, estimated_cost_nanos)
		 VALUES (?, ?, 'claude-sonnet-4-5', 100, 20, 50, 1600)`,
		5000,
		func(i int) []any {
			day := baseTime.Add(time.Duration(i%100) * 24 * time.Hour).Format(time.DateOnly)
			return []any{fmt.Sprintf("acc-%03d", i/100), day}
		},
	)

	baseMs := baseTime.UnixMilli()
	seedPrepared(b, tx,
		`INSERT INTO chat_attachment_leases (session_id, name, created_at_ms, renewed_at_ms, reclaimed_at_ms, accepting)
		 VALUES (?, ?, ?, ?, ?, 0)`,
		10000,
		func(i int) []any {
			return []any{fmt.Sprintf("s-%05d", i%3000), fmt.Sprintf("att-%05d.png", i), baseMs, baseMs, baseMs + int64(i)}
		},
	)

	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
}

func seedBenchmarkSearchDB(b *testing.B, dir string, baseTime time.Time) {
	b.Helper()
	sdb, err := sql.Open("sqlite", searchDatabaseURI(dir)+searchPragmas)
	if err != nil {
		b.Fatalf("open search DB for seed: %v", err)
	}
	defer func() { _ = sdb.Close() }()

	tx, err := sdb.Begin()
	if err != nil {
		b.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()

	nowMs := baseTime.UnixMilli()
	seedPrepared(b, tx,
		`INSERT INTO session_search_sources (source_key, kind, session_id, project_id, harness, path, state, updated_at)
		 VALUES (?, 'chat', ?, ?, 'claude-code', '', 'active', ?)`,
		2000,
		func(i int) []any {
			sid := fmt.Sprintf("s-%05d", i)
			return []any{"chat:" + sid, sid, fmt.Sprintf("p-%04d", i%1000), nowMs}
		},
	)

	seedPrepared(b, tx,
		`INSERT INTO session_search_docs (source_key, doc_key, session_id, project_id, harness, kind, message_id, seq, created_at, indexed_at)
		 VALUES (?, ?, ?, ?, 'claude-code', 'user', ?, ?, ?, ?)`,
		20000,
		func(i int) []any {
			idx := i % 2000
			sid := fmt.Sprintf("s-%05d", idx)
			return []any{"chat:" + sid, fmt.Sprintf("d-%05d", i), sid, fmt.Sprintf("p-%04d", idx%1000), fmt.Sprintf("m-%05d", i), i/2000 + 1, nowMs + int64(i), nowMs}
		},
	)

	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
}
