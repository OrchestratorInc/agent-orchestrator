package usage

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	t.Setenv("HOME", "")
	t.Setenv("USERPROFILE", "")
	_, err := DefaultSourceRoots(context.Background(), t.TempDir())
	errorstest.RequireOriginStack(t, err, "service/usage")
	if errors.Unwrap(err) == nil {
		t.Fatal("lost the home directory cause")
	}
}
