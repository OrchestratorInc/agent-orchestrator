//go:build !windows

package orchestratorpolicy

import (
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// Opening a pipe waits for its writer, so a glob under one must not.
func TestAGlobDoesNotOpenAPipe(t *testing.T) {
	root := t.TempDir()
	pipe := filepath.Join(root, "pipe")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Skip(err)
	}
	done := make(chan string, 1)
	go func() {
		done <- Policy{Protected: []string{filepath.Join(root, "host")}}.Command("echo x > '"+pipe+"/*'", root)
	}()
	select {
	case reason := <-done:
		if reason != "" {
			t.Errorf("reason = %q", reason)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the check waits for the pipe's writer")
	}
}
