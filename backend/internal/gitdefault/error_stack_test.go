package gitdefault

import (
	"context"
	"errors"
	"io/fs"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	r := &Resolver{binary: "git", run: func(context.Context, string, ...string) ([]byte, error) {
		return nil, fs.ErrNotExist
	}}
	err := r.RecordInitialBranch(context.Background(), t.TempDir())
	errorstest.RequireOriginStack(t, err, "gitdefault")
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("lost the git cause: %v", err)
	}
	errorstest.RequireStackless(t, ErrUnresolved)
}
