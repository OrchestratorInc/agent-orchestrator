package binaryutil

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func resetProbeCache(t *testing.T) {
	t.Helper()
	probeCache.Lock()
	probeCache.entries = make(map[probeCacheKey]probeCacheEntry)
	probeCache.Unlock()
	t.Cleanup(func() {
		probeCache.Lock()
		probeCache.entries = make(map[probeCacheKey]probeCacheEntry)
		probeCache.Unlock()
	})
}

func writeProbeFixture(t *testing.T, path, body string, mtime time.Time) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

// countingProbe returns a probe that reports how often it ran.
func countingProbe(runs *int, value string, err error) func() (string, error) {
	return func() (string, error) {
		*runs++
		return value, err
	}
}

func TestRememberProbeRunsOnceWhileTheFileIsUnchanged(t *testing.T) {
	resetProbeCache(t)
	path := filepath.Join(t.TempDir(), "agent")
	writeProbeFixture(t, path, "#!/bin/sh\necho 1.0.0\n", time.Unix(1_700_000_000, 0))

	runs := 0
	for range 5 {
		got, err := RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "1.0.0", nil))
		if err != nil || got != "1.0.0" {
			t.Fatalf("RememberProbe = %q, %v", got, err)
		}
	}
	if runs != 1 {
		t.Fatalf("probe ran %d times for an unchanged file, want 1", runs)
	}
}

func TestRememberProbeRunsAgainWhenTheFileChanges(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "agent")
	base := time.Unix(1_700_000_000, 0)
	cases := map[string]func(t *testing.T){
		"rewritten with a new modification time": func(t *testing.T) {
			writeProbeFixture(t, path, "#!/bin/sh\necho 2.0.0\n", base.Add(time.Minute))
		},
		"rewritten to a new size with the same modification time": func(t *testing.T) {
			writeProbeFixture(t, path, "#!/bin/sh\necho 2.0.0-beta\n", base)
		},
		"replaced by another file": func(t *testing.T) {
			next := filepath.Join(dir, "agent.next")
			writeProbeFixture(t, next, "#!/bin/sh\necho 1.0.0\n", base)
			if err := os.Rename(next, path); err != nil {
				t.Fatal(err)
			}
		},
		"made non-executable": func(t *testing.T) {
			if runtime.GOOS == "windows" {
				t.Skip("Windows has no executable mode bit")
			}
			if err := os.Chmod(path, 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.Chtimes(path, base, base); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			resetProbeCache(t)
			writeProbeFixture(t, path, "#!/bin/sh\necho 1.0.0\n", base)
			runs := 0
			if _, err := RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "1.0.0", nil)); err != nil {
				t.Fatal(err)
			}
			change(t)
			if _, err := RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "2.0.0", nil)); err != nil {
				t.Fatal(err)
			}
			if runs != 2 {
				t.Fatalf("probe ran %d times after the file changed, want 2", runs)
			}
		})
	}
}

func TestRememberProbeFollowsTheSymlinkTarget(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs extra privileges on Windows")
	}
	resetProbeCache(t)
	dir := t.TempDir()
	base := time.Unix(1_700_000_000, 0)
	v1 := filepath.Join(dir, "v1")
	v2 := filepath.Join(dir, "v2")
	writeProbeFixture(t, v1, "#!/bin/sh\necho 1.0.0\n", base)
	writeProbeFixture(t, v2, "#!/bin/sh\necho 1.0.0\n", base)
	link := filepath.Join(dir, "agent")
	if err := os.Symlink(v1, link); err != nil {
		t.Fatal(err)
	}
	runs := 0
	_, _ = RememberProbe(context.Background(), "agent --version", link, countingProbe(&runs, "1.0.0", nil))
	// An update that repoints the launcher, as Homebrew and npm do.
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(v2, link); err != nil {
		t.Fatal(err)
	}
	_, _ = RememberProbe(context.Background(), "agent --version", link, countingProbe(&runs, "2.0.0", nil))
	if runs != 2 {
		t.Fatalf("probe ran %d times after the symlink moved to another file, want 2", runs)
	}
}

func TestRememberProbeDoesNotRememberFailuresOrMissingFiles(t *testing.T) {
	resetProbeCache(t)
	path := filepath.Join(t.TempDir(), "agent")
	writeProbeFixture(t, path, "#!/bin/sh\nexit 1\n", time.Unix(1_700_000_000, 0))

	runs := 0
	failure := errors.New("timed out")
	for range 3 {
		if _, err := RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "", failure)); !errors.Is(err, failure) {
			t.Fatalf("err = %v, want %v", err, failure)
		}
	}
	if runs != 3 {
		t.Fatalf("failing probe ran %d times, want 3", runs)
	}

	// A success for a file that is gone is never reused.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	runs = 0
	for range 2 {
		_, _ = RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "1.0.0", nil))
	}
	if runs != 2 {
		t.Fatalf("probe of a missing file ran %d times, want 2", runs)
	}
}

func TestRememberProbeExpiresAndKeepsProbesApart(t *testing.T) {
	resetProbeCache(t)
	now := time.Unix(1_800_000_000, 0)
	previous := probeCacheNow
	probeCacheNow = func() time.Time { return now }
	t.Cleanup(func() { probeCacheNow = previous })

	path := filepath.Join(t.TempDir(), "agent")
	writeProbeFixture(t, path, "#!/bin/sh\necho 1.0.0\n", time.Unix(1_700_000_000, 0))

	runs := 0
	_, _ = RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "1.0.0", nil))
	_, _ = RememberProbe(context.Background(), "agent identity", path, countingProbe(&runs, "official", nil))
	if runs != 2 {
		t.Fatalf("two different probes ran %d times, want 2", runs)
	}

	now = now.Add(probeCacheMaxAge - time.Second)
	_, _ = RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "1.0.0", nil))
	if runs != 2 {
		t.Fatalf("probe ran again before probeCacheMaxAge: %d runs", runs)
	}

	now = now.Add(time.Second)
	_, _ = RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "1.0.0", nil))
	if runs != 3 {
		t.Fatalf("probe did not run again after probeCacheMaxAge: %d runs", runs)
	}
}

func TestRememberProbeRunsAgainUnderWithFreshProbes(t *testing.T) {
	resetProbeCache(t)
	path := filepath.Join(t.TempDir(), "agent")
	writeProbeFixture(t, path, "#!/bin/sh\necho 1.0.0\n", time.Unix(1_700_000_000, 0))

	runs := 0
	_, _ = RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "1.0.0", nil))
	ctx, completed := WithFreshProbes(context.Background())
	if completed() {
		t.Fatal("reported a fresh probe before it ran")
	}
	got, err := RememberProbe(ctx, "agent --version", path, countingProbe(&runs, "1.0.1", nil))
	if !completed() {
		t.Fatal("did not report a completed fresh probe")
	}
	if err != nil || got != "1.0.1" || runs != 2 {
		t.Fatalf("fresh probe = %q, %v after %d runs, want 1.0.1 from a second run", got, err, runs)
	}
	// The fresh result replaces the kept one.
	got, _ = RememberProbe(context.Background(), "agent --version", path, countingProbe(&runs, "unused", nil))
	if got != "1.0.1" || runs != 2 {
		t.Fatalf("after a fresh probe got %q with %d runs, want the kept 1.0.1 and no new run", got, runs)
	}
}
