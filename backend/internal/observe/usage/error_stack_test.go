package usage

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	root := filepath.Join(t.TempDir(), "transcripts")
	if err := os.WriteFile(root, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := NewTranscriptWatcher(context.Background(), []string{root})
	errorstest.RequireOriginStack(t, err, "observe/usage")
	if got, want := err.Error(), "transcript root is not a directory"; got != want {
		t.Fatalf("error text = %q, want %q", got, want)
	}
}
