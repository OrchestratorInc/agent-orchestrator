package kiro

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestNormalizeEffortAcceptsDocumentedLevels(t *testing.T) {
	for _, level := range []string{"none", "low", "medium", "high", "xhigh", "max"} {
		if got, ok := NormalizeEffort(level); !ok || got != level {
			t.Fatalf("NormalizeEffort(%q) = %q, %v; want it accepted", level, got, ok)
		}
	}
	if got, ok := NormalizeEffort(" High "); !ok || got != "high" {
		t.Fatalf("NormalizeEffort(High) = %q, %v; want high", got, ok)
	}
	if got, ok := NormalizeEffort(""); !ok || got != "" {
		t.Fatalf("NormalizeEffort(empty) = %q, %v; want the model default", got, ok)
	}
	for _, level := range []string{"hihg", "minimal", "default", "ultra"} {
		if _, ok := NormalizeEffort(level); ok {
			t.Fatalf("NormalizeEffort(%q) accepted, want rejected", level)
		}
	}
}

func TestParseVersionReadsKiroOutput(t *testing.T) {
	for output, want := range map[string]string{
		"kiro-cli 2.37.1\n":   "2.37.1",
		"kiro-cli 2.6.0-beta": "2.6.0-beta",
		"kiro-cli v2.5.3":     "2.5.3",
		"kiro-cli":            "",
		"":                    "",
	} {
		if got := parseVersion(output); got != want {
			t.Fatalf("parseVersion(%q) = %q, want %q", output, got, want)
		}
	}
}

func TestVersionAtLeastMinimumEffortVersion(t *testing.T) {
	for version, want := range map[string]bool{
		"2.6.0": true, "2.6.0-beta": true, "2.6": true, "2.37.1": true, "3.0.0": true,
		"2.5.9": false, "1.99.0": false, "2": false, "two": false,
	} {
		if got := versionAtLeast(version, MinimumEffortVersion); got != want {
			t.Fatalf("versionAtLeast(%q) = %v, want %v", version, got, want)
		}
	}
}

func TestEffortFlagSupportedRunsVersion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX shell script as the fake Kiro CLI")
	}
	fake := func(t *testing.T, script string) string {
		t.Helper()
		path := filepath.Join(t.TempDir(), "kiro-cli")
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		return path
	}
	ctx := context.Background()

	if supported, known, version := EffortFlagSupported(ctx, fake(t, `[ "$1" = "--version" ] && echo "kiro-cli 2.37.1"`)); !supported || !known || version != "2.37.1" {
		t.Fatalf("2.37.1 = %v, %v, %q; want supported", supported, known, version)
	}
	if supported, known, version := EffortFlagSupported(ctx, fake(t, `echo "kiro-cli 2.5.0"`)); supported || !known || version != "2.5.0" {
		t.Fatalf("2.5.0 = %v, %v, %q; want known and unsupported", supported, known, version)
	}
	if _, known, _ := EffortFlagSupported(ctx, fake(t, `exit 3`)); known {
		t.Fatal("a failing --version reported a known version")
	}
	if _, known, _ := EffortFlagSupported(ctx, filepath.Join(t.TempDir(), "missing")); known {
		t.Fatal("a missing binary reported a known version")
	}
}

func TestProbeEffortFlagResolvesTheInstalledCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX shell script as the fake Kiro CLI")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "kiro-cli"), []byte("#!/bin/sh\necho \"kiro-cli 2.5.0\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	t.Setenv("HOME", t.TempDir())

	if supported, known, version := ProbeEffortFlag(context.Background()); supported || !known || version != "2.5.0" {
		t.Fatalf("ProbeEffortFlag = %v, %v, %q; want known, unsupported, 2.5.0", supported, known, version)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, known, _ := ProbeEffortFlag(ctx); known {
		t.Fatal("an unresolvable binary reported a known version")
	}
}
