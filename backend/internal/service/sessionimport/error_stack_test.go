package sessionimport

import (
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	root := t.TempDir()
	err := readOne(nil, root, filepath.Join(root, "missing.jsonl"), nil)
	errorstest.RequireOriginStack(t, err, "service/sessionimport")
}
