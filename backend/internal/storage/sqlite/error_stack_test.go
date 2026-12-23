package sqlite

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestOpenErrorsCarryOriginStack(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "data")
	if err := os.WriteFile(dataDir, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := Open(dataDir)
	if err == nil {
		closeStore(t, store)
		t.Fatal("Open succeeded on a data dir that is a file")
	}
	errorstest.RequireOriginStack(t, err, "storage/sqlite")
	var pathErr *fs.PathError
	if !errors.As(err, &pathErr) {
		t.Fatalf("lost the *fs.PathError cause: %v", err)
	}
	errorstest.RequireStackless(t, ErrSchemaNewer)

	head := embeddedHead(t)
	_, err = Open(ledgerDataDir(t, head, head+1))
	errorstest.RequireOriginStack(t, err, "storage/sqlite")
	if !errors.Is(err, ErrSchemaNewer) {
		t.Fatalf("lost ErrSchemaNewer: %v", err)
	}
}
