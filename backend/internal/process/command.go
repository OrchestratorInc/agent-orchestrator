package process

import (
	"context"
	"os"
	"os/exec"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/box"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Command creates a non-interactive child process. On Windows it suppresses
// transient console windows for CLI tools launched by the desktop daemon.
func Command(name string, args ...string) *exec.Cmd {
	name, args = box.Git(name, args)
	cmd := exec.Command(name, args...)
	configureHidden(cmd)
	return cmd
}

// CommandContext is Command with cancellation support.
func CommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	name, args = box.Git(name, args)
	cmd := exec.CommandContext(ctx, name, args...) //nolint:gosec // Callers intentionally select argv; project hooks execute user-authored shell commands.
	configureHidden(cmd)
	return cmd
}

// outputTreeWait is how long a finished command may spend draining inherited
// pipes before they are closed. A helper that keeps one open must not hold
// the caller's result longer than this.
const outputTreeWait = 250 * time.Millisecond

// OutputTree runs name in its own process group and returns its standard
// output. After the command exits, remaining group members are killed on
// success, failure, cancellation, and timeout. outputTreeWait bounds pipes
// those members still hold.
func OutputTree(ctx context.Context, name string, args ...string) ([]byte, error) {
	cmd := CommandContext(ctx, name, args...)
	ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = outputTreeWait
	out, err := cmd.Output()
	CleanupTree(cmd)
	if errors.Is(err, exec.ErrWaitDelay) && ctx.Err() == nil && cmd.ProcessState != nil && cmd.ProcessState.Success() {
		err = nil
	}
	return out, err
}

// ConfigureTreeCancellation makes a context cancellation stop the command's
// process group on Unix or its child tree on Windows. Call before Start.
// The command must be created with CommandContext.
func ConfigureTreeCancellation(cmd *exec.Cmd) {
	configureProcessGroup(cmd)
	cmd.Cancel = func() error { return killProcessTree(cmd) }
}

// ConfigureTreeTermination is ConfigureTreeCancellation that first gives the tree grace to exit, except on Windows.
func ConfigureTreeTermination(cmd *exec.Cmd, grace time.Duration) {
	configureProcessGroup(cmd)
	cmd.Cancel = func() error { return terminateProcessTree(cmd, grace) }
}

// CleanupTree kills any process still running in cmd's process group on Unix,
// so helpers a command started cannot outlive it even when the command exits
// successfully. Call after Run or Wait returns. A command that never started,
// or one on a platform without process groups, is ignored.
func CleanupTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cleanupProcessTree(cmd)
}

// InterruptOnCancel makes a context cancellation send os.Interrupt and kill
// only after grace, so the child can run exit handlers such as releasing lock
// files. Windows cannot deliver os.Interrupt and kills immediately. Call
// before Start; the command must be created with CommandContext.
func InterruptOnCancel(cmd *exec.Cmd, grace time.Duration) {
	cmd.Cancel = func() error {
		if err := cmd.Process.Signal(os.Interrupt); err != nil {
			return cmd.Process.Kill()
		}
		return nil
	}
	cmd.WaitDelay = grace
}
