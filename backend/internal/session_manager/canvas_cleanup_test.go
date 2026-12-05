package sessionmanager

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/canvas"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestDeletingASessionRemovesItsCanvas(t *testing.T) {
	m, _ := forkDeleteManager(t, domain.HarnessClaudeCode)
	dir, err := canvas.Dir(m.dataDir, "mer-5")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "frames"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := m.DeleteSession(context.Background(), "mer-5", false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("canvas left after delete: %v", err)
	}
}
