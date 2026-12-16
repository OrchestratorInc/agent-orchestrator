package gemini

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestVersionProbeAcceptsSupportedCLIAndRejectsOldCLI(t *testing.T) {
	for _, tc := range []struct {
		version   string
		wantError bool
	}{{"0.60.0", false}, {"0.59.9", true}, {"unrecognized", true}} {
		t.Run(tc.version, func(t *testing.T) {
			name, body := "gemini", "#!/bin/sh\necho "+tc.version+"\n"
			if runtime.GOOS == "windows" {
				name, body = "gemini.cmd", "@echo off\r\necho "+tc.version+"\r\n"
			}
			binary := filepath.Join(t.TempDir(), name)
			if err := os.WriteFile(binary, []byte(body), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := checkVersion(context.Background(), binary); (err != nil) != tc.wantError {
				t.Fatalf("checkVersion = %v", err)
			}
		})
	}
}

// An npm-installed Gemini is a `#!/usr/bin/env node` launcher. The probe must
// find a Node manager's runtime when the daemon PATH omits it, as a Dock-
// launched daemon's PATH does when the login-shell probe fails.
func TestVersionProbeFindsNodeOutsideDaemonPATH(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("npm env-node launcher is Unix-specific")
	}
	home := t.TempDir()
	nodeDir := filepath.Join(home, ".nvm", "versions", "node", "v22.11.0", "bin")
	if err := os.MkdirAll(nodeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nodeDir, "node"), []byte("#!/bin/sh\necho 0.61.0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	launcher := filepath.Join(home, "npm-global", "bin", "gemini")
	if err := os.MkdirAll(filepath.Dir(launcher), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(launcher, []byte("#!/usr/bin/env node\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("PATH", t.TempDir())

	if err := checkVersion(context.Background(), launcher); err != nil {
		t.Fatalf("checkVersion = %v, want the npm launcher to find node", err)
	}
}

// Readiness builds a fresh adapter for every check. An unchanged Gemini must
// not be started again for each one; an updated one must be.
func TestFreshAdaptersReuseTheVersionCheckUntilGeminiChanges(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the counting launcher is a shell script")
	}
	dir := t.TempDir()
	runs := filepath.Join(dir, "runs")
	binary := filepath.Join(dir, "gemini")
	writeLauncher := func(version string) {
		t.Helper()
		body := "#!/bin/sh\necho run >> '" + runs + "'\necho " + version + "\n"
		if err := os.WriteFile(binary+".new", []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
		// Replace the file the way an npm or Homebrew update does.
		if err := os.Rename(binary+".new", binary); err != nil {
			t.Fatal(err)
		}
	}
	countRuns := func() int {
		data, err := os.ReadFile(runs)
		if err != nil {
			return 0
		}
		return strings.Count(string(data), "run")
	}
	t.Setenv("HOME", t.TempDir())
	t.Setenv("PATH", dir)

	writeLauncher("0.63.0")
	for range 3 {
		if _, err := New().ResolveBinary(context.Background()); err != nil {
			t.Fatalf("ResolveBinary = %v", err)
		}
	}
	if got := countRuns(); got != 1 {
		t.Fatalf("gemini --version ran %d times for three fresh adapters, want 1", got)
	}

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := checkVersion(ctx, binary); !errors.Is(err, context.Canceled) {
		t.Fatalf("checkVersion with a cached probe and cancelled context = %v, want context.Canceled", err)
	}
	if got := countRuns(); got != 1 {
		t.Fatalf("cancelled Gemini version check ran the launcher: got %d total runs, want 1", got)
	}

	writeLauncher("0.59.0")
	if _, err := New().ResolveBinary(context.Background()); err == nil {
		t.Fatal("ResolveBinary accepted Gemini 0.59.0 after the update")
	}
	if got := countRuns(); got != 2 {
		t.Fatalf("gemini --version ran %d times after an update, want 2", got)
	}
}
