package attachmentstore

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "data")
	if err := os.WriteFile(dataDir, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	err := New(dataDir).PutCanonical(context.Background(), "ao-1", "attachment-a.bin", []byte("bytes"))
	errorstest.RequireOriginStack(t, err, "attachmentstore")
	var pathErr *fs.PathError
	if !errors.As(err, &pathErr) {
		t.Fatalf("lost the file system cause: %v", err)
	}
	for _, sentinel := range []error{ErrExists, ErrEmpty, ErrUploadNotFound, errTooLarge} {
		errorstest.RequireStackless(t, sentinel)
	}
}
