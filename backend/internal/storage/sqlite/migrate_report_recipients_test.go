//go:build !race

package sqlite

import (
	"database/sql"
	"testing"

	"github.com/pressly/goose/v3"
)

// Re-keying reports by recipient rebuilds the table. Every existing report
// becomes a project recipient and keeps its outputs (dropping the old table
// cascades into report_outputs). A bot's report can then be stored, and its
// PR output still logs a change event, with no project.
func TestReportRecipientsUpAndDown(t *testing.T) {
	const (
		before     = 20261208165929682
		recipients = 20261208202623111
	)
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('ao', '/tmp/ao', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at) VALUES ('ao-1', 'ao', 1, 'codex', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at, settlement_deadline, delivery_batch_id) VALUES ('r1', 'ao-1', 'ao', 'done', 'finished', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'batch-1')`)
	mustExec(t, db, `INSERT INTO report_outputs (report_id, position, kind, reference, label) VALUES ('r1', 0, 'artifact', 'notes.md', 'Notes'), ('r1', 1, 'pr_created', 'https://github.com/o/r/pull/1', '')`)

	upTo(t, db, recipients)
	var recipient, batch string
	if err := db.QueryRow(`SELECT recipient, delivery_batch_id FROM reports WHERE id = 'r1'`).Scan(&recipient, &batch); err != nil {
		t.Fatal(err)
	}
	if recipient != "project:ao" || batch != "batch-1" {
		t.Fatalf("after Up: recipient %q batch %q", recipient, batch)
	}
	if n := reportOutputCount(t, db, "r1"); n != 2 {
		t.Fatalf("outputs after Up = %d, want 2", n)
	}
	if _, err := db.Exec(`INSERT INTO reports (id, session_id, recipient, note, created_at, available_at) VALUES ('bad', 'ao-1', 'ao', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`); err == nil {
		t.Fatal("stored a report with a recipient that names no kind")
	}

	mustExec(t, db, `INSERT INTO bots (id, name, color, created_at, updated_at) VALUES ('bot-1', 'Ops', 'blue', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, bot_id, num, harness, created_at, updated_at, activity_last_at) VALUES ('bw-1', NULL, 'bot-1', 1, 'codex', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO reports (id, session_id, recipient, state, note, created_at, available_at, settlement_deadline) VALUES ('b1', 'bw-1', 'bot:bot-1', 'done', 'finished', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO report_outputs (report_id, position, kind, reference) VALUES ('b1', 0, 'pr_created', 'https://github.com/o/r/pull/2')`)
	var events int
	if err := db.QueryRow(`SELECT COUNT(*) FROM change_log WHERE session_id = 'bw-1' AND project_id IS NULL AND event_type = 'session_updated'`).Scan(&events); err != nil || events != 1 {
		t.Fatalf("bot PR change events = %d, err %v; want 1", events, err)
	}

	// Without the guard, Down would read project "1" out of "bot:bot-1". With
	// that project present, nothing else would stop it.
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('1', '/tmp/1', CURRENT_TIMESTAMP)`)
	if err := downToErr(db, before); err == nil {
		t.Fatal("Down ran with a bot report that has no project")
	}
	if err := db.QueryRow(`SELECT recipient FROM reports WHERE id = 'b1'`).Scan(&recipient); err != nil || recipient != "bot:bot-1" {
		t.Fatalf("bot report after a refused Down: recipient %q err %v", recipient, err)
	}
	mustExec(t, db, `DELETE FROM reports WHERE id = 'b1'`)
	downTo(t, db, before)
	var project string
	if err := db.QueryRow(`SELECT project_id FROM reports WHERE id = 'r1'`).Scan(&project); err != nil || project != "ao" {
		t.Fatalf("after Down: project %q err %v", project, err)
	}
	if n := reportOutputCount(t, db, "r1"); n != 2 {
		t.Fatalf("outputs after Down = %d, want 2", n)
	}
}

func reportOutputCount(t *testing.T, db *sql.DB, id string) int {
	t.Helper()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM report_outputs WHERE report_id = ?`, id).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// downToErr is downTo for a Down that is expected to refuse.
func downToErr(db *sql.DB, version int64) error {
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		return err
	}
	return goose.DownTo(db, "migrations", version)
}
