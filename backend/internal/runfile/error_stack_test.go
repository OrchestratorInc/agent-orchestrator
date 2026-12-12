package runfile

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	file := filepath.Join(t.TempDir(), "run")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	err := Write(filepath.Join(file, "dir", "running.json"), Info{})
	errorstest.RequireOriginStack(t, err, "runfile")
	var pathErr *fs.PathError
	if !errors.As(err, &pathErr) {
		t.Fatalf("lost the file system cause: %v", err)
	}
}
