package oacfile

import (
	"os"
	"path/filepath"
)

// Discover finds the orchestrator file: the first of FileNames in dir or a
// parent, stopping at the repository root (the directory holding .git). It
// returns "" when there is none.
func Discover(dir string) string {
	dir = filepath.Clean(dir)
	for {
		for _, name := range FileNames {
			candidate := filepath.Join(dir, name)
			if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
				return candidate
			}
		}
		if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
			return ""
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}
