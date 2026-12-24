package importer

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := importGitOutput(context.Background(), filepath.Join(t.TempDir(), "missing"), "status")
	errorstest.RequireOriginStack(t, err, "service/importer")
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("lost the git cause: %v", err)
	}
}
