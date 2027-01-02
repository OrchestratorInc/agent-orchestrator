//go:build !windows

package verify

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestTheQuestionToDockerEndsWithItsDeadline(t *testing.T) {
	bin, child := t.TempDir(), filepath.Join(t.TempDir(), "child")
	// The child has docker's output open, and outlives it.
	script := "#!/bin/sh\nsleep 60 &\necho $! > '" + child + ".new' && mv '" + child + ".new' '" + child + "'\nwait\n"
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0o700); err != nil { //nolint:gosec // it is run
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	began := time.Now()
	if why := Lacks(ctx, Docker); !strings.Contains(why, "Docker does not answer") {
		t.Errorf("why = %q", why)
	}
	if took := time.Since(began); took > 20*time.Second {
		t.Errorf("it took %s", took)
	}
	text, err := os.ReadFile(child)
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(text)))
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); syscall.Kill(pid, 0) == nil; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
			t.Fatal("its child still runs")
		}
	}
}
