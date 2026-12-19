package sessionmanager

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestHermesImportOwnershipRequiresImportSource(t *testing.T) {
	if hermesImportOwnedElsewhere(context.Background(), domain.SessionRecord{}) {
		t.Fatal("non-import owned")
	}
}

func TestHermesImportLiveRegistry(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "runtime"), 0o700); err != nil {
		t.Fatal(err)
	}
	data := fmt.Sprintf(`{"entries":[{"session_id":"native","pid":%d}]}`, os.Getpid())
	if err := os.WriteFile(filepath.Join(root, "runtime", "active_sessions.json"), []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	rec := domain.SessionRecord{}
	rec.Metadata.ImportSource = &domain.SessionImportSource{ConfigDir: root, NativeID: "native"}
	if !hermesImportOwnedElsewhere(context.Background(), rec) {
		t.Fatal("live owner not detected")
	}
	rec.Metadata.ImportSource.NativeID = "unrelated"
	if hermesImportOwnedElsewhere(context.Background(), rec) {
		t.Fatal("unrelated owner detected")
	}
}

func TestHermesImportLiveRegistryMatchesCompressionLineageSegments(t *testing.T) {
	root := t.TempDir()
	db, err := sql.Open("sqlite", filepath.Join(root, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	for _, stmt := range []string{
		`CREATE TABLE sessions(id TEXT,source TEXT,cwd TEXT,title TEXT,started_at REAL,hidden INTEGER,parent_session_id TEXT,end_reason TEXT,ended_at REAL,model_config TEXT)`,
		`CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,timestamp REAL,_compressed_summary INTEGER)`,
		`INSERT INTO sessions VALUES('root','cli','/work','t',1790000000,1,NULL,'compression',1790000002,'{}'),('mid','cli','/work',NULL,1790000003,1,'root','compression',1790000005,'{}'),('tip','cli','/work',NULL,1790000006,0,'mid',NULL,NULL,'{}'),('branch','cli','/work',NULL,1790000007,0,'root',NULL,NULL,'{"_branched_from":"root"}')`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(root, "runtime"), 0o700); err != nil {
		t.Fatal(err)
	}
	rec := domain.SessionRecord{}
	rec.Metadata.ImportSource = &domain.SessionImportSource{ConfigDir: root, NativeID: "root"}
	for _, tc := range []struct {
		heldID string
		want   bool
	}{
		{heldID: "root", want: true},
		{heldID: "mid", want: true},
		{heldID: "tip", want: true},
		{heldID: "branch", want: false},
	} {
		data := fmt.Sprintf(`{"entries":[{"session_id":%q,"pid":%d}]}`, tc.heldID, os.Getpid())
		if err := os.WriteFile(filepath.Join(root, "runtime", "active_sessions.json"), []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := hermesImportOwnedElsewhere(context.Background(), rec); got != tc.want {
			t.Fatalf("held=%q owned=%v, want %v", tc.heldID, got, tc.want)
		}
	}
}

func TestHermesImportFailsClosedOnLineageReadErrorWithLiveRegistryEntry(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "state.db"), []byte("not a sqlite database"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "runtime"), 0o700); err != nil {
		t.Fatal(err)
	}
	rec := domain.SessionRecord{}
	rec.Metadata.ImportSource = &domain.SessionImportSource{ConfigDir: root, NativeID: "root"}
	data := fmt.Sprintf(`{"entries":[{"session_id":"possible-child","pid":%d}]}`, os.Getpid())
	if err := os.WriteFile(filepath.Join(root, "runtime", "active_sessions.json"), []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	if !hermesImportOwnedElsewhere(context.Background(), rec) {
		t.Fatal("lineage lookup error with a live registry entry did not fail closed")
	}
	if err := os.WriteFile(filepath.Join(root, "runtime", "active_sessions.json"), []byte(`{"entries":[{"session_id":"possible-child","pid":0}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if hermesImportOwnedElsewhere(context.Background(), rec) {
		t.Fatal("stale registry entry blocked import despite no live process")
	}
}
