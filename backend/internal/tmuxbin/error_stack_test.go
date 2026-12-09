package tmuxbin

import (
	"errors"
	"io/fs"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	missing := func(string) (string, error) { return "", fs.ErrNotExist }
	executable := func() (string, error) { return "", fs.ErrNotExist }
	_, err := resolveWith("", executable, missing, nil)
	errorstest.RequireOriginStack(t, err, "tmuxbin")
	errorstest.RequireStackless(t, errTmuxNotFound)
	if !errors.Is(err, errTmuxNotFound) {
		t.Fatalf("lost the sentinel: %v", err)
	}
}
