package runtimeselect

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

func TestHybridCreateAttachesItsErrorID(t *testing.T) {
	direct := &fakeBackend{createErr: errors.New("pty host unavailable")}
	legacy := &fakeBackend{createErr: errors.New("tmux missing")}
	_, err := newHybridRuntime(legacy, direct, nil, "Linux").Create(context.Background(), ports.RuntimeConfig{SessionID: "s1"})
	if got, ok := errid.Of(err); !ok || got != errid.RuntimeRuntimeselectHybridCreate {
		t.Fatalf("both backends failed: ID %q, want %s", got, errid.RuntimeRuntimeselectHybridCreate)
	}

	// A backend's own ID wins: the direct host's comes first in the join.
	deeper := errid.ForCause(errid.RuntimeConptyHostSpawnCauses, errid.CauseBinaryMissing)
	direct = &fakeBackend{createErr: errid.Wrap(deeper, errors.New("pty host missing"))}
	_, err = newHybridRuntime(legacy, direct, nil, "Linux").Create(context.Background(), ports.RuntimeConfig{SessionID: "s1"})
	if got, _ := errid.Of(err); got != deeper {
		t.Fatalf("direct host's ID = %q, want %s", got, deeper)
	}
}
