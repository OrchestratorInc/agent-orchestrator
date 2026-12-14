package browserchrome_test

import (
	"testing"

	"os"
	"path/filepath"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserchrome"
)

func TestReadEndpointIncompleteCarriesOriginStack(t *testing.T) {
	path := filepath.Join(t.TempDir(), "endpoint.json")
	if err := os.WriteFile(path, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := browserchrome.ReadEndpoint(path)
	errorstest.RequireOriginStack(t, err, "browserchrome")
}
