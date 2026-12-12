package agentlaunch

import (
	"errors"
	"io/fs"
	"os"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	executable := func() (string, error) { return "", fs.ErrPermission }
	_, err := PinnedPATH(executable, os.Getenv, nil, t.TempDir())
	errorstest.RequireOriginStack(t, err, "agentlaunch")
	if !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("lost the executable cause: %v", err)
	}
}
