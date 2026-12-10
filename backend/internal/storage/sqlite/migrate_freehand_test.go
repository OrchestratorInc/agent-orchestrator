//go:build !race

package sqlite

import (
	"strings"
	"testing"
)

const (
	freehandBaseline  int64 = 20261219170000000
	freehandMigration int64 = 20261219183700000
)

func TestFreehandMigrationRoundTrip(t *testing.T) {
	db := openMigratedDatabaseCopy(t, freehandBaseline)
	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name='sessions'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(before, "'freehand'") {
		t.Fatal("Freehand migration ran before its baseline")
	}
	mustExec(t, db, `INSERT INTO projects(id,path,registered_at) VALUES ('freehand','/tmp/freehand',CURRENT_TIMESTAMP)`)
	insert := `INSERT INTO sessions(id,project_id,num,harness,created_at,updated_at,activity_last_at) VALUES (?,'freehand',?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
	upTo(t, db, freehandMigration)
	mustExec(t, db, insert, "native", 1, "freehand")
	mustExec(t, db, insert, "mastra", 2, "mastra-code")
	if _, err := db.Exec(insert, "unknown", 3, "unknown-freehand"); err == nil {
		t.Fatal("unknown harness bypassed CHECK")
	}
	mustExec(t, db, `UPDATE sessions SET harness='' WHERE harness='freehand'`)
	downTo(t, db, freehandBaseline)
	var after string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name='sessions'`).Scan(&after); err != nil || after != before {
		t.Fatalf("down migration changed prior schema: %v", err)
	}
	if _, err := db.Exec(insert, "after-down", 4, "freehand"); err == nil {
		t.Fatal("downgrade still allows Freehand")
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity = %s, %v", integrity, err)
	}
}

func TestFreehandMigrationDownRefusesFreehandRows(t *testing.T) {
	db := openMigratedDatabaseCopy(t, freehandBaseline)
	upTo(t, db, freehandMigration)
	mustExec(t, db, `INSERT INTO projects(id,path,registered_at) VALUES ('freehand','/tmp/freehand',CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions(id,project_id,num,harness,created_at,updated_at,activity_last_at) VALUES ('live','freehand',1,'freehand',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`)
	if err := tryDownTo(db, freehandBaseline); err == nil {
		t.Fatal("down migration dropped Freehand while a Freehand session exists")
	}
}

func TestFreehandReconcileKeepsOrderAfterMastra(t *testing.T) {
	db := openMigratedDatabaseCopy(t, freehandMigration)
	mustExec(t, db, `PRAGMA writable_schema = ON`)
	mustExec(t, db, `UPDATE sqlite_master SET sql = replace(sql, '''freehand'', ', '') WHERE type = 'table' AND name = 'sessions'`)
	mustExec(t, db, `PRAGMA writable_schema = RESET`)
	if err := reconcileHarnessConstraint(db); err != nil {
		t.Fatal(err)
	}
	var schema string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name='sessions'`).Scan(&schema); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(schema, "'mastra-code', 'freehand', 'fake'))") {
		t.Fatalf("repair did not restore Freehand after Mastra Code: %s", schema)
	}
}
