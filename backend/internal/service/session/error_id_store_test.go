package session

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// A real store failure behind a refusal place is named by SQLite's own code
// and reaches the HTTP body.
func TestStoreFailuresBeforeAStartCarryTheStoresCause(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "full.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	db.SetMaxOpenConns(1)
	for _, q := range []string{"PRAGMA page_size=512", "CREATE TABLE t(x BLOB)", "PRAGMA max_page_count=3"} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	_, full := db.Exec("INSERT INTO t VALUES(randomblob(100000))")
	if full == nil {
		t.Fatal("the database did not fill")
	}

	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st, Telemetry: &fakeTelemetrySink{},
		AgentReadiness: &fakeAgentReadiness{err: full}})
	_, _, _, err = svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex})
	rec := httptest.NewRecorder()
	envelope.WriteError(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil), err)
	var body envelope.APIError
	if decodeErr := json.Unmarshal(rec.Body.Bytes(), &body); decodeErr != nil {
		t.Fatal(decodeErr)
	}
	if want := errid.ServiceSessionReadinessCheckDiskFull; body.ErrorID != want.String() {
		t.Fatalf("HTTP body = %s, want errorId %s", rec.Body.String(), want)
	}
}
