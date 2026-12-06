package computeruse

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	path := filepath.Join(t.TempDir(), "remote.json")
	if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := (&remoteStore{path: path}).load()
	errorstest.RequireOriginStack(t, err, "service/computeruse")
	var syntax *json.SyntaxError
	if !errors.Is(err, errRemoteSettingsCorrupt) || !errors.As(err, &syntax) {
		t.Fatalf("lost a cause: %v", err)
	}
}
