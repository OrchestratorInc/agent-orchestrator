package sessionartifacts

import (
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// Only the CLI's share commands may call the share API; the daemon never publishes a link itself.
func TestNoBackendPathPublishesShareLinks(t *testing.T) {
	_, here, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate the backend source")
	}
	backend := filepath.Join(filepath.Dir(here), "..", "..")
	allowed := filepath.Join(backend, "internal", "cli", "artifact_share.go")
	forbidden := []string{"/me/artifact-shares", "artifact-shares/uploads", "artifact-shares/finalize", "/artifacts/share", "shareSessionArtifact", "cloudShare:"}
	err := filepath.WalkDir(backend, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if name := entry.Name(); name == "node_modules" || name == "testdata" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") || path == allowed {
			return nil
		}
		source, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, needle := range forbidden {
			if strings.Contains(string(source), needle) {
				t.Errorf("%s names %q: share links are published only with the person's own sign-in", path, needle)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
