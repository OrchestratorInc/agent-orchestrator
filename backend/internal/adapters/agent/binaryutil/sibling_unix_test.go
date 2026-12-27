//go:build !windows

package binaryutil

import (
	"path/filepath"
	"syscall"
	"testing"
)

// A special file with an execute bit is not a launchable adapter, so it must
// not shadow the ResolveBinary fallback.
func TestSiblingBinaryRejectsExecutableFIFO(t *testing.T) {
	spec := BinarySpec{Names: []string{"tool-acp"}}
	dir := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(dir, "tool-acp"), 0o755); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	if got := SiblingBinary(filepath.Join(dir, "tool"), spec); got != "" {
		t.Fatalf("SiblingBinary = %q, want no sibling for a FIFO", got)
	}
}
