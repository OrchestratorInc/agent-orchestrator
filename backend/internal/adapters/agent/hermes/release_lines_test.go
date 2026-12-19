package hermes

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func testHermesVersion(majorOffset, minorOffset, patch int) string {
	latest := qualifiedReleaseLines[len(qualifiedReleaseLines)-1]
	minor := latest[1] + minorOffset
	if majorOffset != 0 {
		minor = minorOffset
	}
	return fmt.Sprintf("%d.%d.%d", latest[0]+majorOffset, minor, patch)
}

func TestNativeReleaseSupportClassifiesLines(t *testing.T) {
	for line, want := range map[string]releaseSupport{
		"Hermes Agent v0.21.6": releaseQualified,
		"Hermes Agent v" + testHermesVersion(0, 0, 5) + " (2026.9.24) · stable · local a428f534": releaseQualified,
		"Hermes Agent v1.0.0":  releaseQualified,
		"Hermes Agent v0.24.0": releaseUnsupported,
		// The next minor lines on the qualified major: Chat runs them.
		"Hermes Agent v" + testHermesVersion(0, 1, 0):                                              releaseNewer,
		"Hermes Agent v" + testHermesVersion(0, 1, 2) + "+17.gabc1234 (2026.9.24) · upstream 9f1e": releaseNewer,
		"Hermes Agent v" + testHermesVersion(0, 8, 0):                                              releaseNewer,
		// Older lines, a new major and anything that is not a release banner.
		"Hermes Agent v0.20.9":                                       releaseUnsupported,
		"Hermes Agent v" + testHermesVersion(1, 0, 0):                releaseUnsupported,
		"Hermes Agent v" + testHermesVersion(0, 1, 0) + "-rc1":       releaseUnsupported,
		"Hermes Agent vunknown":                                      releaseUnsupported,
		"Not Hermes Agent v" + testHermesVersion(0, 1, 0):            releaseUnsupported,
		"Hermes Agent vgit.1a2b3c4":                                  releaseUnsupported,
		"Hermes Agent v" + testHermesVersion(0, 1, 0) + "-malicious": releaseUnsupported,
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
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'Hermes Agent v"+testHermesVersion(0, 1, 0)+" (2026.12.1) · stable · local 1a2b3c4d'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	version := testHermesVersion(0, 1, 0)
	latest := qualifiedReleaseLines[len(qualifiedReleaseLines)-1]
	path, err := New().ResolveBinary(t.Context())
	if err != nil || path != binary {
		t.Fatalf("ResolveBinary = %q, %v; want the newer-minor launcher %q", path, err, binary)
	}
	_, err = New().GetLaunchCommand(t.Context(), ports.LaunchConfig{DataDir: t.TempDir(), SessionID: "ao-1", WorkspacePath: "/workspace"})
	if err == nil {
		t.Fatal("terminal launched a release line whose chrome AO has not checked")
	}
	// The log keeps the launcher and its banner; the user gets fixed text.
	for _, want := range []string{binary, `"Hermes Agent v` + version} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("terminal refusal %q does not mention %q", err, want)
		}
	}
	var refused *ports.LaunchRefusedError
	if !errors.As(err, &refused) {
		t.Fatalf("terminal refusal %v is not a LaunchRefusedError", err)
	}
	for _, want := range []string{"newer than the Hermes versions", qualifiedLinesText(), "Use Chat for this session", fmt.Sprintf("install a v%d.%d release", latest[0], latest[1])} {
		if !strings.Contains(refused.Message, want) {
			t.Errorf("user message %q does not mention %q", refused.Message, want)
		}
	}
	if strings.Contains(refused.Message, binary) || strings.Contains(refused.Message, "v"+version) {
		t.Errorf("user message %q carries the path or command output", refused.Message)
	}
}

func TestNewerReleaseLineRefusesTerminalRestore(t *testing.T) {
	binary := fakeNativeBinary(t)
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'Hermes Agent v"+testHermesVersion(0, 1, 0)+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	data, home := t.TempDir(), t.TempDir()
	dir := sessionDir(data, "ao-1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{"native-home": home, "native-title": "ao-ao-1-abc"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeNativeState(t, home, "20261020_native", "ao-ao-1-abc")
	cmd, ok, err := New().GetRestoreCommand(t.Context(), ports.RestoreConfig{
		DataDir: data, Session: ports.SessionRef{ID: "ao-1", WorkspacePath: "/workspace"},
	})
	var refused *ports.LaunchRefusedError
	if ok || len(cmd) != 0 || !errors.As(err, &refused) {
		t.Fatalf("restore cmd=%v, ok=%v, err=%v; want typed terminal refusal", cmd, ok, err)
	}
}

// Installing a newer Hermes beside a qualified one must not move terminal
// sessions onto it, whichever comes first in the search order.
func TestQualifiedLauncherWinsOverNewerLine(t *testing.T) {
	newer := fakeNativeBinary(t)
	if err := os.WriteFile(newer, []byte("#!/bin/sh\necho 'Hermes Agent v"+testHermesVersion(0, 1, 0)+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	home := filepath.Dir(filepath.Dir(filepath.Dir(newer)))
	qualified := filepath.Join(home, ".hermes", "hermes-agent", ".hermes", "bin", "hermes")
	if err := os.MkdirAll(filepath.Dir(qualified), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(qualified, []byte("#!/bin/sh\necho 'Hermes Agent v"+testHermesVersion(0, 0, 5)+"'\n"), 0o755); err != nil {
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
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'Hermes Agent v"+testHermesVersion(1, 0, 0)+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if path, err := New().ResolveBinary(t.Context()); path != "" || !errors.Is(err, ports.ErrAgentBinaryIdentityUnknown) {
		t.Fatalf("ResolveBinary = %q, %v; want identity unknown", path, err)
	}
}

func TestHomebrewKegOnNewerLine(t *testing.T) {
	launcher := writeHomebrewKeg(t, "hermes-agent", testHermesVersion(0, 1, 0), testHermesVersion(0, 1, 0), "Hermes Agent vunknown (2026.12.1)")
	support, reason, _ := probeNativeVersion(t.Context(), launcher)
	if support != releaseNewer || !strings.Contains(reason, "newer than the qualified ones") {
		t.Fatalf("Homebrew "+testHermesVersion(0, 1, 0)+" keg: support=%v reason=%q; want releaseNewer", support, reason)
	}
}

// An unsupported older tag must not hide a newer-minor tag at the same HEAD.
func TestSourceCheckoutPrefersNewerTagOverUnsupported(t *testing.T) {
	root := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"}, args...)...)
		cmd.Dir = root
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "-q", "-b", "main")
	git("commit", "-q", "--allow-empty", "-m", "release")
	git("tag", "v0.20.9")
	git("tag", "v"+testHermesVersion(0, 1, 0))
	launcher := filepath.Join(root, ".hermes", "bin", "hermes")
	if err := os.MkdirAll(filepath.Dir(launcher), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(launcher, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	head := git("rev-parse", "HEAD")
	banner := "Hermes Agent vgit." + head[:7] + " (2026.12.1) · stable · local " + head[:12]
	if got := SourceReleaseTag(t.Context(), launcher, banner); got != "v"+testHermesVersion(0, 1, 0) {
		t.Fatalf("SourceReleaseTag = %q, want v"+testHermesVersion(0, 1, 0), got)
	}
	if got := sourceCheckoutSupport(t.Context(), launcher, banner); got != releaseNewer {
		t.Fatalf("sourceCheckoutSupport = %v, want releaseNewer", got)
	}
}

// Break caught live: a newer-line launcher was re-probed on every lookup, and
// the search probes every install looking for a qualified one, so readiness's
// 10s auth check timed out and Hermes stayed "auth unknown". Its probe is now
// remembered like a qualified one.
func TestNewerReleaseLineProbeIsRemembered(t *testing.T) {
	local := fakeNativeBinary(t)
	if err := os.Remove(local); err != nil {
		t.Fatal(err)
	}
	home := filepath.Dir(filepath.Dir(filepath.Dir(local)))
	count := filepath.Join(home, "probes")
	launcher := filepath.Join(home, ".hermes", "hermes-agent", ".hermes", "bin", "hermes")
	if err := os.MkdirAll(filepath.Dir(launcher), 0o700); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\necho probe >> '" + count + "'\necho 'Hermes Agent v" + testHermesVersion(0, 1, 0) + "'\n"
	if err := os.WriteFile(launcher, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if path, err := New().ResolveBinary(t.Context()); err != nil || path != launcher {
			t.Fatalf("ResolveBinary = %q, %v; want %q", path, err, launcher)
		}
	}
	var refused *ports.LaunchRefusedError
	if _, err := New().GetLaunchCommand(t.Context(), ports.LaunchConfig{DataDir: t.TempDir(), SessionID: "ao-1", WorkspacePath: "/workspace"}); !errors.As(err, &refused) {
		t.Fatalf("cached newer-line launcher reached the terminal: %v", err)
	}
	b, err := os.ReadFile(count)
	if err != nil {
		t.Fatal(err)
	}
	if probes := strings.Count(string(b), "probe"); probes != 1 {
		t.Fatalf("newer-line launcher probed %d times across four lookups; want 1", probes)
	}
}

// CheckTerminalLaunch answers before anything stops: refused for a newer line,
// nil for a qualified one and when nothing resolves (the launch decides then).
func TestCheckTerminalLaunch(t *testing.T) {
	binary := fakeNativeBinary(t)
	if err := New().CheckTerminalLaunch(t.Context()); err != nil {
		t.Fatalf("qualified launcher: %v", err)
	}
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'Hermes Agent v"+testHermesVersion(0, 1, 0)+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	var refused *ports.LaunchRefusedError
	if err := New().CheckTerminalLaunch(t.Context()); !errors.As(err, &refused) {
		t.Fatalf("newer-line launcher: %v, want a LaunchRefusedError", err)
	}
	if err := os.Remove(binary); err != nil {
		t.Fatal(err)
	}
	if err := New().CheckTerminalLaunch(t.Context()); err != nil {
		t.Fatalf("no launcher: %v, want nil", err)
	}
}

// writeSecondLauncher writes a launcher at the installer's HERMES_HOME
// location beside the one fakeNativeBinary made.
func writeSecondLauncher(t *testing.T, first, script string) string {
	t.Helper()
	home := filepath.Dir(filepath.Dir(filepath.Dir(first)))
	second := filepath.Join(home, ".hermes", "hermes-agent", ".hermes", "bin", "hermes")
	if err := os.MkdirAll(filepath.Dir(second), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(second, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return second
}

// Caught in review: a launcher whose --version fails could be a qualified
// install, so a newer-line one beside it must not take over Chat, and the
// terminal must not tell the user to install the release they may have.
func TestUnreadableLauncherIsNotPassedOverForNewerLine(t *testing.T) {
	newer := fakeNativeBinary(t)
	if err := os.WriteFile(newer, []byte("#!/bin/sh\necho 'Hermes Agent v"+testHermesVersion(0, 1, 0)+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeSecondLauncher(t, newer, "#!/bin/sh\necho 'Traceback (most recent call last):' >&2\nexit 1\n")
	if path, err := New().ResolveBinary(t.Context()); path != "" || !errors.Is(err, ports.ErrAgentBinaryIdentityUnknown) {
		t.Fatalf("ResolveBinary = %q, %v; want identity unknown, not the newer line", path, err)
	}
	if err := New().CheckTerminalLaunch(t.Context()); err != nil {
		t.Fatalf("CheckTerminalLaunch = %v; want nil, so the launch reports the real failure", err)
	}
}

// A launcher that reports an older, unsupported line is not a qualified
// install, so it does not hold Chat back from a newer-line one.
func TestUnsupportedOlderLineDoesNotHideNewerLine(t *testing.T) {
	newer := fakeNativeBinary(t)
	if err := os.WriteFile(newer, []byte("#!/bin/sh\necho 'Hermes Agent v"+testHermesVersion(0, 1, 0)+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeSecondLauncher(t, newer, "#!/bin/sh\necho 'Hermes Agent v0.20.9'\n")
	if path, err := New().ResolveBinary(t.Context()); err != nil || path != newer {
		t.Fatalf("ResolveBinary = %q, %v; want the newer-line launcher %q", path, err, newer)
	}
}

// nativeReleaseSupport treats the last entry as the newest qualified line.
func TestQualifiedReleaseLinesAscend(t *testing.T) {
	for i := 1; i < len(qualifiedReleaseLines); i++ {
		prev, cur := qualifiedReleaseLines[i-1], qualifiedReleaseLines[i]
		if cur[0] < prev[0] || (cur[0] == prev[0] && cur[1] <= prev[1]) {
			t.Fatalf("qualifiedReleaseLines[%d] = v%d.%d does not follow v%d.%d; keep the list ascending", i, cur[0], cur[1], prev[0], prev[1])
		}
	}
}
