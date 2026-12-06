package project

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := gitOutput(context.Background(), filepath.Join(t.TempDir(), "missing"), "status")
	errorstest.RequireOriginStack(t, err, "service/project")
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("lost the git cause: %v", err)
	}
}
