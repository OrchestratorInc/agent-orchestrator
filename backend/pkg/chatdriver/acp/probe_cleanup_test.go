//go:build !windows

package acp

import (
	"context"
	"testing"
	"time"
)

// A probe CLI that exits but leaves a child holding its output pipes must not
// hold the cleanup until that child exits.
func TestCommandProbeCleanupDoesNotWaitOnInheritedPipes(t *testing.T) {
	cleanup := CommandProbeCleanup(Launch{Command: "/bin/sh"}, t.TempDir(), func(string) []string {
		return []string{"-c", "sleep 20 & exit 0"}
	})
	done := make(chan error, 1)
	go func() { done <- cleanup(context.Background(), "probe-session") }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("cleanup = %v, want success: the CLI itself exited 0", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cleanup still waiting on a background child's output pipe")
	}
}
