package legacyimport

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "config.yaml"), []byte("projects: [\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := loadLegacyConfig(root)
	errorstest.RequireOriginStack(t, err, "legacyimport")
}
