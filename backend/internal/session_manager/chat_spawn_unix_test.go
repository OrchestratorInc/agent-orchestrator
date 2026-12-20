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
	if err := syscall.Mkfifo(filepath.Join(dir, "settings.json"), 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "settings.local.json"), []byte(`{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	done := make(chan map[string]string, 1)
	go func() {
		done <- readClaudeSettingsEnv(context.Background(), dir, "")
	}()
	select {
	case got := <-done:
		if got["CLAUDE_CODE_USE_BEDROCK"] != "1" {
			t.Fatalf("readClaudeSettingsEnv = %v, want FIFO skipped and settings.local.json read", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("readClaudeSettingsEnv blocked on a FIFO")
	}
}
