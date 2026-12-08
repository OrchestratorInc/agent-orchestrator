package skillassets

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	file := filepath.Join(t.TempDir(), "skills")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := InstallManaged(file)
	errorstest.RequireOriginStack(t, err, "skillassets")
}
