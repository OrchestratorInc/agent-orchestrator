package binaryutil

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// A second executable shipped beside a CLI must be found next to the binary AO
// already resolved, not by a fresh PATH search that could hit another install.
func TestSiblingBinaryPrefersTheNeighbouringExecutable(t *testing.T) {
	spec := BinarySpec{
		Names:    []string{"tool-acp"},
		WinNames: []string{"tool-acp.cmd", "tool-acp.exe", "tool-acp"},
	}
	dir := t.TempDir()
	name := "tool-acp"
	if runtime.GOOS == "windows" {
		name = "tool-acp.cmd"
	}
	want := filepath.Join(dir, name)
	if err := os.WriteFile(want, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatalf("write sibling: %v", err)
	}
	if got := SiblingBinary(filepath.Join(dir, "tool"), spec); got != want {
		t.Fatalf("sibling = %q, want %q", got, want)
	}
}

func TestSiblingBinaryReportsAbsenceRatherThanGuessing(t *testing.T) {
	spec := BinarySpec{Names: []string{"tool-acp"}, WinNames: []string{"tool-acp.exe"}}
	dir := t.TempDir()
	if got := SiblingBinary(filepath.Join(dir, "tool"), spec); got != "" {
		t.Fatalf("sibling = %q, want empty so the caller falls back to ResolveBinary", got)
	}
	// A directory of the right name is not an executable.
	if err := os.Mkdir(filepath.Join(dir, "tool-acp"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if got := SiblingBinary(filepath.Join(dir, "tool"), spec); got != "" {
		t.Fatalf("sibling = %q, want empty for a directory", got)
	}
}

// A non-executable file of the right name (a stray download, a 0600 copy) must
// not win over the PATH fallback, and a relative reference must not make AO
// look in the daemon's working directory.
func TestSiblingBinaryRejectsNonExecutableAndRelativeReferences(t *testing.T) {
	spec := BinarySpec{Names: []string{"tool-acp"}, WinNames: []string{"tool-acp.cmd"}}
	dir := t.TempDir()
	if runtime.GOOS != "windows" {
		if err := os.WriteFile(filepath.Join(dir, "tool-acp"), []byte("#!/bin/sh\n"), 0o600); err != nil {
			t.Fatalf("write sibling: %v", err)
		}
		if got := SiblingBinary(filepath.Join(dir, "tool"), spec); got != "" {
			t.Fatalf("sibling = %q, want empty for a non-executable file", got)
		}
	}

	t.Chdir(dir)
	name := "tool-acp"
	if runtime.GOOS == "windows" {
		name = "tool-acp.cmd"
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatalf("write sibling: %v", err)
	}
	// WriteFile keeps an existing file's mode, so make the sibling executable.
	if err := os.Chmod(filepath.Join(dir, name), 0o755); err != nil {
		t.Fatalf("chmod sibling: %v", err)
	}
	if got := SiblingBinary(filepath.Join(dir, "tool"), spec); got != filepath.Join(dir, name) {
		t.Fatalf("absolute reference: sibling = %q, want %q", got, filepath.Join(dir, name))
	}
	for _, reference := range []string{"tool", filepath.Join(".", "tool"), ""} {
		if got := SiblingBinary(reference, spec); got != "" {
			t.Fatalf("SiblingBinary(%q) = %q, want empty for a relative reference", reference, got)
		}
	}
}
