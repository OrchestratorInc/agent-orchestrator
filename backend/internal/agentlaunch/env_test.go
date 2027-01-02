package agentlaunch

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestProjectEnvMergeAndRedaction(t *testing.T) {
	project := map[string]string{"PROJECT_TOKEN": "long-secret", "SHARED": "project", "SHORT": "long"}
	merged := MergeEnv(project, map[string]string{"SHARED": "child"})
	if merged["PROJECT_TOKEN"] != "long-secret" || merged["SHARED"] != "child" {
		t.Fatalf("merged project and child environment = %#v", merged)
	}
	merged["PROJECT_TOKEN"] = "changed"
	if project["PROJECT_TOKEN"] != "long-secret" {
		t.Fatal("launch mutated saved project environment")
	}
	if got := RedactValues("long-secret", project); got != "[REDACTED]" {
		t.Fatalf("redacted overlapping values = %q", got)
	}
	sentinel := errors.New("agent requires authentication")
	cause := fmt.Errorf("failed with long-secret: %w", sentinel)
	redacted := RedactError(cause, project)
	var reached interface{ Unwrap() error }
	if redacted.Error() != "failed with [REDACTED]: agent requires authentication" || errors.As(redacted, &reached) {
		t.Fatalf("redacted error = %v, want hidden value without the original cause", redacted)
	}
	if !errors.Is(redacted, sentinel) {
		t.Fatalf("redacted error = %v lost its sentinel", redacted)
	}
}

func TestRedactErrorKeepsAgentUpdateDetails(t *testing.T) {
	configured := map[string]string{"DEBUG": "1"}
	tooOld := &ports.ChatAgentVersionError{Harness: "copilot", Product: "GitHub Copilot CLI", Installed: "1.0.80", Minimum: "1.0.93"}
	redacted := RedactError(fmt.Errorf("spawn: %w: %w", ports.ErrChatDriverIncompatible, tooOld), configured)
	var got *ports.ChatAgentVersionError
	if !errors.As(redacted, &got) || got == tooOld || got.Harness != "copilot" {
		t.Fatalf("redacted error %v = %+v, want a separate copy of the update details", redacted, got)
	}
	if got.Minimum != "1.0.93" || strings.Contains(got.Installed, "1") {
		t.Fatalf("update details %+v, want the minimum kept and the installed version redacted", got)
	}
	var reached interface{ Unwrap() []error }
	if errors.As(redacted, &reached) {
		t.Fatal("redacted error exposes its original cause")
	}
}

// Spawn telemetry treats any FailureCause it finds as real, so a redacted
// error must not grow the method when the original never had one.
func TestRedactErrorAddsNoFailureCauseWhenOriginalHadNone(t *testing.T) {
	redacted := RedactError(errors.New("failed with long-secret"), map[string]string{"TOKEN": "long-secret"})
	var adapter interface{ FailureCause() string }
	if errors.As(redacted, &adapter) {
		t.Fatalf("redacted error %v has FailureCause %q, want none", redacted, adapter.FailureCause())
	}
}

func TestMergeEnvReservesAONamespace(t *testing.T) {
	merged := MergeEnv(
		map[string]string{"AO_SESSION_ID": "spoof", "ao_worktree_path": "spoof", "PROJECT_TOKEN": "safe"},
		map[string]string{"AO_SESSION_ID": "session-1"},
	)
	if merged["AO_SESSION_ID"] != "session-1" || merged["ao_worktree_path"] != "" {
		t.Fatalf("project AO markers survived merge: %#v", merged)
	}
	if merged["PROJECT_TOKEN"] != "safe" {
		t.Fatalf("project variable = %q, want safe", merged["PROJECT_TOKEN"])
	}
}

func TestSharedInstallKeepsAgentNodeAndCanonicalAO(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shebang selection; Windows has a separate command test")
	}
	stateDir := t.TempDir()
	t.Setenv("AO_DATA_DIR", "data")
	shared, agent := filepath.Join(t.TempDir(), "shared install's bin"), t.TempDir()
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	write := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	ao := filepath.Join(shared, "ao")
	write(ao, "#!/bin/sh\necho CANONICAL\n")
	write(filepath.Join(shared, "node"), "#!/bin/sh\necho OLD_NODE\n")
	write(filepath.Join(agent, "node"), "#!/bin/sh\necho AGENT_NODE\n")
	write(filepath.Join(agent, "ao"), "#!/bin/sh\necho FOREIGN\n")
	launcher := filepath.Join(agent, "agent")
	write(launcher, "#!/usr/bin/env node\n")
	executable := func() (string, error) { return ao, nil }
	base := agent + string(os.PathListSeparator) + shared + string(os.PathListSeparator) + "/usr/bin:/bin"
	worktree := t.TempDir()
	t.Chdir(worktree)
	path, err := PinnedPATH(executable, os.Getenv, map[string]string{"PATH": base}, stateDir)
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"PATH": path}
	AugmentRuntimePATHForLaunchBinary(context.Background(), env, []string{launcher}, func(string) (string, error) { return filepath.Join(agent, "node"), nil }, PinnedDir(executable, stateDir))
	cmd := exec.CommandContext(context.Background(), "/bin/sh", "-c", "ao; exec \"$1\"", "sh", launcher)
	cmd.Env = []string{"PATH=" + env["PATH"]}
	output, err := cmd.CombinedOutput()
	if err != nil || string(output) != "CANONICAL\nAGENT_NODE\n" {
		t.Fatalf("executable selection: %v: %s", err, output)
	}
	if got := strings.Split(env["PATH"], string(os.PathListSeparator))[0]; got == shared {
		t.Fatal("shared install directory still takes priority")
	} else if !filepath.IsAbs(got) || !strings.HasPrefix(got, stateDir+string(os.PathSeparator)) {
		t.Fatalf("shim directory = %q, want absolute path below resolved data directory %q", got, stateDir)
	}
}

func TestSharedInstallRequiresResolvedAbsoluteDataDir(t *testing.T) {
	shared := t.TempDir()
	names := []string{"ao", "node"}
	if runtime.GOOS == "windows" {
		names = []string{"ao.exe", "node.exe"}
	}
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(shared, name), []byte("#!/bin/sh\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	executable := func() (string, error) { return filepath.Join(shared, names[0]), nil }
	if _, err := PinnedPATH(executable, os.Getenv, nil, "data"); err == nil || !strings.Contains(err.Error(), "must be absolute") {
		t.Fatalf("PinnedPATH error = %v, want absolute data-directory error", err)
	}
}

func TestConfiguredPATHWindowsUsesExactProtectedSpelling(t *testing.T) {
	configured := map[string]string{"Path": "project", "PATH": "ao-pinned"}
	for range 1000 {
		if got := configuredPATH(configured, true); got != "ao-pinned" {
			t.Fatalf("configured PATH = %q, want exact protected value", got)
		}
	}
	if got := configuredPATH(map[string]string{"Path": "project"}, true); got != "project" {
		t.Fatalf("case-insensitive configured PATH = %q, want project", got)
	}
}

func TestProcessEnvForLaunchBinaryAddsNodeForNPMLauncher(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("npm env-node launcher is Unix-specific")
	}
	home := t.TempDir()
	nodeDir := filepath.Join(home, ".nvm", "versions", "node", "v22.11.0", "bin")
	if err := os.MkdirAll(nodeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nodeDir, "node"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	launcher := filepath.Join(home, "npm-global", "bin", "codex")
	if err := os.MkdirAll(filepath.Dir(launcher), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(launcher, []byte("#!/usr/bin/env node\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	daemonPATH := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", daemonPATH)
	t.Setenv("AO_TEST_KEEP", "kept")

	env := ProcessEnvForLaunchBinary(context.Background(), launcher)

	var paths []string
	kept := false
	for _, entry := range env {
		if value, ok := strings.CutPrefix(entry, "PATH="); ok {
			paths = append(paths, value)
		}
		kept = kept || entry == "AO_TEST_KEEP=kept"
	}
	want := strings.Join([]string{filepath.Dir(launcher), nodeDir, daemonPATH}, string(os.PathListSeparator))
	if len(paths) != 1 || paths[0] != want {
		t.Fatalf("PATH entries = %q, want exactly %q", paths, want)
	}
	if !kept {
		t.Fatal("process environment was not preserved")
	}
}

func TestNodeRuntimeDirHonorsNumericNVMDefaultAlias(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("nvm layout is Unix-specific")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	versions := filepath.Join(home, ".nvm", "versions", "node")
	for _, version := range []string{"v22.23.1", "v20.9.0", "v20.11.1", "v2.0.0"} {
		dir := filepath.Join(versions, version, "bin")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "node"), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(home, ".nvm", "alias", "default")
	if err := os.MkdirAll(filepath.Dir(alias), 0o755); err != nil {
		t.Fatal(err)
	}
	notFound := func(string) (string, error) { return "", os.ErrNotExist }
	for _, tc := range []struct{ alias, want string }{
		{"v20.11.1", "v20.11.1"},
		{"20", "v20.11.1"},
		{"v20.9", "v20.9.0"},
		{"2", "v2.0.0"},
		{"18", "v22.23.1"},
	} {
		if err := os.WriteFile(alias, []byte(tc.alias+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if got, want := nodeRuntimeDir(context.Background(), notFound), filepath.Join(versions, tc.want, "bin"); got != want {
			t.Fatalf("alias %q: runtime dir = %q, want %q", tc.alias, got, want)
		}
	}
}

func TestLaunchBinaryUnwrapsProviderEnvWrapper(t *testing.T) {
	for _, tc := range []struct {
		argv []string
		want string
	}{
		{[]string{"sh", "-c", "export X=\"$Y\"; exec \"$@\"", ProviderEnvMarker, "/opt/agents/codewhale", "--resume", "id"}, "/opt/agents/codewhale"},
		{[]string{"sh", "-c", "exec \"$@\"", ProviderEnvMarker, "env", "A=b", "prime-agent"}, "prime-agent"},
		{[]string{"sh", "-c", "echo not-a-wrapper"}, "sh"},
	} {
		if got, ok := launchBinary(tc.argv); !ok || got != tc.want {
			t.Fatalf("launchBinary(%q) = %q, %v; want %q", tc.argv, got, ok, tc.want)
		}
	}
}

func TestWrapCommandKeepsEnvPrefixInFront(t *testing.T) {
	wrapper := []string{"ao", "agent-process", "supervise", "--"}
	for _, tc := range []struct {
		name string
		argv []string
		want []string
	}{
		{"plain command", []string{"codex", "--model=x"}, []string{"ao", "agent-process", "supervise", "--", "codex", "--model=x"}},
		{"env prefix", []string{"env", "A=1", "B={\"k\":\"v w\"}", "opencode", "--prompt=x"}, []string{"env", "A=1", "B={\"k\":\"v w\"}", "ao", "agent-process", "supervise", "--", "opencode", "--prompt=x"}},
		{"absolute env", []string{"/usr/bin/env", "A=1", "opencode"}, []string{"/usr/bin/env", "A=1", "ao", "agent-process", "supervise", "--", "opencode"}},
		{"env without command", []string{"env", "A=1"}, []string{"ao", "agent-process", "supervise", "--", "env", "A=1"}},
		{"empty", nil, []string{"ao", "agent-process", "supervise", "--"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := WrapCommand(wrapper, tc.argv); !slices.Equal(got, tc.want) {
				t.Fatalf("WrapCommand = %#v, want %#v", got, tc.want)
			}
		})
	}
}
