package githubpat

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	err := newWithClient(filepath.Join(file, "data"), nil, "").writeLocked(storedPAT{Token: "token"})
	errorstest.RequireOriginStack(t, err, "service/githubpat")
	var pathErr *fs.PathError
	if !errors.As(err, &pathErr) {
		t.Fatalf("lost the file system cause: %v", err)
	}
}
