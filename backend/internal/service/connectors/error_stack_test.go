package connectors

import (
	"errors"
	"io/fs"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := readFile(t.TempDir())
	errorstest.RequireOriginStack(t, err, "service/connectors")
	var pathErr *fs.PathError
	if !errors.As(err, &pathErr) {
		t.Fatalf("lost the file system cause: %v", err)
	}
}
