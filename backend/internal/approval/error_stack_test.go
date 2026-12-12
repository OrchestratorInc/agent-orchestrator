package approval

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	file := filepath.Join(t.TempDir(), "approvals")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := Open(filepath.Join(file, "gate"))
	errorstest.RequireOriginStack(t, err, "approval")
	var pathErr *fs.PathError
	if !errors.As(err, &pathErr) {
		t.Fatalf("lost the file system cause: %v", err)
	}
	for _, sentinel := range []error{ErrNotPending, ErrSiteRuleNotAllowed, ErrInvalidDecision} {
		errorstest.RequireStackless(t, sentinel)
	}
}
