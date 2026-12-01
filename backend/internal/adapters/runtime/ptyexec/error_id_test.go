package ptyexec

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

func TestSpawnAttachesItsErrorID(t *testing.T) {
	_, err := Spawn(context.Background(), nil, nil, 0, 0)
	if got, ok := errid.Of(err); !ok || got != errid.RuntimePtyexecSpawn {
		t.Fatalf("empty argv: ID %q, want %s", got, errid.RuntimePtyexecSpawn)
	}
	_, err = Spawn(context.Background(), []string{filepath.Join(t.TempDir(), "no-such-program")}, nil, 0, 0)
	got, _ := errid.Of(err)
	if got != errid.RuntimePtyexecSpawnNotFound && got != errid.RuntimePtyexecSpawnBinaryMissing {
		t.Fatalf("missing program: error %v has ID %q, want NotFound or BinaryMissing", err, got)
	}
}
