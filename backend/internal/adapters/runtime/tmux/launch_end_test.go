package tmux

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// The launch command, run by a real shell, records why it stopped before the
// session was ready and still exits with the step's own status.
func TestLaunchCommandRecordsWhyItStopped(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the launch command is POSIX shell")
	}
	for name, tc := range map[string]struct {
		workspace  func(t *testing.T) string
		writeEnv   bool
		argv       []string
		wantID     errid.ID
		wantStatus int
	}{
		"workspace missing": {func(t *testing.T) string { return filepath.Join(t.TempDir(), "gone") }, true,
			[]string{"true"}, errid.RuntimeTmuxPaneWorkdirEnterNotFound, 1},
		"env file missing": {func(t *testing.T) string { return t.TempDir() }, false,
			[]string{"true"}, errid.RuntimeTmuxPaneEnvLoadNotFound, 1},
		"command failed": {func(t *testing.T) string { return t.TempDir() }, true,
			[]string{"sh", "-c", "exit 3"}, errid.RuntimeTmuxCommandExitExitedNonZero, 3},
		"command killed": {func(t *testing.T) string { return t.TempDir() }, true,
			[]string{"sh", "-c", "kill -KILL $$"}, errid.RuntimeTmuxCommandExitKilled, 137},
		"command succeeded": {func(t *testing.T) string { return t.TempDir() }, true,
			[]string{"true"}, errid.RuntimeTmuxCommandExitCommandExitedClean, 0},
	} {
		t.Run(name, func(t *testing.T) {
			envFile := filepath.Join(t.TempDir(), "launch-1.env")
			if tc.writeEnv {
				if err := os.WriteFile(envFile, []byte("export AO_X=1\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			cfg := ports.RuntimeConfig{WorkspacePath: tc.workspace(t), Argv: tc.argv, ExitOnCommandCompletion: true}
			err := exec.Command("/bin/sh", "-c", buildLaunchCommand(cfg, envFile, "/bin/sh")).Run()
			status := 0
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				status = exitErr.ExitCode()
			} else if err != nil {
				t.Fatal(err)
			}
			if status != tc.wantStatus {
				t.Errorf("exit status = %d, want %d", status, tc.wantStatus)
			}
			if id, ok := takeLaunchEnd(envFile); !ok || id != tc.wantID {
				t.Fatalf("recorded = %q %v, want %s", id, ok, tc.wantID)
			}
		})
	}
}

// Only the launch shell's own places are adopted.
func TestTakeLaunchEndAcceptsOnlyLaunchPlaces(t *testing.T) {
	envFile := filepath.Join(t.TempDir(), "launch-1.env")
	if err := os.WriteFile(launchEndPath(envFile), []byte(errid.RuntimeTmuxSessionNewExitedNonZero.String()+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok := takeLaunchEnd(envFile); ok {
		t.Fatal("adopted an ID from outside the launch shell")
	}
}

// tmux's own reports are named.
func TestTmuxCauseReadsTmuxsReport(t *testing.T) {
	exit := exec.Command("sh", "-c", "exit 1").Run()
	for output, want := range map[string]errid.Cause{
		"duplicate session: s1":                          errid.RuntimeTmuxCauseDuplicateSession,
		"can't find session: s1":                         errid.RuntimeTmuxCauseSessionGone,
		"no server running on /tmp/tmux-501/ao":          errid.RuntimeTmuxCauseServerUnreachable,
		"error connecting to /tmp/x (Permission denied)": errid.RuntimeTmuxCauseServerUnreachable,
		"something else":                                 errid.CauseExitedNonZero,
	} {
		if got := tmuxCause(commandError{err: exit, output: output}); got != want {
			t.Errorf("%q: cause %d, want %d", output, got, want)
		}
	}
}
