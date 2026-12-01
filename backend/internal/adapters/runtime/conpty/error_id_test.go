package conpty

import (
	"context"
	"errors"
	"os/exec"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

func TestCreatePlacesAttachTheirErrorID(t *testing.T) {
	isolateRegistry(t)
	ctx := context.Background()
	rt := New(Options{})
	_, err := rt.Create(ctx, ports.RuntimeConfig{SessionID: "bad/id", WorkspacePath: t.TempDir(), Argv: []string{"codex"}})
	if got, _ := errid.Of(err); got != errid.RuntimeConptySessionIDCheckInvalidRequest {
		t.Fatalf("bad id: ID %q", got)
	}
	_, err = rt.Create(ctx, ports.RuntimeConfig{SessionID: "s1", Argv: []string{"codex"}})
	if got, _ := errid.Of(err); got != errid.RuntimeConptyWorkspaceCheckInvalidRequest {
		t.Fatalf("no workspace: ID %q", got)
	}

	rt = New(Options{Spawner: func(context.Context, string, string, []string, map[string]string, HostOptions) (string, int, error) {
		return "", 0, exec.ErrNotFound
	}})
	_, err = rt.Create(ctx, ports.RuntimeConfig{SessionID: "s2", WorkspacePath: t.TempDir(), Argv: []string{"codex"}})
	if !errors.Is(err, exec.ErrNotFound) {
		t.Fatalf("err = %v, want the spawner's", err)
	}
	if got, _ := errid.Of(err); got != errid.RuntimeConptyHostSpawnBinaryMissing {
		t.Fatalf("spawn failed: ID %q, want %s", got, errid.RuntimeConptyHostSpawnBinaryMissing)
	}
}
