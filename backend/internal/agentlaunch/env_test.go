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

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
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

type causedError struct{ text string }

func (e causedError) Error() string        { return e.text }
func (e causedError) FailureCause() string { return "agent_error" }

func redactionTestID(t *testing.T) errid.ID {
	t.Helper()
	id, ok := errid.Parse("1305000712")
	if !ok {
		t.Fatal("made-up test ID did not parse")
	}
	return id
}

func TestRedactErrorKeepsTheIDAndTheFailureCause(t *testing.T) {
	project := map[string]string{"PROJECT_TOKEN": "long-secret"}
	id := redactionTestID(t)
	sentinel := errors.New("agent requires authentication")
	original := fmt.Errorf("start: %w", errid.Wrap(id, errors.Join(causedError{text: "token long-secret rejected"}, sentinel)))

	redacted := RedactError(original, project)
	if got, ok := errid.Of(redacted); !ok || got != id {
		t.Fatalf("Of(redacted) = %q, %v; want %q", got, ok, id)
	}
	var adapter interface{ FailureCause() string }
	if !errors.As(redacted, &adapter) || adapter.FailureCause() != "agent_error" {
		t.Fatalf("redacted error lost the failure cause: %v", adapter)
	}
	if !errors.Is(redacted, sentinel) {
		t.Fatal("redacted error lost its sentinel")
	}
	// The ID and cause survive an outer wrap too, as the spawn path adds one.
	wrapped := fmt.Errorf("spawn s1: %w", redacted)
	if got, _ := errid.Of(wrapped); got != id {
		t.Fatalf("Of(wrapped) = %q, want %q", got, id)
	}

	// Nothing reaches the original or the secret.
	var reached interface{ Unwrap() error }
	if errors.As(redacted, &reached) {
		t.Fatal("redacted error can be unwrapped")
	}
	var joined interface{ Unwrap() []error }
	if errors.As(redacted, &joined) {
		t.Fatal("redacted error can be unwrapped to a list")
	}
	var originalCause causedError
	if errors.As(redacted, &originalCause) {
		t.Fatalf("errors.As reached the original cause: %v", originalCause)
	}
	if text := fmt.Sprintf("%v %+v %#v", redacted, wrapped, adapter.FailureCause()); strings.Contains(text, "long-secret") {
		t.Fatalf("the secret is in the message: %s", text)
	}
	if redacted.Error() != "start: token [REDACTED] rejected\nagent requires authentication" {
		t.Fatalf("redacted text = %q", redacted.Error())
	}
}

func TestRedactErrorAddsNoFailureCauseOrID(t *testing.T) {
	project := map[string]string{"PROJECT_TOKEN": "long-secret"}
	var adapter interface{ FailureCause() string }

	// No ID, no cause: neither appears.
	plain := RedactError(errors.New("failed with long-secret"), project)
	if _, ok := errid.Of(plain); ok {
		t.Fatal("an ID appeared on an error that had none")
	}
	if errors.As(plain, &adapter) {
		t.Fatal("a FailureCause appeared on an error that had none")
	}

	// An ID alone brings no FailureCause with it.
	withID := RedactError(errid.New(redactionTestID(t), "failed with long-secret"), project)
	if errors.As(withID, &adapter) {
		t.Fatal("a FailureCause appeared on an error that had only an ID")
	}
	if got, _ := errid.Of(withID); got != redactionTestID(t) {
		t.Fatalf("Of(withID) = %q", got)
	}

	// A cause alone brings no ID with it.
	withCause := RedactError(causedError{text: "failed with long-secret"}, project)
	if _, ok := errid.Of(withCause); ok {
		t.Fatal("an ID appeared on an error that had only a failure cause")
	}
	if !errors.As(withCause, &adapter) || adapter.FailureCause() != "agent_error" {
		t.Fatal("the failure cause was lost")
	}

	// An error with nothing to redact is returned as it is.
	untouched := errid.New(redactionTestID(t), "nothing secret")
	if got := RedactError(untouched, project); got != untouched { //nolint:errorlint // identity: the same error must come back
		t.Fatalf("an error with no secret was replaced: %v", got)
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
