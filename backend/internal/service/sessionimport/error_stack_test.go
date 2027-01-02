package sessionimport

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

// A transcript deleted after import fails the archive refresh with a stack
// recorded inside sessionimport.
func TestRefreshArchiveErrorCarriesOriginStack(t *testing.T) {
	root := t.TempDir()
	rec := domain.SessionRecord{ID: "import-1", Harness: domain.HarnessClaudeCode, Metadata: domain.SessionMetadata{
		NativeTranscriptPath: filepath.Join(root, "missing.jsonl"),
		ImportSource:         &domain.SessionImportSource{NativeID: "66666666-6666-4666-8666-666666666666", ConfigDir: root},
	}}
	err := New(&importStore{}, "", chatSupported).RefreshArchive(context.Background(), rec)
	errorstest.RequireOriginStack(t, err, "service/sessionimport")
}

// A Cursor database deleted after import keeps its file system cause. The
// driver error may be stackless, so only the cause is checked.
func TestRefreshArchiveKeepsTheCursorDatabaseCause(t *testing.T) {
	root, cwd := t.TempDir(), t.TempDir()
	path := cursorFixture(t, root, cwd)
	st := &importStore{projects: []domain.ProjectRecord{{ID: "synthetic", Path: cwd}}}
	svc := New(st, "", func(domain.AgentHarness) bool { return false })
	svc.roots = map[domain.AgentHarness]string{domain.HarnessCursor: root}
	svc.now = func() time.Time { return time.UnixMilli(1793600000000).Add(24 * time.Hour) }
	preview, err := svc.Scan(context.Background())
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("scan = %#v, %v", preview, err)
	}
	if _, err := svc.Import(context.Background(), []string{preview.Candidates[0].ID}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	err = svc.RefreshArchive(context.Background(), st.sessions[0])
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("err = %v, want os.ErrNotExist", err)
	}
}
