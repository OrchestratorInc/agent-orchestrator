//go:build unix

package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestReadClaudeSettingsEnvDoesNotBlockOnFIFO(t *testing.T) {
	dir := t.TempDir()
	workspace := t.TempDir()
	wsClaudeDir := filepath.Join(workspace, ".claude")
	if err := syscall.Mkfifo(filepath.Join(dir, "settings.json"), 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	if err := os.MkdirAll(wsClaudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsClaudeDir, "settings.local.json"), []byte(`{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	done := make(chan map[string]string, 1)
	go func() {
		done <- readClaudeSettingsEnv(context.Background(), dir, workspace)
	}()
	select {
	case got := <-done:
		if got["CLAUDE_CODE_USE_BEDROCK"] != "1" {
			t.Fatalf("readClaudeSettingsEnv = %v, want FIFO skipped and workspace settings.local.json read", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("readClaudeSettingsEnv blocked on a FIFO")
	}
}

func TestOpenForkFileRejectsPipeAndSymlink(t *testing.T) {
	dir := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(dir, "pipe"), 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	folder, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = folder.Close() }()
	if err := folder.WriteFile("regular", []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := folder.Symlink("regular", "link"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"pipe", "link"} {
		done := make(chan *os.File, 1)
		go func() { done <- openForkFile(t.Context(), folder, name) }()
		select {
		case file := <-done:
			if file != nil {
				_ = file.Close()
				t.Fatalf("opened %s as a fork transcript", name)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("fork cleanup blocked opening %s", name)
		}
	}
}
