package playbackcopy

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
)

// The fake ffprobe notes each start, then works until it is stopped.
func TestSwitchOffMakesNoCopies(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake programs are shell scripts")
	}
	bin, data := t.TempDir(), t.TempDir()
	starts := filepath.Join(bin, "starts")
	for _, name := range []string{"ffmpeg", "ffprobe"} {
		script := fmt.Sprintf("#!/bin/sh\necho x >> '%s'\nexec sleep 60\n", starts)
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0o700); err != nil { //nolint:gosec // it has to run
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	started := func() int {
		content, _ := os.ReadFile(starts)
		return strings.Count(string(content), "x")
	}
	dir := sessionartifacts.Dir(data, "s-1")
	playback := filepath.Join(dir, sessionartifacts.VersionsDir, "playback")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"a.mp4", "b.mp4"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	waitFor := func(what string, done func() bool) {
		t.Helper()
		for end := time.Now().Add(20 * time.Second); !done(); time.Sleep(10 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("timed out waiting for %s", what)
			}
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var on atomic.Bool
	m := New(ctx, data, slog.New(slog.DiscardHandler))
	m.Start(func(context.Context) bool { return on.Load() })
	m.Add(dir, []string{"a.mp4", "b.mp4"})
	if _, err := os.Stat(playback); !os.IsNotExist(err) {
		t.Fatalf("switched off, a copy was queued: %v", err)
	}

	on.Store(true)
	m.Add(dir, []string{"a.mp4", "b.mp4"})
	waitFor("the first copy to start", func() bool { return started() == 1 })
	on.Store(false)
	m.Cancel()
	waitFor("the queue to empty", func() bool {
		left, err := os.ReadDir(playback)
		return err == nil && len(left) == 0
	})
	if got := started(); got != 1 {
		t.Fatalf("switched off, %d programs started, want only the one from before", got)
	}
}
