package daemon

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
)

func TestStabilizeWorkingDirectoryChdirsToDataDir(t *testing.T) {
	oldCWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(oldCWD); err != nil {
			t.Fatalf("restore cwd: %v", err)
		}
	})

	dataDir := filepath.Join(t.TempDir(), "ao-data")
	if err := stabilizeWorkingDirectory(dataDir); err != nil {
		t.Fatalf("stabilizeWorkingDirectory: %v", err)
	}
	got, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if got = cleanSymlinkedPath(t, got); got != cleanSymlinkedPath(t, dataDir) {
		t.Fatalf("cwd = %q, want %q", got, dataDir)
	}
}

func TestStabilizeWorkingDirectoryRequiresDataDir(t *testing.T) {
	if err := stabilizeWorkingDirectory(""); err == nil {
		t.Fatal("stabilizeWorkingDirectory empty dir: got nil, want error")
	}
}

func cleanSymlinkedPath(t *testing.T, p string) string {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(p)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

// AO_DATA_DIR=ao-data resolves against the launch directory. After the daemon
// moves into its data dir, anything that resolves the variable again, in the
// daemon or in a process it starts, must still name the same directory.
func TestStabilizeWorkingDirectoryExportsTheResolvedDataDir(t *testing.T) {
	root := t.TempDir()
	t.Chdir(root)
	t.Setenv("AO_DATA_DIR", "ao-data")
	_, dataDir, _, err := config.ResolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	if err := stabilizeWorkingDirectory(dataDir); err != nil {
		t.Fatalf("stabilizeWorkingDirectory: %v", err)
	}
	if got := os.Getenv("AO_DATA_DIR"); got != dataDir {
		t.Fatalf("AO_DATA_DIR = %q, want %q", got, dataDir)
	}
	_, again, _, err := config.ResolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	if again != dataDir {
		t.Fatalf("data dir resolved after the chdir = %q, want %q", again, dataDir)
	}
}

func TestStabilizeWorkingDirectoryLeavesAnUnsetDataDirUnset(t *testing.T) {
	root := t.TempDir()
	t.Chdir(root)
	t.Setenv("AO_DATA_DIR", "")
	if err := os.Unsetenv("AO_DATA_DIR"); err != nil {
		t.Fatal(err)
	}
	if err := stabilizeWorkingDirectory(filepath.Join(root, "ao-data")); err != nil {
		t.Fatalf("stabilizeWorkingDirectory: %v", err)
	}
	if got, ok := os.LookupEnv("AO_DATA_DIR"); ok {
		t.Fatalf("AO_DATA_DIR = %q, want it left unset", got)
	}
}
