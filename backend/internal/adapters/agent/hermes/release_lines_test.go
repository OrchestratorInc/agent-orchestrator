package hermes

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestNativeReleaseSupportClassifiesLines(t *testing.T) {
	for line, want := range map[string]releaseSupport{
		"Hermes Agent v0.21.6": releaseQualified,
		"Hermes Agent v0.23.5 (2026.9.24) · stable · local a428f534": releaseQualified,
		// The next minor lines on the qualified major: Chat runs them.
		"Hermes Agent v0.24.0": releaseNewer,
		"Hermes Agent v0.24.2+17.gabc1234 (2026.9.24) · upstream 9f1e": releaseNewer,
		"Hermes Agent v0.31.0": releaseNewer,
		// Older lines, a new major and anything that is not a release banner.
		"Hermes Agent v0.20.9":           releaseUnsupported,
		"Hermes Agent v1.0.0":            releaseUnsupported,
		"Hermes Agent v0.24.0-rc1":       releaseUnsupported,
		"Hermes Agent vunknown":          releaseUnsupported,
		"Not Hermes Agent v0.24.0":       releaseUnsupported,
		"Hermes Agent vgit.1a2b3c4":      releaseUnsupported,
		"Hermes Agent v0.24.0-malicious": releaseUnsupported,
	} {
		if got := nativeReleaseSupport(line); got != want {
			t.Errorf("nativeReleaseSupport(%q) = %v, want %v", line, got, want)
		}
	}
}

// Break caught: a Hermes release on a line newer than the qualified ones was
// reported as not installed, and Chat refused it too, though Chat speaks ACP
// and reads nothing from the terminal (Hermes 0.23 shipped on 2026-11-05; AO
// ran it only from v0.15.6 on 2026-11-24). Chat now runs it; the terminal,
// whose detection reads the screen, still refuses it with a way forward.
func TestNewerReleaseLineRunsChatButNotTerminal(t *testing.T) {
	binary := fakeNativeBinary(t)
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'Hermes Agent v0.24.0 (2026.12.1) · stable · local 1a2b3c4d'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	path, err := New().ResolveBinary(t.Context())
	if err != nil || path != binary {
		t.Fatalf("ResolveBinary = %q, %v; want the v0.24 launcher %q", path, err, binary)
	}
	_, err = New().GetLaunchCommand(t.Context(), ports.LaunchConfig{DataDir: t.TempDir(), SessionID: "ao-1", WorkspacePath: "/workspace"})
	if err == nil {
		t.Fatal("terminal launched a release line whose chrome AO has not checked")
	}
	for _, want := range []string{`"Hermes Agent v0.24.0`, "newer than the Hermes release lines", "v0.21, v0.22, v0.23", "use Chat for this session", "install a v0.23 release"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("terminal refusal %q does not mention %q", err, want)
		}
	}
}

// Installing a newer Hermes beside a qualified one must not move terminal
// sessions onto it, whichever comes first in the search order.
func TestQualifiedLauncherWinsOverNewerLine(t *testing.T) {
	newer := fakeNativeBinary(t)
	if err := os.WriteFile(newer, []byte("#!/bin/sh\necho 'Hermes Agent v0.24.0'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	home := filepath.Dir(filepath.Dir(filepath.Dir(newer)))
	qualified := filepath.Join(home, ".hermes", "hermes-agent", ".hermes", "bin", "hermes")
	if err := os.MkdirAll(filepath.Dir(qualified), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(qualified, []byte("#!/bin/sh\necho 'Hermes Agent v0.23.5'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if path, err := New().ResolveBinary(t.Context()); err != nil || path != qualified {
		t.Fatalf("ResolveBinary = %q, %v; want the qualified launcher %q over %q", path, err, qualified, newer)
	}
	if _, err := New().GetLaunchCommand(t.Context(), ports.LaunchConfig{DataDir: t.TempDir(), SessionID: "ao-1", WorkspacePath: "/workspace"}); err != nil {
		t.Fatalf("terminal refused the qualified launcher: %v", err)
	}
}

// A new major is not assumed compatible: it stays present but unverified.
func TestNewMajorStaysUnverified(t *testing.T) {
	binary := fakeNativeBinary(t)
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'Hermes Agent v1.0.0'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if path, err := New().ResolveBinary(t.Context()); path != "" || !errors.Is(err, ports.ErrAgentBinaryIdentityUnknown) {
		t.Fatalf("ResolveBinary = %q, %v; want identity unknown", path, err)
	}
}

func TestHomebrewKegOnNewerLine(t *testing.T) {
	launcher := writeHomebrewKeg(t, "hermes-agent", "0.24.0", "0.24.0", "Hermes Agent vunknown (2026.12.1)")
	support, reason, _ := probeNativeVersion(t.Context(), launcher)
	if support != releaseNewer || !strings.Contains(reason, "newer than the Hermes release lines") {
		t.Fatalf("Homebrew 0.24.0 keg: support=%v reason=%q; want releaseNewer", support, reason)
	}
}
