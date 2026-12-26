//go:build !race

package sqlite

import (
	"testing"

	"github.com/pressly/goose/v3"
)

// ai-stack-3's chat had no running agent, and each report to it failed for
// good on its first attempt. The migration puts those back to pending, in one
// new batch, and leaves reports that failed for other reasons failed.
func TestMigrateRequeuesReportsASleepingOrchestratorRefused(t *testing.T) {
	db := openMigratedDatabaseCopyAt(t, t.TempDir(), 20261208170000000, pragmas)
	for _, query := range []string{
		`INSERT INTO projects (id, path, registered_at) VALUES ('ai-stack', '/tmp/ai-stack', CURRENT_TIMESTAMP)`,
		`INSERT INTO sessions (id, project_id, num, activity_last_at, created_at, updated_at)
		 VALUES ('ai-stack-1', 'ai-stack', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
		`INSERT INTO reports (id, session_id, project_id, state, note, created_at, delivery_state, available_at, delivery_attempts, last_error, delivery_batch_id)
		 VALUES ('asleep', 'ai-stack-1', 'ai-stack', 'checkpoint', 'x', '2026-11-12 10:00:00 +0000 UTC', 'failed', '2026-11-12 11:00:00 +0000 UTC', 1,
		         'send ai-stack-3: no live chat controller for session', 'report-batch:old')`,
		`INSERT INTO reports (id, session_id, project_id, state, note, created_at, delivery_state, available_at, delivery_attempts, last_error)
		 VALUES ('expired', 'ai-stack-1', 'ai-stack', 'checkpoint', 'y', '2026-11-12 10:00:00 +0000 UTC', 'failed', '2026-11-12 11:00:00 +0000 UTC', 5, 'repeated stuck report expired')`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	defer goose.SetBaseFS(nil)
	if err := goose.UpTo(db, "migrations", 20261208180000000); err != nil {
		t.Fatalf("migrate up: %v", err)
	}
	read := func(id string) (state, batch, lastError string, attempts int) {
		t.Helper()
		if err := db.QueryRow(`SELECT delivery_state, delivery_batch_id, last_error, delivery_attempts FROM reports WHERE id = ?`, id).Scan(&state, &batch, &lastError, &attempts); err != nil {
			t.Fatal(err)
		}
		return
	}
	if state, batch, lastError, attempts := read("asleep"); state != "pending" || batch != "" || lastError != "" || attempts != 0 {
		t.Fatalf("asleep report = %s %q %q %d, want pending in a new batch", state, batch, lastError, attempts)
	}
	if state, _, _, _ := read("expired"); state != "failed" {
		t.Fatalf("other failure = %s, want it left failed", state)
	}
}
