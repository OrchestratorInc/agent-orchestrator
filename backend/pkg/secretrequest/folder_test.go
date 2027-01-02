package secretrequest

import (
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestSecretFilesArePrivateAndExpire(t *testing.T) {
	folder := Folder(filepath.Join(t.TempDir(), "secrets"))
	path, err := folder.Save("one", "hunter2")
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		for target, want := range map[string]os.FileMode{path: 0o600, string(folder): 0o700} {
			info, err := os.Stat(target)
			if err != nil || info.Mode().Perm() != want {
				t.Fatalf("%s mode = %v, %v, want %v", target, info.Mode().Perm(), err, want)
			}
		}
	}
	log := slog.New(slog.DiscardHandler)
	folder.sweep(time.Now().Add(23*time.Hour), log)
	if data, err := os.ReadFile(path); err != nil || string(data) != "hunter2" {
		t.Fatalf("file within a day = %q, %v", data, err)
	}
	folder.sweep(time.Now().Add(25*time.Hour), log)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("file after a day: %v, want it deleted", err)
	}
}
