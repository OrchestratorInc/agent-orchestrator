package lifecyclelog

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalLogDoesNotPersistDiagnosticPayloads(t *testing.T) {
	root := t.TempDir()
	log := Open(root, "local")
	log.RecordError("daemon_exit", errors.New("private marker"), map[string]any{"context": "private marker"})
	data, err := os.ReadFile(filepath.Join(root, "logs", FileName))
	if err != nil || strings.Contains(string(data), "private marker") {
		t.Fatalf("unsafe log: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "logs", CrashFileName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unexpected crash output")
	}
}
