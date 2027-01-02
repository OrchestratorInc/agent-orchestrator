//go:build !windows

package persistenthost

import (
	"context"
	"os"
	"os/exec"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func configureProviderProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// providerTree is the provider's process group.
type providerTree struct{ cmd *exec.Cmd }

func startProviderProcess(cmd *exec.Cmd) (*providerTree, error) {
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &providerTree{cmd: cmd}, nil
}

// kill asks the provider's process group to exit before it kills it, so the
// agent can stop the commands it runs in groups of their own.
func (t *providerTree) kill(context.Context) error {
	if t.cmd.Process == nil {
		return nil
	}
	return aoprocess.TerminateGroup(t.cmd.Process.Pid, 2*time.Second)
}

func (t *providerTree) close() {}

// terminateProviderProcess asks the hosted process group to exit.
func terminateProviderProcess(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	err := syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}

// openHostFile opens a chat host file for reading. Unlinking an open file is
// always allowed here, so a reader never blocks the host's cleanup.
func openHostFile(path string) (*os.File, error) {
	return os.Open(path) //nolint:gosec // AO-owned path derived from validated session id.
}

// hostFileBusy is a Windows sharing conflict, which Unix does not have.
func hostFileBusy(error) bool { return false }
