package skillassets

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	// A regular file where the skill dir goes: Lstat succeeds on every OS, so
	// InstallManaged refuses it with its own error rather than reaching a bare
	// MkdirAll failure (Windows reports a file parent as not-exist).
	skills := t.TempDir()
	if err := os.WriteFile(filepath.Join(skills, SkillName), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := InstallManaged(skills)
	errorstest.RequireOriginStack(t, err, "skillassets")
}
