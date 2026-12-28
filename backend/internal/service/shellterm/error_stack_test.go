package shellterm

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := CheckShellPath(t.TempDir())
	errorstest.RequireOriginStack(t, err, "service/shellterm")
}
