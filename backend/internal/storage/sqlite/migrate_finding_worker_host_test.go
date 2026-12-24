//go:build !race

package sqlite

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// A finding that was accepted before a worker's place was kept still reads, with a worker on this computer.
func TestMigration20261224003750000KeepsAcceptedFindings(t *testing.T) {
	const before, after = 20261223190630000, 20261224003750000
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('acme', '/tmp/acme', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO orchestrator_findings (id, project_id, source, fingerprint, kinds, title, severity, status, worker_session_id, first_seen_at, last_seen_at)
		VALUES ('fnd_1', 'acme', 'prs', 'prs:a', '["a.b"]', 'T', 'low', 'accepted', 'acme-2', '2026-03-02 09:00:00', '2026-03-02 09:00:00')`)
	upTo(t, db, after)
	rows, err := gen.New(db).ListOrchestratorFindings(t.Context(), "acme")
	if err != nil || len(rows) != 1 || rows[0].WorkerSessionID != "acme-2" || rows[0].WorkerHost != "" {
		t.Fatalf("findings = %+v, err %v", rows, err)
	}
	downTo(t, db, before)
}
