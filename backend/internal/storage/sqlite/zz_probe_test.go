package sqlite

import (
	"context"
	"database/sql"
	"testing"
	"time"
)

func TestZZProbe(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	bg := context.Background()
	raw, _ := sql.Open("sqlite", databaseURI(dir))
	raw.SetMaxOpenConns(1)
	defer raw.Close()
	const at = "'2026-12-31 10:00:00 +0000 UTC'"
	for _, q := range []string{
		"insert into projects(id,path,registered_at) values('p1','/zz/p1'," + at + ")",
		"insert into sessions(id,project_id,num,activity_last_at,created_at,updated_at,is_terminated,controller_generation,session_mode,prompt) values('live','p1',1," + at + "," + at + "," + at + ",0,'gen','chat','x')",
		"insert into conversations(id,scope,project_id,session_id,current_session_id,created_at,updated_at,active_branch_id) values('c','session','p1','live','live'," + at + "," + at + ",'b')",
		"insert into conversation_branches(id,conversation_id,session_id,created_at) values('b','c','live'," + at + ")",
	} {
		if _, err := raw.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	dsn := databaseURI(dir) + pragmas
	def, _ := sql.Open("ao-sqlite", dsn)
	defer def.Close()
	imm, _ := sql.Open("ao-sqlite", dsn+"&_txlock=immediate")
	defer imm.Close()
	readThenWrite := func(db *sql.DB) error {
		tx, err := db.BeginTx(bg, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var g string
		if err := tx.QueryRow("select controller_generation from sessions where id='live'").Scan(&g); err != nil {
			return err
		}
		if _, err := tx.Exec("update conversations set latest_sequence=latest_sequence+1 where id='c'"); err != nil {
			return err
		}
		return tx.Commit()
	}
	cases := []struct {
		name string
		fn   func() error
	}{
		{"projectProviderEvent", func() error {
			_, err := s.ProjectProviderEvent(bg, "c", "live", "gen", "", "delta", "{}", time.Now(), func(context.Context) error { return nil })
			return err
		}},
		{"single write", func() error { _, err := def.Exec("update conversations set latest_sequence=latest_sequence+1 where id='c'"); return err }},
		{"deferred read+write", func() error { return readThenWrite(def) }},
		{"immediate read+write", func() error { return readThenWrite(imm) }},
	}
	for _, c := range cases {
		for i := 0; i < 3; i++ {
			if _, err := raw.Exec("begin immediate"); err != nil {
				t.Fatal(err)
			}
			done := make(chan struct{})
			go func() { time.Sleep(500 * time.Millisecond); raw.Exec("rollback"); close(done) }()
			st := time.Now()
			err := c.fn()
			t.Logf("RESULT 500ms lock, %-22s took=%-6s err=%v", c.name, time.Since(st).Round(time.Millisecond), err)
			<-done
		}
	}
}
