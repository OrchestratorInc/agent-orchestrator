package sessionartifacts

import (
	"os"
	"path/filepath"
	"testing"
)

func TestContainsAllowsOnlyPathsInsideTheFolder(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "artifacts", "ao-1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "repo")
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "escape")); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]bool{
		filepath.Join(dir, "report.html"):           true,
		filepath.Join(dir, "sub", "new", "x.md"):    true,
		dir:                                         false,
		filepath.Join(dir, "..", "ao-2", "x.md"):    false,
		filepath.Join(outside, "main.go"):           false,
		filepath.Join(dir, "escape", "main.go"):     false,
		"report.html":                               false,
		filepath.Join(root, "artifacts", "ao-10/x"): false,
	} {
		if got := Contains(dir, path); got != want {
			t.Errorf("Contains(%q) = %v, want %v", path, got, want)
		}
	}
	if Contains("", filepath.Join(dir, "x")) {
		t.Error("an empty folder contains nothing")
	}
	if !Contains(filepath.Join(root, "missing"), filepath.Join(root, "missing", "x.md")) {
		t.Error("a folder that does not exist yet still contains its future files")
	}
}
