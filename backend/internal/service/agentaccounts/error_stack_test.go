package agentaccounts

import (
	"errors"
	"io/fs"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := readAPIKey(t.TempDir())
	errorstest.RequireOriginStack(t, err, "service/agentaccounts")
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("lost the file system cause: %v", err)
	}
}
