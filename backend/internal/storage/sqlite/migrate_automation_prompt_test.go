//go:build !race

package sqlite

import (
	"strings"
	"testing"

	"github.com/pressly/goose/v3"
)

func TestAutomationPromptAnyLengthMigrationRoundTrip(t *testing.T) {
	const baseline int64 = 20261204164523378
	const anyLength int64 = 20261204194446022
	db := openMigratedDatabaseCopy(t, baseline)
	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type='table' AND name='automations'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	insert := `INSERT INTO automations(id,project_id,display_name,prompt,kind,harness,rrule_text,timezone,next_run_at,created_at,updated_at)
		VALUES (?,NULL,'Digest',?,'worker','codex','FREQ=DAILY','UTC',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
	long := strings.Repeat("x", 20000)
	if _, err := db.Exec(insert, "before", long); err == nil {
		t.Fatal("a prompt over 4096 characters was stored before the migration")
	}

	upTo(t, db, anyLength)
	mustExec(t, db, insert, "long", long)
	if _, err := db.Exec(insert, "empty", ""); err == nil {
		t.Fatal("an empty prompt was stored after the migration")
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity %s: %v", integrity, err)
	}

	mustExec(t, db, `DELETE FROM automations WHERE id='long'`)
	mustExec(t, db, insert, "wide", strings.Repeat("界", 1500))

	gooseMu.Lock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	refused := goose.DownTo(db, "migrations", baseline)
	gooseMu.Unlock()
	if refused == nil {
		t.Fatal("rollback kept a 4,500-byte prompt the 4,096-byte daemon cannot save")
	}
	mustExec(t, db, `DELETE FROM automations WHERE id='wide'`)
	downTo(t, db, baseline)
	var after string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type='table' AND name='automations'`).Scan(&after); err != nil || after != before {
		t.Fatalf("down migration changed prior schema: %v\n%s", err, after)
	}
}
