package webhook

import (
	"os"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(path(dir), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, err := load(dir)
	errorstest.RequireOriginStack(t, err, "webhook")
	for _, sentinel := range []error{ErrInvalidURL, ErrInvalidKey, ErrNotSet} {
		errorstest.RequireStackless(t, sentinel)
	}
}
