//go:build !windows

package process

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDescendantsIncludesGrandchildAndExcludesUnrelated(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "grandchild.pid")

	parent := exec.CommandContext(context.Background(), "sh", "-c", `sleep 60 & echo $! > "$1"; wait`, "_", pidFile)
	configureProcessGroup(parent)
	if err := parent.Start(); err != nil {
		t.Fatalf("start parent: %v", err)
	}
	t.Cleanup(func() {
		_ = killProcessTree(parent)
		_ = parent.Wait()
	})

	unrelated := exec.CommandContext(context.Background(), "sleep", "60")
	configureProcessGroup(unrelated)
	if err := unrelated.Start(); err != nil {
		t.Fatalf("start unrelated: %v", err)
	}
	t.Cleanup(func() {
		_ = killProcessTree(unrelated)
		_ = unrelated.Wait()
	})

	var grandchildPID int
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(pidFile)
		if err == nil {
			if n, convErr := strconv.Atoi(strings.TrimSpace(string(data))); convErr == nil && n > 0 {
				grandchildPID = n
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if grandchildPID == 0 {
		t.Fatal("grandchild PID was not written")
	}

	got := Descendants(context.Background(), parent.Process.Pid)
	if !slices.Contains(got, parent.Process.Pid) {
		t.Fatalf("Descendants(%d) = %v, missing parent", parent.Process.Pid, got)
	}
	if !slices.Contains(got, grandchildPID) {
		t.Fatalf("Descendants(%d) = %v, missing grandchild %d", parent.Process.Pid, got, grandchildPID)
	}
	if slices.Contains(got, unrelated.Process.Pid) {
		t.Fatalf("Descendants(%d) = %v, unexpectedly included unrelated pid %d", parent.Process.Pid, got, unrelated.Process.Pid)
	}
}
