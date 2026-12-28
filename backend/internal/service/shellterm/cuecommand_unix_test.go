//go:build !windows

package shellterm

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCueCommandPayloadPermissions(t *testing.T) {
	delivery, err := prepareCueCommand(t.TempDir(), []string{"bash"}, "echo private")
	if err != nil {
		t.Fatal(err)
	}
	defer delivery.cleanup()
	for path, want := range map[string]os.FileMode{delivery.file: 0o600, filepath.Dir(delivery.file): 0o700} {
		info, err := os.Lstat(path)
		if err != nil || info.Mode().Perm() != want {
			t.Fatalf("payload permissions for %s = %v, error = %v, want %v", path, info, err, want)
		}
	}
}
