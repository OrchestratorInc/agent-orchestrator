package systeminstall

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	shim := filepath.Join(t.TempDir(), "npm")
	if err := os.WriteFile(shim, make([]byte, maxShimBytes+1), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := nodeShimTargets(shim)
	errorstest.RequireOriginStack(t, err, "service/systeminstall")
}
